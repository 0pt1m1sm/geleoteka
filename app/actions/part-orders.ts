"use server";

import { tenantDb } from "@/lib/tenant/scoped-db";
import { syncSoldOutUsedPart, type SoldOutClient } from "@/lib/parts/sold-out";
import { getSession } from "@/lib/auth";
import { isValidRussianPhone, normalizePhone } from "@/lib/utils";
import {
  findOrCreateGuestCustomer,
  generateClaimToken,
} from "@/lib/customer-onboarding";
import { createDeal } from "@/lib/crm/public";
import { nextPartOrderNumber } from "@/lib/crm/public";
import { consumeStock } from "@/lib/wms/public";
import { TENANT_KEY, actorId, defaultWarehouseId } from "@/lib/wms-host";
import { publishPartsOrderCreated } from "@/lib/staff-notifications/business-events";
import type { StaffNotificationPublishTx } from "@/lib/staff-notifications/publish";
import { SITE_URL } from "@/lib/site-url";
import { externallyManagedPartIds, holdForOrder, lockStockOwner } from "@/lib/fulfillment/external-stock";

interface OrderInput {
  items: { partId: string; quantity: number }[];
  contactName: string;
  contactPhone: string;
  contactEmail: string;
  notes: string;
}

interface OrderResult {
  success: boolean;
  orderId?: string;
  /** Set when success=true. Customer the order was attached to. */
  userId?: string;
  /** True only when matched an existing user with a real password. */
  isReturningCustomer?: boolean;
  /** One-shot claim secret. Returned only for guest creates (no session). null when user was already logged in. */
  claimToken?: string | null;
  error?: string;
  /** Discriminator for error UX. "phone_collision" → render inline login panel. */
  errorKind?: "phone_collision" | "other";
}

export async function createPartOrder(input: OrderInput): Promise<OrderResult> {
  // Через шов изоляции: арендатор проставляется в данные и в условие.
  const db = await tenantDb();
  const { items, contactName, contactPhone, contactEmail, notes } = input;

  if (!items.length || !contactName || !contactPhone || !contactEmail) {
    return { success: false, error: "Заполните все обязательные поля" };
  }

  const normalizedPhone = normalizePhone(contactPhone);
  if (!isValidRussianPhone(normalizedPhone)) {
    return { success: false, error: "Телефон должен быть в формате +7XXXXXXXXXX или 8XXXXXXXXXX" };
  }

  try {
    const session = await getSession();
    const guestResult = await findOrCreateGuestCustomer({
      sessionUserId: session?.id ?? null,
      name: contactName,
      email: contactEmail,
      phone: normalizedPhone,
    });
    if (!guestResult.ok) {
      return { success: false, error: guestResult.error, errorKind: guestResult.kind };
    }
    const claimToken = !session ? generateClaimToken() : null;

    // Fetch parts to get prices and check available stock (on-hand − reserved).
    const partIds = items.map((i) => i.partId);
    const parts = await db.part.findMany({
      where: { id: { in: partIds } },
      include: { stockItems: { select: { quantity: true, reserved: true } } },
    });

    const partMap = new Map(parts.map((p: Record<string, unknown>) => [p.id as string, p]));

    // Merge duplicate cart lines for the same part. Two rows with the same
    // partId map to ONE consumption source triple (PartShipment:order:partId),
    // so the second consume is an idempotent no-op and the order ships short
    // (audit finding H3). Merging keeps one line per part with summed qty.
    const mergedItems = Array.from(
      items.reduce(
        (m, i) => m.set(i.partId, (m.get(i.partId) ?? 0) + i.quantity),
        new Map<string, number>(),
      ),
      ([partId, quantity]) => ({ partId, quantity }),
    );

    let total = 0;
    const orderItems: Array<{ partId: string; quantity: number; unitPrice: number }> = [];

    for (const item of mergedItems) {
      const part = partMap.get(item.partId);
      if (!part) return { success: false, error: `Запчасть не найдена` };

      const price = part.price as number;
      const si = (part.stockItems as Array<{ quantity: number; reserved: number }>)[0] ?? null;
      const stock = si ? si.quantity - si.reserved : 0;

      // Fast pre-check for good UX (fail early). NOT authoritative — the
      // binding availability check runs inside the transaction below with a
      // row lock, because this read is outside any tx (audit finding H1).
      if (stock < item.quantity) {
        return { success: false, error: `${part.name as string}: недостаточно на складе (${stock} шт.)` };
      }

      total += price * item.quantity;
      orderItems.push({ partId: item.partId, quantity: item.quantity, unitPrice: price });
    }

    // Originate the Deal first. Retail parts checkout is point-of-sale —
    // stage starts at APPROVED so the deal is on the books immediately.
    const deal = await createDeal({
      customerUserId: guestResult.userId,
      channel: "PARTS_RETAIL",
      source: "parts-cart",
      initialStage: "IN_PROGRESS",
      claimToken,
      notes: notes || null,
      lines: orderItems.map((item) => {
        const part = partMap.get(item.partId) as Record<string, unknown> | undefined;
        return {
          type: "PART" as const,
          description: (part?.name as string) ?? "Запчасть",
          qty: item.quantity,
          unitPrice: item.unitPrice,
          partId: item.partId,
        };
      }),
    });

    // Create order + decrement stock in transaction
    const order = await db.$transaction(async (tx) => {
      const orderNumber = await nextPartOrderNumber(tx);
      const created = await tx.partShipment.create({
        data: {
          userId: guestResult.userId,
          dealId: deal.id,
          total,
          contactName,
          contactPhone: normalizePhone(contactPhone),
          contactEmail: contactEmail.trim().toLowerCase(),
          claimToken,
          notes: notes || null,
          orderNumber,
          items: { create: orderItems },
        },
      });

      // Retail sale is point-of-sale consumption: stock leaves on-hand now,
      // through the WMS ledger (not a direct Part write). Idempotency key is
      // per (order, part) so a retry never double-consumes.
      const warehouseId = await defaultWarehouseId(tx);
      // Чей остаток — решаем один раз и держим до конца транзакции.
      await lockStockOwner(tx);

      // Authoritative availability check INSIDE the tx with a row lock. The
      // pre-check above runs outside any transaction, so two concurrent
      // checkouts could both pass it and oversell on-hand into negative
      // (audit finding H1 — no DB floor on StockItem.quantity). FOR UPDATE
      // serializes concurrent checkouts on the same part: the second waits for
      // the first to commit, then re-reads the decremented value and aborts.
      for (const item of orderItems) {
        const locked = (await tx.$queryRaw`
          SELECT quantity, reserved FROM "StockItem"
          WHERE "partId" = ${item.partId} AND "warehouseId" = ${warehouseId}
          FOR UPDATE
        `) as Array<{ quantity: number; reserved: number }>;
        const available = locked[0] ? locked[0].quantity - locked[0].reserved : 0;
        if (available < item.quantity) throw new Error("INSUFFICIENT_STOCK");
      }

      // Товары, остатком которых владеет Bazon, не списываем, а бронируем:
      // продажу менеджер оформляет в Bazon руками
      // (lib/fulfillment/external-stock.ts).
      const external = await externallyManagedPartIds(tx, orderItems.map((i) => i.partId));

      for (const item of orderItems) {
        if (external.has(item.partId)) {
          await holdForOrder(tx, {
            orderId: created.id,
            partId: item.partId,
            qty: item.quantity,
            warehouseId,
            actorId: actorId(session),
          });
          continue;
        }
        // consumeStock = CONSUMPTION + bin deduction (unplaced-first → oldest
        // bins) so a point-of-sale sale keeps Σbins consistent with on-hand.
        await consumeStock(tx, {
          item: { itemId: item.partId, warehouseId },
          qty: item.quantity,
          source: { type: "PartShipment", id: `${created.id}:${item.partId}` },
          actorId: actorId(session),
          tenantKey: TENANT_KEY,
        });
        // Б/у экземпляр физически один: после списания он продан, а не «под
        // заказ». Снимаем с витрины в ТОЙ ЖЕ транзакции — иначе между
        // списанием и снятием второй покупатель видит уже проданную деталь.
        await syncSoldOutUsedPart(tx as unknown as SoldOutClient, item.partId);
      }

      const customer = (await tx.user.findUnique({
        where: { id: guestResult.userId },
        select: { name: true },
      })) as { name: string } | null;
      await publishPartsOrderCreated(
        tx as unknown as StaffNotificationPublishTx,
        {
          sourceId: created.id,
          customerUserId: guestResult.userId,
          customerName: customer?.name ?? "клиент",
          dealId: deal.id,
          dealNumber: deal.number,
          occurredAt: created.createdAt,
        },
      );

      return created;
    });

    const orderId = (order as Record<string, unknown>).id as string;

    if (contactEmail) {
      const appUrl = SITE_URL;
      // cabinetUrl is meaningful only for logged-in customers — guests have no
      // working deep-link to /cabinet without going through PostCheckoutAuthPanel
      // at submit time (see TD-003). Points at the orders list — there is no
      // /cabinet/orders/[id] detail page in this iteration.
      const cabinetUrl = session?.id ? `${appUrl}/cabinet/orders` : undefined;
      const emailItems = orderItems.map((row) => {
        const part = partMap.get(row.partId) as Record<string, unknown> | undefined;
        return {
          name: (part?.name as string) ?? "Запчасть",
          qty: row.quantity,
          unitPrice: row.unitPrice,
          total: row.unitPrice * row.quantity,
        };
      });
      const {
        sendPartOrderConfirmationEmail,
        generateOutboundMessageId,
        recordOutboundEmail,
        markOutboundEmailFailed,
        markOutboundEmailSent,
        isPlausibleEmail,
      } = await import("@/lib/email");
      const subject = "Geleoteka — заказ запчастей принят";
      const itemSummary = emailItems
        .slice(0, 10)
        .map((it) => `${it.name} × ${it.qty}`)
        .join("; ");
      const bodyText = `Здравствуйте, ${contactName}. Ваш заказ №${orderId.slice(-6).toUpperCase()} принят. Позиции: ${itemSummary}. Сумма: ${(total / 100).toLocaleString("ru-RU")} ₽.`;
      const messageId = generateOutboundMessageId();
      if (isPlausibleEmail(contactEmail)) {
        await recordOutboundEmail({
          customerUserId: guestResult.userId,
          dealId: deal.id,
          subject,
          body: bodyText,
          messageId,
        });
      }
      void sendPartOrderConfirmationEmail(
        contactEmail,
        {
          customerName: contactName,
          orderId,
          items: emailItems,
          total,
          contactPhone: normalizedPhone,
          cabinetUrl,
        },
        { messageId },
      )
        .then((result) => {
          if (!result.success) return markOutboundEmailFailed(messageId, result.error);
          return markOutboundEmailSent(messageId);
        })
        .catch((err) =>
          markOutboundEmailFailed(messageId, err instanceof Error ? err.message : String(err)),
        );
    }

    return {
      success: true,
      orderId,
      userId: guestResult.userId,
      isReturningCustomer: guestResult.isReturning && guestResult.hasRealPassword,
      claimToken,
    };
  } catch (err) {
    if (err instanceof Error && err.message === "INSUFFICIENT_STOCK") {
      return { success: false, error: "Недостаточно товара на складе — обновите корзину." };
    }
    console.error("Part order error:", err);
    return { success: false, error: "Произошла ошибка. Попробуйте позже." };
  }
}

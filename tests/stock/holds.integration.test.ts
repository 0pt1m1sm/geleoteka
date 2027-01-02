import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { PrismaClient } from "@/app/generated/prisma/client";
import { liveDatabaseUrl } from "../helpers/live-db";

vi.mock("server-only", () => ({}));

/**
 * Остаток и брони своих (не из Bazon) товаров, приёмка заказа поставщику и
 * перенос данных со складских таблиц — на ЖИВОЙ базе. Товары Bazon проверяет
 * tests/integrations/bazon-sync.integration.test.ts.
 */
const schema = `stock_holds_test_${process.pid}_${Date.now()}`;
const MIGRATION = join(__dirname, "..", "..", "prisma", "migrations", "20270101120000_stock_without_wms", "migration.sql");

/* eslint-disable @typescript-eslint/no-explicit-any */
let admin: PrismaClient;
let client: PrismaClient;
let db: any;
let holds: typeof import("@/lib/stock/holds");
let receive: typeof import("@/lib/suppliers/receive");
let seq = 0;

async function makePart(onHand: number, condition: "NEW" | "USED" = "NEW"): Promise<string> {
  seq += 1;
  const code = `HOLD-${seq}`;
  return (await db.part.create({ data: { slug: code.toLowerCase(), article: code, sku: code, name: code, price: 100, onHand, condition } })).id;
}

async function stockOf(partId: string) {
  const p = await db.part.findUnique({ where: { id: partId }, select: { onHand: true, isActive: true } });
  return { ...p, available: await db.$transaction((tx: any) => holds.lockAvailable(tx, partId)) };
}

async function makeUser(extra: Record<string, unknown> = {}): Promise<string> {
  seq += 1;
  return (await db.user.create({ data: { email: `h-${seq}@test.local`, phone: `+7911000${1000 + seq}`, name: `Имя ${seq}`, ...extra } })).id;
}

async function makeEstimate(partId: string, qty: number) {
  const userId = await makeUser();
  const deal = await db.deal.create({ data: { customerUserId: userId, channel: "SERVICE" } });
  const est = await db.estimate.create({
    data: { dealId: deal.id, stage: "APPROVED", approvedAt: new Date(), estimateLines: { create: [{ type: "PART", description: "д", qty, partId, sortOrder: 0 }] } },
    include: { estimateLines: true },
  });
  return { dealId: deal.id as string, estimateId: est.id as string, lineId: est.estimateLines[0].id as string };
}

const tx = <T>(fn: (t: any) => Promise<T>): Promise<T> => db.$transaction(fn);

describe.sequential("остаток и брони на живой базе", () => {
  beforeAll(async () => {
    const local = liveDatabaseUrl();
    admin = new PrismaClient({ datasourceUrl: local });
    await admin.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
    const url = new URL(local);
    url.searchParams.set("schema", schema);
    execFileSync("npx", ["prisma", "migrate", "deploy"], { env: { ...process.env, DATABASE_URL: url.toString() }, stdio: "pipe" });
    client = new PrismaClient({ datasourceUrl: url.toString() });
    const { withTenant } = await import("@/lib/tenant/with-tenant");
    db = withTenant(client, ((await client.tenant.findFirst()) as { id: string }).id);
    holds = await import("@/lib/stock/holds");
    receive = await import("@/lib/suppliers/receive");
  }, 180_000);

  afterAll(async () => {
    await client?.$disconnect();
    if (admin) {
      await admin.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.$disconnect();
    }
  });

  it("заказ: бронь не меняет остаток, отправка уменьшает один раз, отмена возвращает", async () => {
    const part = await makePart(3);
    await tx((t) => holds.holdForOrder(t, { orderId: "o1", partId: part, qty: 2 }));
    expect(await stockOf(part)).toMatchObject({ onHand: 3, available: 1 });
    for (let i = 0; i < 2; i++) await tx((t) => holds.dispatchOrder(t, { orderId: "o1", dealId: "нет" }));
    expect(await stockOf(part)).toMatchObject({ onHand: 1, available: 1 });

    await tx((t) => holds.holdForOrder(t, { orderId: "o2", partId: part, qty: 1 }));
    expect(await tx((t) => holds.releaseOrder(t, { orderId: "o2", dealId: "нет" }))).toBe(1);
    expect(await stockOf(part)).toMatchObject({ onHand: 1, available: 1 });
  });

  it("последнюю штуку из двух одновременных заказов получает один", async () => {
    const part = await makePart(1, "USED");
    const buy = (orderId: string) =>
      tx(async (t) => {
        if ((await holds.lockAvailable(t, part)) < 1) throw new Error("INSUFFICIENT_STOCK");
        await new Promise((r) => setTimeout(r, 100));
        await holds.holdForOrder(t, { orderId, partId: part, qty: 1 });
      });
    const results = await Promise.allSettled([buy("r1"), buy("r2"), buy("r3")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await stockOf(part)).available).toBe(0);
  });

  it("строка сметы: изменение количества правит ту же бронь, удаление снимает", async () => {
    const part = await makePart(5);
    const e = await makeEstimate(part, 2);
    await tx((t) => holds.holdEstimateParts(t, e.estimateId));
    await tx((t) => holds.holdForLine(t, { lineId: e.lineId, partId: part, qty: 4 }));
    expect((await stockOf(part)).available).toBe(1);
    await tx((t) => holds.releaseLineHold(t, e.lineId));
    expect((await stockOf(part)).available).toBe(5);
    expect(await db.partHold.count({ where: { partId: part } })).toBe(1);
  });

  it("закрытый наряд: деталь уходит один раз; удаление сметы не съедает чужую бронь", async () => {
    const part = await makePart(5);
    const mine = await makeEstimate(part, 2);
    const other = await makeEstimate(part, 1);
    await tx((t) => holds.holdEstimateParts(t, mine.estimateId));
    await tx((t) => holds.holdEstimateParts(t, other.estimateId));
    const closeRo = () => tx((t) => holds.issueApprovedEstimateParts(t, { dealId: mine.dealId, documentType: "RepairOrder", documentId: "ro1" }));
    expect(await closeRo()).toEqual([]); // в Bazon списывать нечего
    await closeRo();
    expect(await stockOf(part)).toMatchObject({ onHand: 3, available: 2 });
    await tx((t) => holds.releaseEstimateParts(t, mine.estimateId));
    expect(await stockOf(part)).toMatchObject({ onHand: 3, available: 2 });
  });

  it("б/у экземпляр уходит с витрины; нехватка не мешает закрыть наряд", async () => {
    const part = await makePart(1, "USED");
    const e = await makeEstimate(part, 2);
    await tx((t) => holds.issueApprovedEstimateParts(t, { dealId: e.dealId, documentType: "RepairOrder", documentId: "ro2" }));
    expect(await stockOf(part)).toMatchObject({ onHand: 0, isActive: false });
  });

  async function makeOrder(dealId: string, partId: string, quantity = 1): Promise<string> {
    const o = await db.partShipment.create({
      data: { dealId, total: 0, contactName: "к", contactPhone: "+70000000000", contactEmail: "a@test.local", items: { create: [{ partId, quantity, unitPrice: 1 }] } },
    });
    await tx((t) => holds.holdForOrder(t, { orderId: o.id, partId, qty: quantity }));
    return o.id;
  }

  it("удаление сделки снимает и бронь сметы, и бронь неотправленного заказа", async () => {
    const part = await makePart(5);
    const e = await makeEstimate(part, 2);
    await tx((t) => holds.holdEstimateParts(t, e.estimateId));
    await makeOrder(e.dealId, part);
    expect((await stockOf(part)).available).toBe(2);
    await tx(async (t) => {
      await holds.releaseDeals(t, [e.dealId]);
      await t.deal.delete({ where: { id: e.dealId } });
    });
    expect(await stockOf(part)).toMatchObject({ onHand: 5, available: 5 });
  });

  it("розничная смета согласована: позиция заказа уходит один раз", async () => {
    const part = await makePart(5);
    const e = await makeEstimate(part, 1);
    const orderId = await makeOrder(e.dealId, part);
    await tx((t) => holds.dispatchOrder(t, { orderId, dealId: e.dealId }));
    expect((await stockOf(part)).onHand).toBe(4);
    await tx((t) => holds.issueApprovedEstimateParts(t, { dealId: e.dealId, documentType: "RepairOrder", documentId: "ro3" }));
    expect((await stockOf(part)).onHand).toBe(4);
  });

  // ── Приёмка ────────────────────────────────────────────────────────────────

  async function makeSupplierOrder(partId: string, quantity: number, status = "ORDERED") {
    const userId = await makeUser({ isSupplier: true });
    const o = await db.supplierOrder.create({
      data: { userId, orderDate: new Date(), status, items: { create: [{ type: "PART", partId, description: "д", quantity, unitCost: 1, totalCost: quantity }] } },
      include: { items: true },
    });
    const input = { orderId: o.id as string, lineId: o.items[0].id as string };
    return { ...input, state: () => db.supplierOrder.findUnique({ where: { id: o.id }, select: { status: true, receivedAt: true } }) };
  }

  it("приёмка своего товара: остаток растёт, статус двигается, повтор не проходит, отмена возвращает", async () => {
    const part = await makePart(0);
    const o = await makeSupplierOrder(part, 3);
    const take = (qty: number, expectedReceived: number) => tx((t) => receive.receiveOrderLine(t, { ...o, qty, expectedReceived }));
    expect(await take(1, 0)).toMatchObject({ error: null, received: 1, stockInBazon: false });
    expect(await take(1, 0)).toMatchObject({ stale: true });
    expect(await o.state()).toMatchObject({ status: "PARTIALLY_RECEIVED" });
    await take(2, 1);
    expect(await o.state()).toMatchObject({ status: "RECEIVED", receivedAt: expect.any(Date) });
    expect((await stockOf(part)).onHand).toBe(3);

    await tx((t) => holds.holdForOrder(t, { orderId: "busy", partId: part, qty: 2 }));
    const undo = (qty: number, expectedReceived: number) => tx((t) => receive.undoReceiveOrderLine(t, { ...o, qty, expectedReceived }));
    expect((await undo(2, 3)).error).toContain("забронирована");
    expect(await undo(1, 3)).toMatchObject({ error: null, received: 2 });
    expect((await stockOf(part)).onHand).toBe(2);
    expect(await o.state()).toEqual({ status: "PARTIALLY_RECEIVED", receivedAt: null });
  });

  it("черновик и отменённый заказ не принимаются", async () => {
    const part = await makePart(0);
    for (const status of ["DRAFT", "CANCELLED", "COMPLETED", "RECEIVED"]) {
      const o = await makeSupplierOrder(part, 1, status);
      expect((await tx((t) => receive.receiveOrderLine(t, { ...o, qty: 1, expectedReceived: 0 }))).error).toBeTruthy();
    }
    expect((await stockOf(part)).onHand).toBe(0);
  });

  it("товар Bazon: приезд отмечается, остаток на сайте не трогаем", async () => {
    const part = await makePart(0);
    const conn = await db.integrationConnection.create({ data: { provider: "BAZON", mode: "READ_APPLY" } });
    await db.externalLink.create({ data: { connectionId: conn.id, entityType: "PART", localId: part, externalId: "1" } });
    const o = await makeSupplierOrder(part, 1);
    expect(await tx((t) => receive.receiveOrderLine(t, { ...o, qty: 1, expectedReceived: 0 }))).toMatchObject({ error: null, stockInBazon: true });
    expect(await o.state()).toMatchObject({ status: "RECEIVED" });
    expect((await stockOf(part)).onHand).toBe(0);
    await db.integrationConnection.delete({ where: { id: conn.id } });
  });

  // ── Перенос со складских таблиц ────────────────────────────────────────────

  it("перенос: остаток, живые брони, ожидания и израсходованные строки; повтор ничего не меняет", async () => {
    const warehouse = await db.warehouse.findFirst({ where: { isDefault: true } });
    const move = async (itemId: string, reason: string, sourceType: string, sourceId: string, quantityDelta: number, reservedDelta: number) =>
      db.stockMovement.create({ data: { itemId, warehouseId: warehouse.id, reason, sourceType, sourceId, quantityDelta, reservedDelta } });
    const legacy = async (quantity: number) => {
      const part = await makePart(0);
      const item = await db.stockItem.create({ data: { partId: part, warehouseId: warehouse.id, quantity } });
      return { part, item: item.id as string };
    };

    // Живая бронь заказа, снятая и оставшаяся от удалённого заказа.
    const a = await legacy(5);
    const ordA = await makeOrder((await makeEstimate(a.part, 1)).dealId, a.part);
    await db.partHold.deleteMany({ where: { partId: a.part } });
    await move(a.item, "RESERVATION", "PartShipmentHold", `${ordA}:${a.part}`, 0, 2);
    await move(a.item, "RESERVATION", "PartShipmentHold", `ordGone:${a.part}`, 0, 1);
    await move(a.item, "RESERVATION", "PartShipmentHold", `ordOld:${a.part}`, 0, 1);
    await move(a.item, "RELEASE", "PartShipmentHold", `ordOld:${a.part}`, 0, -1);
    // Строка сметы: бронь правили 1 → 3.
    const b = await legacy(4);
    const be = await makeEstimate(b.part, 3);
    await move(b.item, "RESERVATION", "EstimateLine", `${be.lineId}:reserve`, 0, 1);
    await move(b.item, "RELEASE", "EstimateLine", `${be.lineId}:release:7`, 0, -1);
    await move(b.item, "RESERVATION", "EstimateLine", `${be.lineId}:reserve:7`, 0, 3);
    // Отдано по наряду, в Bazon не списано.
    const c = await legacy(1);
    const ce = await makeEstimate(c.part, 1);
    await move(c.item, "RESERVATION", "EstimateLine", `${ce.lineId}:reserve`, 0, 1);
    await move(c.item, "RESERVATION", "ExternalWriteOff", `RepairOrder:roC:${ce.lineId}:out`, 0, 1);
    await move(c.item, "RELEASE", "EstimateLine", `${ce.lineId}:release:issued`, 0, -1);
    // Отправленный заказ с сайта, в Bazon не списан.
    const d = await legacy(1);
    await move(d.item, "RESERVATION", "ExternalWriteOff", `PartShipment:ordD:${d.part}:out`, 0, 1);
    // Израсходовано по наряду у нас; бронь при этом погасило списание.
    const e = await legacy(0);
    const ee = await makeEstimate(e.part, 1);
    await move(e.item, "RESERVATION", "EstimateLine", `${ee.lineId}:reserve`, 0, 1);
    await move(e.item, "CONSUMPTION", "RepairOrder", `roE:${ee.lineId}`, -1, -1);

    const sql = readFileSync(MIGRATION, "utf8").split("-- ── ПЕРЕНОС ДАННЫХ")[1].replace(/^.*$/m, "");
    const transfer = async () => {
      await client.$transaction(async (t) => {
        for (const statement of sql.replace(/^\s*--.*$/gm, "").split(/;\s*$/m)) if (statement.trim()) await t.$executeRawUnsafe(statement);
      });
      const parts = [a, b, c, d, e].map((x) => x.part);
      const rows = await db.partHold.findMany({
        where: { partId: { in: parts } },
        select: { partId: true, qty: true, status: true, sourceType: true, sourceId: true, documentType: true, documentId: true },
      });
      return { rows: rows.sort((x: any, y: any) => parts.indexOf(x.partId) - parts.indexOf(y.partId)), onHand: await Promise.all(parts.map(async (p) => (await stockOf(p)).onHand)) };
    };
    const first = await transfer();
    expect(first.onHand).toEqual([5, 4, 1, 1, 0]);
    const none = { documentType: null, documentId: null };
    expect(first.rows).toEqual([
      { partId: a.part, qty: 2, status: "HELD", sourceType: "ORDER", sourceId: ordA, ...none },
      { partId: b.part, qty: 3, status: "HELD", sourceType: "ESTIMATE_LINE", sourceId: be.lineId, ...none },
      { partId: c.part, qty: 1, status: "AWAITING_WRITE_OFF", sourceType: "ESTIMATE_LINE", sourceId: ce.lineId, documentType: "RepairOrder", documentId: "roC" },
      { partId: d.part, qty: 1, status: "AWAITING_WRITE_OFF", sourceType: "ORDER", sourceId: "ordD", documentType: "PartShipment", documentId: "ordD" },
      { partId: e.part, qty: 1, status: "CLOSED", sourceType: "ESTIMATE_LINE", sourceId: ee.lineId, documentType: "RepairOrder", documentId: "roE" },
    ]);
    expect(await transfer()).toEqual(first);
    // Старый наряд, закрытый повторно, второй раз деталь не отдаёт.
    await tx((t) => holds.issueApprovedEstimateParts(t, { dealId: ee.dealId, documentType: "RepairOrder", documentId: "roE" }));
    expect((await stockOf(e.part)).onHand).toBe(0);
  });

  it("чужой арендатор броней не видит", async () => {
    const { withTenant } = await import("@/lib/tenant/with-tenant");
    expect(await db.partHold.count()).toBeGreaterThan(0);
    expect(await (withTenant(client, "другой") as any).partHold.count()).toBe(0);
  });
});

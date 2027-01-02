"use server";

import { tenantDb } from "@/lib/tenant/scoped-db";
import { requireRole } from "@/lib/auth";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { REPAIR_ORDER_STATUS_LABELS } from "@/lib/utils";
import { issueApprovedEstimateParts, lockDeals, lockStockOwner, releaseRepair, restoreRepair, type IssuedExternally } from "@/lib/stock/holds";
import { queueEstimateSale } from "@/lib/integrations/bazon/sale-queue";
import { parseDatetimeLocalInput } from "@/lib/timezone";
import { applyReschedule, type ReschedulePort } from "@/lib/scheduling/reschedule";
import { deleteOrphanImages } from "@/lib/uploads";

export async function updateRepairOrderStatus(
  repairOrderId: string,
  newStatus: string
): Promise<{ bazonHints: string[] }> {
  // Через шов изоляции: арендатор проставляется в данные и в условие.
  const db = await tenantDb();
  const session = await requireRole(["ADMIN", "MANAGER"]);

  const updateData: Record<string, unknown> = { status: newStatus };
  if (newStatus === "COMPLETED") {
    updateData.completedAt = new Date();
  }

  // Детали уходят при закрытии наряда; повторное закрытие ничего не отдаёт.
  const prior = (await db.repairOrder.findUnique({
    where: { id: repairOrderId },
    select: { status: true, dealId: true },
  })) as { status: string; dealId: string } | null;
  const enteringCompleted =
    newStatus === "COMPLETED" && prior !== null && prior.status !== "COMPLETED";

  // Детали с остатком в Bazon: у нас не списаны, списать должен человек там.
  let issued: IssuedExternally[] = [];
  await db.$transaction(async (tx) => {
    // Раньше самого наряда: в таком же порядке их берёт удаление сделки.
    await lockStockOwner(tx);
    if (prior) await lockDeals(tx, [prior.dealId]);
    await tx.repairOrder.update({ where: { id: repairOrderId }, data: updateData });
    if (enteringCompleted && prior) {
      issued = await issueApprovedEstimateParts(tx, {
        dealId: prior.dealId,
        documentType: "RepairOrder",
        documentId: repairOrderId,
        actorId: session.id,
      });
    } else if (prior && newStatus === "CANCELLED") {
      await releaseRepair(tx, { dealId: prior.dealId, repairOrderId });
    } else if (prior?.status === "CANCELLED") {
      const estimateId = await restoreRepair(tx, { dealId: prior.dealId, repairOrderId, actorId: session.id });
      if (estimateId) await queueEstimateSale(tx, estimateId);
    }
  });

  // Cancelled ROs release their slot so the time becomes bookable again.
  // Hard-delete keeps the slot row consistent with there being no active RO.
  if (newStatus === "CANCELLED") {
    await db.slot.deleteMany({ where: { repairOrderId } });
  }

  const repairOrder = await db.repairOrder.findUnique({
    where: { id: repairOrderId },
    include: { user: { select: { id: true, phone: true } } },
  });

  // `user` is null when the customer was erased and the order kept, detached.
  // Staff still move such an order through its statuses to close out paperwork;
  // there is simply nobody left to notify, and `Notification.userId` is not
  // nullable, so both the notification and the SMS are skipped rather than
  // throwing or texting an empty number.
  const user = repairOrder
    ? (((repairOrder as Record<string, unknown>).user as { id: string; phone: string } | null) ?? null)
    : null;

  if (user) {
    const label = REPAIR_ORDER_STATUS_LABELS[newStatus] ?? newStatus;

    await db.notification.create({
      data: {
        userId: user.id,
        type: "STATUS_CHANGE",
        message: `Статус вашего заказ-наряда изменён: ${label}`,
        metadata: { repairOrderId },
      },
    });

    // Best effort: the status transition already committed above, so an SMS
    // gateway failure here must not surface as an unhandled error on an
    // already-successful status change.
    try {
      const { sendStatusChange } = await import("@/lib/sms");
      await sendStatusChange(user.phone, label);
    } catch (err) {
      console.error("[status-change sms]", err);
    }
  }

  return { bazonHints: issued.length ? await bazonHints(db, issued) : [] };
}

/** Что менеджеру осталось сделать в Bazon после закрытия наряда. */
async function bazonHints(db: Awaited<ReturnType<typeof tenantDb>>, issued: IssuedExternally[]): Promise<string[]> {
  const [parts, sales] = (await Promise.all([
    db.part.findMany({ where: { id: { in: issued.map((i) => i.partId) } }, select: { id: true, name: true } }),
    db.externalSale.findMany({
      where: { id: { in: issued.flatMap((i) => i.saleId ?? []) } },
      select: { externalId: true, externalNumber: true },
    }),
  ])) as [Array<{ id: string; name: string }>, Array<{ externalId: string | null; externalNumber: string | null }>];
  const nameOf = new Map(parts.map((p) => [p.id, p.name]));
  const names = (rows: IssuedExternally[]): string => rows.map((i) => nameOf.get(i.partId) ?? "деталь").join(", ");
  const numbers = sales.filter((s) => s.externalId).map((s) => `№ ${s.externalNumber ?? s.externalId}`);
  const byHand = issued.filter((i) => !i.saleId && !i.missing);
  const missing = issued.filter((i) => i.missing);
  return [
    numbers.length ? `Выдайте в Bazon сделку ${numbers.join(", ")}: детали из неё уже установлены.` : "",
    numbers.length < sales.length ? "Сделка в Bazon по этому наряду ещё создаётся: сами детали не списывайте, выдайте её, когда появится." : "",
    byHand.length ? `Спишите в Bazon: ${names(byHand)}. До этого деталь на сайте не продаётся.` : "",
    missing.length ? `В Bazon не было: ${names(missing)}. Когда проведёте приход, сразу спишите, иначе сайт снова выставит деталь на продажу.` : "",
  ].filter(Boolean);
}

export async function deleteRepairOrder(repairOrderId: string): Promise<void> {
  // Через шов изоляции: арендатор проставляется в данные и в условие.
  const db = await tenantDb();
  await requireRole(["ADMIN"]);

  // RepairOrderPhoto rows cascade-delete at the DB level when the RepairOrder
  // goes, bypassing app code — so their UploadedImage bytes must be freed here,
  // same ref-counted cleanup as the Part/Vehicle photo-editing paths.
  const photos = (await db.repairOrderPhoto.findMany({
    where: { repairOrderId },
    select: { url: true },
  })) as { url: string }[];

  await db.$transaction(async (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => {
    const ro = (await tx.repairOrder.findUnique({ where: { id: repairOrderId }, select: { dealId: true } })) as { dealId: string } | null;
    if (ro) {
      await lockStockOwner(tx);
      await lockDeals(tx, [ro.dealId]);
      await releaseRepair(tx, { dealId: ro.dealId, repairOrderId });
    }
    await tx.repairOrder.delete({ where: { id: repairOrderId } });
    if (photos.length > 0) {
      await deleteOrphanImages(photos.map((p) => p.url), tx);
    }
  });
}

interface JobLineInput {
  description: string;
  laborHours: number;
  laborRate: number;
  partDescription?: string;
  partQty?: number;
  partUnitPrice?: number;
}

export async function addJobLines(
  _prevState: { error: string | null; success?: boolean } | null,
  formData: FormData
): Promise<{ error: string | null; success?: boolean }> {
  // Через шов изоляции: арендатор проставляется в данные и в условие.
  const db = await tenantDb();
  await requireRole(["ADMIN", "MANAGER"]);

  const repairOrderId = formData.get("repairOrderId") as string;
  if (!repairOrderId) return { error: "Выберите заказ-наряд" };

  const descriptions = formData.getAll("description") as string[];
  const laborHoursList = formData.getAll("laborHours") as string[];
  const laborRates = formData.getAll("laborRate") as string[];
  const partDescriptions = formData.getAll("partDescription") as string[];
  const partQtys = formData.getAll("partQty") as string[];
  const partUnitPrices = formData.getAll("partUnitPrice") as string[];

  if (descriptions.length === 0 || descriptions.every((d) => !d.trim())) {
    return { error: "Добавьте хотя бы одну работу" };
  }

  const jobs: JobLineInput[] = descriptions
    .map((desc, i) => ({
      description: desc.trim(),
      laborHours: parseFloat(laborHoursList[i]) || 0,
      laborRate: parseInt(laborRates[i]) || 0,
      partDescription: partDescriptions[i]?.trim() || undefined,
      partQty: parseInt(partQtys[i]) || undefined,
      partUnitPrice: parseInt(partUnitPrices[i]) || undefined,
    }))
    .filter((j) => j.description);

  if (jobs.length === 0) return { error: "Нет валидных работ" };

  const hasNegative = jobs.some(
    (j) =>
      j.laborHours < 0 ||
      j.laborRate < 0 ||
      (j.partQty !== undefined && j.partQty < 0) ||
      (j.partUnitPrice !== undefined && j.partUnitPrice < 0)
  );
  if (hasNegative) {
    return { error: "Часы, ставка, количество и цена не могут быть отрицательными" };
  }

  // Find current max sortOrder so new jobs append
  const existing = await db.jobLine.findMany({
    where: { repairOrderId },
    orderBy: { sortOrder: "desc" },
    take: 1,
    select: { sortOrder: true },
  });
  const startSort = existing.length > 0 ? (existing[0] as { sortOrder: number }).sortOrder + 1 : 0;

  for (const [idx, job] of jobs.entries()) {
    const laborTotal = Math.round(job.laborHours * job.laborRate);
    const partTotal = job.partDescription && job.partUnitPrice && job.partQty
      ? job.partUnitPrice * job.partQty
      : 0;
    const jobTotal = laborTotal + partTotal;

    await db.jobLine.create({
      data: {
        repairOrderId,
        sortOrder: startSort + idx,
        description: job.description,
        status: "PROPOSED",
        laborTotal,
        partsTotal: partTotal,
        total: jobTotal,
        laborLines: job.laborRate > 0 || job.laborHours > 0 ? {
          create: [{
            description: job.description,
            bookHours: job.laborHours,
            rate: job.laborRate,
            total: laborTotal,
          }],
        } : undefined,
        partLines: job.partDescription ? {
          create: [{
            description: job.partDescription,
            qty: job.partQty || 1,
            unitCost: 0,
            unitPrice: job.partUnitPrice || 0,
          }],
        } : undefined,
      },
    });
  }

  // Recompute RO totals from all job lines
  const allJobs = await db.jobLine.findMany({
    where: { repairOrderId },
    select: { laborTotal: true, partsTotal: true, total: true },
  });
  const subtotalLabor = allJobs.reduce((s: number, j: { laborTotal: number }) => s + j.laborTotal, 0);
  const subtotalParts = allJobs.reduce((s: number, j: { partsTotal: number }) => s + j.partsTotal, 0);
  const total = allJobs.reduce((s: number, j: { total: number }) => s + j.total, 0);

  await db.repairOrder.update({
    where: { id: repairOrderId },
    data: { subtotalLabor, subtotalParts, total },
  });

  // Notify client
  const repairOrder = await db.repairOrder.findUnique({
    where: { id: repairOrderId },
    select: { userId: true },
  });

  // Detached order → nobody to notify; see updateRepairOrderStatus above.
  const ro = repairOrder as { userId: string | null } | null;
  if (ro?.userId) {
    await db.notification.create({
      data: {
        userId: ro.userId,
        type: "ESTIMATE_READY",
        message: "Смета готова к согласованию. Откройте личный кабинет для просмотра.",
        metadata: { repairOrderId },
      },
    });
  }

  redirect(`/admin/repair-orders/${repairOrderId}`);
}

interface UpdateRepairOrderDetailsResult {
  error: string | null;
  success?: boolean;
}

export async function updateRepairOrderDetails(
  _prevState: UpdateRepairOrderDetailsResult | null,
  formData: FormData,
): Promise<UpdateRepairOrderDetailsResult> {
  // Через шов изоляции: арендатор проставляется в данные и в условие.
  const db = await tenantDb();
  await requireRole(["ADMIN", "MANAGER"]);

  const repairOrderId = formData.get("repairOrderId") as string;
  if (!repairOrderId) return { error: "Не передан заказ-наряд" };

  const concernRaw = formData.get("concern");
  const notesRaw = formData.get("notes");
  const mileageInRaw = formData.get("mileageIn");
  const mileageOutRaw = formData.get("mileageOut");
  const promisedAtRaw = formData.get("promisedAt");
  const masterUserIdRaw = formData.get("masterUserId");

  const data: Record<string, unknown> = {};
  if (typeof concernRaw === "string") {
    data.concern = concernRaw.trim() || null;
  }
  if (typeof notesRaw === "string") {
    data.notes = notesRaw.trim() || null;
  }
  if (typeof mileageInRaw === "string") {
    data.mileageIn = mileageInRaw.trim() === "" ? null : Number.parseInt(mileageInRaw, 10);
    if (data.mileageIn !== null && Number.isNaN(data.mileageIn)) {
      return { error: "Пробег при приёмке должен быть числом" };
    }
  }
  if (typeof mileageOutRaw === "string") {
    data.mileageOut = mileageOutRaw.trim() === "" ? null : Number.parseInt(mileageOutRaw, 10);
    if (data.mileageOut !== null && Number.isNaN(data.mileageOut)) {
      return { error: "Пробег при выдаче должен быть числом" };
    }
  }
  if (typeof promisedAtRaw === "string") {
    if (promisedAtRaw.trim() === "") {
      data.promisedAt = null;
    } else {
      // datetime-local has no TZ; interpret it as BUSINESS_TZ wall-clock (the
      // shop's local time) → UTC, matching how the value is rendered back.
      const d = parseDatetimeLocalInput(promisedAtRaw);
      if (!d) return { error: "Некорректная дата готовности" };
      data.promisedAt = d;
    }
  }
  if (typeof masterUserIdRaw === "string") {
    data.masterUserId = masterUserIdRaw.trim() === "" ? null : masterUserIdRaw;
  }

  // Время записи живёт здесь же, но меняется не как остальные поля: оно двигает
  // ещё и слот в календаре и может упереться в чужую бронь. Поэтому идёт первым
  // и через ту же applyReschedule — иначе отказ по занятости оставил бы часть
  // формы сохранённой, а часть нет.
  const dateTimeRaw = formData.get("dateTime");
  if (typeof dateTimeRaw === "string" && dateTimeRaw.trim() !== "") {
    const next = parseDatetimeLocalInput(dateTimeRaw);
    if (!next) return { error: "Некорректные дата и время записи" };
    const outcome = await applyReschedule(
      repairOrderId,
      next,
      db as unknown as ReschedulePort,
    );
    if (!outcome.ok) {
      switch (outcome.reason) {
        case "not-found":
          return { error: "Заказ-наряд не найден" };
        case "cancelled":
          return { error: "Нельзя перенести отменённую запись" };
        case "conflict":
          return { error: "Это время уже занято другой записью. Выберите другое." };
      }
    }
    revalidatePath("/admin/calendar");
  }

  await db.repairOrder.update({ where: { id: repairOrderId }, data });
  revalidatePath(`/admin/repair-orders/${repairOrderId}`);
  return { error: null, success: true };
}

// Single job-line CRUD (addJobLine/updateJobLine/deleteJobLine) + its helpers
// were removed as dead code — superseded by the batch addJobLines flow used by
// EstimateBuilder. See git history if the singular-edit path is ever needed.

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { PrismaClient } from "@/app/generated/prisma/client";
import { liveDatabaseUrl } from "../helpers/live-db";
import type { BazonTransport } from "@/lib/integrations/bazon/client";

vi.mock("server-only", () => ({}));

/**
 * Синхронизация Bazon → сайт на ЖИВОЙ базе с поддельным Bazon.
 *
 * Проверяется то, ради чего всё делалось: тестовый режим ничего не пишет;
 * рабочий заводит и обновляет карточки, остаток меняется только через журнал
 * склада; правка названия у нас не перетирается; брони заказов сайта
 * переживают проходы; пропавший товар снимается, массовое исчезновение — нет;
 * повторный проход без изменений ничего не трогает.
 *
 * Своя схема в локальной базе, настоящие миграции, после прогона — снос.
 */
const schema = `bazon_sync_test_${process.pid}_${Date.now()}`;

function urlForSchema(base: string, name: string): string {
  const url = new URL(base);
  url.searchParams.set("schema", name);
  return url.toString();
}

interface FakeProduct {
  id: number;
  name: string;
  used: string;
  price: number;
  mfrnumber: string | null;
  stock: Array<{ storage_id: number; amount: number; reserved: number }>;
  type?: string;
  condition?: string | null;
  weight?: string | null;
}

class FakeBazon {
  products = new Map<number, FakeProduct>();
  logins = 0;
  loginStatus = 200;
  requests: string[] = [];
  /** Вмешаться, пока проход читает каталог. */
  onProducts: (() => Promise<void>) | null = null;

  json(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }

  transport(): BazonTransport {
    return {
      apiBaseUrl: "https://test.baz-on.ru/external-api/v2",
      authBaseUrl: "https://a.baz-on.ru",
      timeoutMs: 5000,
      fetch: (async (input: string) => {
        const url = new URL(input);
        this.requests.push(url.pathname);
        if (url.pathname === "/login/user") {
          this.logins += 1;
          return this.loginStatus === 200
            ? this.json(200, { success: true, AT: `at${this.logins}`, RT: `rt${this.logins}`, access_token_ttl: 900 })
            : this.json(this.loginStatus, { success: false, error: "invalid_credentials" });
        }
        const path = url.pathname.replace("/external-api/v2", "");
        if (path === "/getStorages") {
          return this.json(200, {
            storages: [
              { id: 1, name: "Основной", is_hidden: false, is_income_point: true, is_issue_point: true },
              { id: 2, name: "Резерв", is_hidden: false, is_income_point: false, is_issue_point: false },
            ],
          });
        }
        if (path === "/getCategoryChars") {
          return this.json(200, {
            chars: [
              { field_name: "used", name: "Состояние товара", value_kind: "values", values: [{ value: "1", name: "Новый" }, { value: "2", name: "Б/у" }] },
              { field_name: "condition", name: "Состояние", value_kind: "values", values: [{ value: "80", name: "Хорошее" }] },
              { field_name: "weight", name: "Вес, кг", value_kind: "number", values: [] },
              { field_name: "comment", name: "Комментарий", value_kind: "text", values: [] },
            ],
          });
        }
        if (path === "/getProducts") {
          await this.onProducts?.();
          const minId = Number(url.searchParams.get("min_id") ?? 1);
          const limit = Number(url.searchParams.get("limit") ?? 500);
          const rows = [...this.products.values()].filter((p) => p.id >= minId).sort((a, b) => a.id - b.id);
          return this.json(200, {
            offset: 0,
            limit,
            found: rows.length,
            products: rows.slice(0, limit).map((p) => ({
              id: p.id,
              name: p.name,
              type: p.type ?? "part",
              used: p.used,
              price: p.price,
              by_storages: p.stock.map((s) => ({ ...s, moving_amount: 0, moving_reserved: 0 })),
              pictures_urls: [`https://img.baz-on.ru/${p.id}.jpg`],
              chars: {
                comment: "внутреннее",
                comment_for_advert: `Описание ${p.id}`,
                condition: p.condition ?? null,
                weight: p.weight ?? null,
                chars_part: { mfrnumber: p.mfrnumber },
              },
            })),
          });
        }
        return this.json(404, { error: { code: "NOT_FOUND", message: "?" } });
      }) as unknown as typeof fetch,
    };
  }
}

let admin: PrismaClient;
let client: PrismaClient;
let db: any; // eslint-disable-line @typescript-eslint/no-explicit-any
let tenantId: string;
let connectionId: string;
const key = randomBytes(32);
const fake = new FakeBazon();

let sync: typeof import("@/lib/integrations/bazon/sync");
let holds: typeof import("@/lib/fulfillment/external-stock");
let consume: typeof import("@/lib/fulfillment/consume-parts");
let reservations: typeof import("@/lib/fulfillment/reservations");

function put(p: Partial<FakeProduct> & { id: number }): void {
  fake.products.set(p.id, {
    name: `Деталь ${p.id}`,
    used: "1",
    price: 1000 + p.id,
    mfrnumber: `A00000000${p.id}`,
    stock: [{ storage_id: 1, amount: 2, reserved: 0 }],
    ...fake.products.get(p.id),
    ...p,
  });
}

async function run() {
  return sync.runBazonSync({ db, transport: fake.transport(), vaultKey: key, leaseOwner: "test" }, connectionId);
}

async function partOf(externalId: number) {
  const link = await db.externalLink.findFirst({ where: { connectionId, entityType: "PART", externalId: String(externalId) } });
  if (!link) return null;
  const part = await db.part.findUnique({ where: { id: link.localId }, include: { stockItems: true } });
  return { link, part, stock: part?.stockItems[0] as { quantity: number; reserved: number } | undefined };
}

async function setMode(mode: string) {
  await db.integrationConnection.update({ where: { id: connectionId }, data: { mode } });
}

describe.sequential("синхронизация Bazon на живой базе", () => {
  beforeAll(async () => {
    const local = liveDatabaseUrl();
    admin = new PrismaClient({ datasourceUrl: local });
    await admin.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
    const isolated = urlForSchema(local, schema);
    execFileSync("npx", ["prisma", "migrate", "deploy"], { env: { ...process.env, DATABASE_URL: isolated }, stdio: "pipe" });
    client = new PrismaClient({ datasourceUrl: isolated });
    const { withTenant } = await import("@/lib/tenant/with-tenant");
    tenantId = ((await client.tenant.findFirst()) as { id: string }).id;
    db = withTenant(client, tenantId);
    sync = await import("@/lib/integrations/bazon/sync");
    holds = await import("@/lib/fulfillment/external-stock");
    consume = await import("@/lib/fulfillment/consume-parts");
    reservations = await import("@/lib/fulfillment/reservations");
    const { sealCredentials } = await import("@/lib/integrations/bazon/session");

    const conn = await db.integrationConnection.create({
      data: { provider: "BAZON", mode: "SHADOW", settings: { storageIds: [1], apiBaseUrl: "https://test.baz-on.ru/external-api/v2" } },
    });
    connectionId = conn.id;
    await db.integrationConnection.update({
      where: { id: connectionId },
      data: { credentialsEnc: sealCredentials(key, conn, { login: "c1_site", password: "secret" }) },
    });

    for (let id = 1; id <= 6; id++) put({ id });
    put({ id: 2, used: "2", name: "Фара б/у", mfrnumber: "A4638201261", stock: [{ storage_id: 1, amount: 1, reserved: 0 }, { storage_id: 2, amount: 5, reserved: 0 }] });
    put({ id: 7, type: "tire" });

    // Существующая НОВАЯ карточка с тем же артикулом, что у товара 3 в Bazon:
    // должна быть принята (адрес и SEO сохраняются), а не задублирована.
    await db.part.create({
      data: { slug: "staraya-kartochka", article: "A000000003", sku: "A000000003", name: "Старое имя", price: 1, condition: "NEW" },
    });
  }, 180_000);

  afterAll(async () => {
    await client?.$disconnect();
    if (admin) {
      await admin.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.$disconnect();
    }
  });

  it("тестовый режим считает, но ничего не пишет в каталог", async () => {
    // Миграции заводят демо-каталог — считаем от того, что было до прохода.
    const partsBefore = await db.part.count();
    const movementsBefore = await db.stockMovement.count();
    const r = await run();
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.stats.parts).toBe(6);
    expect(r.stats.skippedNotPart).toBe(1);
    expect(r.stats.created).toBe(5);
    expect(r.stats.adopted).toBe(1);
    expect(await db.externalLink.count()).toBe(0);
    // Совместимость по донору в тестовом режиме тоже не пересчитывается.
    expect(r.stats.fitment).toBeUndefined();
    expect(await db.part.count()).toBe(partsBefore);
    expect(await db.stockMovement.count()).toBe(movementsBefore);
    const conn = await db.integrationConnection.findUnique({ where: { id: connectionId } });
    expect(conn.lastShadowSuccessAt).not.toBeNull();
    expect(conn.leaseOwner).toBeNull();
    expect(conn.accessTokenEnc).not.toContain("at1"); // токены — шифротекстом
    expect(fake.logins).toBe(1);
  });

  it("рабочий режим заводит карточки, остаток — только через журнал склада", async () => {
    await setMode("READ_APPLY");
    const r = await run();
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.stats.created).toBe(5);
    expect(r.stats.adopted).toBe(1);
    // После прохода пересчитана совместимость по донору (доноров у этих товаров нет).
    expect(r.stats.fitment).toMatchObject({ parts: 6, withDonor: 0, linked: 0 });

    const used = await partOf(2);
    expect(used?.part).toMatchObject({ condition: "USED", price: 1002, isActive: true, description: "Описание 2" });
    expect(used?.part.sku).toBe("A4638201261-U1");
    // Склад 2 не выбран — его пять штук на витрину не идут.
    expect(used?.stock?.quantity).toBe(1);
    // Внутренняя заметка Bazon не попала в тексты карточки (в характеристиках
    // она лежит как данные, показ решает конфигурация — см. тест ниже).
    const texts = [used?.part.name, used?.part.description, used?.part.conditionNote, used?.part.originNote];
    expect(JSON.stringify(texts)).not.toContain("внутреннее");

    const movements = await db.stockMovement.findMany({ where: { sourceType: sync.SYNC_SOURCE_TYPE } });
    expect(movements.length).toBe(6);
    expect(movements.every((m: { reason: string }) => m.reason === "ADJUSTMENT")).toBe(true);

    const adopted = await partOf(3);
    expect(adopted?.part).toMatchObject({ slug: "staraya-kartochka", price: 1003, name: "Деталь 3" });
    // Токен переиспользован: повторного входа не было.
    expect(fake.logins).toBe(1);
  });

  it("повторный проход без изменений ничего не трогает", async () => {
    const before = await db.stockMovement.count();
    const r = await run();
    expect(r.status === "ok" && r.stats.unchanged).toBe(6);
    expect(await db.stockMovement.count()).toBe(before);
  });

  it("характеристики: у товара все поля, ключи расшифрованы; показ — одна конфигурация, без пересинхронизации", async () => {
    put({ id: 2, condition: "80", weight: "2.5" });
    let r = await run();
    expect(r.status).toBe("ok");
    const used = await partOf(2);
    expect(used?.part.conditionNote).toBe("Хорошее");
    expect(used?.part.attributes).toEqual(
      expect.arrayContaining([
        { key: "condition", label: "Состояние", value: "Хорошее" },
        { key: "weight", label: "Вес, кг", value: "2.5" },
        // Внутреннее хранится как данные — показ решает конфигурация.
        { key: "comment", label: "Комментарий", value: "внутреннее" },
      ]),
    );
    const conn = await db.integrationConnection.findUnique({ where: { id: connectionId } });
    expect(conn.settings.fieldDefs.map((f: { key: string }) => f.key)).toContain("comment");
    expect(conn.settings.seenFields).toEqual(expect.arrayContaining(["comment", "condition", "weight", "mfrnumber"]));

    const { readPartAttributes } = await import("@/lib/parts/attributes");
    const { cardAttributes, cardConfigFrom } = await import("@/lib/parts/card-fields");
    const shownWith = (fields: unknown) => cardAttributes(readPartAttributes(used?.part.attributes), cardConfigFrom(fields));

    // Умолчание витрины: внутреннего нет.
    expect(shownWith(undefined).map((x) => x.key)).toEqual(["condition"]);

    // Владелец меняет конфигурацию — товары и проходы это не трогает.
    const cfg = await db.productCardConfig.create({ data: { fields: ["comment", "weight"] } });
    expect(cfg.tenantId).toBe(tenantId);
    r = await run();
    expect(r.status === "ok" && r.stats.unchanged).toBe(6);
    const saved = await db.productCardConfig.findFirst();
    expect(shownWith(saved.fields).map((x) => x.label)).toEqual(["Комментарий", "Вес, кг"]);
    await db.productCardConfig.delete({ where: { id: cfg.id } });
  });

  it("наш остаток, ушедший от Bazon (списание упаковкой), возвращается к Bazon, хотя в Bazon ничего не менялось", async () => {
    const p4 = await partOf(4);
    await db.stockItem.update({ where: { id: (p4!.stock as unknown as { id: string }).id }, data: { quantity: 0 } });
    const r = await run();
    expect(r.status === "ok" && r.stats.updated).toBe(1);
    expect((await partOf(4))?.stock?.quantity).toBe(2);
  });

  it("цена и остаток из Bazon применяются; название, исправленное у нас, не перетирается", async () => {
    const p1 = await partOf(1);
    await db.part.update({ where: { id: p1!.part.id }, data: { name: "Наше витринное название" } });
    put({ id: 1, name: "Новое имя в Bazon", price: 2500, stock: [{ storage_id: 1, amount: 4, reserved: 1 }] });
    put({ id: 4, name: "Переименовано в Bazon" });

    const r = await run();
    expect(r.status).toBe("ok");
    const after1 = await partOf(1);
    expect(after1?.part).toMatchObject({ name: "Наше витринное название", price: 2500 });
    expect(after1?.stock?.quantity).toBe(3); // 4 − 1 резерв Bazon
    expect((await partOf(4))?.part.name).toBe("Переименовано в Bazon");
  });

  it("бронь заказа сайта переживает проход и снимается ровно один раз", async () => {
    const p5 = await partOf(5);
    const warehouseId = (await db.warehouse.findFirst({ where: { isDefault: true } })).id;
    await client.$transaction(async (tx) => {
      await holds.holdForOrder(withTenantTx(tx), { orderId: "order-1", partId: p5!.part.id, qty: 1, warehouseId });
    });
    expect((await partOf(5))?.stock).toMatchObject({ quantity: 2, reserved: 1 });
    expect(await holds.isExternallyManaged(db, p5!.part.id)).toBe(true);

    // Менеджер оформил продажу в Bazon: свободный остаток там уменьшился.
    put({ id: 5, stock: [{ storage_id: 1, amount: 2, reserved: 1 }] });
    await run();
    // Синхронизация меняет только наличие; бронь на месте. Окно двойного
    // учёта (1 − 1 = 0 доступно) — в безопасную сторону.
    expect((await partOf(5))?.stock).toMatchObject({ quantity: 1, reserved: 1 });

    // Отправка: бронь → «ждёт списания». Остатка на позицию хватает, поэтому
    // сами мы не решаем, та ли это продажа, — подтверждает человек.
    const dispatch = () => client.$transaction((tx) => holds.dispatchOrderHolds(withTenantTx(tx), { orderId: "order-1" }));
    await dispatch();
    await dispatch();
    expect((await partOf(5))?.stock).toMatchObject({ quantity: 1, reserved: 1 });
    const [pending, ...rest] = await holds.listPendingWriteOffs(db);
    expect(rest).toEqual([]);
    const confirm = () => client.$transaction((tx) => holds.confirmWriteOff(withTenantTx(tx), { sourceId: pending.sourceId }));
    expect(await confirm()).toBe(true);
    expect(await confirm()).toBe(false);
    expect((await partOf(5))?.stock).toMatchObject({ quantity: 1, reserved: 0 });
  });

  // ── Расход деталей, чей остаток ведёт Bazon ────────────────────────────────

  let seq = 0;
  /** Сделка с согласованной сметой и нарядом (или заказом) на одну деталь. */
  async function makeDocument(partId: string, qty = 1) {
    seq += 1;
    const user = await db.user.create({ data: { email: `bz-${seq}@test.local`, phone: `+7900000${String(1000 + seq)}`, name: `Клиент ${seq}` } });
    const deal = await db.deal.create({ data: { customerUserId: user.id, channel: "PARTS_WHOLESALE" } });
    const est = await db.estimate.create({
      data: {
        dealId: deal.id,
        stage: "APPROVED",
        approvedAt: new Date(),
        estimateLines: { create: [{ type: "PART", description: "деталь", qty, partId, sortOrder: 0 }] },
      },
      include: { estimateLines: true },
    });
    await db.$transaction((tx: unknown) => reservations.reservePartLinesForEstimate(tx as never, est.id));
    const ro = await db.repairOrder.create({ data: { userId: user.id, dealId: deal.id, dateTime: new Date() } });
    return { dealId: deal.id as string, roId: ro.id as string, estimateId: est.id as string, userId: user.id as string };
  }
  const closeRo = (d: { dealId: string; roId: string }) =>
    db.$transaction((tx: unknown) =>
      consume.consumeApprovedEstimateParts(tx as never, { dealId: d.dealId, sourceType: "RepairOrder", sourceId: d.roId }),
    );
  const stockOf = async (id: number) => {
    const p = await partOf(id);
    return { quantity: p!.stock!.quantity, reserved: p!.stock!.reserved, isActive: p!.part.isActive as boolean };
  };
  const usedPart = async (id: number, amount = 1) => {
    put({ id, used: amount === 1 ? "2" : "1", stock: [{ storage_id: 1, amount, reserved: 0 }] });
    await run();
    return (await partOf(id))!.part.id as string;
  };
  const sellInBazon = (id: number, amount: number) => put({ id, stock: [{ storage_id: 1, amount, reserved: 0 }] });
  const pendingFor = async (partId: string) => (await holds.listPendingWriteOffs(db)).filter((p) => p.partId === partId);

  it("наряд закрыли раньше, чем списали в Bazon: деталь не возвращается в продажу", async () => {
    const partId = await usedPart(20);
    const doc = await makeDocument(partId);
    expect(await closeRo(doc)).toEqual([{ partId, qty: 1 }]);
    expect(await stockOf(20)).toEqual({ quantity: 1, reserved: 1, isActive: true });
    await run(); // Bazon ещё не знает — доступно по-прежнему 0
    expect(await stockOf(20)).toMatchObject({ quantity: 1, reserved: 1 });
    expect(await pendingFor(partId)).toMatchObject([{ qty: 1, href: `/admin/repair-orders/${doc.roId}` }]);

    // Повторное закрытие ничего не добавляет.
    expect(await closeRo(doc)).toEqual([]);
    expect(await stockOf(20)).toMatchObject({ quantity: 1, reserved: 1 });
    // Удаление сделки снимает брони сметы, но не ожидание: деталь уже в машине.
    await db.$transaction((tx: unknown) => reservations.releasePartLinesForEstimate(tx as never, doc.estimateId));
    expect(await stockOf(20)).toMatchObject({ quantity: 1, reserved: 1 });

    sellInBazon(20, 0);
    await run();
    expect(await stockOf(20)).toEqual({ quantity: 0, reserved: 0, isActive: false });
    expect(await pendingFor(partId)).toEqual([]);
  });

  it("сначала списали в Bazon, потом закрыли наряд: закрывается без ошибки", async () => {
    const partId = await usedPart(21);
    const doc = await makeDocument(partId);
    sellInBazon(21, 0);
    await run();
    expect(await stockOf(21)).toMatchObject({ quantity: 0, reserved: 1 });
    await closeRo(doc);
    expect(await stockOf(21)).toEqual({ quantity: 0, reserved: 0, isActive: false });
    expect(await pendingFor(partId)).toEqual([]);
  });

  it("две штуки, списанные в Bazon двумя продажами, не оставляют вечного ожидания", async () => {
    const partId = await usedPart(22, 2);
    await closeRo(await makeDocument(partId, 2));
    sellInBazon(22, 1);
    await run();
    sellInBazon(22, 0);
    await run();
    expect(await stockOf(22)).toMatchObject({ quantity: 0, reserved: 0 });
    expect(await pendingFor(partId)).toEqual([]);
  });

  it("продажа в Bazon гасит ожидание, но не бронь другого клиента", async () => {
    const partId = await usedPart(23, 3);
    await makeDocument(partId); // чужая живая бронь
    await closeRo(await makeDocument(partId));
    expect(await stockOf(23)).toMatchObject({ quantity: 3, reserved: 2 });
    sellInBazon(23, 2);
    await run();
    expect(await stockOf(23)).toMatchObject({ quantity: 2, reserved: 1 });
  });

  it("отгрузка заказа с деталью из Bazon не требует скана; отмена снимает ожидание", async () => {
    const partId = await usedPart(24);
    const doc = await makeDocument(partId);
    const order = await db.partShipment.create({
      data: { userId: doc.userId, dealId: doc.dealId, status: "PROCESSING", total: 0, contactName: "к", contactPhone: "+70000000000", contactEmail: "a@test.local" },
    });
    const pack = await import("@/lib/warehouse/pack");
    const { dispatchOrderStock } = await import("@/lib/fulfillment/dispatch-order");
    expect(await pack.openPackLinesForOrder(db, order.id)).toEqual([]);
    expect(await pack.isFullyPacked(db, order.id)).toBe(true);
    expect(await pack.externalPackLines(db, order.id)).toMatchObject([{ requiredQty: 1 }]);
    await db.$transaction((tx: unknown) => dispatchOrderStock(tx as never, { orderId: order.id, dealId: doc.dealId }));
    expect(await stockOf(24)).toMatchObject({ quantity: 1, reserved: 1 });
    expect(await pendingFor(partId)).toHaveLength(1);
    await db.$transaction((tx: unknown) => holds.releaseOrderHolds(tx, { orderId: order.id }));
    expect(await stockOf(24)).toMatchObject({ quantity: 1, reserved: 0 });
  });

  it("пауза: остаток по-прежнему ведёт Bazon", async () => {
    const partId = (await partOf(24))!.part.id;
    const { changeBazonMode } = await import("@/lib/integrations/bazon/mode");
    expect((await changeBazonMode(db, { connectionId, to: "PAUSED" })).takeover).toBeNull();
    expect(await holds.isExternallyManaged(db, partId)).toBe(true);
    expect((await changeBazonMode(db, { connectionId, to: "READ_APPLY" })).takeover).toBeNull();
  });

  it("отказ от Bazon: склад платформы работает с этими товарами как со своими", async () => {
    const { changeBazonMode } = await import("@/lib/integrations/bazon/mode");
    const { applyAdjustment } = await import("@/lib/warehouse/adjust");
    const warehouseId = (await db.warehouse.findFirst({ where: { isDefault: true } })).id;

    const given = await usedPart(25); // отдана, в Bazon не списана
    await closeRo(await makeDocument(given));
    const open = await usedPart(26); // наряд ещё открыт
    const openDoc = await makeDocument(open);
    const ordered = await usedPart(27); // заказ сайта ещё не отправлен
    await db.$transaction((tx: unknown) => holds.holdForOrder(tx, { orderId: "order-27", partId: ordered, qty: 1, warehouseId }));

    const change = await changeBazonMode(db, { connectionId, to: "OFF" });
    expect(change).toMatchObject({ from: "READ_APPLY", to: "OFF", takeover: { consumed: 1, released: 0 } });
    expect(await holds.isExternallyManaged(db, given)).toBe(false);
    expect((await partOf(25))?.link.status).toBe("ACTIVE"); // связь цела — возврат не заведёт дублей
    expect(await run()).toEqual({ status: "skipped", reason: "OFF" });

    // Отданная списана у нас и снята с витрины; незакрытые по-прежнему забронированы.
    expect(await stockOf(25)).toEqual({ quantity: 0, reserved: 0, isActive: false });
    expect(await stockOf(26)).toEqual({ quantity: 1, reserved: 1, isActive: true });
    expect(await stockOf(27)).toEqual({ quantity: 1, reserved: 1, isActive: true });

    // Дальше — обычный расход нашего склада.
    expect(await closeRo(openDoc)).toEqual([]);
    expect(await stockOf(26)).toEqual({ quantity: 0, reserved: 0, isActive: false });
    for (let i = 0; i < 2; i++) await db.$transaction((tx: unknown) => holds.dispatchOrderHolds(tx, { orderId: "order-27" }));
    expect(await stockOf(27)).toEqual({ quantity: 0, reserved: 0, isActive: false });
    expect(await holds.listPendingWriteOffs(db)).toEqual([]);

    // Корректировка и новая приёмка доступны; журнал сходится со счётчиком.
    await db.$transaction((tx: unknown) => applyAdjustment(tx as never, given, 5, undefined));
    expect(await stockOf(25)).toMatchObject({ quantity: 5, reserved: 0 });
    for (const id of [25, 26, 27]) {
      const partId = (await partOf(id))!.part.id;
      const moves = await db.stockMovement.findMany({ where: { item: { partId } } });
      const sum = (k: string) => moves.reduce((s: number, m: Record<string, number>) => s + m[k], 0);
      expect({ quantity: sum("quantityDelta"), reserved: sum("reservedDelta") }).toEqual({
        quantity: (await stockOf(id)).quantity,
        reserved: (await stockOf(id)).reserved,
      });
    }
  });

  it("возврат к Bazon: снова ведёт он, дублей нет, старый наряд второй раз не расходуется", async () => {
    const { changeBazonMode } = await import("@/lib/integrations/bazon/mode");
    const parts = await db.part.count();
    await changeBazonMode(db, { connectionId, to: "READ_APPLY" });
    for (const id of [25, 26, 27]) sellInBazon(id, 0);
    await run();
    expect(await db.part.count()).toBe(parts);
    expect(await stockOf(25)).toEqual({ quantity: 0, reserved: 0, isActive: false });
    const ro = await db.stockMovement.findFirst({ where: { sourceType: "RepairOrder", item: { partId: (await partOf(26))!.part.id } } });
    const roId = ro.sourceId.split(":")[0];
    const { dealId } = await db.repairOrder.findUnique({ where: { id: roId } });
    expect(await closeRo({ dealId, roId })).toEqual([]);
    expect(await stockOf(26)).toMatchObject({ quantity: 0, reserved: 0 });
  });

  it("Bazon отключили посреди прохода: проход больше ничего не пишет", async () => {
    const { changeBazonMode } = await import("@/lib/integrations/bazon/mode");
    await usedPart(28);
    sellInBazon(28, 0);
    fake.onProducts = async () => {
      fake.onProducts = null;
      await changeBazonMode(db, { connectionId, to: "OFF" });
    };
    const issues = await db.integrationIssue.count();
    expect(await run()).toEqual({ status: "skipped", reason: "OFF" });
    expect(await stockOf(28)).toEqual({ quantity: 1, reserved: 0, isActive: true });
    expect(await db.integrationIssue.count()).toBe(issues);
    const last = await db.integrationRun.findFirst({ orderBy: { startedAt: "desc" } });
    expect(last.status).toBe("STOPPED");
    const conn = await db.integrationConnection.findUnique({ where: { id: connectionId } });
    expect(conn).toMatchObject({ leaseOwner: null, consecutiveFailures: 0, mode: "OFF" });
    await changeBazonMode(db, { connectionId, to: "READ_APPLY" });
    await run();
    expect(await stockOf(28)).toMatchObject({ quantity: 0, isActive: false });
  });

  it("пропавший из Bazon товар снимается с витрины, вернувшийся — возвращается без потери наших правок", async () => {
    fake.products.delete(6);
    await run();
    const gone = await partOf(6);
    expect(gone?.link.status).toBe("MISSING");
    expect(gone?.part.isActive).toBe(false);
    expect(gone?.stock?.quantity).toBe(0);

    put({ id: 6 });
    await run();
    const back = await partOf(6);
    expect(back?.link.status).toBe("ACTIVE");
    expect(back?.part.isActive).toBe(true);
    expect(back?.stock?.quantity).toBe(2);
    // Наше название товара 1 по-прежнему наше после всех проходов.
    expect((await partOf(1))?.part.name).toBe("Наше витринное название");
  });

  it("массовое исчезновение не снимает витрину, а зовёт человека", async () => {
    const saved = new Map(fake.products);
    for (const id of [1, 2, 3, 4, 5]) fake.products.delete(id);
    const r = await run();
    expect(r.status === "ok" && r.stats.missing).toBe(5);
    expect((await partOf(1))?.part.isActive).toBe(true);
    const issue = await db.integrationIssue.findFirst({ where: { kind: "MASS_DISAPPEARANCE" } });
    expect(issue?.status).toBe("OPEN");
    fake.products = saved;
  });

  it("занятое подключение не синхронизируется вторым процессом", async () => {
    await db.integrationConnection.update({
      where: { id: connectionId },
      data: { leaseOwner: "другой", leaseUntil: new Date(Date.now() + 60_000) },
    });
    expect(await run()).toEqual({ status: "skipped", reason: "BUSY" });
    await db.integrationConnection.update({ where: { id: connectionId }, data: { leaseOwner: null, leaseUntil: null } });
  });

  it("отказ входа фиксируется, следующая попытка — не раньше чем через 30 минут", async () => {
    await db.integrationConnection.update({
      where: { id: connectionId },
      data: { accessTokenEnc: null, refreshTokenEnc: null, accessExpiresAt: null, lastLoginAt: null },
    });
    fake.loginStatus = 401;
    const r = await run();
    expect(r.status).toBe("failed");
    const conn = await db.integrationConnection.findUnique({ where: { id: connectionId } });
    expect(conn.lastErrorCode).toMatch(/^AUTH_401/);
    expect(conn.nextAttemptAt.getTime() - Date.now()).toBeGreaterThan(29 * 60_000);
    expect(conn.leaseOwner).toBeNull();
    fake.loginStatus = 200;
  });

  it("большой каталог читается постранично по id", async () => {
    await db.integrationConnection.update({
      where: { id: connectionId },
      data: { mode: "SHADOW", lastLoginAt: null, nextAttemptAt: null },
    });
    fake.products.clear();
    for (let id = 1000; id < 1000 + sync.PAGE_SIZE + 3; id++) put({ id });
    const r = await run();
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.stats.pages).toBe(2);
    expect(r.stats.parts).toBe(sync.PAGE_SIZE + 3);
  }, 120_000);
});

// Транзакционный клиент того же арендатора — как его видят server actions.
function withTenantTx(tx: unknown): any { // eslint-disable-line @typescript-eslint/no-explicit-any
  return tx;
}

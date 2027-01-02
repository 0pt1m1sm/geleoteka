import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { PrismaClient } from "@/app/generated/prisma/client";
import { liveDatabaseUrl } from "../helpers/live-db";
import type { BazonTransport } from "@/lib/integrations/bazon/client";

vi.mock("server-only", () => ({}));

/**
 * Заказ с сайта ↔ сделка в Bazon на ЖИВОЙ базе с поддельным Bazon.
 *
 * Поддельный Bazon ведёт остаток и резервы сам, как настоящий: резерв уменьшает
 * свободное, выдача — наличие. Главное, что проверяется: деталь не продаётся
 * дважды и не вычитается дважды ни в одном порядке событий, обрыв связи не
 * даёт второй сделки, а отказ Bazon не теряет заказ.
 */
const schema = `bazon_sales_test_${process.pid}_${Date.now()}`;

/* eslint-disable @typescript-eslint/no-explicit-any */
interface FakeSale {
  id: number;
  number: string;
  state: string;
  source: string;
  source_id: string;
  contractor_id?: number;
  comment: string;
  created_at: string;
  paid: number;
  items: Array<{ product_id: number; amount: number; storage_id: number; state: string }>;
}

class FakeBazon {
  products = new Map<number, { id: number; used: string; amount: number; reserved: number }>();
  sales: FakeSale[] = [];
  contractors: Array<{ id: number; name: string; phone: string }> = [];
  posts: string[] = [];
  /** Что сделать с ближайшим вызовом метода: выполнить, но потерять ответ; не дойти вовсе; отказать. */
  faults = new Map<string, "lost" | "unreachable" | { status: number; message: string }>();

  /** Вмешаться сразу после того, как Bazon выполнил вызов. */
  after = new Map<string, () => Promise<void>>();

  put(id: number, amount: number, used = "1"): void {
    this.products.set(id, { id, used, amount, reserved: 0 });
  }

  free(id: number): number {
    const p = this.products.get(id)!;
    return p.amount - p.reserved;
  }

  saleOf(orderId: string): FakeSale[] {
    return this.sales.filter((s) => s.source_id === orderId);
  }

  reserve(s: FakeSale): boolean {
    if (s.items.some((i) => this.free(i.product_id) < i.amount)) return false;
    for (const i of s.items) this.products.get(i.product_id)!.reserved += i.amount;
    for (const i of s.items) i.state = "reserved";
    s.state = "reserve";
    return true;
  }

  /** Действия менеджера в Bazon. */
  unreserve(s: FakeSale, state: string): void {
    if (s.state === "reserve") for (const i of s.items) this.products.get(i.product_id)!.reserved -= i.amount;
    s.state = state;
  }

  issue(s: FakeSale): void {
    for (const i of s.items) {
      const p = this.products.get(i.product_id)!;
      p.reserved -= i.amount;
      p.amount -= i.amount;
      i.state = "issued";
    }
    s.state = "issued";
  }

  private doc(s: FakeSale, withItems: boolean) {
    const { items, ...rest } = s;
    return { ...rest, sum: items.reduce((n, i) => n + i.amount * 1000, 0), ...(withItems ? { items } : {}) };
  }

  private handle(path: string, q: URLSearchParams, body: any): { status: number; body: unknown } {
    const ok = (b: unknown) => ({ status: 200, body: b });
    const no = (status: number, message: string) => ({ status, body: { error: { code: "CONFLICT", message } } });
    const sale = body?.document_id ? this.sales.find((s) => s.id === body.document_id) : undefined;
    switch (path) {
      case "/getStorages":
        return ok({ storages: [{ id: 1, name: "Основной", is_hidden: false }] });
      case "/getCategoryChars":
        return ok({ chars: [{ field_name: "used", name: "Состояние", value_kind: "values", values: [{ value: "1", name: "Новый" }, { value: "2", name: "Б/у" }] }] });
      case "/getProducts": {
        const ids = q.get("ids")?.split(",").map(Number);
        const rows = [...this.products.values()].filter((p) => (ids ? ids.includes(p.id) : p.id >= Number(q.get("min_id") ?? 1)));
        return ok({
          found: rows.length,
          products: rows.map((p) => ({
            id: p.id, name: `Деталь ${p.id}`, type: "part", used: p.used, price: 1000,
            by_storages: [{ storage_id: 1, amount: p.amount, reserved: p.reserved }],
            pictures_urls: [], chars: { chars_part: { mfrnumber: `S0000000${p.id}` } },
          })),
        });
      }
      case "/getContractors": {
        const rows = this.contractors.filter((c) => c.phone.includes(q.get("phone") ?? ""));
        return ok({ found: rows.length, contractors: rows });
      }
      case "/setContractor": {
        const digits = (s: string) => s.replace(/\D/g, "").slice(-10);
        if (this.contractors.some((c) => digits(c.phone) === digits(body.phone))) return no(422, "Телефон занят");
        const c = { id: 900 + this.contractors.length, name: body.name, phone: body.phone };
        this.contractors.push(c);
        return ok({ contractor: c });
      }
      case "/getSales": {
        const ids = q.get("ids")?.split(",").map(Number);
        const rows = this.sales.filter((s) => (!ids || ids.includes(s.id)) && (!q.get("source") || s.source === q.get("source")));
        return ok({ found: rows.length, documents: rows.map((s) => this.doc(s, (q.get("with") ?? "").includes("items"))) });
      }
      case "/saleCreate": {
        const s: FakeSale = {
          id: 5000 + this.sales.length, number: `S-${this.sales.length + 1}`, state: "draft", source: body.source, source_id: body.source_id,
          contractor_id: body.contractor_id, comment: body.comment, created_at: new Date().toISOString().slice(0, 19), paid: 0,
          items: body.items.map((i: any) => ({ ...i, state: "draft" })),
        };
        this.sales.push(s);
        return ok({ document: this.doc(s, true), items_errors: [], reservation: { reserved: false } });
      }
      case "/saleReserve":
        if (!sale || sale.state !== "draft") return no(409, "Резерв доступен только для черновика");
        return this.reserve(sale) ? ok({ document: this.doc(sale, true) }) : no(409, "Недостаточно товара");
      case "/saleCancel":
        if (!sale || sale.state === "issued" || sale.state === "canceled") return no(409, "Статус не допускает отмены");
        if (sale.paid > 0) return no(409, "Осталась невозвращённая оплата");
        this.unreserve(sale, "canceled");
        return ok({ document: this.doc(sale, true) });
      default:
        return { status: 404, body: { error: { code: "NOT_FOUND" } } };
    }
  }

  transport(): BazonTransport {
    return {
      apiBaseUrl: "https://test.baz-on.ru/external-api/v2",
      authBaseUrl: "https://a.baz-on.ru",
      timeoutMs: 5000,
      fetch: (async (input: string, init: RequestInit) => {
        const url = new URL(input);
        const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status });
        if (url.pathname === "/login/user") return json(200, { AT: "a", RT: "r", access_token_ttl: 900 });
        const path = url.pathname.replace("/external-api/v2", "");
        if (init.method === "POST") this.posts.push(path);
        const fault = this.faults.get(path);
        this.faults.delete(path);
        if (fault === "unreachable") throw new TypeError("network");
        if (typeof fault === "object") return json(fault.status, { error: { code: "REFUSED", message: fault.message } });
        const r = this.handle(path, url.searchParams, init.body ? JSON.parse(String(init.body)) : null);
        const hook = this.after.get(path);
        this.after.delete(path);
        await hook?.();
        if (fault === "lost") throw new TypeError("network");
        return json(r.status, r.body);
      }) as unknown as typeof fetch,
    };
  }
}

let admin: PrismaClient;
let client: PrismaClient;
let db: any;
let connectionId: string;
let userId: string;
let clockOffset = 0;
const key = randomBytes(32);
const fake = new FakeBazon();
let seq = 0;

let sales: typeof import("@/lib/integrations/bazon/sales");
let sync: typeof import("@/lib/integrations/bazon/sync");
let holds: typeof import("@/lib/stock/holds");
let queue: typeof import("@/lib/integrations/bazon/sale-queue");
let orders: typeof import("@/lib/orders/order-status");
let mode: typeof import("@/lib/integrations/bazon/mode");

const now = () => new Date(Date.now() + clockOffset);
const deps = () => ({ db, transport: fake.transport(), vaultKey: key, leaseOwner: "test", now, sleep: async () => {} });
const conn = () => db.integrationConnection.findUnique({ where: { id: connectionId } });
/** Шаг воркера: поручения и состояния открытых сделок. */
const work = async (poll = true) => sales.runBazonSales(deps(), await conn(), { poll });
const pass = async () => {
  const r = await sync.runBazonSync({ db, transport: fake.transport(), vaultKey: key, leaseOwner: "test" }, connectionId);
  expect(r.status).toBe("ok");
};
const tx = <T>(fn: (t: any) => Promise<T>): Promise<T> => db.$transaction(fn);

async function partId(productId: number): Promise<string> {
  return (await db.externalLink.findFirst({ where: { connectionId, entityType: "PART", externalId: String(productId) } })).localId;
}
async function stock(productId: number) {
  const id = await partId(productId);
  const p = await db.part.findUnique({ where: { id }, select: { onHand: true, isActive: true } });
  return { onHand: p.onHand, isActive: p.isActive, available: await tx((t) => holds.lockAvailable(t, id)) };
}

/** Оформление заказа — теми же вызовами, что createPartOrder. */
async function order(items: Array<[number, number]>, phone = "+79110000001"): Promise<string> {
  const no = ++seq;
  const deal = await db.deal.create({ data: { customerUserId: userId, channel: "PARTS_RETAIL" } });
  const parts = await Promise.all(items.map(async ([id, qty]) => ({ partId: await partId(id), quantity: qty, unitPrice: 1000 })));
  return tx(async (t) => {
    await holds.lockStockOwner(t);
    const o = await t.partShipment.create({
      data: {
        userId, dealId: deal.id, total: 1000, contactName: "Покупатель", contactPhone: phone, contactEmail: "b@test.local",
        notes: "Позвоните", orderNumber: `PO-T${no}`, items: { create: parts },
      },
    });
    for (const p of parts) await holds.holdForOrder(t, { orderId: o.id, partId: p.partId, qty: p.quantity });
    await queue.queueSale(t, { id: o.id, number: o.orderNumber });
    return o.id as string;
  });
}
const setStatus = (orderId: string, to: "SHIPPED" | "COMPLETED" | "CANCELLED") => tx((t) => orders.changeOrderStatus(t, { orderId, to }));
const statusOf = async (orderId: string) => (await db.partShipment.findUnique({ where: { id: orderId } })).status;
const row = (orderId: string) => db.externalSale.findFirst({ where: { sourceId: orderId } });

let nextProduct = 0;
/** Новый товар в Bazon, уже приехавший на сайт. */
async function product(amount: number, used = "1"): Promise<number> {
  nextProduct += 1;
  fake.put(nextProduct, amount, used);
  await pass();
  return nextProduct;
}

describe.sequential("заказ с сайта ↔ сделка Bazon", () => {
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
    [sales, sync, holds, queue, orders, mode] = await Promise.all([
      import("@/lib/integrations/bazon/sales"),
      import("@/lib/integrations/bazon/sync"),
      import("@/lib/stock/holds"),
      import("@/lib/integrations/bazon/sale-queue"),
      import("@/lib/orders/order-status"),
      import("@/lib/integrations/bazon/mode"),
    ]);
    const { sealCredentials } = await import("@/lib/integrations/bazon/session");
    const c = await db.integrationConnection.create({
      data: {
        provider: "BAZON",
        mode: "READ_APPLY",
        salesEnabled: true,
        capabilities: { checkedAt: new Date().toISOString(), counts: {}, denied: [], failed: [] },
        settings: { storageIds: [1], apiBaseUrl: "https://test.baz-on.ru/external-api/v2" },
      },
    });
    connectionId = c.id;
    await db.integrationConnection.update({ where: { id: c.id }, data: { credentialsEnc: sealCredentials(key, c, { login: "x", password: "y" }) } });
    userId = (await db.user.create({ data: { email: "buyer@test.local", phone: "+79110000001", name: "Покупатель" } })).id;
  }, 180_000);

  afterAll(async () => {
    await client?.$disconnect();
    if (admin) {
      await admin.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.$disconnect();
    }
  });

  beforeEach(() => {
    fake.posts = [];
    fake.faults.clear();
    fake.after.clear();
  });

  it("заказ становится сделкой с резервом; деталь вычитается один раз, б/у остаётся «продана», а не исчезает", async () => {
    const many = await product(10);
    const used = await product(1, "2");
    const id = await order([[many, 2], [used, 1]]);
    expect(await stock(many)).toMatchObject({ onHand: 10, available: 8 });
    await work();
    const [s] = fake.saleOf(id);
    expect(s).toMatchObject({ state: "reserve", source: "site" });
    expect(s.comment).toContain("PO-T");
    expect(s.comment).toContain("Позвоните");
    expect(fake.free(many)).toBe(8);
    expect(await row(id)).toMatchObject({ status: "OPEN", externalNumber: s.number, externalState: "reserve" });
    for (let i = 0; i < 2; i++) {
      await pass();
      expect(await stock(many)).toMatchObject({ onHand: 10, available: 8 });
      expect(await stock(used)).toMatchObject({ onHand: 1, available: 0, isActive: true });
    }
    fake.posts = [];
    await work();
    expect(fake.posts).toEqual([]);
  }, 30_000);

  it("покупатель заводится один раз и находится, даже если телефон в Bazon записан иначе", async () => {
    const p = await product(5);
    await order([[p, 1]], "+79110000002");
    await work();
    const before = fake.contractors.length;
    const again = await order([[p, 1]], "+79110000002");
    fake.contractors.push({ id: 777, name: "Старый клиент", phone: "+7 (911) 000-00-03" });
    const old = await order([[p, 1]], "+79110000003");
    await work();
    expect(fake.contractors).toHaveLength(before + 1);
    expect(fake.saleOf(again)[0].contractor_id).toBe(fake.contractors.find((c) => c.phone === "+79110000002")?.id);
    expect(fake.saleOf(old)[0].contractor_id).toBe(777);
  }, 30_000);

  it("ответ о создании потерялся — находит свою сделку, второй не создаёт", async () => {
    const p = await product(3);
    const id = await order([[p, 1]]);
    fake.faults.set("/saleCreate", "lost");
    await work();
    expect(fake.saleOf(id)).toHaveLength(1);
    expect((await row(id)).externalId).toBeNull();
    await db.externalSale.updateMany({ where: { sourceId: id }, data: { nextAttemptAt: null } });
    await work();
    expect(fake.saleOf(id)).toHaveLength(1);
    expect(fake.saleOf(id)[0].state).toBe("reserve");
    expect(await row(id)).toMatchObject({ status: "OPEN" });
  }, 30_000);

  it("запрос не дошёл — ждёт, чтобы Bazon успел показать сделку, и создаёт ровно одну", async () => {
    const p = await product(3);
    const id = await order([[p, 1]]);
    fake.faults.set("/saleCreate", "unreachable");
    await work();
    await db.externalSale.updateMany({ where: { sourceId: id }, data: { nextAttemptAt: null } });
    await work();
    expect(fake.saleOf(id)).toHaveLength(0);
    clockOffset += 5 * 60_000;
    await work();
    expect(fake.saleOf(id)).toHaveLength(1);
    expect((await stock(p)).available).toBe(2);
  }, 30_000);

  it("обрыв на резерве: сделка одна, резерв один", async () => {
    const p = await product(3);
    const id = await order([[p, 1]]);
    fake.faults.set("/saleReserve", "lost");
    await work();
    clockOffset += 5 * 60_000;
    await work();
    expect(fake.saleOf(id)).toHaveLength(1);
    expect(fake.products.get(p)?.reserved).toBe(1);
    expect(await row(id)).toMatchObject({ status: "OPEN", externalState: "reserve" });
  }, 30_000);

  it("отмена на сайте отменяет сделку; до отправки — сделка не создаётся вовсе", async () => {
    const p = await product(3);
    const id = await order([[p, 1]]);
    await work();
    await setStatus(id, "CANCELLED");
    // Пока Bazon не отпустил резерв, сайт не обещает больше, чем есть свободного.
    await pass();
    expect((await stock(p)).available).toBe(2);
    await work();
    expect(fake.saleOf(id)[0].state).toBe("canceled");
    expect(await row(id)).toMatchObject({ status: "CANCELED", message: null });
    await pass();
    expect(await stock(p)).toMatchObject({ onHand: 3, available: 3 });

    const early = await order([[p, 1]]);
    await setStatus(early, "CANCELLED");
    fake.posts = [];
    await work();
    expect(fake.posts).toEqual([]);
    expect(await row(early)).toMatchObject({ status: "CANCELED" });
  }, 30_000);

  it("заказ отменили и вернули в работу: отмена сделки не отменяет его снова", async () => {
    const p = await product(2);
    const id = await order([[p, 1]]);
    await work();
    await setStatus(id, "CANCELLED");
    await db.partShipment.update({ where: { id }, data: { status: "PROCESSING" } });
    await work();
    expect(fake.saleOf(id)[0].state).toBe("canceled");
    expect(await statusOf(id)).toBe("PROCESSING");
  }, 30_000);

  it("оплаченную сделку Bazon отменить не даёт: зовём человека и не повторяем", async () => {
    const p = await product(2);
    const id = await order([[p, 1]]);
    await work();
    fake.saleOf(id)[0].paid = 1000;
    await setStatus(id, "CANCELLED");
    await work();
    expect(await row(id)).toMatchObject({ status: "ATTENTION", cancelRequested: false });
    expect((await row(id)).message).toContain("невозвращённая оплата");
    fake.posts = [];
    await work();
    expect(fake.posts).toEqual([]);
    // Человек вернул деньги и отменил сам.
    fake.unreserve(fake.saleOf(id)[0], "canceled");
    await work();
    expect(await row(id)).toMatchObject({ status: "CANCELED", message: null });
  }, 30_000);

  it("повтор после отказа в отмене снова отменяет, а не резервирует отменённый заказ", async () => {
    const p = await product(2);
    const id = await order([[p, 1]]);
    await work();
    const s = fake.saleOf(id)[0];
    s.paid = 1000;
    await setStatus(id, "CANCELLED");
    await work();
    s.paid = 0; // человек вернул деньги, а сделку оставил черновиком
    fake.unreserve(s, "draft");
    await queue.retrySale(db, (await row(id)).id);
    await work();
    expect(s.state).toBe("canceled");
    expect(await row(id)).toMatchObject({ status: "CANCELED" });
  }, 30_000);

  it("резерв, о котором заказ уже забыл, не принимается за списание чужой детали", async () => {
    const p = await product(2);
    await db.integrationConnection.update({ where: { id: connectionId }, data: { salesEnabled: false } });
    const byHand = await order([[p, 1]]);
    await db.integrationConnection.update({ where: { id: connectionId }, data: { salesEnabled: true } });
    await setStatus(byHand, "SHIPPED"); // отдана, менеджер ещё не списал
    const id = await order([[p, 1]]);
    await work();
    fake.saleOf(id)[0].paid = 1000;
    await setStatus(id, "CANCELLED");
    await work(); // Bazon отказал: деталь всё ещё в резерве
    await pass();
    expect((await stock(p)).available).toBe(0);
    const pending = await holds.listPendingWriteOffs(db);
    expect(pending).toHaveLength(1);
    // Сделку всё-таки отменили: свободна ровно одна, вторая ждёт списания.
    fake.unreserve(fake.saleOf(id)[0], "canceled");
    await work();
    await pass();
    expect((await stock(p)).available).toBe(1);
    fake.products.get(p)!.amount -= 1;
    await pass();
    expect(await holds.listPendingWriteOffs(db)).toEqual([]);
    expect((await stock(p)).available).toBe(1);
  }, 30_000);

  it("резерв прошёл, а ответа нет: проход в этот момент не освобождает деталь", async () => {
    const p = await product(1);
    const id = await order([[p, 1]]);
    await setStatus(id, "SHIPPED");
    fake.faults.set("/saleReserve", "lost");
    await work(false);
    await pass();
    expect(await holds.listPendingWriteOffs(db)).toHaveLength(1);
    clockOffset += 5 * 60_000;
    await work();
    await pass();
    expect(await stock(p)).toMatchObject({ onHand: 1, available: 0 });
    fake.issue(fake.saleOf(id)[0]);
    await work();
    expect(await holds.listPendingWriteOffs(db)).toEqual([]);
    expect(await stock(p)).toMatchObject({ onHand: 0, available: 0 });
  }, 30_000);

  it("два процесса сразу (сайт обновляется): сделка одна", async () => {
    const p = await product(3);
    const id = await order([[p, 1]]);
    const c = await conn();
    await Promise.all([sales.runBazonSales({ ...deps(), leaseOwner: "old" }, c, { poll: false }), sales.runBazonSales({ ...deps(), leaseOwner: "new" }, c, { poll: false })]);
    await work();
    expect(fake.saleOf(id)).toHaveLength(1);
  }, 30_000);

  it("Bazon отключили посреди работы: больше ничего не отправляем", async () => {
    const p = await product(5);
    const [first, second] = [await order([[p, 1]]), await order([[p, 1]])];
    fake.after.set("/saleCreate", async () => {
      await mode.changeBazonMode(db, { connectionId, to: "OFF" });
    });
    await work();
    expect(fake.saleOf(first)).toHaveLength(1);
    expect(fake.saleOf(first)[0].state).toBe("draft");
    expect(fake.saleOf(second)).toHaveLength(0);
    await mode.changeBazonMode(db, { connectionId, to: "READ_APPLY" });
    await work();
    expect(fake.saleOf(first)).toHaveLength(1);
    expect(fake.saleOf(first)[0].state).toBe("reserve");
    expect(fake.saleOf(second)[0].state).toBe("reserve");
  }, 30_000);

  it("менеджер отменяет, пока воркер работает: без взаимной блокировки, всё сходится", async () => {
    const p = await product(9);
    const ids = await Promise.all([1, 2, 3].map(() => order([[p, 1]])));
    await Promise.all([work(), ...ids.map((id) => setStatus(id, "CANCELLED"))]);
    await work();
    await work();
    for (const id of ids) expect((await row(id)).status).toBe("CANCELED");
    await pass();
    expect(await stock(p)).toMatchObject({ onHand: 9, available: 9 });
  }, 30_000);

  it("отправленный заказ удалили, сделку выдали: бронь не зависает", async () => {
    const p = await product(2);
    const id = await order([[p, 1]]);
    await work();
    await setStatus(id, "SHIPPED");
    const { dealId } = await db.partShipment.findUnique({ where: { id } });
    fake.issue(fake.saleOf(id)[0]);
    await tx(async (t) => {
      await holds.releaseDeals(t, [dealId]);
      await t.deal.delete({ where: { id: dealId } });
    });
    await work();
    await pass();
    expect(await holds.listPendingWriteOffs(db)).toEqual([]);
    expect(await stock(p)).toMatchObject({ onHand: 1, available: 1 });
  }, 30_000);

  it("выдали в Bazon: заказ завершён, остаток уменьшился один раз, списывать нечего", async () => {
    const p = await product(5);
    const id = await order([[p, 2]]);
    await work();
    fake.issue(fake.saleOf(id)[0]);
    // Проход успел раньше, чем мы узнали о выдаче: деталь не вернулась в продажу.
    await pass();
    expect((await stock(p)).available).toBe(3);
    await work();
    expect(await statusOf(id)).toBe("COMPLETED");
    expect(await stock(p)).toMatchObject({ onHand: 3, available: 3 });
    await pass();
    expect(await stock(p)).toMatchObject({ onHand: 3, available: 3 });
    expect(await holds.listPendingWriteOffs(db)).toEqual([]);
    expect(await row(id)).toMatchObject({ status: "DONE" });
  }, 30_000);

  it("на сайте отметили «Отправлен» раньше: ждём выдачи сделки, продажа постороннему её не закрывает", async () => {
    const p = await product(5);
    const id = await order([[p, 1]]);
    await work();
    await setStatus(id, "SHIPPED");
    const [pending] = await holds.listPendingWriteOffs(db);
    expect(pending).toMatchObject({ sale: fake.saleOf(id)[0].number });
    expect(await tx((t) => holds.confirmWriteOff(t, pending.id))).toBe(false);
    fake.products.get(p)!.amount -= 1; // продали другому мимо сайта
    await pass();
    expect(await stock(p)).toMatchObject({ onHand: 4, available: 3 });
    expect(await holds.listPendingWriteOffs(db)).toHaveLength(1);
    fake.issue(fake.saleOf(id)[0]);
    await work();
    await pass();
    expect(await stock(p)).toMatchObject({ onHand: 3, available: 3 });
    expect(await holds.listPendingWriteOffs(db)).toEqual([]);
    expect(await statusOf(id)).toBe("COMPLETED");
  }, 30_000);

  it("отменили в Bazon: заказ отменён, деталь снова в продаже", async () => {
    const p = await product(2);
    const id = await order([[p, 1]]);
    await work();
    fake.unreserve(fake.saleOf(id)[0], "canceled");
    await work();
    expect(await statusOf(id)).toBe("CANCELLED");
    await pass();
    expect(await stock(p)).toMatchObject({ onHand: 2, available: 2 });
  }, 30_000);

  it("резерв в Bazon сняли: бронь держит сайт, сделку сами не резервируем, по просьбе — резервируем", async () => {
    const p = await product(2);
    const id = await order([[p, 1]]);
    await work();
    fake.unreserve(fake.saleOf(id)[0], "draft");
    fake.posts = [];
    await work();
    await work();
    expect(fake.posts).toEqual([]);
    expect(await row(id)).toMatchObject({ status: "ATTENTION" });
    await pass();
    expect(await stock(p)).toMatchObject({ onHand: 2, available: 1 });
    await queue.retrySale(db, (await row(id)).id);
    await work();
    expect(fake.saleOf(id)).toHaveLength(1);
    expect(fake.saleOf(id)[0].state).toBe("reserve");
    await pass();
    expect(await stock(p)).toMatchObject({ onHand: 2, available: 1 });
  }, 30_000);

  it("Bazon отказал: заказ и бронь целы, причина видна, запрос не долбим", async () => {
    const p = await product(2);
    const id = await order([[p, 1]]);
    fake.faults.set("/saleCreate", { status: 409, message: "Включён ручной учёт остатков" });
    await work();
    expect((await row(id)).message).toContain("ручной учёт");
    fake.posts = [];
    await work();
    expect(fake.posts).toEqual([]);
    expect(await statusOf(id)).toBe("PROCESSING");
    expect((await stock(p)).available).toBe(1);
  }, 30_000);

  it("в Bazon деталь уже продали: сделку не создаём, зовём человека", async () => {
    const p = await product(1);
    const id = await order([[p, 1]]);
    fake.products.get(p)!.amount = 0;
    await work();
    expect(fake.saleOf(id)).toHaveLength(0);
    expect(await row(id)).toMatchObject({ status: "ATTENTION" });
    expect((await row(id)).message).toContain("не хватает");
  }, 30_000);

  it("из сделки убрали позицию: её держит сайт, остальное — Bazon", async () => {
    const [a, b] = [await product(3), await product(3)];
    const id = await order([[a, 1], [b, 1]]);
    await work();
    const s = fake.saleOf(id)[0];
    s.items.find((i) => i.product_id === b)!.state = "removed";
    fake.products.get(b)!.reserved -= 1;
    await work();
    expect(await row(id)).toMatchObject({ status: "ATTENTION" });
    await pass();
    expect(await stock(a)).toMatchObject({ onHand: 3, available: 2 });
    expect(await stock(b)).toMatchObject({ onHand: 3, available: 2 });
  }, 30_000);

  it("заказ удалили вместе со сделкой CRM: сделка в Bazon отменяется", async () => {
    const p = await product(2);
    const id = await order([[p, 1]]);
    await work();
    const { dealId } = await db.partShipment.findUnique({ where: { id } });
    await tx(async (t) => {
      await holds.releaseDeals(t, [dealId]);
      await t.deal.delete({ where: { id: dealId } });
    });
    await work();
    expect(fake.saleOf(id)[0].state).toBe("canceled");
    await pass();
    expect(await stock(p)).toMatchObject({ onHand: 2, available: 2 });
  }, 30_000);

  it("от Bazon отказались при открытой сделке: остаток у нас верный, отправка уменьшает его один раз", async () => {
    const p = await product(4);
    const id = await order([[p, 1]]);
    await work();
    await pass();
    await mode.changeBazonMode(db, { connectionId, to: "OFF" });
    expect(await stock(p)).toMatchObject({ onHand: 4, available: 3 });
    fake.posts = [];
    await setStatus(id, "SHIPPED");
    await work();
    expect(fake.posts).toEqual([]);
    expect(await stock(p)).toMatchObject({ onHand: 3, available: 3 });
    await mode.changeBazonMode(db, { connectionId, to: "READ_APPLY" });
  }, 30_000);

  it("в очередь попадает только заказ с товаром Bazon и только когда отправка включена", async () => {
    const p = await product(5);
    const own = (await db.part.create({ data: { slug: "own-1", article: "OWN1", sku: "OWN1", name: "Своя", price: 1, onHand: 1 } })).id;
    await tx((t) => holds.holdForOrder(t, { orderId: "x1", partId: own, qty: 1 }));
    expect(await tx((t) => queue.queueSale(t, { id: "x1", number: null }))).toBe(false);
    await db.integrationConnection.update({ where: { id: connectionId }, data: { salesEnabled: false } });
    expect(await tx((t) => queue.queueSale(t, { id: "x2", number: null }))).toBe(false);
    const id = await order([[p, 1]]);
    expect(await row(id)).toBeNull();
    await db.integrationConnection.update({ where: { id: connectionId }, data: { salesEnabled: true } });
  }, 30_000);

  // ── Заказ-наряд ────────────────────────────────────────────────────────────

  /** Согласованная смета с нарядом — теми же вызовами, что approveEstimate. */
  async function repair(items: Array<[number, number, number?]>, phone = "+79110000010") {
    const no = ++seq;
    const customer = await db.user.upsert({ where: { phone }, update: {}, create: { email: `c${no}@mail.ru`, phone, name: "Владелец" } }).catch(() =>
      db.user.findFirst({ where: { phone } }),
    );
    const deal = await db.deal.create({ data: { customerUserId: customer.id, channel: "SERVICE" } });
    const ro = await db.repairOrder.create({ data: { dealId: deal.id, userId: customer.id, dateTime: new Date(), roNumber: `RO-T${no}` } });
    const lines = await Promise.all(
      items.map(async ([id, qty, price = 1000], i) => ({ sortOrder: i, type: "PART", description: `Строка ${id}`, qty, unitPrice: price, total: qty * price, partId: await partId(id) })),
    );
    const est = await db.estimate.create({
      data: { dealId: deal.id, number: `EST-T${no}`, stage: "APPROVED", approvedAt: new Date(), estimateLines: { create: lines } },
    });
    await tx(async (t) => {
      await holds.lockStockOwner(t);
      await holds.holdEstimateParts(t, est.id);
      await queue.queueEstimateSale(t, est.id);
    });
    return { dealId: deal.id as string, roId: ro.id as string, estId: est.id as string, roNumber: ro.roNumber as string, number: est.number as string };
  }
  type Repair = Awaited<ReturnType<typeof repair>>;
  const rowsOf = (r: Repair) => db.externalSale.findMany({ where: { sourceType: "ESTIMATE", sourceId: r.estId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const dealsOf = async (r: Repair): Promise<FakeSale[]> => {
    const ids = new Set((await rowsOf(r)).map((x: any) => x.id));
    return fake.sales.filter((s) => ids.has(s.source_id));
  };
  const closeRepair = (r: Repair) =>
    tx((t) => holds.issueApprovedEstimateParts(t, { dealId: r.dealId, documentType: "RepairOrder", documentId: r.roId }));
  const cancelRepair = async (r: Repair) => {
    await db.repairOrder.update({ where: { id: r.roId }, data: { status: "CANCELLED" } });
    await tx((t) => holds.releaseRepair(t, { dealId: r.dealId, repairOrderId: r.roId }));
  };
  const reopenRepair = async (r: Repair) => {
    await db.repairOrder.update({ where: { id: r.roId }, data: { status: "IN_PROGRESS" } });
    await tx(async (t) => {
      const estimateId = await holds.restoreRepair(t, { dealId: r.dealId, repairOrderId: r.roId });
      if (estimateId) await queue.queueEstimateSale(t, estimateId);
    });
  };
  const pendingOf = async (productId: number) => {
    const id = await partId(productId);
    return (await holds.listPendingWriteOffs(db)).filter((h) => h.partId === id);
  };

  it("наряд: согласованная смета — сделка с резервом по цене сметы; выдали сделку — списывать нечего", async () => {
    const [a, b] = [await product(5), await product(5)];
    const r = await repair([[a, 2], [b, 1, 1500]]);
    await work();
    const [s] = await dealsOf(r);
    expect(s.state).toBe("reserve");
    expect(s.comment).toContain(r.roNumber);
    expect(s.comment).toContain(r.number);
    expect(s.contractor_id).toBeDefined();
    // Цену передаём, только когда она отличается от цены Bazon.
    expect(s.items.map((i: any) => [i.product_id, i.cost])).toEqual(expect.arrayContaining([[a, undefined], [b, 1500]]));
    await pass();
    expect(await stock(a)).toMatchObject({ onHand: 5, available: 3 });
    const issued = await closeRepair(r);
    expect(issued.every((i) => i.saleId)).toBe(true);
    expect(await pendingOf(a)).toMatchObject([{ sale: s.number }]);
    fake.issue(s);
    await work();
    expect(await pendingOf(a)).toEqual([]);
    for (let i = 0; i < 2; i++) {
      expect(await stock(a)).toMatchObject({ onHand: 3, available: 3 });
      await pass();
    }
    expect(await rowsOf(r)).toMatchObject([{ status: "DONE", message: null }]);
  }, 30_000);

  it("наряд: сделку выдали до закрытия наряда — закрытие ничего не списывает второй раз", async () => {
    const p = await product(4);
    const r = await repair([[p, 1]]);
    await work();
    fake.issue((await dealsOf(r))[0]);
    await work();
    expect(await stock(p)).toMatchObject({ onHand: 3, available: 3 });
    expect(await closeRepair(r)).toEqual([]);
    await pass();
    expect(await stock(p)).toMatchObject({ onHand: 3, available: 3 });
    expect(await pendingOf(p)).toEqual([]);
  }, 30_000);

  it("наряд: что есть — в сделку сразу, остальное — отдельной сделкой, когда приедет", async () => {
    const [here, coming] = [await product(2), await product(0)];
    const r = await repair([[here, 1], [coming, 1]]);
    await work();
    expect((await dealsOf(r)).map((s) => [s.state, s.items.map((i) => i.product_id)])).toEqual([["reserve", [here]]]);
    const waiting = (await rowsOf(r)).find((x: any) => !x.externalId);
    expect(waiting).toMatchObject({ status: "QUEUED" });
    expect(waiting.message).toContain(`Строка ${coming}`);
    clockOffset += 31 * 60_000;
    await work();
    expect(await dealsOf(r)).toHaveLength(1);
    fake.products.get(coming)!.amount = 1;
    await pass();
    // Приехавшую деталь уже ждут: на витрину она не попадает.
    expect(await stock(coming)).toMatchObject({ onHand: 1, available: 0 });
    fake.posts = [];
    await work();
    expect(fake.posts).toEqual([]); // ещё не срок
    clockOffset += 31 * 60_000;
    await work();
    const deals = await dealsOf(r);
    expect(deals.map((s) => s.state)).toEqual(["reserve", "reserve"]);
    await pass();
    expect(await stock(coming)).toMatchObject({ onHand: 1, available: 0 });
    for (const s of deals) fake.issue(s);
    await work();
    await closeRepair(r);
    await pass();
    expect(await stock(coming)).toMatchObject({ onHand: 0, available: 0 });
    expect(await pendingOf(coming)).toEqual([]);
  }, 30_000);

  it("наряд: деталь привезли мимо Bazon и наряд закрыли — сделка не создаётся, никто не ждёт", async () => {
    const p = await product(0);
    const r = await repair([[p, 1]]);
    await work();
    await closeRepair(r);
    clockOffset += 31 * 60_000;
    fake.posts = [];
    await work();
    expect(fake.posts).toEqual([]);
    expect(await rowsOf(r)).toMatchObject([{ status: "CANCELED", externalId: null }]);
    expect(await pendingOf(p)).toEqual([]);
  }, 30_000);

  it("наряд: обрыв при создании не даёт второй сделки, даже когда часть деталей ждёт поступления", async () => {
    const [here, coming] = [await product(2), await product(0)];
    const r = await repair([[here, 1], [coming, 1]]);
    fake.faults.set("/saleCreate", "lost");
    await work();
    clockOffset += 5 * 60_000;
    await work();
    expect((await dealsOf(r)).map((s) => s.state)).toEqual(["reserve"]);
    expect(await rowsOf(r)).toHaveLength(2);
    expect(fake.products.get(here)!.reserved).toBe(1);
  }, 30_000);

  it("наряд: одна деталь двумя строками — обе в сделке, каждая по своей цене; на вторую не хватает — ждёт", async () => {
    const [p, one] = [await product(3), await product(1)];
    const r = await repair([[p, 1, 900], [p, 1, 800]]);
    await work();
    const [s] = await dealsOf(r);
    expect(s.items.map((i: any) => i.cost).sort()).toEqual([800, 900]);
    await pass();
    expect(await stock(p)).toMatchObject({ onHand: 3, available: 1 });
    expect(await rowsOf(r)).toMatchObject([{ status: "OPEN", message: null }]);
    fake.issue(s);
    await work();
    await pass();
    expect(await stock(p)).toMatchObject({ onHand: 1, available: 1 });

    const short = await repair([[one, 1], [one, 1]]);
    await work();
    expect((await dealsOf(short)).map((d) => d.state)).toEqual(["reserve"]);
    expect(await rowsOf(short)).toHaveLength(2);
  }, 30_000);

  it("наряд отменили: сделка отменяется, деталь свободна; вернули — новая сделка", async () => {
    const p = await product(2);
    const r = await repair([[p, 1]]);
    await work();
    await cancelRepair(r);
    await pass();
    expect((await stock(p)).available).toBe(1); // Bazon ещё держит
    await work();
    await pass();
    expect((await dealsOf(r)).map((s) => s.state)).toEqual(["canceled"]);
    expect(await stock(p)).toMatchObject({ onHand: 2, available: 2 });
    await reopenRepair(r);
    await work();
    await pass();
    expect((await dealsOf(r)).map((s) => s.state)).toEqual(["canceled", "reserve"]);
    expect(await stock(p)).toMatchObject({ onHand: 2, available: 1 });
  }, 30_000);

  it("наряд отменили и сразу вернули: прежняя сделка остаётся, второй нет", async () => {
    const p = await product(2);
    const r = await repair([[p, 1]]);
    await work();
    await cancelRepair(r);
    await reopenRepair(r);
    fake.posts = [];
    await work();
    expect(fake.posts).toEqual([]);
    await pass();
    expect(await rowsOf(r)).toMatchObject([{ status: "OPEN", cancelRequested: false }]);
    expect(await stock(p)).toMatchObject({ onHand: 2, available: 1 });
  }, 30_000);

  it("наряд вернули, пока Bazon отменял сделку: деталь не теряется, для неё новая сделка", async () => {
    const p = await product(2);
    const r = await repair([[p, 1]]);
    await work();
    await cancelRepair(r);
    fake.after.set("/saleCancel", () => reopenRepair(r));
    await work();
    await work();
    expect((await dealsOf(r)).map((s) => s.state)).toEqual(["canceled", "reserve"]);
    await pass();
    expect(await stock(p)).toMatchObject({ onHand: 2, available: 1 });
  }, 30_000);

  it("по сделке CRM идёт второй наряд: отмена первого детали не освобождает", async () => {
    const p = await product(2);
    const r = await repair([[p, 1]]);
    await db.repairOrder.create({ data: { dealId: r.dealId, dateTime: new Date() } });
    await work();
    await cancelRepair(r);
    await work();
    expect((await dealsOf(r))[0].state).toBe("reserve");
  }, 30_000);

  it("наряд: сделку отменили в Bazon — деталь держит сайт и говорит об этом", async () => {
    const p = await product(2);
    const r = await repair([[p, 1]]);
    await work();
    fake.unreserve((await dealsOf(r))[0], "canceled");
    await work();
    await pass();
    expect((await rowsOf(r))[0]).toMatchObject({ status: "CANCELED", message: expect.stringContaining("ещё нужны") });
    expect(await stock(p)).toMatchObject({ onHand: 2, available: 1 });
    await closeRepair(r);
    expect(await pendingOf(p)).toMatchObject([{ sale: null }]);
    fake.products.get(p)!.amount -= 1;
    await pass();
    expect(await pendingOf(p)).toEqual([]);
  }, 30_000);

  it("закрытый наряд удалили вместе со сделкой CRM: выдача в Bazon закрывает бронь", async () => {
    const p = await product(2);
    const r = await repair([[p, 1]]);
    await work();
    await closeRepair(r);
    await tx(async (t) => {
      await holds.releaseDeals(t, [r.dealId]);
      await t.deal.delete({ where: { id: r.dealId } });
    });
    await work();
    expect((await rowsOf(r))[0]).toMatchObject({ status: "OPEN", cancelRequested: false });
    fake.issue((await dealsOf(r))[0]);
    await work();
    await pass();
    expect(await pendingOf(p)).toEqual([]);
    expect(await stock(p)).toMatchObject({ onHand: 1, available: 1 });
  }, 30_000);

  it("детали заказа с сайта, повторённые в смете, во вторую сделку не попадают", async () => {
    const p = await product(5);
    const id = await order([[p, 1]]);
    const { dealId } = await db.partShipment.findUnique({ where: { id } });
    const est = await db.estimate.create({
      data: { dealId, stage: "APPROVED", estimateLines: { create: [{ type: "PART", description: "x", qty: 1, partId: await partId(p) }] } },
    });
    await tx((t) => holds.holdEstimateParts(t, est.id));
    expect(await tx((t) => queue.queueEstimateSale(t, est.id))).toBe(false);
  }, 30_000);

  it("повторное согласование той же сметы вторую сделку не заводит", async () => {
    const p = await product(5);
    const r = await repair([[p, 1]]);
    await tx((t) => queue.queueEstimateSale(t, r.estId));
    await work();
    await tx((t) => queue.queueEstimateSale(t, r.estId));
    await work();
    expect(await dealsOf(r)).toHaveLength(1);
  }, 30_000);

  it("наряды закрывают и отменяют, пока воркер работает: без взаимной блокировки", async () => {
    const [a, b] = [await product(9), await product(9)];
    const list = [];
    for (let i = 0; i < 3; i++) list.push(await repair([[a, 1], [b, 1]]));
    await work();
    for (const r of list) fake.issue((await dealsOf(r))[0]);
    await Promise.all([work(), ...list.map((r) => closeRepair(r))]);
    await work();
    await pass();
    for (const p of [a, b]) {
      expect(await stock(p)).toMatchObject({ onHand: 6, available: 6 });
      expect(await pendingOf(p)).toEqual([]);
    }
    const more = [];
    for (let i = 0; i < 3; i++) more.push(await repair([[b, 1], [a, 1]]));
    await Promise.all([work(), ...more.map((r) => cancelRepair(r))]);
    await work();
    await pass();
    for (const p of [a, b]) expect(await stock(p)).toMatchObject({ onHand: 6, available: 6 });
  }, 30_000);

  it("из сделки выдали меньше, чем в смете: остаток ждёт отдельно, количество не раздувается", async () => {
    const p = await product(9);
    const r = await repair([[p, 3]]);
    await work();
    const s = (await dealsOf(r))[0];
    s.items[0].amount = 2;
    fake.products.get(p)!.reserved -= 1;
    fake.issue(s);
    await work();
    await pass();
    expect(await stock(p)).toMatchObject({ onHand: 7, available: 6 });
    expect(await closeRepair(r)).toMatchObject([{ qty: 1 }]);
    expect(await stock(p)).toMatchObject({ onHand: 7, available: 6 });
  }, 30_000);

  it("наряд закрыли, пока сделка ещё создаётся: просим не списывать руками; сделка остановилась — просим списать", async () => {
    const p = await product(3);
    const r = await repair([[p, 1]]);
    expect(await closeRepair(r)).toMatchObject([{ saleId: expect.any(String) }]);
    expect(await pendingOf(p)).toMatchObject([{ sale: "" }]);
    fake.faults.set("/saleCreate", { status: 409, message: "Включён ручной учёт остатков" });
    await work();
    expect(await pendingOf(p)).toMatchObject([{ sale: null }]);
  }, 30_000);

  it("наряд закрыли, когда резерв уже уменьшил остаток, а сайт о нём не знает: деталь не освобождается", async () => {
    const p = await product(1);
    const r = await repair([[p, 1]]);
    fake.faults.set("/saleReserve", "lost");
    await work(false);
    await db.part.update({ where: { id: await partId(p) }, data: { onHand: 0 } });
    await closeRepair(r);
    clockOffset += 5 * 60_000;
    await work();
    expect((await dealsOf(r))[0].state).toBe("reserve");
    await pass();
    expect(await stock(p)).toMatchObject({ onHand: 1, available: 0 });
    fake.issue((await dealsOf(r))[0]);
    await work();
    await pass();
    expect(await stock(p)).toMatchObject({ onHand: 0, available: 0 });
  }, 30_000);

  it("детали не было в Bazon, а наряд закрыли: менеджер узнаёт, что приход надо сразу списать", async () => {
    const p = await product(0);
    const r = await repair([[p, 1]]);
    await work();
    expect(await closeRepair(r)).toMatchObject([{ saleId: null, missing: true }]);
  }, 30_000);

  it("нет права на свою цену: сделка создаётся по цене Bazon, наша цена — в комментарии", async () => {
    const p = await product(3);
    const r = await repair([[p, 1, 700]]);
    fake.faults.set("/saleCreate", { status: 403, message: "нужно право на скидку" });
    await work();
    const deals = await dealsOf(r);
    expect(deals).toHaveLength(1);
    expect(deals[0]).toMatchObject({ state: "reserve", comment: expect.stringMatching(/700\s₽/) });
    expect(deals[0].items[0]).not.toHaveProperty("cost");
  }, 30_000);

  it("списание подтвердили руками, пока сделка создавалась: лишняя сделка отменяется сама", async () => {
    const p = await product(3);
    const r = await repair([[p, 1]]);
    await closeRepair(r);
    const [pending] = await pendingOf(p);
    fake.after.set("/saleReserve", async () => {
      await tx((t) => holds.confirmWriteOff(t, pending.id));
    });
    await work();
    await work();
    expect((await dealsOf(r)).map((s) => s.state)).toEqual(["canceled"]);
  }, 30_000);

  it("заказ, созданный из сметы, отменили: детали сметы свободны, сделка отменена", async () => {
    const p = await product(3);
    const r = await repair([[p, 1]]);
    await db.repairOrder.delete({ where: { id: r.roId } });
    const o = await db.partShipment.create({
      data: { userId, dealId: r.dealId, total: 0, contactName: "к", contactPhone: "+79110000001", contactEmail: "b@test.local" },
    });
    await work();
    await setStatus(o.id, "CANCELLED");
    await work();
    await pass();
    expect((await dealsOf(r))[0].state).toBe("canceled");
    expect(await stock(p)).toMatchObject({ onHand: 3, available: 3 });
  }, 30_000);

  it("в заказе есть товар не из Bazon: сделка не считается неполной", async () => {
    const p = await product(3);
    const own = (await db.part.create({ data: { slug: "own-2", article: "OWN2", sku: "OWN2", name: "Своя", price: 1, onHand: 5 } })).id;
    const id = await order([[p, 1]]);
    await db.partHold.create({ data: { sourceType: "ORDER", sourceId: id, partId: own, qty: 1, saleId: (await row(id)).id } });
    await work();
    await work();
    expect(await row(id)).toMatchObject({ status: "OPEN", message: null });
  }, 30_000);

  it("смету сняли, когда часть деталей уже отдана: сделка остаётся, чтобы её выдать", async () => {
    const [a, b] = [await product(3), await product(3)];
    const r = await repair([[a, 1], [b, 1]]);
    await work();
    await db.partHold.updateMany({ where: { partId: await partId(a) }, data: { status: "AWAITING_WRITE_OFF", issuedAt: new Date() } });
    await tx((t) => holds.releaseEstimateParts(t, r.estId));
    await work();
    expect((await dealsOf(r))[0].state).toBe("reserve");
    expect(await pendingOf(a)).toHaveLength(1);
  }, 30_000);

  it("пробная сделка: создаёт, резервирует и отменяет; при отказе в резерве за собой убирает", async () => {
    const p = await product(1);
    const trial = async (trialId: string) =>
      sales.withBazonLease(deps(), await conn(), (api, s) => sales.runTrialSale(api, { productId: p, storageIds: s.storageIds, trialId, now: new Date() }));
    expect(await trial("t1")).toMatchObject({ ok: true, error: null });
    expect(fake.saleOf("t1")[0].state).toBe("canceled");
    expect(fake.free(p)).toBe(1);
    fake.faults.set("/saleReserve", { status: 403, message: "нет прав" });
    expect(await trial("t2")).toMatchObject({ ok: false });
    expect(fake.saleOf("t2")[0].state).toBe("canceled");
    // Ответ потерян — сделку находим и отменяем, не бросаем.
    fake.faults.set("/saleCreate", "lost");
    expect(await trial("t3")).toMatchObject({ ok: true });
    expect(fake.saleOf("t3")[0].state).toBe("canceled");
    fake.faults.set("/saleCancel", { status: 409, message: "нельзя" });
    expect((await trial("t4")) as object).toMatchObject({ ok: false, error: expect.stringContaining("вручную") });
  }, 30_000);
});

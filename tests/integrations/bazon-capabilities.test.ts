import { afterEach, describe, expect, it, vi } from "vitest";

import {
  accountingVerdict,
  capabilitiesDue,
  probeBazonCapabilities,
  readCapabilities,
  refreshCapabilities,
  type BazonRead,
} from "@/lib/integrations/bazon/capabilities";
import { BazonError } from "@/lib/integrations/bazon/client";

const NOW = new Date("2027-01-02T10:00:00.000Z");

type Answer = unknown | ((params: Record<string, unknown>) => unknown);

function fakeBazon(answers: Record<string, Answer>) {
  const calls: Array<{ path: string; params: Record<string, unknown> }> = [];
  const get: BazonRead = async (path, params = {}) => {
    calls.push({ path, params });
    const a = path in answers ? answers[path] : { found: 0 };
    const value = typeof a === "function" ? a(params) : a;
    if (value instanceof Error) throw value;
    return value;
  };
  return { get, calls };
}

const sales = (byState: Record<string, number>) => (p: Record<string, unknown>) => ({ found: byState[(p.states as string[])[0]] ?? 0 });
const change = (amount: number, over: Record<string, unknown> = {}) => ({ amount, operation_type: "sale_issue", ...over });

afterEach(() => vi.restoreAllMocks());

describe("проверка возможностей Bazon", () => {
  it("видит работу сделками и различает, чем уменьшали остаток", async () => {
    const { get, calls } = fakeBazon({
      "/getSales": sales({ issued: 7, draft: 2 }),
      "/getInventoryChanges": {
        found: 4,
        changes: [
          change(-1, { document_type: "sale", document_id: 5 }),
          change(-1, { document_type: "writeoff", document_id: 6, operation_type: "writeoff" }),
          change(-2, { document_id: 0, operation_type: "manual" }),
          change(3, { document_type: "income", document_id: 7, operation_type: "income" }),
        ],
      },
    });
    const c = await probeBazonCapabilities(get, NOW);
    expect(c.sales).toEqual({ issued: 7, draft: 2 });
    expect(c.outflow).toEqual({ bySale: 1, byOther: 1, noDocument: 1, sampled: 4, found: 4 });
    expect(c.operations).toEqual({ sale_issue: 1, writeoff: 1, manual: 1, income: 1 });
    expect(accountingVerdict(c)).toBe("DEALS");
    // Время — как требует Bazon: без Z и миллисекунд.
    expect(calls[0].params.min_created_at).toBe("2026-10-04T10:00:00");
  });

  it("ручной учёт: сделок нет, остаток уменьшают без документа", () => {
    const outflow = { bySale: 0, byOther: 0, noDocument: 3, sampled: 3, found: 3 };
    expect(accountingVerdict({ sales: {}, outflow })).toBe("MANUAL");
    expect(accountingVerdict({ sales: { draft: 4, canceled: 1 }, outflow })).toBe("MANUAL");
    // Нет прав на сделки — судить не о чем.
    expect(accountingVerdict({ sales: null, outflow })).toBe("UNKNOWN");
    expect(accountingVerdict({ sales: {}, outflow: null })).toBe("UNKNOWN");
  });

  it("закрытый правами метод не мешает остальным, сбой отличается от запрета", async () => {
    const { get } = fakeBazon({
      "/getSales": new BazonError("FORBIDDEN", 403, null, "нет прав"),
      "/getReceipts": new BazonError("TRANSIENT", 503, null, "сбой"),
      "/getOrders": { found: 12 },
    });
    const c = await probeBazonCapabilities(get, NOW);
    expect(c.sales).toBeNull();
    expect(c.denied).toEqual(["getSales"]);
    expect(c.failed).toEqual(["getReceipts"]);
    expect(c.counts).toMatchObject({ payments: 12, receipts: null });
  });

  it("личные данные клиентов и сотрудников не сохраняются и не попадают в журнал", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const person = { id: 1, name: "Иван Секретный", phone: "+79990001122", email: "secret@example.com" };
    const { get } = fakeBazon({
      "/getContractors": { found: 1, contractors: [person] },
      "/getUsers": { users: [person] },
      "/getCarsrcs": { found: 1, carsrcs: [{ id: 1, vin: "WDB4630001X000001", generation_id: 5, year: "2015", note: "внутреннее" }] },
      "/getPaysources": { paysources: [{ id: 1, name: "Карта Альфа" }] },
    });
    const saved: unknown[] = [];
    await refreshCapabilities(get, null, NOW, async (v) => saved.push(v));
    const text = JSON.stringify(saved) + JSON.stringify(info.mock.calls);
    for (const secret of ["Секретный", "9990001122", "secret@", "WDB463", "внутреннее"]) expect(text).not.toContain(secret);
    expect(JSON.stringify(info.mock.calls)).not.toContain("Альфа");
    expect(readCapabilities(saved[0])?.counts).toMatchObject({ contractors: 1, users: 1 });
    expect(readCapabilities(saved[0])?.donors).toEqual({ found: 1, sampled: 1, withGeneration: 1, withYear: 1, withVin: 1 });
  });

  it("Bazon просит притормозить: останавливается, прежний результат цел, повтор через час", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { get: ok } = fakeBazon({});
    const previous = { ...(await probeBazonCapabilities(ok, new Date(NOW.getTime() - 25 * 3_600_000))) };
    expect(capabilitiesDue(previous, NOW)).toBe(true);
    const { get, calls } = fakeBazon({ "/getSales": new BazonError("RATE_LIMIT", 429, null, "медленнее") });
    let saved: unknown = null;
    await refreshCapabilities(get, previous, NOW, async (v) => (saved = v));
    expect(calls).toHaveLength(1);
    expect(readCapabilities(saved)?.checkedAt).toBe(previous.checkedAt);
    expect(capabilitiesDue(saved, new Date(NOW.getTime() + 30 * 60_000))).toBe(false);
    expect(capabilitiesDue(saved, new Date(NOW.getTime() + 61 * 60_000))).toBe(true);
  });

  it("повторяет раз в сутки", async () => {
    const { get } = fakeBazon({});
    const c = await probeBazonCapabilities(get, NOW);
    expect(capabilitiesDue(null, NOW)).toBe(true);
    expect(capabilitiesDue(c, new Date(NOW.getTime() + 3_600_000))).toBe(false);
    expect(capabilitiesDue(c, new Date(NOW.getTime() + 24 * 3_600_000))).toBe(true);
  });
});

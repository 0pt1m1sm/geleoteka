import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { DumpManifest } from "@/lib/backup/dump";
import { runBackup } from "@/lib/backup/run";
import { seal, unseal } from "@/lib/backup/seal";
import type { BackupStore } from "@/lib/backup/storage";

let lockOk = true;
vi.mock("pg", () => ({
  Client: class {
    on(): void {}
    async connect(): Promise<void> {}
    async end(): Promise<void> {}
    async query(): Promise<{ rows: Array<{ ok: boolean }> }> {
      return { rows: [{ ok: lockOk }] };
    }
  },
}));

const key = randomBytes(32);
const old = ["2026-12-28", "2026-12-29", "2026-12-30"].map((d) => `daily/${d}T00-17-00Z.sql.gz.enc`);
const now = new Date("2026-12-31T00:17:00Z");

function memoryStore(initial: string[] = []): BackupStore & { files: Map<string, Buffer>; removed: string[] } {
  const files = new Map<string, Buffer>(initial.map((k) => [k, Buffer.from("old")]));
  const removed: string[] = [];
  return {
    files,
    removed,
    list: async (p) => [...files.keys()].filter((k) => k.startsWith(p)).sort(),
    put: async (k, d) => void files.set(k, d),
    get: async (k) => files.get(k) as Buffer,
    copy: async (a, b) => void files.set(b, files.get(a) as Buffer),
    remove: async (k) => {
      removed.push(k);
      files.delete(k);
    },
  };
}

function dumpOf(rows: Record<string, number>) {
  return async function* (): AsyncGenerator<Buffer, DumpManifest> {
    yield Buffer.from("SELECT 1;\n");
    return { createdAt: "", migrations: 1, tables: rows, totalRows: Object.values(rows).reduce((a, b) => a + b, 0) };
  };
}
const run = (store: BackupStore, rows: Record<string, number> = { User: 2 }) =>
  runBackup({ store, key, databaseUrl: "x", now, dump: dumpOf(rows) });

beforeEach(() => {
  lockOk = true;
});

describe("ротация резервных копий", () => {
  it("четвёртая копия вытесняет самую старую, остаётся три", async () => {
    const store = memoryStore(old);
    const res = await run(store);
    expect(res).toMatchObject({ status: "done", copies: 3, removed: 1 });
    expect([...store.files.keys()].sort()).toEqual([old[1], old[2], "daily/2026-12-31T00-17-00Z.sql.gz.enc"]);
  });

  it("второй вызов в тот же день ничего не делает", async () => {
    const store = memoryStore(old);
    await run(store);
    const before = [...store.files.keys()];
    expect(await run(store)).toMatchObject({ status: "skipped", reason: "already-done-today" });
    expect([...store.files.keys()]).toEqual(before);
  });

  it("параллельный запуск уступает", async () => {
    lockOk = false;
    const store = memoryStore(old);
    expect(await run(store)).toMatchObject({ status: "skipped", reason: "already-running" });
    expect([...store.files.keys()]).toEqual(old);
  });

  it.each([
    ["пустая выгрузка", (s: ReturnType<typeof memoryStore>) => run(s, {})],
    ["нет пользователей", (s: ReturnType<typeof memoryStore>) => run(s, { User: 0, Tenant: 1 })],
    [
      "хранилище испортило файл",
      (s: ReturnType<typeof memoryStore>) => {
        s.put = async (k, d) => {
          const bad = Buffer.from(d);
          bad[bad.length - 20] ^= 1;
          s.files.set(k, bad);
        };
        return run(s);
      },
    ],
    [
      "хранилище вернуло чужую копию",
      async (s: ReturnType<typeof memoryStore>) => {
        const other = await seal((async function* () { yield Buffer.from("другое"); })(), key);
        s.get = async () => other.data;
        return run(s);
      },
    ],
    [
      "копирование не состоялось",
      (s: ReturnType<typeof memoryStore>) => {
        s.copy = async () => { throw new Error("backup: нет"); };
        return run(s);
      },
    ],
  ])("сбой (%s) — ни одна старая копия не удалена", async (_name, act) => {
    const store = memoryStore(old);
    await expect(act(store)).rejects.toThrow();
    expect(store.removed.filter((k) => k.startsWith("daily/"))).toEqual([]);
    expect([...store.files.keys()].filter((k) => k.startsWith("daily/"))).toEqual(old);
  });
});

describe("шифрование копии", () => {
  it("туда и обратно, чужой ключ и обрезка — ошибка", async () => {
    const text = Buffer.from("Привет ".repeat(50_000));
    const s = await seal((async function* () { yield text; })(), key);
    expect(s.data.includes(Buffer.from("Привет"))).toBe(false);
    expect((await unseal(s.data, key)).sha256).toBe(s.sha256);
    await expect(unseal(s.data, randomBytes(32))).rejects.toThrow();
    await expect(unseal(s.data.subarray(0, s.data.length - 1), key)).rejects.toThrow();
  });
});

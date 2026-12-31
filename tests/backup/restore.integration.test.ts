import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { dumpDatabase, type DumpManifest } from "@/lib/backup/dump";
import { liveDatabaseUrl } from "../helpers/live-db";

/**
 * Копия, которую не восстанавливали, — не копия. Две базы с настоящими
 * миграциями: из первой выгружаем, во вторую льём через psql и сравниваем
 * содержимое КАЖДОЙ таблицы.
 *
 * Обе базы принадлежат обычной роли: суперпользователь обходит RLS, и на нём
 * тест был бы зелёным, даже если выгрузка не видит ни строки.
 */
const id = `${process.pid}_${Date.now()}`;
const role = `backup_role_${id}`;
const src = `backup_src_${id}`;
const dst = `backup_dst_${id}`;
const base = liveDatabaseUrl();
const dir = mkdtempSync(path.join(tmpdir(), "backup-test-"));

function urlFor(database: string, user?: string, options?: string): string {
  const url = new URL(base);
  url.pathname = `/${database}`;
  url.searchParams.delete("schema");
  if (user) {
    url.username = user;
    url.password = "backup-test";
  }
  if (options) url.search = `?options=${encodeURIComponent(options)}`;
  return url.toString();
}

async function withClient<T>(url: string, fn: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

async function dumpTo(file: string): Promise<DumpManifest> {
  // Как на проде: соединение приходит с арендатором, а не с лазом.
  return withClient(urlFor(src, role, "-c app.tenant_id=nobody"), async (c) => {
    const gen = dumpDatabase(c, new Date());
    const chunks: Buffer[] = [];
    for (;;) {
      const step = await gen.next();
      if (step.done) {
        writeFileSync(file, Buffer.concat(chunks));
        return step.value;
      }
      chunks.push(step.value);
    }
  });
}

const restore = (file: string): string =>
  execFileSync("psql", ["-X", "-q", "-d", urlFor(dst, role), "-f", file], { encoding: "utf8", stdio: "pipe" });

async function digests(database: string): Promise<Record<string, string>> {
  return withClient(urlFor(database), async (c) => {
    const tables = await c.query<{ t: string }>(
      `SELECT relname AS t FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relname <> '_prisma_migrations' ORDER BY 1`,
    );
    const out: Record<string, string> = {};
    for (const { t } of tables.rows) {
      const r = await c.query<{ d: string }>(
        `SELECT count(*) || ':' || coalesce(md5(string_agg(x::text, '|' ORDER BY x::text COLLATE "C")), '') AS d FROM public."${t}" x`,
      );
      out[t] = r.rows[0].d;
    }
    return out;
  });
}

async function shape(database: string): Promise<unknown> {
  return withClient(urlFor(database), async (c) => ({
    fk: (await c.query(`SELECT conrelid::regclass::text t, conname, pg_get_constraintdef(oid) d, convalidated FROM pg_constraint WHERE contype = 'f' ORDER BY 1, 2`)).rows,
    rls: (await c.query(`SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' ORDER BY 1`)).rows,
    seq: (await c.query(`SELECT sequencename, last_value FROM pg_sequences ORDER BY 1`)).rows,
  }));
}

beforeAll(async () => {
  await withClient(base, async (c) => {
    await c.query(`CREATE ROLE ${role} LOGIN PASSWORD 'backup-test' NOSUPERUSER NOBYPASSRLS`);
    await c.query(`GRANT ${role} TO CURRENT_USER`);
    for (const d of [src, dst]) await c.query(`CREATE DATABASE ${d} OWNER ${role}`);
  });
  for (const d of [src, dst]) {
    // Лаз нужен миграциям с данными: под политикой обычная роль их не запишет.
    const DATABASE_URL = urlFor(d, role, "-c app.rls_bypass=on");
    execFileSync("npx", ["prisma", "migrate", "deploy"], { env: { ...process.env, DATABASE_URL }, stdio: "pipe" });
  }
  await withClient(urlFor(src), async (c) => {
    const t = (await c.query<{ id: string }>(`SELECT id FROM "Tenant" LIMIT 1`)).rows[0].id;
    // Всё, на чём ломается самодельный экспорт: двоичные данные, табы, переводы
    // строк, обратный слеш, «\\.», кавычки, пустая строка против NULL.
    await c.query(
      `INSERT INTO "User" (id, "tenantId", email, phone, name, "updatedAt") VALUES ('u1', $1, 'a@b.c', '1', $2, now()), ('u2', $1, 'd@e.f', '2', '', now())`,
      [t, "Иван\t\"Гелик\"\n\\.\n\\N 'x' \\"],
    );
    await c.query(
      `INSERT INTO "UploadedImage" (id, "tenantId", bytes, "mimeType", width, height, size, "createdById") VALUES ('i1', $1, $2, 'image/png', 1, 1, 200000, 'u1')`,
      [t, randomBytes(200_000)],
    );
    await c.query(`SELECT setval('"Deal_number_seq"', 41)`);
  });
}, 180_000);

afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  await withClient(base, async (c) => {
    for (const d of [src, dst]) await c.query(`DROP DATABASE IF EXISTS ${d} WITH (FORCE)`);
    await c.query(`DROP ROLE IF EXISTS ${role}`);
  });
}, 60_000);

describe("резервная копия на живой базе", () => {
  it("восстанавливается один в один и не пускает повтор поверх данных", async () => {
    const file = path.join(dir, "a.sql");
    const manifest = await dumpTo(file);
    expect(manifest.tables.User).toBe(2);

    const before = await shape(src);
    restore(file);
    expect(await digests(dst)).toEqual(await digests(src));
    expect(await shape(dst)).toEqual(before);

    expect(() => restore(file)).toThrow(/уже есть пользователи/);
  }, 120_000);

  it("политика без лаза — отказ, а не тихая пустая копия", async () => {
    await withClient(urlFor(src), (c) =>
      c.query(`DROP POLICY tenant_isolation ON "User"; CREATE POLICY tenant_isolation ON "User" USING ("tenantId" = current_setting('app.tenant_id', true))`),
    );
    await expect(dumpTo(path.join(dir, "b.sql"))).rejects.toThrow(/политика не пропускает/);
  }, 60_000);
});

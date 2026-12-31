import type { Client } from "pg";
import { to as copyTo } from "pg-copy-streams";

/**
 * Полная выгрузка базы в обычный SQL-файл, который восстанавливает psql.
 *
 * Почему не pg_dump: в контейнере приложения его нет, а снаружи до базы не
 * достучаться (файрвол). Схему файл не содержит — она живёт в миграциях, их
 * список записан внутрь, и восстановление на другую схему откажется работать.
 */

export interface DumpManifest {
  createdAt: string;
  migrations: number;
  tables: Record<string, number>;
  totalRows: number;
}

const MIGRATIONS_TABLE = "_prisma_migrations";

const ident = (name: string): string => `"${name.replace(/"/g, '""')}"`;
const literal = (value: string): string => `'${value.replace(/'/g, "''")}'`;

async function names(client: Client, sql: string): Promise<string[]> {
  const res = await client.query<{ name: string }>(sql);
  return res.rows.map((r) => r.name);
}

/**
 * Политики изоляции отдают ноль строк БЕЗ ошибки, если лаз не сработал: копия
 * получилась бы пустой и «успешной». Поэтому до выгрузки проверяем, что каждая
 * политика действительно пропускает через app.rls_bypass.
 */
async function assertSeesEverything(client: Client): Promise<void> {
  const blind = await names(
    client,
    `SELECT tablename || '.' || policyname AS name FROM pg_policies
      WHERE schemaname = 'public'
        AND (permissive <> 'PERMISSIVE' OR coalesce(qual, '') NOT LIKE '%app.rls_bypass%')`,
  );
  const unreachable = await names(
    client,
    `SELECT c.relname AS name FROM pg_class c
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND c.relrowsecurity
        AND NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid)`,
  );
  const bad = [...blind, ...unreachable];
  if (bad.length > 0) {
    throw new Error(`backup: политика не пропускает выгрузку целиком: ${bad.join(", ")}`);
  }
}

function preamble(migrations: string[], tables: string[]): string {
  const expected = `ARRAY[${migrations.map(literal).join(", ")}]::text[]`;
  return `-- Резервная копия Geleoteka. Восстановление: docs/runbooks/backup.md
\\set ON_ERROR_STOP on
BEGIN;
SET LOCAL client_encoding = 'UTF8';
SET LOCAL standard_conforming_strings = on;
SET LOCAL app.rls_bypass = 'on';

DO $guard$
DECLARE actual text[];
BEGIN
  SELECT coalesce(array_agg(DISTINCT migration_name ORDER BY migration_name), '{}') INTO actual
    FROM public.${ident(MIGRATIONS_TABLE)} WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;
  IF NOT (actual @> ${expected} AND actual <@ ${expected}) THEN
    RAISE EXCEPTION 'Схема базы не та, с которой снята копия. Возьмите код на дату копии и примените миграции.';
  END IF;
  IF EXISTS (SELECT 1 FROM public."User") AND coalesce(current_setting('backup.overwrite', true), '') <> 'on' THEN
    RAISE EXCEPTION 'В базе уже есть пользователи. Восстанавливайте в пустую базу.';
  END IF;
END
$guard$;

CREATE TEMP TABLE _backup_fk ON COMMIT DROP AS
  SELECT conrelid::regclass::text AS tbl, conname::text AS name, pg_get_constraintdef(oid) AS def
    FROM pg_constraint WHERE contype = 'f' AND connamespace = 'public'::regnamespace AND conparentid = 0;
CREATE TEMP TABLE _backup_rls ON COMMIT DROP AS
  SELECT oid::regclass::text AS tbl FROM pg_class
   WHERE relnamespace = 'public'::regnamespace AND relforcerowsecurity;
DO $prep$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM _backup_fk LOOP EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.tbl, r.name); END LOOP;
  FOR r IN SELECT * FROM _backup_rls LOOP EXECUTE format('ALTER TABLE %s NO FORCE ROW LEVEL SECURITY', r.tbl); END LOOP;
END
$prep$;
TRUNCATE ${tables.map((t) => `public.${ident(t)}`).join(", ")};

`;
}

function epilogue(rows: Record<string, number>): string {
  const checks = Object.entries(rows)
    .map(([t, n]) => `  SELECT count(*) INTO n FROM public.${ident(t)}; IF n <> ${n} THEN RAISE EXCEPTION 'Таблица %: строк %, должно быть ${n}', ${literal(t)}, n; END IF;`)
    .join("\n");
  return `
DO $finish$
DECLARE r record; n bigint;
BEGIN
${checks}
  FOR r IN SELECT * FROM _backup_fk LOOP EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I %s', r.tbl, r.name, r.def); END LOOP;
  FOR r IN SELECT * FROM _backup_rls LOOP EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', r.tbl); END LOOP;
END
$finish$;
COMMIT;
`;
}

/**
 * Отдаёт SQL кусками; возвращает опись. Всё читается одной транзакцией
 * REPEATABLE READ — копия соответствует одному моменту, а не размазана.
 */
export async function* dumpDatabase(client: Client, now: Date): AsyncGenerator<Buffer, DumpManifest> {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await client.query("SET LOCAL app.rls_bypass = 'on'");
    // Имя без схемы и формат значений не должны зависеть от настроек роли.
    await client.query("SET LOCAL search_path = public, pg_catalog");
    await client.query("SET LOCAL client_encoding = 'UTF8'");
    await assertSeesEverything(client);

    const migrations = await names(
      client,
      `SELECT DISTINCT migration_name AS name FROM ${ident(MIGRATIONS_TABLE)}
        WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY 1`,
    );
    const tables = await names(
      client,
      `SELECT relname AS name FROM pg_class
        WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relname <> '${MIGRATIONS_TABLE}' ORDER BY 1`,
    );
    if (tables.length === 0) throw new Error("backup: в базе нет таблиц");

    yield Buffer.from(preamble(migrations, tables));

    const rows: Record<string, number> = {};
    for (const table of tables) {
      const columns = await names(
        client,
        `SELECT attname AS name FROM pg_attribute
          WHERE attrelid = ${literal(`public.${ident(table)}`)}::regclass AND attnum > 0
            AND NOT attisdropped AND attgenerated = '' ORDER BY attnum`,
      );
      const target = `public.${ident(table)} (${columns.map(ident).join(", ")})`;
      yield Buffer.from(`COPY ${target} FROM stdin;\n`);
      // SELECT, а не имя таблицы: так политика и проекция работают одинаково для всех.
      const stream = client.query(copyTo(`COPY (SELECT ${columns.map(ident).join(", ")} FROM public.${ident(table)}) TO STDOUT`));
      for await (const chunk of stream) yield chunk as Buffer;
      rows[table] = stream.rowCount;
      yield Buffer.from("\\.\n\n");
    }

    const seqs = await client.query<{ name: string; last_value: string | null }>(
      `SELECT sequencename AS name, last_value::text FROM pg_sequences WHERE schemaname = 'public' ORDER BY 1`,
    );
    for (const s of seqs.rows) {
      const regclass = literal(`public.${ident(s.name)}`);
      yield Buffer.from(
        s.last_value === null
          ? `ALTER SEQUENCE public.${ident(s.name)} RESTART;\n`
          : `SELECT pg_catalog.setval(${regclass}, ${s.last_value}, true);\n`,
      );
    }

    yield Buffer.from(epilogue(rows));
    return {
      createdAt: now.toISOString(),
      migrations: migrations.length,
      tables: rows,
      totalRows: Object.values(rows).reduce((a, b) => a + b, 0),
    };
  } finally {
    await client.query("ROLLBACK").catch(() => {});
  }
}

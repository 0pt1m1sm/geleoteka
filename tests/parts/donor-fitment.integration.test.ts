import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { PrismaClient } from "@/app/generated/prisma/client";
import { liveDatabaseUrl } from "../helpers/live-db";

vi.mock("server-only", () => ({}));

/**
 * Совместимость по донору на ЖИВОЙ базе: донор б/у детали из Bazon → строки
 * PartTrim (source = DONOR) → фильтр каталога по машине находит деталь.
 *
 * Главное, что охраняется: ручная совместимость (MANUAL) не стирается и не
 * дублируется пересчётом, а ручное сохранение карточки не стирает донорскую;
 * повторный пересчёт без изменений ничего не пишет.
 *
 * Своя схема в локальной базе, настоящие миграции, после прогона — снос.
 */
const schema = `donor_fitment_test_${process.pid}_${Date.now()}`;

function urlForSchema(base: string, name: string): string {
  const url = new URL(base);
  url.searchParams.set("schema", name);
  return url.toString();
}

/* eslint-disable @typescript-eslint/no-explicit-any -- Prisma-клиент без типов */
let admin: PrismaClient;
let client: PrismaClient;
let db: any;
let tenantId: string;
let connectionId: string;
let fitment: typeof import("@/lib/parts/donor-fitment-sync");
let trims: typeof import("@/lib/parts/part-trims");

const gen: Record<string, { id: string; defaultTrim: string }> = {};
let w463Specific = "";
let seq = 0;

async function externalPart(donor: { mark?: string; model?: string; body?: string; year?: string } | null): Promise<string> {
  seq += 1;
  const attributes = donor
    ? [
        { key: "carsrc_mark", label: "Донор: марка", value: donor.mark ?? "" },
        { key: "carsrc_model", label: "Донор: модель", value: donor.model ?? "" },
        { key: "carsrc_body", label: "Донор: кузов", value: donor.body ?? "" },
        { key: "carsrc_year", label: "Донор: год", value: donor.year ?? "" },
      ].filter((r) => r.value)
    : [{ key: "color", label: "Цвет", value: "чёрный" }];
  const part = await db.part.create({
    data: { slug: `donor-${seq}`, article: `A46300000${seq}`, sku: `A46300000${seq}-U1`, name: `Деталь ${seq}`, price: 100, condition: "USED", attributes },
  });
  await db.externalLink.create({ data: { connectionId, entityType: "PART", localId: part.id, externalId: String(9000 + seq) } });
  return part.id;
}

async function rowsOf(partId: string): Promise<Array<{ trimId: string; source: string }>> {
  return db.partTrim.findMany({ where: { partId }, select: { trimId: true, source: true }, orderBy: { trimId: "asc" } });
}

describe.sequential("совместимость по донору на живой базе", () => {
  let p2016 = "";
  let p2020 = "";
  let pNoBody = "";
  let pManualSame = "";
  let pNoDonor = "";
  let pManualOnly = "";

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
    fitment = await import("@/lib/parts/donor-fitment-sync");
    trims = await import("@/lib/parts/part-trims");

    // Справочник: срез G-Class с перекрывающимися годами.
    const mf = await db.manufacturer.create({ data: { slug: "mb-test", name: "Mercedes-Benz" } });
    const model = await db.vehicleModel.create({ data: { slug: "g-class-test", name: "G-Class", manufacturerId: mf.id } });
    for (const [code, from, to] of [["W461", 1985, 2022], ["W463", 1990, 2018], ["W463A", 2018, 2024]] as const) {
      const g = await db.vehicleGeneration.create({ data: { code, yearFrom: from, yearTo: to, modelId: model.id } });
      const t = await db.vehicleTrim.create({ data: { generationId: g.id, code: "all", isDefault: true } });
      gen[code] = { id: g.id, defaultTrim: t.id };
    }
    w463Specific = (await db.vehicleTrim.create({ data: { generationId: gen.W463.id, code: "G500" } })).id;

    const conn = await db.integrationConnection.create({ data: { provider: "BAZON", mode: "READ_APPLY", settings: {} } });
    connectionId = conn.id;

    p2016 = await externalPart({ mark: "Mercedes", model: "G", body: "W463", year: "2016" });
    p2020 = await externalPart({ mark: "Mercedes", model: "G", body: "W463", year: "2020" });
    pNoBody = await externalPart({ mark: "Mercedes", model: "G", year: "2016" });
    pManualSame = await externalPart({ mark: "Mercedes", model: "G", body: "W463", year: "2010" });
    pNoDonor = await externalPart(null);
    // Ручная совместимость там, где донор даст то же самое.
    await db.partTrim.create({ data: { partId: pManualSame, trimId: gen.W463.defaultTrim } });
    // Товар не из Bazon с ручной совместимостью — пересчёт его не касается.
    const manual = await db.part.create({ data: { slug: "manual", article: "A000", sku: "A000", name: "Ручной", price: 1 } });
    pManualOnly = manual.id;
    await db.partTrim.create({ data: { partId: pManualOnly, trimId: gen.W461.defaultTrim } });
  }, 180_000);

  afterAll(async () => {
    await client?.$disconnect();
    if (admin) {
      await admin.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.$disconnect();
    }
  });

  it("донор → поколение по кузову и году; неоднозначное не привязывается", async () => {
    const stats = await fitment.applyDonorFitments(db);
    expect(stats).toMatchObject({ parts: 5, withDonor: 4, linked: 3, unmatched: 1 });
    expect(await rowsOf(p2016)).toEqual([{ trimId: gen.W463.defaultTrim, source: "DONOR" }]);
    expect(await rowsOf(p2020)).toEqual([{ trimId: gen.W463A.defaultTrim, source: "DONOR" }]);
    // Без кузова: 2016 подходит и W461, и W463 — не гадаем.
    expect(await rowsOf(pNoBody)).toEqual([]);
    expect(await rowsOf(pNoDonor)).toEqual([]);
    // Ручная строка та же — вторая не нужна, ручная остаётся ручной.
    expect(await rowsOf(pManualSame)).toEqual([{ trimId: gen.W463.defaultTrim, source: "MANUAL" }]);
    expect(await rowsOf(pManualOnly)).toEqual([{ trimId: gen.W461.defaultTrim, source: "MANUAL" }]);
    // Строки DONOR получили арендатора от шва изоляции.
    const donorRow = await client.partTrim.findFirst({ where: { partId: p2016 } });
    expect(donorRow?.tenantId).toBe(tenantId);
  });

  it("фильтр каталога по машине теперь находит б/у детали", async () => {
    const byGeneration = async (code: string): Promise<string[]> =>
      (
        (await db.part.findMany({
          where: { partTrims: { some: { trim: { generationId: gen[code].id } } } },
          select: { id: true },
        })) as Array<{ id: string }>
      ).map((p) => p.id);
    expect(await byGeneration("W463")).toEqual(expect.arrayContaining([p2016, pManualSame]));
    expect(await byGeneration("W463")).not.toContain(p2020);
    expect(await byGeneration("W463A")).toEqual([p2020]);
    // Конкретная комплектация + «все варианты» поколения — как в app/(public)/parts/page.tsx.
    const byTrim = (await db.part.findMany({
      where: { partTrims: { some: { trimId: { in: [w463Specific, gen.W463.defaultTrim] } } } },
      select: { id: true },
    })) as Array<{ id: string }>;
    expect(byTrim.map((p) => p.id)).toContain(p2016);
  });

  it("повторный пересчёт без изменений ничего не пишет", async () => {
    const stats = await fitment.applyDonorFitments(db);
    expect(stats.changed).toBe(0);
  });

  it("правило владельца: группа без кузова → поколение; группа W463 → «не связывать»", async () => {
    const { donorKey } = await import("@/lib/parts/donor-fitment");
    await db.donorVehicleRule.create({
      data: { donorKey: donorKey({ mark: "Mercedes", model: "G", body: "" }), mark: "Mercedes", model: "G", body: "", generationId: gen.W463.id },
    });
    const none = await db.donorVehicleRule.create({
      data: { donorKey: donorKey({ mark: "Mercedes", model: "G", body: "W463" }), mark: "Mercedes", model: "G", body: "W463" },
    });
    expect(none.tenantId).toBe(tenantId);
    const stats = await fitment.applyDonorFitments(db);
    expect(stats.changed).toBe(3);
    expect(await rowsOf(pNoBody)).toEqual([{ trimId: gen.W463.defaultTrim, source: "DONOR" }]);
    expect(await rowsOf(p2016)).toEqual([]);
    expect(await rowsOf(p2020)).toEqual([]);
    // «Не связывать» снимает только донорские строки — ручная остаётся.
    expect(await rowsOf(pManualSame)).toEqual([{ trimId: gen.W463.defaultTrim, source: "MANUAL" }]);
    await db.donorVehicleRule.delete({ where: { id: none.id } });
    await fitment.applyDonorFitments(db);
    expect(await rowsOf(p2016)).toEqual([{ trimId: gen.W463.defaultTrim, source: "DONOR" }]);
  });

  it("ручное сохранение карточки не стирает донорскую совместимость; явный выбор той же — становится ручным", async () => {
    await trims.replaceManualTrims(db, p2016, [w463Specific]);
    expect(await rowsOf(p2016)).toEqual(
      [
        { trimId: gen.W463.defaultTrim, source: "DONOR" },
        { trimId: w463Specific, source: "MANUAL" },
      ].sort((a, b) => a.trimId.localeCompare(b.trimId)),
    );
    await trims.replaceManualTrims(db, p2016, []);
    expect(await rowsOf(p2016)).toEqual([{ trimId: gen.W463.defaultTrim, source: "DONOR" }]);
    await trims.replaceManualTrims(db, p2016, [gen.W463.defaultTrim]);
    expect(await rowsOf(p2016)).toEqual([{ trimId: gen.W463.defaultTrim, source: "MANUAL" }]);
    expect((await fitment.applyDonorFitments(db)).changed).toBe(0);
  });

  it("товар больше не из Bazon — его донорские строки убираются", async () => {
    await db.externalLink.updateMany({ where: { localId: p2020 }, data: { status: "MISSING" } });
    await fitment.applyDonorFitments(db);
    expect(await rowsOf(p2020)).toEqual([]);
  });
});

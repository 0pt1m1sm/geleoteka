/**
 * Пересчёт совместимости б/у деталей по донору: Part.attributes (донор) +
 * правила владельца (DonorVehicleRule) + справочник кузовов → строки PartTrim
 * с source = DONOR. Правила перевода — lib/parts/donor-fitment.ts.
 *
 * Зовётся после каждого рабочего прохода синхронизации и сразу после
 * сохранения правил в админке. Идемпотентен: пишет только разницу и трогает
 * только свои строки DONOR — совместимость, заданную человеком (MANUAL),
 * не удаляет и не дублирует.
 */

import "server-only";

import { readPartAttributes } from "@/lib/parts/attributes";
import { DONOR_SOURCE } from "@/lib/parts/part-trims";
import {
  donorFromAttributes,
  donorKey,
  resolveFitment,
  type CatalogGeneration,
  type DonorInfo,
  type DonorRule,
  type FitmentResult,
} from "@/lib/parts/donor-fitment";

/* eslint-disable @typescript-eslint/no-explicit-any -- Prisma-клиент без типов (см. geleoteka-conventions) */
type Db = any;

const CHUNK = 1000;

export interface FitmentCatalog {
  generations: CatalogGeneration[];
  /** generationId → id комплектации «все варианты». */
  defaultTrim: Map<string, string>;
}

/** Справочник кузовов для подбора: активные поколения активных моделей. */
export async function loadFitmentCatalog(db: Db): Promise<FitmentCatalog> {
  const rows = (await db.vehicleGeneration.findMany({
    where: { isActive: true, model: { isActive: true } },
    select: {
      id: true,
      code: true,
      yearFrom: true,
      yearTo: true,
      modelId: true,
      model: { select: { name: true, manufacturer: { select: { name: true } } } },
      trims: { where: { isDefault: true }, select: { id: true }, take: 1 },
    },
    orderBy: [{ yearFrom: "asc" }],
  })) as Array<{
    id: string;
    code: string;
    yearFrom: number;
    yearTo: number | null;
    modelId: string;
    model: { name: string; manufacturer: { name: string } };
    trims: Array<{ id: string }>;
  }>;
  const defaultTrim = new Map<string, string>();
  const generations: CatalogGeneration[] = [];
  for (const r of rows) {
    // Без комплектации «все варианты» привязать некуда — такое поколение
    // в подбор не берём (в справочнике её создаёт система).
    if (!r.trims[0]) continue;
    defaultTrim.set(r.id, r.trims[0].id);
    generations.push({
      id: r.id,
      code: r.code,
      yearFrom: r.yearFrom,
      yearTo: r.yearTo,
      modelId: r.modelId,
      modelName: r.model.name,
      manufacturerName: r.model.manufacturer.name,
    });
  }
  return { generations, defaultTrim };
}

export interface StoredDonorRule extends DonorRule {
  id: string;
  donorKey: string;
  mark: string;
  model: string;
  body: string;
}

export async function loadDonorRules(db: Db): Promise<Map<string, StoredDonorRule>> {
  const rows = (await db.donorVehicleRule.findMany({
    select: { id: true, donorKey: true, mark: true, model: true, body: true, modelId: true, generationId: true },
  })) as StoredDonorRule[];
  return new Map(rows.map((r) => [r.donorKey, r]));
}

export interface PartDonor {
  partId: string;
  donor: DonorInfo | null;
}

/** Доноры товаров из внешних систем (только у них есть Part.attributes). */
export async function loadPartDonors(db: Db): Promise<PartDonor[]> {
  const links = (await db.externalLink.findMany({
    where: { entityType: "PART", status: "ACTIVE" },
    select: { localId: true },
  })) as Array<{ localId: string }>;
  const ids = [...new Set(links.map((l) => l.localId))];
  const out: PartDonor[] = [];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const parts = (await db.part.findMany({
      where: { id: { in: ids.slice(i, i + CHUNK) } },
      select: { id: true, attributes: true },
    })) as Array<{ id: string; attributes: unknown }>;
    for (const p of parts) out.push({ partId: p.id, donor: donorFromAttributes(readPartAttributes(p.attributes)) });
  }
  return out;
}

export interface FitmentStats {
  parts: number;
  withDonor: number;
  linked: number;
  unmatched: number;
  /** Товаров, у которых поменялась совместимость по донору. */
  changed: number;
}

export function resolvePartFitment(
  p: PartDonor,
  rules: Map<string, DonorRule>,
  catalog: FitmentCatalog,
): FitmentResult {
  return resolveFitment(p.donor, p.donor ? rules.get(donorKey(p.donor)) : undefined, catalog.generations);
}

export async function applyDonorFitments(db: Db): Promise<FitmentStats> {
  const [catalog, rules, parts] = await Promise.all([loadFitmentCatalog(db), loadDonorRules(db), loadPartDonors(db)]);

  const desired = new Map<string, string>();
  const stats: FitmentStats = { parts: parts.length, withDonor: 0, linked: 0, unmatched: 0, changed: 0 };
  for (const p of parts) {
    if (p.donor) stats.withDonor += 1;
    const r = resolvePartFitment(p, rules, catalog);
    const trimId = r.generationId ? catalog.defaultTrim.get(r.generationId) : undefined;
    if (trimId) {
      desired.set(p.partId, trimId);
      stats.linked += 1;
    } else if (p.donor && r.via !== "rule-none") {
      stats.unmatched += 1;
    }
  }

  // Текущие строки DONOR — все, включая товары, у которых донор пропал или
  // связь с внешней системой снята: их строки тоже надо убрать.
  const existing = (await db.partTrim.findMany({
    where: { source: DONOR_SOURCE },
    select: { partId: true, trimId: true },
  })) as Array<{ partId: string; trimId: string }>;
  const current = new Map<string, Set<string>>();
  for (const row of existing) {
    const set = current.get(row.partId) ?? new Set<string>();
    set.add(row.trimId);
    current.set(row.partId, set);
  }

  // Ручные строки с той же комплектацией: такую связь мы не пишем (её держит
  // человек), и без этого учёта товар считался бы изменённым на каждом проходе.
  const manual = new Set<string>();
  const wanted = [...desired.keys()];
  for (let i = 0; i < wanted.length; i += CHUNK) {
    const rows = (await db.partTrim.findMany({
      where: { source: { not: DONOR_SOURCE }, partId: { in: wanted.slice(i, i + CHUNK) } },
      select: { partId: true, trimId: true },
    })) as Array<{ partId: string; trimId: string }>;
    for (const r of rows) manual.add(`${r.partId}|${r.trimId}`);
  }

  const changed: string[] = [];
  for (const partId of new Set([...current.keys(), ...desired.keys()])) {
    const want = desired.get(partId);
    const have = current.get(partId);
    const same = want
      ? (have?.size === 1 && have.has(want)) || (!have?.size && manual.has(`${partId}|${want}`))
      : !have?.size;
    if (!same) changed.push(partId);
  }
  stats.changed = changed.length;
  if (!changed.length) return stats;

  for (let i = 0; i < changed.length; i += CHUNK) {
    const ids = changed.slice(i, i + CHUNK);
    const rows = ids.flatMap((partId) => {
      const trimId = desired.get(partId);
      return trimId ? [{ partId, trimId, source: DONOR_SOURCE }] : [];
    });
    await db.$transaction(async (tx: Db) => {
      await tx.partTrim.deleteMany({ where: { source: DONOR_SOURCE, partId: { in: ids } } });
      // skipDuplicates: та же комплектация уже задана вручную — ручная строка
      // остаётся как есть, вторая не нужна.
      if (rows.length) await tx.partTrim.createMany({ data: rows, skipDuplicates: true });
    });
  }
  return stats;
}

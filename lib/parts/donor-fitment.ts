/**
 * Донор б/у детали → поколение в нашем справочнике кузовов.
 *
 * Учётная система (Bazon) знает о б/у детали только машину-донора: свободный
 * текст «марка / модель / кузов / год» — «Mercedes / G / W463 / 2016». Фильтр
 * каталога по автомобилю работает по справочнику (модель → поколение →
 * комплектация, связь PartTrim), и без перевода донора в справочник б/у детали
 * в подбор по машине не попадают вовсе.
 *
 * Перевод в два слоя:
 *   1. автоматически — по коду кузова, году и марке; покрывает обычный случай
 *      без участия человека;
 *   2. вручную — владелец для группы доноров «марка|модель|кузов» задаёт
 *      поколение, модель (поколение тогда по году донора) или «не связывать».
 *      Ручное правило всегда главнее автоматики.
 *
 * Деталь привязывается к поколению целиком (комплектация «все варианты»): про
 * двигатель и кузов донора мы знаем недостаточно, чтобы сузить честно.
 *
 * Модуль чистый: без БД, годится и для сервера, и для админки.
 */

export interface DonorInfo {
  mark: string;
  model: string;
  body: string;
  /** Год выпуска донора; null — не указан или не разобран. */
  year: number | null;
}

export interface CatalogGeneration {
  id: string;
  code: string;
  yearFrom: number;
  yearTo: number | null;
  modelId: string;
  modelName: string;
  manufacturerName: string;
}

/** Ручное правило для группы доноров. Оба поля пусты — «не связывать». */
export interface DonorRule {
  modelId: string | null;
  generationId: string | null;
}

export type FitmentVia =
  /** правило владельца: конкретное поколение */
  | "rule-generation"
  /** правило владельца: модель, поколение по году донора */
  | "rule-model"
  /** правило владельца: не связывать */
  | "rule-none"
  /** подобрано автоматически */
  | "auto"
  /** автоматика не справилась (нет данных или несколько вариантов) */
  | "unmatched";

export interface FitmentResult {
  generationId: string | null;
  via: FitmentVia;
  /** Почему не сопоставилось — для админки. */
  reason?: "NO_DONOR" | "NO_BRAND" | "NO_CANDIDATES" | "AMBIGUOUS" | "NO_YEAR_MATCH";
  /** Подходящие поколения при неоднозначности — подсказка владельцу. */
  candidates?: string[];
}

/** Ключи характеристик донора в Part.attributes (см. lib/integrations/bazon/fields.ts). */
export const DONOR_ATTRIBUTE_KEYS = {
  mark: "carsrc_mark",
  model: "carsrc_model",
  body: "carsrc_body",
  year: "carsrc_year",
} as const;

const clean = (s: unknown): string =>
  typeof s === "string" ? s.replace(/\s+/g, " ").trim() : "";

/** Только буквы и цифры в верхнем регистре: «w 463-a» → «W463A». */
export function normCode(s: string): string {
  return s.toUpperCase().replace(/[^0-9A-ZА-ЯЁ]/g, "");
}

/** Год донора: «2016», «2016 г.», «2016-2018» (берём первый) → 2016. */
export function parseDonorYear(raw: unknown): number | null {
  const m = clean(raw).match(/(19|20)\d{2}/);
  if (!m) return null;
  const y = Number(m[0]);
  return y >= 1950 && y <= 2100 ? y : null;
}

/** Донор из характеристик товара ([{key, value}]). null — донора нет. */
export function donorFromAttributes(rows: ReadonlyArray<{ key: string; value: string }>): DonorInfo | null {
  const get = (k: string): string => clean(rows.find((r) => r.key === k)?.value);
  const mark = get(DONOR_ATTRIBUTE_KEYS.mark);
  const model = get(DONOR_ATTRIBUTE_KEYS.model);
  const body = get(DONOR_ATTRIBUTE_KEYS.body);
  const year = parseDonorYear(get(DONOR_ATTRIBUTE_KEYS.year));
  if (!mark && !model && !body) return null;
  return { mark, model, body, year };
}

/**
 * Ключ группы доноров для ручного правила: «марка|модель|кузов» без регистра
 * и пунктуации. Год в ключ не входит: одно правило на кузов, а поколение
 * внутри модели выбирается по году каждого донора.
 */
export function donorKey(d: Pick<DonorInfo, "mark" | "model" | "body">): string {
  return [d.mark, d.model, d.body].map((p) => normCode(p)).join("|");
}

function yearFits(g: CatalogGeneration, year: number): boolean {
  return g.yearFrom <= year && (g.yearTo === null || year <= g.yearTo);
}

/** «Mercedes» ~ «Mercedes-Benz», «MB» не угадываем. */
function brandMatches(mark: string, manufacturer: string): boolean {
  const a = normCode(mark);
  const b = normCode(manufacturer);
  if (!a || !b) return false;
  return a === b || b.startsWith(a) || a.startsWith(b);
}

/** «G» ~ «G-Class», «G-Klasse», «G Class»; «GL» ≠ «G-Class». */
function modelMatches(donorModel: string, catalogModel: string): boolean {
  const strip = (s: string): string => normCode(s).replace(/(CLASS|KLASSE|КЛАСС)$/, "");
  const a = strip(donorModel);
  const b = strip(catalogModel);
  return Boolean(a) && a === b;
}

/**
 * Совпадение кузова с кодом поколения. Точное — «W463» = «W463»; по цифрам —
 * «463» = «W463»; семейство — «W463» покрывает «W463A» (рестайлинг/новое
 * поколение того же индекса, различаем по году).
 */
function bodyMatch(body: string, code: string): "exact" | "family" | null {
  const b = normCode(body);
  const c = normCode(code);
  if (!b || !c) return null;
  if (b === c) return "exact";
  if (/^\d+$/.test(b) && c.replace(/^[A-ZА-Я]+/, "") === b) return "exact";
  if (c.startsWith(b) && /^\d/.test(b.slice(-1)) && /^[A-ZА-Я]$/.test(c.slice(b.length))) return "family";
  return null;
}

/** Из нескольких поколений выбрать одно: по году, затем точный код кузова. */
function pick(
  cands: CatalogGeneration[],
  donor: DonorInfo,
): Pick<FitmentResult, "generationId" | "reason" | "candidates"> {
  if (!cands.length) return { generationId: null, reason: "NO_CANDIDATES" };
  let pool = cands;
  if (donor.year !== null) {
    pool = cands.filter((g) => yearFits(g, donor.year as number));
    if (!pool.length) return { generationId: null, reason: "NO_YEAR_MATCH", candidates: cands.map((g) => g.id) };
  }
  if (pool.length > 1 && donor.body) {
    // Сначала точный код кузова, затем семейство (W463 → W463A): по правилу
    // «модель, поколение по году» кандидаты — все поколения модели, и кузов
    // донора отсекает соседние (у G-Class годы W461 перекрывают W463/W463A).
    const exact = pool.filter((g) => bodyMatch(donor.body, g.code) === "exact");
    const family = pool.filter((g) => bodyMatch(donor.body, g.code) !== null);
    if (exact.length) pool = exact;
    else if (family.length) pool = family;
  }
  if (pool.length === 1) return { generationId: pool[0].id };
  return { generationId: null, reason: "AMBIGUOUS", candidates: pool.map((g) => g.id) };
}

/** Автоматический подбор поколения по донору. */
export function autoMatch(donor: DonorInfo, catalog: readonly CatalogGeneration[]): FitmentResult {
  const branded = donor.mark ? catalog.filter((g) => brandMatches(donor.mark, g.manufacturerName)) : [...catalog];
  if (donor.mark && !branded.length) return { generationId: null, via: "unmatched", reason: "NO_BRAND" };

  let cands: CatalogGeneration[] = [];
  if (donor.body) {
    cands = branded.filter((g) => bodyMatch(donor.body, g.code) !== null);
    // Один и тот же индекс кузова у разных моделей — сужаем по модели донора.
    if (cands.length && donor.model) {
      const byModel = cands.filter((g) => modelMatches(donor.model, g.modelName));
      if (byModel.length) cands = byModel;
    }
  }
  if (!cands.length && donor.model) {
    // Кузов не указан или не нашёлся — модель и год.
    cands = branded.filter((g) => modelMatches(donor.model, g.modelName));
  }
  if (!cands.length) return { generationId: null, via: "unmatched", reason: "NO_CANDIDATES" };
  const r = pick(cands, donor);
  return r.generationId ? { generationId: r.generationId, via: "auto" } : { ...r, via: "unmatched" };
}

/** Итог для донора с учётом ручного правила группы. */
export function resolveFitment(
  donor: DonorInfo | null,
  rule: DonorRule | undefined,
  catalog: readonly CatalogGeneration[],
): FitmentResult {
  if (!donor) return { generationId: null, via: "unmatched", reason: "NO_DONOR" };
  if (rule) {
    if (rule.generationId) {
      // Поколение могли снять с публикации — тогда правило молчит, а не врёт.
      const g = catalog.find((x) => x.id === rule.generationId);
      return g ? { generationId: g.id, via: "rule-generation" } : { generationId: null, via: "rule-generation", reason: "NO_CANDIDATES" };
    }
    if (rule.modelId) {
      const r = pick(catalog.filter((g) => g.modelId === rule.modelId), donor);
      return { ...r, via: "rule-model" };
    }
    return { generationId: null, via: "rule-none" };
  }
  return autoMatch(donor, catalog);
}

// ── Группы доноров для админки ─────────────────────────────────────────────

export interface DonorGroupYear {
  year: number | null;
  parts: number;
}

export interface DonorGroup {
  key: string;
  mark: string;
  model: string;
  body: string;
  parts: number;
  /** По годам донора: поколение выбирается по году каждого донора. */
  years: DonorGroupYear[];
}

/** Группы «марка|модель|кузов» — то, на что владелец задаёт правило. */
export function groupDonors(donors: ReadonlyArray<DonorInfo | null>): { groups: DonorGroup[]; withoutDonor: number } {
  const byKey = new Map<string, DonorGroup & { yearMap: Map<number | null, number> }>();
  let withoutDonor = 0;
  for (const d of donors) {
    if (!d) {
      withoutDonor += 1;
      continue;
    }
    const key = donorKey(d);
    let g = byKey.get(key);
    if (!g) {
      g = { key, mark: d.mark, model: d.model, body: d.body, parts: 0, years: [], yearMap: new Map() };
      byKey.set(key, g);
    }
    g.parts += 1;
    g.yearMap.set(d.year, (g.yearMap.get(d.year) ?? 0) + 1);
  }
  const groups = [...byKey.values()].map(({ yearMap, ...g }) => ({
    ...g,
    years: [...yearMap.entries()]
      .map(([year, parts]) => ({ year, parts }))
      .sort((a, b) => (a.year ?? 0) - (b.year ?? 0)),
  }));
  groups.sort((a, b) => b.parts - a.parts || a.key.localeCompare(b.key));
  return { groups, withoutDonor };
}

// ── Значение правила в форме ───────────────────────────────────────────────

/** «auto» — без правила; «none»; «gen:<id>»; «model:<id>». */
export type RuleChoice = string;

export function ruleToChoice(rule: DonorRule | undefined): RuleChoice {
  if (!rule) return "auto";
  if (rule.generationId) return `gen:${rule.generationId}`;
  if (rule.modelId) return `model:${rule.modelId}`;
  return "none";
}

/** null — выбор не распознан; undefined — «auto» (правила нет). */
export function choiceToRule(choice: string): DonorRule | undefined | null {
  if (choice === "auto") return undefined;
  if (choice === "none") return { modelId: null, generationId: null };
  const m = /^(gen|model):([A-Za-z0-9_-]{1,64})$/.exec(choice);
  if (!m) return null;
  return m[1] === "gen" ? { modelId: null, generationId: m[2] } : { modelId: m[2], generationId: null };
}

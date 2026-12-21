/**
 * Разбор ответов Bazon и перевод товара Bazon в состояние нашей карточки.
 *
 * Чистый модуль, без базы и сети — здесь живут все правила «что показывать на
 * витрине», и они проверяются тестами на голых данных.
 *
 * Что публикуется: название, состояние, розничная цена, фото, текст «для
 * объявлений» и характеристики — те поля Bazon, что владелец отметил в
 * админке (реестр и умолчания — `fields.ts`). Внутренние заметки (`comment`,
 * `note*`), полки и склады по умолчанию выключены. Себестоимость Bazon в
 * товаре не отдаёт вовсе.
 */

import { normalizeOem } from "@/lib/part-reference";
import {
  buildAttributes,
  collectRawFields,
  decodeField,
  parseCharDictionary,
  safeVideoUrl,
  visibleFieldSet,
  FIELD_KEY_RE,
  type BazonDictionary,
  type PartAttribute,
  type RawFields,
} from "@/lib/integrations/bazon/fields";

// ── Разбор ответов ─────────────────────────────────────────────────────────────

export interface BazonStorage {
  id: number;
  name: string;
  isHidden: boolean;
}

export interface BazonStockRow {
  storageId: number;
  amount: number;
  reserved: number;
}

export interface BazonProduct {
  id: number;
  name: string;
  type: string;
  used: string | null;
  price: number;
  byStorages: BazonStockRow[];
  pictures: string[];
  mfrnumber: string | null;
  partname: string | null;
  manufacturer: string | null;
  advertText: string | null;
  /** Все непустые скалярные поля товара как пришли (ключи справочников — ключами). */
  fields: RawFields;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const int = (v: unknown): number | null => {
  const n = num(v);
  return n !== null && Number.isInteger(n) ? n : null;
};

export function parseStorages(body: unknown): BazonStorage[] {
  const rows = (body as { storages?: unknown })?.storages;
  if (!Array.isArray(rows)) throw new Error("getStorages: нет массива storages");
  const out: BazonStorage[] = [];
  for (const r of rows) {
    const id = int((r as { id?: unknown })?.id);
    if (id === null || id < 1) continue;
    out.push({
      id,
      name: str((r as { name?: unknown }).name) ?? `Склад ${id}`,
      isHidden: (r as { is_hidden?: unknown }).is_hidden === true,
    });
  }
  return out;
}

function parseProduct(r: unknown): BazonProduct | null {
  if (!r || typeof r !== "object") return null;
  const o = r as Record<string, unknown>;
  const id = int(o.id);
  const price = num(o.price);
  if (id === null || id < 1 || price === null || price < 0) return null;
  const chars = (o.chars && typeof o.chars === "object" ? o.chars : {}) as Record<string, unknown>;
  const part = (chars.chars_part && typeof chars.chars_part === "object" ? chars.chars_part : {}) as Record<string, unknown>;
  const byStorages: BazonStockRow[] = [];
  if (Array.isArray(o.by_storages)) {
    for (const s of o.by_storages) {
      const so = s as Record<string, unknown>;
      const storageId = int(so?.storage_id);
      if (storageId === null) continue;
      byStorages.push({
        storageId,
        amount: Math.max(0, Math.floor(num(so.amount) ?? 0)),
        reserved: Math.max(0, Math.floor(num(so.reserved) ?? 0)),
      });
    }
  }
  return {
    id,
    name: str(o.name) ?? "",
    type: str(o.type) ?? "",
    used: typeof o.used === "string" ? o.used : null,
    price,
    byStorages,
    pictures: Array.isArray(o.pictures_urls) ? o.pictures_urls.filter((u): u is string => typeof u === "string") : [],
    mfrnumber: str(part.mfrnumber),
    partname: str(part.partname_name),
    manufacturer: str(part.manufacturer),
    advertText: str(chars.comment_for_advert),
    fields: collectRawFields(o),
  };
}

export interface ProductsPage {
  found: number;
  /** Сколько строк пришло всего — по нему понимаем, последняя ли страница. */
  received: number;
  products: BazonProduct[];
  /** Строки, не прошедшие разбор (нет id, отрицательная цена). */
  rejected: number;
  maxId: number;
}

export function parseProductsPage(body: unknown): ProductsPage {
  const b = body as { found?: unknown; products?: unknown };
  if (!Array.isArray(b?.products)) throw new Error("getProducts: нет массива products");
  const products: BazonProduct[] = [];
  let rejected = 0;
  let maxId = 0;
  for (const r of b.products) {
    const rawId = int((r as { id?: unknown })?.id);
    if (rawId !== null && rawId > maxId) maxId = rawId;
    const p = parseProduct(r);
    if (p) products.push(p);
    else rejected += 1;
  }
  return { found: int(b.found) ?? products.length, received: b.products.length, products, rejected, maxId };
}

/** Значения поля «состояние» (`used`) из getCategoryChars: ключ → подпись. */
export function parseConditionNames(body: unknown): Map<string, string> {
  return new Map(parseCharDictionary(body).get("used")?.values ?? []);
}

// ── Настройки подключения ──────────────────────────────────────────────────────

export type NullConditionPolicy = "SKIP" | "NEW" | "USED";

export interface BazonSettings {
  /** Адрес компании в Bazon. */
  apiBaseUrl: string;
  /** Склады, чей свободный остаток идёт на витрину; null — все видимые. */
  storageIds: number[] | null;
  /** Показывать ли новые товары без свободного остатка («под заказ»). */
  showOutOfStock: boolean;
  /** Что делать с товаром, у которого в Bazon не указано состояние. */
  nullCondition: NullConditionPolicy;
  /** Последний прочитанный список складов — для выбора в админке. */
  storages: BazonStorage[];
  /** Логин API-пользователя — не секрет, показывается в админке. */
  login: string | null;
  /** Поля Bazon, которые идут в характеристики карточки; null — умолчание (fields.ts). */
  visibleFields: string[] | null;
  /** Поля из словаря Bazon с подписями — для выбора в админке. */
  fieldDefs: Array<{ key: string; label: string }>;
  /** Поля, замеченные в товарах, — на случай, если словарь о них молчит. */
  seenFields: string[];
}

export const DEFAULT_BAZON_API_BASE_URL = "https://geleoteka.baz-on.ru/external-api/v2";

export function parseSettings(raw: unknown): BazonSettings {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const ids = Array.isArray(o.storageIds)
    ? o.storageIds.filter((x): x is number => typeof x === "number" && Number.isInteger(x) && x > 0)
    : null;
  const nullCondition = o.nullCondition === "NEW" || o.nullCondition === "USED" ? o.nullCondition : "SKIP";
  const storages = Array.isArray(o.storages)
    ? (o.storages as unknown[]).flatMap((s) => {
        const so = s as Record<string, unknown>;
        return typeof so?.id === "number" && typeof so.name === "string"
          ? [{ id: so.id, name: so.name, isHidden: so.isHidden === true }]
          : [];
      })
    : [];
  return {
    apiBaseUrl: typeof o.apiBaseUrl === "string" && o.apiBaseUrl ? o.apiBaseUrl : DEFAULT_BAZON_API_BASE_URL,
    storageIds: ids && ids.length ? ids : null,
    showOutOfStock: o.showOutOfStock === true,
    nullCondition,
    storages,
    login: typeof o.login === "string" && o.login ? o.login : null,
    visibleFields: Array.isArray(o.visibleFields)
      ? o.visibleFields.filter((k): k is string => typeof k === "string" && FIELD_KEY_RE.test(k))
      : null,
    fieldDefs: Array.isArray(o.fieldDefs)
      ? (o.fieldDefs as unknown[]).flatMap((f) => {
          const fo = f as Record<string, unknown>;
          return typeof fo?.key === "string" && FIELD_KEY_RE.test(fo.key) && typeof fo.label === "string"
            ? [{ key: fo.key, label: fo.label }]
            : [];
        })
      : [],
    seenFields: Array.isArray(o.seenFields)
      ? o.seenFields.filter((k): k is string => typeof k === "string" && FIELD_KEY_RE.test(k))
      : [],
  };
}

// ── Товар Bazon → наша карточка ───────────────────────────────────────────────

export type PartConditionValue = "NEW" | "USED" | "REFURBISHED";

/** Состояние по ключу и подписи из справочника Bazon. null — не распознано. */
export function classifyCondition(
  raw: string | null,
  names: ReadonlyMap<string, string>,
  nullPolicy: NullConditionPolicy,
): PartConditionValue | "UNSET" | null {
  const value = raw?.trim() ?? "";
  if (!value) return nullPolicy === "SKIP" ? "UNSET" : nullPolicy;
  const label = `${names.get(value) ?? ""} ${value}`.toLowerCase();
  if (/восстан|refurb/.test(label)) return "REFURBISHED";
  // \b в JS-регулярках без флага u понимает только латиницу — для кириллицы
  // границы слова описаны явно.
  if (/(^|[^а-яё])б\s*[/\\.]?\s*у([^а-яё]|$)|использ|(^|[^a-z])used([^a-z]|$)|контракт/.test(label)) return "USED";
  if (/нов|(^|[^a-z])new([^a-z]|$)/.test(label)) return "NEW";
  return null;
}

export const MAX_NAME = 200;
export const MAX_DESCRIPTION = 5000;
export const MAX_CONDITION_NOTE = 1000;
export const MAX_ORIGIN_NOTE = 500;
export const MAX_ARTICLE = 64;
export const MAX_PHOTOS = 20;

export type IssueKind =
  | "UNKNOWN_CONDITION"
  | "CONDITION_UNSET"
  | "PRICE_FRACTIONAL"
  | "DUPLICATE_NEW_ARTICLE"
  | "CONDITION_CHANGED"
  | "BINS_EXCEED_STOCK"
  | "WRITE_FAILED"
  | "MASS_DISAPPEARANCE"
  | "STORAGE_MISSING"
  | "PHOTO_HOST";

export interface PlannedPart {
  externalId: string;
  article: string;
  sku: string;
  condition: PartConditionValue;
  name: string;
  description: string | null;
  conditionNote: string | null;
  originNote: string | null;
  /** null — цену применить нельзя (см. issue). */
  price: number | null;
  photos: string[];
  /** Свободный остаток Bazon на выбранных складах: Σ max(0, amount − reserved). */
  stock: number;
  sellable: boolean;
  /** OEM-ключ для связи с существующей номенклатурой. */
  oem: string | null;
  /** Характеристики для карточки: только видимые поля, значения расшифрованы. */
  attributes: PartAttribute[];
  videoUrl: string | null;
}

export type PlanResult =
  | { kind: "plan"; part: PlannedPart; warnings: Array<{ kind: IssueKind; message: string }> }
  | { kind: "skip"; reason: "NOT_A_PART" | "CONDITION_UNSET" }
  | { kind: "issue"; issue: IssueKind; message: string };

function clip(s: string | null, max: number): string | null {
  if (!s) return null;
  const t = s.replace(/\s+/g, " ").trim();
  return t ? t.slice(0, max) : null;
}

/**
 * Хосты фотографий, которые витрина умеет показывать: `next/image` пускает
 * только перечисленные в next.config.ts (images.remotePatterns). Фото с
 * другого хоста отбрасывается с предупреждением — иначе карточка упала бы
 * с 400 от оптимизатора.
 */
export function isAllowedPhotoHost(hostname: string): boolean {
  return hostname === "baz-on.ru" || hostname.endsWith(".baz-on.ru");
}

function safePhotos(urls: readonly string[]): { photos: string[]; droppedHosts: string[] } {
  const photos: string[] = [];
  const droppedHosts: string[] = [];
  for (const u of urls) {
    if (photos.length >= MAX_PHOTOS) break;
    let parsed: URL;
    try {
      parsed = new URL(u);
    } catch {
      continue;
    }
    if (parsed.protocol !== "https:") continue;
    if (!isAllowedPhotoHost(parsed.hostname)) {
      if (!droppedHosts.includes(parsed.hostname)) droppedHosts.push(parsed.hostname);
      continue;
    }
    const href = parsed.toString();
    if (!photos.includes(href)) photos.push(href);
  }
  return { photos, droppedHosts };
}

export function freeStock(rows: readonly BazonStockRow[], storageIds: readonly number[] | null): number {
  let total = 0;
  for (const r of rows) {
    if (storageIds && !storageIds.includes(r.storageId)) continue;
    total += Math.max(0, r.amount - r.reserved);
  }
  return total;
}

export function planProduct(
  p: BazonProduct,
  ctx: { settings: BazonSettings; conditionNames: ReadonlyMap<string, string>; dictionary?: BazonDictionary },
): PlanResult {
  const dict: BazonDictionary = ctx.dictionary ?? new Map();
  if (p.type !== "part") return { kind: "skip", reason: "NOT_A_PART" };

  const condition = classifyCondition(p.used, ctx.conditionNames, ctx.settings.nullCondition);
  if (condition === "UNSET") return { kind: "skip", reason: "CONDITION_UNSET" };
  if (condition === null) {
    return {
      kind: "issue",
      issue: "UNKNOWN_CONDITION",
      message: `Неизвестное состояние «${(ctx.conditionNames.get(p.used ?? "") ?? p.used ?? "").slice(0, 60)}» — товар не показан`,
    };
  }

  const rawArticle = clip(p.mfrnumber, MAX_ARTICLE);
  const article = rawArticle && normalizeOem(rawArticle) ? rawArticle : `BZ-${p.id}`;
  const sku = normalizeOem(article);
  const warnings: Array<{ kind: IssueKind; message: string }> = [];

  let price: number | null = null;
  if (Number.isInteger(p.price)) price = p.price;
  else if (Math.abs(p.price - Math.round(p.price)) < 1e-6) price = Math.round(p.price);
  else {
    // Цены у нас — целые рубли. Округлять молча нельзя: покупатель увидел бы
    // не ту цену, что в учёте.
    warnings.push({ kind: "PRICE_FRACTIONAL", message: `Цена с копейками (${p.price}) — оставлена прежняя` });
  }

  const { photos, droppedHosts } = safePhotos(p.pictures);
  if (droppedHosts.length) {
    warnings.push({
      kind: "PHOTO_HOST",
      message: `Фото с неразрешённого хоста (${droppedHosts.slice(0, 3).join(", ")}) не показаны — добавьте хост в next.config.ts`,
    });
  }

  const name = clip(p.name, MAX_NAME) ?? clip(p.partname, MAX_NAME) ?? article;
  const visible = visibleFieldSet(ctx.settings.visibleFields);
  // Состояние и донор — по-человечески: ключ справочника расшифрован словарём.
  const conditionText = p.fields.condition ? decodeField("condition", p.fields.condition, dict) : null;
  const donor = ["carsrc_mark", "carsrc_model", "carsrc_body", "carsrc_year", "carsrc_motor"]
    .map((k) => (p.fields[k] ? decodeField(k, p.fields[k], dict) : null))
    .filter((x): x is string => Boolean(x))
    .join(" ");
  const stock = freeStock(p.byStorages, ctx.settings.storageIds);
  const sellable =
    price !== null && price > 0 && (stock > 0 || (condition === "NEW" && ctx.settings.showOutOfStock));

  return {
    kind: "plan",
    warnings,
    part: {
      externalId: String(p.id),
      article,
      sku,
      condition,
      name,
      description: clip(p.advertText, MAX_DESCRIPTION),
      conditionNote: condition === "NEW" ? null : clip(conditionText, MAX_CONDITION_NOTE),
      originNote: condition === "NEW" ? null : clip(donor || null, MAX_ORIGIN_NOTE),
      price,
      photos,
      stock,
      sellable,
      oem: rawArticle ? normalizeOem(rawArticle) || null : null,
      attributes: buildAttributes(p.fields, dict, visible),
      videoUrl: visible.has("video_url") ? safeVideoUrl(p.fields.video_url) : null,
    },
  };
}

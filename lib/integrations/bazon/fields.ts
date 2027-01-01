/**
 * Все поля товара Bazon: что это, как называется, показывать ли на витрине.
 *
 * Bazon отдаёт товар тремя слоями: верхний уровень (`video_url`, `oldbarcode`…),
 * общие характеристики `chars` и блоки `chars_part` / `chars_wheel`
 * (`with=chars_full`). У справочных характеристик (`value_kind = values`) в
 * товаре лежит КЛЮЧ, а подпись — в словаре `getCategoryChars`. Без словаря на
 * витрину уезжает голый ключ: так «Состояние» показывалось как «80».
 *
 * Подпись поля берётся из словаря Bazon (там, где она есть, — с единицами,
 * как их назвала компания), наша — запасная. Поля, которых нет ни в реестре,
 * ни в словаре, всё равно подхватываются: Bazon добавит характеристику — она
 * появится в списке полей конфигурации карточки, выключенной.
 *
 * Здесь решается только «что это за поле и как его прочитать». Что из этого
 * видит покупатель — одна конфигурация витрины (lib/parts/card-fields.ts),
 * а не синхронизация: у товара лежат все поля, показ фильтруется при выводе.
 *
 * Чистый модуль: без базы и сети.
 */

export type BazonFieldGroup = "part" | "donor" | "logistics" | "compliance" | "wheel" | "service" | "internal";

export interface BazonFieldInfo {
  key: string;
  label: string;
  group: BazonFieldGroup;
}

const F = (key: string, label: string, group: BazonFieldGroup): BazonFieldInfo => ({ key, label, group });

/**
 * Реестр по спецификации External API v2 (Product, ProductChars,
 * ProductPartsChars, ProductWheelsChars). Порядок — порядок в списке полей
 * конфигурации карточки.
 */
export const BAZON_FIELDS: readonly BazonFieldInfo[] = [
  // Деталь
  F("partname_name", "Наименование по справочнику", "part"),
  F("manufacturer", "Производитель", "part"),
  F("mfrnumber", "Номер производителя", "part"), // уже показан как артикул
  F("crossnumbers", "Кросс-номера", "part"),
  F("marking", "Маркировка", "part"),
  F("condition", "Состояние", "part"),
  F("front_back", "Расположение", "part"),
  F("left_right", "Сторона", "part"),
  F("color", "Цвет", "part"),
  F("video_url", "Видео", "part"),
  // Донор (б/у)
  F("carsrc_mark", "Донор: марка", "donor"),
  F("carsrc_model", "Донор: модель", "donor"),
  F("carsrc_body", "Донор: кузов", "donor"),
  F("carsrc_motor", "Донор: двигатель", "donor"),
  F("carsrc_year", "Донор: год", "donor"),
  F("carsrc_complection", "Донор: комплектация", "donor"),
  // Габариты и происхождение
  F("dimensions", "Габариты", "logistics"),
  F("weight", "Вес", "logistics"),
  F("package_dimensions", "Габариты в упаковке", "logistics"),
  F("package_weight", "Вес в упаковке", "logistics"),
  F("origin_country", "Страна происхождения", "logistics"),
  // Документы
  F("tnved", "Код ТН ВЭД", "compliance"),
  F("okpd2", "Код ОКПД2", "compliance"),
  F("compliance_doc_number", "Номер документа соответствия", "compliance"),
  F("compliance_doc_date", "Дата документа соответствия", "compliance"),
  F("compliance_sgr_number", "Номер СГР", "compliance"),
  F("compliance_sgr_date", "Дата СГР", "compliance"),
  F("compliance_doc_not_required", "Документ соответствия не требуется", "compliance"),
  // Колёса (у запчастей пусто, но Bazon их отдаёт)
  F("wheel_part", "Часть комплекта", "wheel"),
  F("wheel_set_number", "Номер комплекта", "wheel"),
  F("wheel_disk_diameter", "Диаметр", "wheel"),
  F("tire_producer", "Производитель шин", "wheel"),
  F("tire_model", "Модель шин", "wheel"),
  F("tire_season", "Сезонность", "wheel"),
  F("tire_width", "Ширина шины", "wheel"),
  F("tire_height", "Профиль шины", "wheel"),
  F("tire_speed_index", "Индекс скорости", "wheel"),
  F("tire_load_coef", "Индекс нагрузки", "wheel"),
  F("tire_produce_date", "Дата производства шин", "wheel"),
  F("tire_wearout", "Износ шин", "wheel"),
  F("tire_vehicle_type", "Тип транспорта", "wheel"),
  F("tire_protector_type", "Тип протектора", "wheel"),
  F("tire_lt", "LT", "wheel"),
  F("tire_runflat", "RunFlat", "wheel"),
  F("tire_cord_type", "Тип корда", "wheel"),
  F("tire_marking_type", "Тип маркировки шины", "wheel"),
  F("disk_producer", "Производитель дисков", "wheel"),
  F("disk_model", "Модель диска", "wheel"),
  F("disk_type", "Тип диска", "wheel"),
  F("disk_width", "Ширина диска", "wheel"),
  F("disk_pcd", "PCD", "wheel"),
  F("disk_et", "Вылет (ET)", "wheel"),
  F("disk_dia", "DIA", "wheel"),
  F("disk_mfrnumber", "Номер диска", "wheel"),
  // Служебные — для объявлений и выгрузок
  F("title_for_advert", "Заголовок для объявлений", "service"),
  F("comment_for_advert", "Текст для объявлений", "service"), // уже идёт в описание
  F("tag_for_export", "Метка для выгрузки", "service"),
  F("oldbarcode", "Старый штрихкод", "service"),
  F("install_price", "Цена установки", "service"),
  F("drom_discount_value", "Скидка на Дроме, %", "service"),
  F("created_at", "Заведён в Bazon", "service"),
  F("partname_id", "Наименование (id)", "service"),
  F("carsrc", "Донор (id)", "service"),
  // Внутренние: рабочие заметки склада. Включить можно, но по умолчанию — никогда.
  F("comment", "Комментарий", "internal"),
  F("note", "Примечание", "internal"),
  F("note2", "Примечание 2", "internal"),
  F("note3", "Примечание 3", "internal"),
  F("last_rack", "Полка", "internal"),
  F("in_storages", "Склады", "internal"),
  F("in_movings_to", "В пути на склады", "internal"),
];

const FIELD_BY_KEY = new Map(BAZON_FIELDS.map((f) => [f.key, f]));

export const GROUP_LABELS: Record<BazonFieldGroup, string> = {
  part: "Деталь",
  donor: "Донор",
  logistics: "Габариты и происхождение",
  compliance: "Документы",
  wheel: "Колёса",
  service: "Служебные",
  internal: "Внутренние заметки склада",
};

/**
 * Поля, которые не идут строкой в характеристики: они уже стоят в карточке
 * отдельно (состояние товара `used`, цена, остатки, фото) или это служебные
 * блоки ответа.
 */
const NOT_AN_ATTRIBUTE = new Set([
  "id",
  "name",
  "type",
  "used",
  "price",
  "amount",
  "reserved",
  "by_storages",
  "pictures_urls",
  "chars",
  "chars_part",
  "chars_wheel",
]);

/** Ключ поля Bazon: латиница, цифры, подчёркивание. Всё прочее — мусор. */
export const FIELD_KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;

// ── Словарь getCategoryChars ───────────────────────────────────────────────────

export interface BazonCharDef {
  key: string;
  label: string;
  kind: string;
  values: Map<string, string>;
}

export type BazonDictionary = Map<string, BazonCharDef>;

export function parseCharDictionary(body: unknown): BazonDictionary {
  const out: BazonDictionary = new Map();
  const chars = (body as { chars?: unknown })?.chars;
  if (!Array.isArray(chars)) return out;
  for (const c of chars) {
    const co = (c ?? {}) as Record<string, unknown>;
    const key = typeof co.field_name === "string" ? co.field_name : "";
    if (!FIELD_KEY_RE.test(key)) continue;
    const values = new Map<string, string>();
    if (Array.isArray(co.values)) {
      for (const v of co.values) {
        const value = (v as { value?: unknown })?.value;
        const name = (v as { name?: unknown })?.name;
        if ((typeof value === "string" || typeof value === "number") && typeof name === "string" && name.trim()) {
          values.set(String(value), name.trim());
        }
      }
    }
    out.set(key, {
      key,
      label: typeof co.name === "string" && co.name.trim() ? co.name.trim() : (FIELD_BY_KEY.get(key)?.label ?? key),
      kind: typeof co.value_kind === "string" ? co.value_kind : "text",
      values,
    });
  }
  return out;
}

// ── Сырые поля товара ──────────────────────────────────────────────────────────

/** Скалярное поле товара как пришло: строка (числа и булевы приводятся). */
export type RawFields = Record<string, string>;

function scalar(v: unknown): string | null {
  if (typeof v === "string") return v.trim() ? v.trim() : null;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v === "boolean") return v ? "true" : "false";
  return null;
}

function collect(into: RawFields, src: unknown): void {
  if (!src || typeof src !== "object" || Array.isArray(src)) return;
  for (const [k, v] of Object.entries(src as Record<string, unknown>)) {
    if (NOT_AN_ATTRIBUTE.has(k) || !FIELD_KEY_RE.test(k)) continue;
    const s = scalar(v);
    if (s !== null && !(k in into)) into[k] = s;
  }
}

/** Все непустые скалярные поля товара: верхний уровень, chars, chars_part, chars_wheel. */
export function collectRawFields(product: Record<string, unknown>): RawFields {
  const out: RawFields = {};
  const chars = (product.chars && typeof product.chars === "object" ? product.chars : {}) as Record<string, unknown>;
  collect(out, chars.chars_part);
  collect(out, chars.chars_wheel);
  collect(out, chars);
  collect(out, product);
  return out;
}

// ── Расшифровка значения ───────────────────────────────────────────────────────

const MAX_VALUE = 500;

function fmtNumber(v: unknown): string | null {
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v === "string" && v.trim() && Number.isFinite(Number(v))) return v.trim();
  return null;
}

/** Габариты Bazon — JSON-строка `{length, width, height, volume}`. */
function formatDimensions(raw: string): string | null {
  let o: unknown;
  try {
    o = JSON.parse(raw);
  } catch {
    return raw;
  }
  if (!o || typeof o !== "object") return raw;
  const d = o as Record<string, unknown>;
  const sides = [d.length, d.width, d.height].map(fmtNumber);
  const volume = fmtNumber(d.volume);
  const parts: string[] = [];
  if (sides.every((s) => s !== null && Number(s) > 0)) parts.push(sides.join(" × "));
  if (volume !== null && Number(volume) > 0) parts.push(`объём ${volume}`);
  return parts.length ? parts.join(", ") : null;
}

const TRUE_WORDS = new Set(["true", "1", "yes", "да"]);
const FALSE_WORDS = new Set(["false", "0", "no", "нет"]);

/** Значение поля в виде, который понимает покупатель. null — показывать нечего. */
export function decodeField(key: string, raw: string, dict: BazonDictionary): string | null {
  const def = dict.get(key);
  let value: string | null = raw;
  if (def && def.values.size) {
    value = def.values.get(raw) ?? raw;
  } else if (def?.kind === "json" || key === "dimensions" || key === "package_dimensions") {
    value = formatDimensions(raw);
  } else if (key === "compliance_doc_not_required" || key === "tire_lt" || key === "tire_runflat") {
    const low = raw.toLowerCase();
    value = TRUE_WORDS.has(low) ? "да" : FALSE_WORDS.has(low) ? null : raw;
  } else if (key === "created_at") {
    value = /^\d{4}-\d{2}-\d{2}/.test(raw) ? raw.slice(0, 10) : raw;
  }
  if (value === null) return null;
  const t = value.replace(/\s+/g, " ").trim();
  return t ? t.slice(0, MAX_VALUE) : null;
}

export function fieldLabel(key: string, dict: BazonDictionary): string {
  return dict.get(key)?.label ?? FIELD_BY_KEY.get(key)?.label ?? key;
}

export interface PartAttribute {
  key: string;
  label: string;
  value: string;
}

/**
 * Все поля товара с непустым значением, расшифрованные, в порядке реестра;
 * поля, о которых реестр не знает, — следом по алфавиту. Это данные, а не
 * витрина: что показать, решает конфигурация карточки. `video_url` сюда не
 * входит — у видео своя колонка.
 */
export function buildAttributes(raw: RawFields, dict: BazonDictionary): PartAttribute[] {
  const known = BAZON_FIELDS.map((f) => f.key).filter((k) => k in raw);
  const unknown = Object.keys(raw)
    .filter((k) => !FIELD_BY_KEY.has(k))
    .sort();
  const out: PartAttribute[] = [];
  for (const key of [...known, ...unknown]) {
    if (key === "video_url") continue;
    const value = decodeField(key, raw[key], dict);
    if (value === null) continue;
    out.push({ key, label: fieldLabel(key, dict), value });
  }
  return out;
}

/** Ссылка на видео — только https, иначе не показываем. */
export function safeVideoUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" ? u.toString().slice(0, 1000) : null;
  } catch {
    return null;
  }
}

/**
 * Каталог полей Bazon для конфигурации карточки: реестр, плюс то, что Bazon
 * знает, а реестр нет (из словаря), плюс поля, замеченные в товарах.
 */
export function listBazonFields(
  dictFields: ReadonlyArray<{ key: string; label: string }>,
  seenKeys: readonly string[],
): Array<{ key: string; label: string; group: BazonFieldGroup }> {
  const dictLabel = new Map(dictFields.map((f) => [f.key, f.label]));
  const out = BAZON_FIELDS.map((f) => ({
    key: f.key,
    label: dictLabel.get(f.key) ?? f.label,
    group: f.group,
  }));
  const extra = new Set<string>();
  for (const k of [...dictFields.map((f) => f.key), ...seenKeys]) {
    if (!FIELD_BY_KEY.has(k) && !NOT_AN_ATTRIBUTE.has(k) && FIELD_KEY_RE.test(k)) extra.add(k);
  }
  for (const key of [...extra].sort()) {
    out.push({ key, label: dictLabel.get(key) ?? key, group: "service" });
  }
  return out;
}

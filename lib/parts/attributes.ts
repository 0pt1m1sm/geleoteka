/**
 * Характеристики товара из `Part.attributes` — для витрины.
 *
 * Колонка — JSON, который пишет синхронизация с Bazon. Читаем недоверчиво:
 * всё, что не похоже на строку «подпись — значение», отбрасывается, чтобы
 * битая запись не уронила карточку.
 */

export interface PartAttributeRow {
  /** Ключ поля источника (у Bazon — field_name); пустой, если не пришёл. */
  key: string;
  label: string;
  value: string;
}

const MAX_ROWS = 100;

export function readPartAttributes(raw: unknown): PartAttributeRow[] {
  if (!Array.isArray(raw)) return [];
  const out: PartAttributeRow[] = [];
  for (const r of raw) {
    if (out.length >= MAX_ROWS) break;
    const o = (r ?? {}) as Record<string, unknown>;
    const label = typeof o.label === "string" ? o.label.trim() : "";
    const value = typeof o.value === "string" ? o.value.trim() : "";
    const key = typeof o.key === "string" ? o.key : "";
    if (label && value) out.push({ key, label, value });
  }
  return out;
}

/**
 * Заметки о состоянии и происхождении у товара из Bazon собраны из тех же
 * полей, что идут строками характеристик. Показывать их второй раз незачем.
 */
export function coversConditionNote(shown: readonly PartAttributeRow[]): boolean {
  return shown.some((r) => r.key === "condition");
}

/** Поля донора, из которых синхронизация собирает «Происхождение». */
const ORIGIN_KEYS = new Set(["carsrc_mark", "carsrc_model", "carsrc_body", "carsrc_year", "carsrc_motor"]);

/**
 * «Происхождение» собрано из полей донора. Убираем его, только если ВСЕ
 * заполненные у товара поля донора уже показаны строками: одна «модель»
 * без марки и года полную строку не заменяет.
 */
export function coversOriginNote(shown: readonly PartAttributeRow[], all: readonly PartAttributeRow[]): boolean {
  const donor = all.filter((r) => ORIGIN_KEYS.has(r.key)).map((r) => r.key);
  if (!donor.length) return false;
  const shownKeys = new Set(shown.map((r) => r.key));
  return donor.every((k) => shownKeys.has(k));
}

/** Ссылка на видео для карточки: только https. */
export function readVideoUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    return new URL(raw).protocol === "https:" ? raw : null;
  } catch {
    return null;
  }
}

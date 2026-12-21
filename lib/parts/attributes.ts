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
export function coversConditionNote(rows: readonly PartAttributeRow[]): boolean {
  return rows.some((r) => r.key === "condition");
}

export function coversOriginNote(rows: readonly PartAttributeRow[]): boolean {
  return rows.some((r) => r.key.startsWith("carsrc_"));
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

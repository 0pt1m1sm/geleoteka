/**
 * Конфигурация карточки товара: какие характеристики видит покупатель.
 *
 * Одно место на всю витрину. У товара характеристики лежат полностью
 * (`Part.attributes`, пишет синхронизация с учётной системой); при выводе
 * карточки они проходят через этот фильтр. Поэтому выбор в админке действует
 * сразу и на все товары, а не «со следующей синхронизации, у каждого товара».
 *
 * Модуль чистый: загрузка конфигурации — card-fields-config.ts.
 */

import type { PartAttributeRow } from "@/lib/parts/attributes";

/** Ключ поля: латиница, цифры, подчёркивание — как у источника. */
export const CARD_FIELD_KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;

/** Псевдо-поле: ссылка на видео товара (Part.videoUrl). */
export const VIDEO_FIELD = "video_url";

/**
 * Умолчание, пока владелец не настроил карточку: только то, что покупателю
 * запчасти действительно нужно для решения о покупке. Донор б/у показывается
 * одной строкой «Происхождение» и отдельных полей не требует.
 */
export const DEFAULT_CARD_FIELDS: readonly string[] = [
  "condition", // оценка состояния
  "manufacturer",
  "crossnumbers",
  "front_back",
  "left_right",
  "color",
  VIDEO_FIELD,
];

const MAX_FIELDS = 100;

/** Сохранённый список полей; null — записи нет или она битая (действует умолчание). */
export function parseCardFields(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  for (const k of raw) {
    if (typeof k !== "string" || !CARD_FIELD_KEY_RE.test(k) || out.includes(k)) continue;
    out.push(k);
    if (out.length >= MAX_FIELDS) break;
  }
  return out;
}

export interface CardFieldsConfig {
  /** Ключи в порядке показа. */
  fields: readonly string[];
  /** true — владелец ещё не настраивал, действует умолчание. */
  isDefault: boolean;
}

export function cardConfigFrom(raw: unknown | undefined): CardFieldsConfig {
  const parsed = raw === undefined ? null : parseCardFields(raw);
  return parsed === null ? { fields: DEFAULT_CARD_FIELDS, isDefault: true } : { fields: parsed, isDefault: false };
}

/**
 * Строки характеристик для карточки: только выбранные поля, в порядке
 * конфигурации. Строки без ключа (не от синхронизации) не показываются —
 * нечем сопоставить их с выбором.
 */
export function cardAttributes(rows: readonly PartAttributeRow[], config: CardFieldsConfig): PartAttributeRow[] {
  const order = new Map(config.fields.map((k, i) => [k, i]));
  return rows
    .filter((r) => r.key && order.has(r.key))
    .sort((a, b) => (order.get(a.key) ?? 0) - (order.get(b.key) ?? 0));
}

export function cardShowsVideo(config: CardFieldsConfig): boolean {
  return config.fields.includes(VIDEO_FIELD);
}

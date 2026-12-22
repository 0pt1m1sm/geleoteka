/**
 * Возврат из карточки товара в каталог с теми же фильтрами.
 *
 * Каталог запоминает свой адрес (фильтры, страница) в sessionStorage, а клик
 * по товару ставит отметку времени. Карточка по этим двум записям решает,
 * как вернуться:
 *   - открыта прямо из каталога → шаг назад по истории: фильтры И прокрутка
 *     на месте;
 *   - пришли извне (поиск, ссылка) или уже ходили по вариантам → переход на
 *     запомненный адрес каталога, иначе на /parts. Шаг назад по истории здесь
 *     увёл бы с сайта.
 */

export const CATALOG_URL_KEY = "geleoteka.parts.catalogUrl";
export const OPENED_FROM_CATALOG_KEY = "geleoteka.parts.openedFromCatalog";
export const CATALOG_FALLBACK = "/parts";

/** Только свой каталог: чужой или кривой адрес из хранилища не используем. */
export function safeCatalogUrl(raw: string | null | undefined): string {
  if (!raw) return CATALOG_FALLBACK;
  if (raw === "/parts" || raw.startsWith("/parts?")) return raw;
  return CATALOG_FALLBACK;
}

/**
 * Сколько живёт отметка «клик по товару в каталоге». Карточка забирает её при
 * показе; отметка, не забранная за это время (переход сорвался, ушли в другое
 * место), уже ничего не значит.
 */
export const OPENED_MARK_TTL_MS = 30_000;

/**
 * Карточку открыли прямо из каталога. Сверять адрес нельзя: /parts/<slug>
 * перенаправляет на страницу номера (/parts/oem/…?v=…), а перенаправление
 * заменяет запись истории — шаг назад всё равно ведёт в каталог.
 */
export function openedFromCatalog(marker: string | null | undefined, now: number): boolean {
  if (!marker) return false;
  const at = Number(marker);
  if (!Number.isFinite(at)) return false;
  const age = now - at;
  return age >= 0 && age < OPENED_MARK_TTL_MS;
}

/** Ссылка из каталога ведёт на карточку товара, а не на сам каталог/корзину. */
export function isProductHref(pathAndQuery: string): boolean {
  return /^\/parts\/(?!cart(?:[/?#]|$))[^?#]+/.test(pathAndQuery);
}

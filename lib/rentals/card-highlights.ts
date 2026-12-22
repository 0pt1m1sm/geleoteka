/**
 * Пункты под кнопкой бронирования в карточке автомобиля (CMS
 * «rentals.card.highlights»). Чистая функция: страница передаёт сырые пункты
 * и адрес из «Контактов», получает готовые строки.
 */

/** Подставляется адресом из раздела «Контакты». */
export const ADDRESS_TOKEN = "{адрес}";

export interface CardHighlight {
  text: string;
  /** Пункт про адрес — рисуется с иконкой метки. */
  isAddress: boolean;
}

export function resolveCardHighlights(
  items: ReadonlyArray<Record<string, string>>,
  address: string,
): CardHighlight[] {
  const addr = address.trim();
  const out: CardHighlight[] = [];
  for (const item of items) {
    const raw = (item.text ?? "").trim();
    if (!raw) continue;
    const isAddress = raw.includes(ADDRESS_TOKEN);
    // «Выдача —» без адреса читается как поломка: такой пункт молча прячем,
    // пока адрес в «Контактах» пуст (во время переезда это нормальное состояние).
    if (isAddress && !addr) continue;
    out.push({ text: isAddress ? raw.split(ADDRESS_TOKEN).join(addr) : raw, isAddress });
  }
  return out;
}

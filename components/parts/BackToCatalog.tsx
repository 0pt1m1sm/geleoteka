"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ChevronLeft } from "lucide-react";
import {
  CATALOG_FALLBACK,
  CATALOG_URL_KEY,
  OPENED_FROM_CATALOG_KEY,
  openedFromCatalog,
  safeCatalogUrl,
} from "@/lib/parts/catalog-return";

function readStorage(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

// sessionStorage не шлёт событий в своей же вкладке, а адрес каталога пишется
// до перехода на карточку — подписка не нужна.
const subscribe = (): (() => void) => () => {};
const getCatalogUrl = (): string => safeCatalogUrl(readStorage(CATALOG_URL_KEY));
const getServerUrl = (): string => CATALOG_FALLBACK;

/**
 * «Назад к каталогу» в карточке товара. Без JS — обычная ссылка на каталог.
 * Логика выбора между шагом назад и переходом — lib/parts/catalog-return.ts.
 */
export function BackToCatalog(): React.ReactElement {
  const router = useRouter();
  // Строка — стабильный снимок, повторный рендер не зацикливается.
  const href = useSyncExternalStore(subscribe, getCatalogUrl, getServerUrl);

  // Отметку «открыта из каталога» забираем один раз при показе карточки:
  // иначе повторный заход на карточку другим путём (из корзины, с главной)
  // счёл бы шаг назад возвратом в каталог. Запоминаем адрес, на котором её
  // забрали: после переключения варианта (?v=…) шаг назад вёл бы на прошлый
  // вариант, а не в каталог. Ref переживает двойной запуск эффекта в StrictMode.
  const openedAt = useRef<string | null>(null);
  useEffect(() => {
    const marker = readStorage(OPENED_FROM_CATALOG_KEY);
    if (marker === null) return;
    if (openedFromCatalog(marker, Date.now()) && history.length > 1) {
      openedAt.current = location.pathname + location.search;
    }
    try {
      sessionStorage.removeItem(OPENED_FROM_CATALOG_KEY);
    } catch {
      // нет хранилища — нечего и чистить
    }
  }, []);

  function onClick(e: React.MouseEvent<HTMLAnchorElement>): void {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    if (openedAt.current === location.pathname + location.search) {
      e.preventDefault();
      router.back();
    }
  }

  return (
    <Link
      href={href}
      onClick={onClick}
      className="mb-4 inline-flex items-center gap-1 text-sm text-[var(--foreground-muted)] hover:text-[var(--foreground)] transition-colors"
    >
      <ChevronLeft size={16} aria-hidden />
      Назад к каталогу
    </Link>
  );
}

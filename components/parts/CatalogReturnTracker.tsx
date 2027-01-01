"use client";

import { useEffect } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import {
  CATALOG_URL_KEY,
  OPENED_FROM_CATALOG_KEY,
  isProductHref,
} from "@/lib/parts/catalog-return";

/**
 * Ставится на страницу каталога. Запоминает адрес каталога с фильтрами и
 * отмечает момент перехода в карточку товара (см. lib/parts/catalog-return.ts).
 * Ничего не рисует.
 */
export function CatalogReturnTracker(): null {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const qs = searchParams.toString();

  useEffect(() => {
    try {
      sessionStorage.setItem(CATALOG_URL_KEY, qs ? `${pathname}?${qs}` : pathname);
    } catch {
      // Приватный режим без хранилища: кнопка просто поведёт на /parts.
    }
  }, [pathname, qs]);

  useEffect(() => {
    function onClick(e: MouseEvent): void {
      // Новая вкладка/окно: там своей истории нет, шагать назад некуда.
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as Element | null)?.closest?.("a[href]");
      if (!a) return;
      const url = new URL((a as HTMLAnchorElement).href, location.href);
      if (url.origin !== location.origin) return;
      const target = url.pathname + url.search;
      if (!isProductHref(target)) return;
      try {
        sessionStorage.setItem(OPENED_FROM_CATALOG_KEY, String(Date.now()));
      } catch {
        // см. выше
      }
    }
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, []);

  return null;
}

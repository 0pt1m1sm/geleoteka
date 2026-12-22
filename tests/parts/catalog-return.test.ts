import { describe, expect, it } from "vitest";
import {
  CATALOG_FALLBACK,
  OPENED_MARK_TTL_MS,
  isProductHref,
  openedFromCatalog,
  safeCatalogUrl,
} from "@/lib/parts/catalog-return";

describe("возврат из карточки в каталог", () => {
  it("адрес каталога берётся только свой", () => {
    expect(safeCatalogUrl("/parts?category=brakes&page=2")).toBe("/parts?category=brakes&page=2");
    expect(safeCatalogUrl("/parts")).toBe("/parts");
    for (const bad of [null, "", "https://evil.example/parts", "//evil.example", "/parts/oem/X", "/partsx", "/admin"]) {
      expect(safeCatalogUrl(bad)).toBe(CATALOG_FALLBACK);
    }
  });

  it("отметка «открыта из каталога» действует только сразу после клика", () => {
    const now = 1_000_000;
    expect(openedFromCatalog(String(now - 500), now)).toBe(true);
    expect(openedFromCatalog(String(now - OPENED_MARK_TTL_MS), now)).toBe(false);
    expect(openedFromCatalog(String(now + 10), now)).toBe(false);
    expect(openedFromCatalog(null, now)).toBe(false);
    expect(openedFromCatalog("мусор", now)).toBe(false);
  });

  it("отметку ставят только ссылки на товары", () => {
    expect(isProductHref("/parts/filtr-maslyanyy")).toBe(true);
    expect(isProductHref("/parts/oem/A4633260500?v=A4633260500-U3")).toBe(true);
    expect(isProductHref("/parts/cart")).toBe(false);
    expect(isProductHref("/parts/cart?x=1")).toBe(false);
    expect(isProductHref("/parts?page=2")).toBe(false);
    expect(isProductHref("/parts")).toBe(false);
    expect(isProductHref("/rentals/1")).toBe(false);
  });
});

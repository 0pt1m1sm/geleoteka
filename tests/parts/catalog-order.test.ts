import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CATALOG_ORDER_BY } from "@/lib/parts/catalog-order";

describe("порядок витрины запчастей", () => {
  it("последний ключ уникален — равные названия не перескакивают между страницами", () => {
    expect(Object.keys(CATALOG_ORDER_BY[CATALOG_ORDER_BY.length - 1])).toEqual(["id"]);
  });

  it("каталог сортирует именно по этому порядку", () => {
    const src = readFileSync("app/(public)/parts/page.tsx", "utf8");
    expect(src).toContain("orderBy: [...CATALOG_ORDER_BY]");
    expect(src).not.toMatch(/orderBy:\s*\{\s*name:\s*"asc"\s*\}/);
  });
});

import { describe, expect, it } from "vitest";
import { slugify } from "@/lib/slug";

/**
 * Ведущий/замыкающий дефис не срезался: `.trim()` снимает только пробелы, а
 * коллапс дефисов оставляет единственный дефис на границе строки нетронутым.
 * Частый случай при импорте из Excel/1С — ведущий дефис в названии строки.
 */
describe("slugify", () => {
  it("срезает ведущий дефис, оставшийся после подстановки пробела", () => {
    expect(slugify("- Oil filter")).toBe("oil-filter");
  });

  it("срезает замыкающий дефис", () => {
    expect(slugify("Oil filter -")).toBe("oil-filter");
  });

  it("срезает дефисы с обеих сторон", () => {
    expect(slugify("- Oil filter -")).toBe("oil-filter");
  });

  it("обычное название остаётся без изменений по смыслу", () => {
    expect(slugify("Oil Filter 2000")).toBe("oil-filter-2000");
  });
});

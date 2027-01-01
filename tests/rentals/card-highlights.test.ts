import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ADDRESS_TOKEN, resolveCardHighlights } from "@/lib/rentals/card-highlights";
import { CMS_SCHEMA } from "@/lib/cms-schema";

describe("пункты под кнопкой бронирования", () => {
  it("подставляет адрес и помечает пункт про адрес", () => {
    const out = resolveCardHighlights(
      [{ text: "Страховка" }, { text: `Выдача — ${ADDRESS_TOKEN}` }],
      "  Химки, стр. 4 ",
    );
    expect(out).toEqual([
      { text: "Страховка", isAddress: false },
      { text: "Выдача — Химки, стр. 4", isAddress: true },
    ]);
  });

  it("пункт с адресом прячется, пока адрес пуст; пустые пункты не рисуются", () => {
    const out = resolveCardHighlights(
      [{ text: "  " }, { text: `Выдача — ${ADDRESS_TOKEN}` }, { text: "Поддержка" }, {}],
      "",
    );
    expect(out).toEqual([{ text: "Поддержка", isAddress: false }]);
  });

  it("пустой список из CMS — пустой блок (владелец убрал все пункты)", () => {
    expect(resolveCardHighlights([], "адрес")).toEqual([]);
  });

  it("умолчание в CMS повторяет то, что было на сайте до переноса", () => {
    const def = CMS_SCHEMA["rentals.card.highlights"];
    expect(def.type).toBe("list");
    expect(resolveCardHighlights(def.defaultValue, "А").map((h) => h.text)).toEqual([
      "Страховка КАСКО включена",
      "Поддержка 24/7",
      "Выдача — А",
    ]);
  });
});

describe("тексты карточки аренды не зашиты в код", () => {
  // Владелец не мог убрать эти строки: они были прямо в JSX страницы.
  const PAGE = "app/(public)/rentals/[id]/page.tsx";
  it.each(["Поддержка 24/7", "Скидка 10%", "Страховка КАСКО включена"])("«%s» только в CMS", (text) => {
    expect(readFileSync(PAGE, "utf8")).not.toContain(text);
  });
});

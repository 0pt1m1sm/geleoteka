import { describe, expect, it } from "vitest";

import {
  cardAttributes,
  cardConfigFrom,
  cardShowsVideo,
  DEFAULT_CARD_FIELDS,
  parseCardFields,
} from "@/lib/parts/card-fields";

const rows = [
  { key: "comment", label: "Комментарий", value: "клиент Петров, не продавать" },
  { key: "color", label: "Цвет", value: "чёрный" },
  { key: "condition", label: "Оценка состояния", value: "Без дефектов" },
  { key: "manufacturer", label: "Производитель", value: "Bilstein" },
  { key: "", label: "Строка без ключа", value: "x" },
];

describe("конфигурация карточки товара", () => {
  it("нет записи — умолчание: только нужное покупателю, без внутренних заметок", () => {
    const config = cardConfigFrom(undefined);
    expect(config.isDefault).toBe(true);
    expect(config.fields).toEqual(DEFAULT_CARD_FIELDS);
    for (const k of ["comment", "note", "last_rack", "in_storages", "partname_id", "carsrc", "tnved"]) {
      expect(DEFAULT_CARD_FIELDS).not.toContain(k);
    }
    expect(cardAttributes(rows, config).map((r) => r.key)).toEqual(["condition", "manufacturer", "color"]);
  });

  it("сохранённый выбор задаёт и состав, и порядок строк", () => {
    const config = cardConfigFrom(["manufacturer", "comment"]);
    expect(config.isDefault).toBe(false);
    expect(cardAttributes(rows, config).map((r) => r.label)).toEqual(["Производитель", "Комментарий"]);
  });

  it("пустой выбор — пустая карточка, а не умолчание", () => {
    const config = cardConfigFrom([]);
    expect(config.isDefault).toBe(false);
    expect(cardAttributes(rows, config)).toEqual([]);
    expect(cardShowsVideo(config)).toBe(false);
  });

  it("строка без ключа не показывается: её не с чем сопоставить", () => {
    expect(cardAttributes(rows, cardConfigFrom(["color", ""]))).toHaveLength(1);
  });

  it("битая запись в базе — умолчание, а мусорные ключи и повторы отбрасываются", () => {
    expect(cardConfigFrom("not-an-array").isDefault).toBe(true);
    expect(parseCardFields(["color", "color", "DROP TABLE", 5, "video_url"])).toEqual(["color", "video_url"]);
  });

  it("видео — по выбору", () => {
    expect(cardShowsVideo(cardConfigFrom(undefined))).toBe(true);
    expect(cardShowsVideo(cardConfigFrom(["color"]))).toBe(false);
  });
});

describe("строки, собранные из полей", () => {
  const all = [
    { key: "condition", label: "Состояние", value: "Хорошее" },
    { key: "carsrc_mark", label: "Марка", value: "Mercedes" },
    { key: "carsrc_model", label: "Модель", value: "G" },
  ];

  it("«Происхождение» уходит, только когда показаны ВСЕ заполненные поля донора", async () => {
    const { coversOriginNote, coversConditionNote } = await import("@/lib/parts/attributes");
    expect(coversOriginNote([all[2]], all)).toBe(false);
    expect(coversOriginNote([all[1], all[2]], all)).toBe(true);
    expect(coversOriginNote([], [all[0]])).toBe(false);
    expect(coversConditionNote([all[0]])).toBe(true);
    expect(coversConditionNote([all[1]])).toBe(false);
  });
});

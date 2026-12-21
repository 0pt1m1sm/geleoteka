import { describe, expect, it } from "vitest";

import {
  classifyCondition,
  freeStock,
  parseConditionNames,
  parseProductsPage,
  parseSettings,
  planProduct,
  type BazonProduct,
} from "@/lib/integrations/bazon/catalog";
import { readPartAttributes } from "@/lib/parts/attributes";
import { cardAttributes, cardConfigFrom } from "@/lib/parts/card-fields";

const names = new Map([
  ["1", "Новый"],
  ["2", "Б/у"],
  ["3", "Восстановленный"],
  ["4", "Уценка"],
]);

function product(over: Partial<BazonProduct> = {}): BazonProduct {
  return {
    id: 101,
    name: "Фара левая",
    type: "part",
    used: "2",
    price: 15000,
    byStorages: [
      { storageId: 1, amount: 3, reserved: 1 },
      { storageId: 2, amount: 5, reserved: 0 },
    ],
    pictures: ["https://img.baz-on.ru/a.jpg"],
    mfrnumber: "A463-820-12 61",
    partname: "Фара",
    manufacturer: "Mercedes-Benz",
    advertText: "Отличное состояние",
    fields: {
      condition: "Царапина на стекле",
      carsrc_mark: "Mercedes",
      carsrc_model: "G",
      carsrc_body: "463",
      carsrc_year: "2015",
    },
    ...over,
  };
}

const settings = parseSettings({ storageIds: [1, 2] });

describe("состояние товара Bazon", () => {
  it("распознаётся по подписи справочника", () => {
    expect(classifyCondition("1", names, "SKIP")).toBe("NEW");
    expect(classifyCondition("2", names, "SKIP")).toBe("USED");
    expect(classifyCondition("3", names, "SKIP")).toBe("REFURBISHED");
  });

  it("без справочника — по самому значению, с кириллическими границами слова", () => {
    expect(classifyCondition("б/у", new Map(), "SKIP")).toBe("USED");
    expect(classifyCondition("Б.У", new Map(), "SKIP")).toBe("USED");
    expect(classifyCondition("контрактная", new Map(), "SKIP")).toBe("USED");
    expect(classifyCondition("new", new Map(), "SKIP")).toBe("NEW");
    // «бук» и «бумага» — не б/у.
    expect(classifyCondition("бук", new Map(), "SKIP")).toBeNull();
  });

  it("незнакомое значение — null (товар не публикуется, а идёт в разбор)", () => {
    expect(classifyCondition("4", names, "SKIP")).toBeNull();
  });

  it("пустое — по настройке", () => {
    expect(classifyCondition(null, names, "SKIP")).toBe("UNSET");
    expect(classifyCondition("", names, "NEW")).toBe("NEW");
    expect(classifyCondition(" ", names, "USED")).toBe("USED");
  });
});

describe("товар Bazon → карточка", () => {
  it("б/у: свободный остаток по выбранным складам, артикул, тексты", () => {
    const r = planProduct(product(), { settings, conditionNames: names });
    expect(r.kind).toBe("plan");
    if (r.kind !== "plan") return;
    expect(r.part).toMatchObject({
      externalId: "101",
      article: "A463-820-12 61",
      sku: "A4638201261",
      condition: "USED",
      price: 15000,
      stock: 7, // (3−1) + (5−0)
      sellable: true,
      conditionNote: "Царапина на стекле",
      originNote: "Mercedes G 463 2015",
      description: "Отличное состояние",
      oem: "A4638201261",
    });
    expect(r.warnings).toEqual([]);
  });

  it("невыбранный склад в остаток не входит", () => {
    const r = planProduct(product(), { settings: parseSettings({ storageIds: [2] }), conditionNames: names });
    expect(r.kind === "plan" && r.part.stock).toBe(5);
  });

  it("резерв больше наличия не уводит склад в минус", () => {
    expect(freeStock([{ storageId: 1, amount: 1, reserved: 3 }, { storageId: 2, amount: 2, reserved: 0 }], null)).toBe(2);
  });

  it("б/у без свободного остатка не продаётся; новый — по настройке «под заказ»", () => {
    const empty = { byStorages: [{ storageId: 1, amount: 1, reserved: 1 }] };
    const used = planProduct(product(empty), { settings, conditionNames: names });
    expect(used.kind === "plan" && used.part.sellable).toBe(false);
    const fresh = planProduct(product({ ...empty, used: "1" }), { settings: { ...settings, showOutOfStock: true }, conditionNames: names });
    expect(fresh.kind === "plan" && fresh.part.sellable).toBe(true);
    const freshHidden = planProduct(product({ ...empty, used: "1" }), { settings, conditionNames: names });
    expect(freshHidden.kind === "plan" && freshHidden.part.sellable).toBe(false);
  });

  it("у нового товара нет текстов состояния и донора", () => {
    const r = planProduct(product({ used: "1" }), { settings, conditionNames: names });
    expect(r.kind === "plan" && r.part.conditionNote).toBeNull();
    expect(r.kind === "plan" && r.part.originNote).toBeNull();
  });

  it("цена с копейками не округляется молча", () => {
    const r = planProduct(product({ price: 1999.5 }), { settings, conditionNames: names });
    expect(r.kind).toBe("plan");
    if (r.kind !== "plan") return;
    expect(r.part.price).toBeNull();
    expect(r.part.sellable).toBe(false);
    expect(r.warnings.map((w) => w.kind)).toContain("PRICE_FRACTIONAL");
    const whole = planProduct(product({ price: 2000.0000001 }), { settings, conditionNames: names });
    expect(whole.kind === "plan" && whole.part.price).toBe(2000);
  });

  it("нулевая цена — не на витрину", () => {
    const r = planProduct(product({ price: 0 }), { settings, conditionNames: names });
    expect(r.kind === "plan" && r.part.sellable).toBe(false);
  });

  it("без номера производителя — служебный артикул BZ-<id>, без OEM", () => {
    const r = planProduct(product({ mfrnumber: null }), { settings, conditionNames: names });
    expect(r.kind === "plan" && r.part).toMatchObject({ article: "BZ-101", sku: "BZ101", oem: null });
  });

  it("фото: только https и только с хостов Bazon; чужой хост — предупреждение", () => {
    const r = planProduct(
      product({
        pictures: ["http://img.baz-on.ru/a.jpg", "https://img.baz-on.ru/b.jpg", "https://evil.example/c.jpg", "не url", "https://img.baz-on.ru/b.jpg"],
      }),
      { settings, conditionNames: names },
    );
    expect(r.kind === "plan" && r.part.photos).toEqual(["https://img.baz-on.ru/b.jpg"]);
    expect(r.kind === "plan" && r.warnings.map((w) => w.kind)).toEqual(["PHOTO_HOST"]);
  });

  it("не запчасть (шины, услуги) пропускается", () => {
    expect(planProduct(product({ type: "tire" }), { settings, conditionNames: names })).toEqual({ kind: "skip", reason: "NOT_A_PART" });
  });

  it("неизвестное состояние — в разбор", () => {
    const r = planProduct(product({ used: "4" }), { settings, conditionNames: names });
    expect(r.kind).toBe("issue");
  });

  it("внутренние заметки Bazon хранятся у товара, но в тексты карточки и на витрину по умолчанию не попадают", () => {
    const page = parseProductsPage({
      found: 1,
      products: [
        {
          id: 5, name: "X", type: "part", used: "1", price: 10, by_storages: [], pictures_urls: [],
          chars: { comment: "закупка у Пети за 3000", note: "полка 4", comment_for_advert: null, condition: null, chars_part: {} },
        },
      ],
    });
    const r = planProduct(page.products[0], { settings, conditionNames: names });
    if (r.kind !== "plan") throw new Error(r.kind);
    const { attributes, ...texts } = r.part;
    expect(JSON.stringify(texts)).not.toContain("Пети");
    expect(JSON.stringify(texts)).not.toContain("полка");
    // Как данные — есть (включить можно одной галкой в конфигурации)…
    expect(attributes.map((a) => a.key)).toEqual(expect.arrayContaining(["comment", "note"]));
    // …но витрина по умолчанию их не показывает.
    const shown = cardAttributes(readPartAttributes(attributes), cardConfigFrom(undefined));
    expect(JSON.stringify(shown)).not.toContain("Пети");
    expect(JSON.stringify(shown)).not.toContain("полка");
  });
});

describe("разбор ответов", () => {
  it("страница товаров: битые строки отбраковываются, maxId считается по всем", () => {
    const page = parseProductsPage({
      found: 3,
      products: [
        { id: 7, name: "A", type: "part", used: null, price: 5, by_storages: [{ storage_id: 1, amount: 2, reserved: 0 }], pictures_urls: [] },
        { id: 9, name: "B", type: "part", price: -1 },
        { name: "без id" },
      ],
    });
    expect(page.products.map((p) => p.id)).toEqual([7]);
    expect(page.rejected).toBe(2);
    expect(page.received).toBe(3);
    expect(page.maxId).toBe(9);
  });

  it("значения состояния из getCategoryChars", () => {
    const m = parseConditionNames({
      chars: [
        { field_name: "color", values: [{ value: "x", name: "y" }] },
        { field_name: "used", values: [{ value: "1", name: "Новый" }, { value: "2", name: "Б/у" }] },
      ],
    });
    expect([...m.entries()]).toEqual([["1", "Новый"], ["2", "Б/у"]]);
  });

  it("настройки: мусор отбрасывается, умолчания безопасные", () => {
    const s = parseSettings({ storageIds: [1, "2", -3, 4.5], nullCondition: "DROP", showOutOfStock: "yes" });
    expect(s.storageIds).toEqual([1]);
    expect(s.nullCondition).toBe("SKIP");
    expect(s.showOutOfStock).toBe(false);
    expect(s.apiBaseUrl).toBe("https://geleoteka.baz-on.ru/external-api/v2");
    expect(parseSettings(null).storageIds).toBeNull();
  });
});

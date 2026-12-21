import { describe, expect, it } from "vitest";

import { parseProductsPage, parseSettings, planProduct } from "@/lib/integrations/bazon/catalog";
import {
  BAZON_FIELDS,
  buildAttributes,
  collectRawFields,
  decodeField,
  listFieldsForAdmin,
  parseCharDictionary,
  visibleFieldSet,
} from "@/lib/integrations/bazon/fields";
import { readPartAttributes, readVideoUrl } from "@/lib/parts/attributes";

// Словарь в форме ответа getCategoryChars.
const dictionary = parseCharDictionary({
  chars: [
    { field_name: "used", name: "Состояние товара", required: true, value_kind: "values", values: [
      { value: "new", name: "Новый" }, { value: "used", name: "Б/у" },
    ] },
    { field_name: "condition", name: "Состояние", required: false, value_kind: "values", values: [
      { value: "80", name: "Хорошее" }, { value: "60", name: "Удовлетворительное" },
    ] },
    { field_name: "front_back", name: "Перед/зад", required: false, value_kind: "values", values: [
      { value: "1", name: "Перед" }, { value: "2", name: "Зад" },
    ] },
    { field_name: "dimensions", name: "Габариты, см", required: false, value_kind: "json", values: [] },
    { field_name: "weight", name: "Вес, кг", required: false, value_kind: "number", values: [] },
    { field_name: "comment", name: "Комментарий", required: false, value_kind: "text", values: [] },
    { field_name: "warranty_days", name: "Гарантия, дней", required: false, value_kind: "number", values: [] },
  ],
});
const conditionNames = new Map(dictionary.get("used")?.values ?? []);

// Товар в форме ответа getProducts?with=chars_full — как его отдаёт Bazon.
function rawProduct(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 7001,
    created_at: "2026-11-02 10:15:00",
    name: "Амортизатор задний",
    type: "part",
    used: "used",
    oldbarcode: null,
    price: 25000,
    install_price: null,
    drom_discount_value: null,
    amount: 1,
    reserved: 0,
    last_rack: "A-12",
    in_storages: "Склад Гелеотека",
    in_movings_to: "",
    by_storages: [{ storage_id: 1, amount: 1, reserved: 0, moving_amount: 0, moving_reserved: 0 }],
    pictures_urls: ["https://img.baz-on.ru/1.jpg"],
    video_url: "https://youtu.be/abc",
    chars: {
      condition: "80",
      comment: "клиент Петров, не продавать до пятницы",
      note: null,
      comment_for_advert: "Без течей",
      dimensions: "{\"length\":60,\"width\":10,\"height\":10,\"volume\":0.006}",
      weight: "2.5",
      warranty_days: "14",
      origin_country: "Германия",
      chars_part: {
        partname_id: "123",
        partname_name: "Амортизатор подвески",
        carsrc: "55",
        carsrc_mark: "Mercedes",
        carsrc_model: "G",
        carsrc_body: "W463",
        carsrc_motor: null,
        carsrc_year: "2016",
        front_back: "2",
        left_right: null,
        manufacturer: "Bilstein",
        mfrnumber: "A4633260500",
        crossnumbers: "24-145564, 4633260500",
      },
      chars_wheel: null,
    },
    ...over,
  };
}

function plan(over: Record<string, unknown> = {}, settingsRaw: Record<string, unknown> = {}) {
  const page = parseProductsPage({ found: 1, products: [rawProduct(over)] });
  const r = planProduct(page.products[0], {
    settings: parseSettings({ storageIds: [1], ...settingsRaw }),
    conditionNames,
    dictionary,
  });
  if (r.kind !== "plan") throw new Error(`ожидался план, получено ${r.kind}`);
  return r.part;
}

const byLabel = (rows: Array<{ label: string; value: string }>) => Object.fromEntries(rows.map((r) => [r.label, r.value]));

describe("поля товара Bazon", () => {
  it("собираются все слои: верхний уровень, chars, chars_part", () => {
    const raw = collectRawFields(rawProduct());
    expect(raw).toMatchObject({
      created_at: "2026-11-02 10:15:00",
      last_rack: "A-12",
      video_url: "https://youtu.be/abc",
      condition: "80",
      comment: "клиент Петров, не продавать до пятницы",
      weight: "2.5",
      warranty_days: "14",
      partname_name: "Амортизатор подвески",
      front_back: "2",
      crossnumbers: "24-145564, 4633260500",
    });
    // Служебное и то, что стоит в карточке отдельно, — не характеристика.
    for (const k of ["id", "price", "amount", "used", "by_storages", "pictures_urls", "chars_part"]) {
      expect(raw).not.toHaveProperty(k);
    }
    // Пустое не собирается.
    expect(raw).not.toHaveProperty("note");
    expect(raw).not.toHaveProperty("in_movings_to");
  });

  it("ключи справочников расшифровываются словарём — регресс «Состояние: 80»", () => {
    const part = plan();
    expect(part.conditionNote).toBe("Хорошее");
    const rows = byLabel(part.attributes);
    expect(rows["Состояние"]).toBe("Хорошее");
    expect(rows["Перед/зад"]).toBe("Зад");
    expect(part.originNote).toBe("Mercedes G W463 2016");
  });

  it("подписи — из словаря Bazon, габариты — читаемо", () => {
    const rows = byLabel(plan().attributes);
    expect(rows["Габариты, см"]).toBe("60 × 10 × 10, объём 0.006");
    expect(rows["Вес, кг"]).toBe("2.5");
    expect(rows["Производитель"]).toBe("Bilstein");
    expect(rows["Кросс-номера"]).toBe("24-145564, 4633260500");
    expect(rows["Страна происхождения"]).toBe("Германия");
  });

  it("по умолчанию внутренние заметки, полки и служебные id на витрину не идут", () => {
    const keys = plan().attributes.map((a) => a.key);
    for (const k of ["comment", "last_rack", "in_storages", "partname_id", "carsrc", "created_at", "mfrnumber"]) {
      expect(keys).not.toContain(k);
    }
    // Поле, о котором реестр не знает, по умолчанию скрыто.
    expect(keys).not.toContain("warranty_days");
  });

  it("владелец может включить любое поле, в том числе незнакомое реестру", () => {
    const part = plan({}, { visibleFields: ["comment", "warranty_days", "last_rack"] });
    expect(byLabel(part.attributes)).toEqual({
      "Комментарий": "клиент Петров, не продавать до пятницы",
      "Полка": "A-12",
      "Гарантия, дней": "14",
    });
    expect(part.videoUrl).toBeNull(); // видео не отмечено
  });

  it("пустой выбор — пустые характеристики, а не умолчание", () => {
    const part = plan({}, { visibleFields: [] });
    expect(part.attributes).toEqual([]);
    expect(parseSettings({ visibleFields: [] }).visibleFields).toEqual([]);
    expect(parseSettings({}).visibleFields).toBeNull();
  });

  it("видео — только https", () => {
    expect(plan().videoUrl).toBe("https://youtu.be/abc");
    expect(plan({ video_url: "http://youtu.be/abc" }).videoUrl).toBeNull();
    expect(plan({ video_url: "javascript:alert(1)" }).videoUrl).toBeNull();
  });

  it("значение, которого нет в словаре, показывается как есть, а не теряется", () => {
    expect(decodeField("condition", "95", dictionary)).toBe("95");
  });

  it("смена выбора полей меняет план — проход перепишет карточки", () => {
    expect(plan().attributes).not.toEqual(plan({}, { visibleFields: ["weight"] }).attributes);
  });

  it("реестр покрывает все поля товара из спецификации", () => {
    const spec = [
      "oldbarcode", "install_price", "drom_discount_value", "last_rack", "in_storages", "in_movings_to", "video_url", "created_at",
      "condition", "comment", "note", "note2", "note3", "comment_for_advert", "title_for_advert", "dimensions", "weight",
      "package_dimensions", "package_weight", "tnved", "okpd2", "origin_country", "compliance_doc_number",
      "compliance_doc_date", "compliance_sgr_number", "compliance_sgr_date", "compliance_doc_not_required", "tag_for_export",
      "partname_id", "partname_name", "carsrc", "carsrc_mark", "carsrc_model", "carsrc_body", "carsrc_motor", "carsrc_year",
      "carsrc_complection", "front_back", "left_right", "color", "marking", "manufacturer", "mfrnumber", "crossnumbers",
      "wheel_part", "wheel_set_number", "wheel_disk_diameter", "tire_producer", "tire_model", "tire_season", "tire_width",
      "tire_height", "tire_speed_index", "tire_load_coef", "tire_produce_date", "tire_wearout", "tire_vehicle_type",
      "tire_protector_type", "tire_lt", "tire_runflat", "tire_cord_type", "tire_marking_type", "disk_producer", "disk_model",
      "disk_type", "disk_width", "disk_pcd", "disk_et", "disk_dia", "disk_mfrnumber",
    ];
    const known = new Set(BAZON_FIELDS.map((f) => f.key));
    expect(spec.filter((k) => !known.has(k))).toEqual([]);
  });

  it("админка видит поля словаря и замеченные в товарах", () => {
    const list = listFieldsForAdmin(
      [...dictionary.values()].map((d) => ({ key: d.key, label: d.label })),
      ["mystery_field"],
      null,
    );
    const byKey = new Map(list.map((f) => [f.key, f]));
    expect(byKey.get("warranty_days")).toMatchObject({ label: "Гарантия, дней", visible: false });
    expect(byKey.get("mystery_field")).toMatchObject({ visible: false });
    expect(byKey.get("front_back")).toMatchObject({ label: "Перед/зад", visible: true });
    expect(byKey.has("used")).toBe(false);
  });

  it("порядок строк — порядок реестра, незнакомые — в конце", () => {
    const rows = buildAttributes(
      { zz_extra: "1", weight: "2", partname_name: "Фара" },
      new Map(),
      visibleFieldSet(["zz_extra", "weight", "partname_name"]),
    );
    expect(rows.map((r) => r.key)).toEqual(["partname_name", "weight", "zz_extra"]);
  });
});

describe("характеристики на витрине", () => {
  it("битая запись не роняет карточку", () => {
    expect(readPartAttributes(null)).toEqual([]);
    expect(readPartAttributes("x")).toEqual([]);
    expect(readPartAttributes([{ label: "Цвет", value: "чёрный" }, { label: 1 }, null, { label: "", value: "x" }])).toEqual([
      { key: "", label: "Цвет", value: "чёрный" },
    ]);
    expect(readVideoUrl("http://x")).toBeNull();
    expect(readVideoUrl("https://x.ru/v")).toBe("https://x.ru/v");
  });
});

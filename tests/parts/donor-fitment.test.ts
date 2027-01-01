import { describe, expect, it } from "vitest";
import {
  autoMatch,
  choiceToRule,
  donorFromAttributes,
  donorKey,
  groupDonors,
  parseDonorYear,
  resolveFitment,
  ruleToChoice,
  type CatalogGeneration,
  type DonorInfo,
} from "@/lib/parts/donor-fitment";

const gen = (id: string, code: string, yearFrom: number, yearTo: number | null, modelId = "g", modelName = "G-Class"): CatalogGeneration => ({
  id,
  code,
  yearFrom,
  yearTo,
  modelId,
  modelName,
  manufacturerName: "Mercedes-Benz",
});

// Срез настоящего справочника: у G-Class пересекаются годы W461/W463/W463A,
// у GLE свой кузов W166 — индексы кузовов уникальны, годы — нет.
const CATALOG: CatalogGeneration[] = [
  gen("w460", "W460", 1979, 1991),
  gen("w461", "W461", 1985, 2022),
  gen("w463", "W463", 1990, 2018),
  gen("w463a", "W463A", 2018, 2024),
  gen("w465", "W465", 2024, null),
  gen("w166", "W166", 2011, 2019, "gle", "GLE"),
];

const donor = (body: string, year: number | null, model = "G", mark = "Mercedes"): DonorInfo => ({ mark, model, body, year });

describe("автоподбор поколения по донору", () => {
  it("кузов и год из Bazon дают поколение справочника", () => {
    expect(autoMatch(donor("W463", 2016), CATALOG)).toEqual({ generationId: "w463", via: "auto" });
    // Тот же индекс кузова после 2018 — уже новое поколение W463A.
    expect(autoMatch(donor("W463", 2020), CATALOG).generationId).toBe("w463a");
    expect(autoMatch(donor("w 463", 2010), CATALOG).generationId).toBe("w463");
    expect(autoMatch(donor("463", 2010), CATALOG).generationId).toBe("w463");
    expect(autoMatch(donor("W166", 2015, "GLE"), CATALOG).generationId).toBe("w166");
  });

  it("стык поколений и год без указания — побеждает точный код кузова", () => {
    expect(autoMatch(donor("W463", 2018), CATALOG).generationId).toBe("w463");
    expect(autoMatch(donor("W463", null), CATALOG).generationId).toBe("w463");
    expect(autoMatch(donor("W463A", 2018), CATALOG).generationId).toBe("w463a");
  });

  it("без кузова — модель и год; несколько поколений подходят — не гадаем", () => {
    const r = autoMatch(donor("", 2016), CATALOG);
    expect(r).toMatchObject({ generationId: null, via: "unmatched", reason: "AMBIGUOUS" });
    expect(r.candidates?.sort()).toEqual(["w461", "w463"]);
    expect(autoMatch(donor("", 1980), CATALOG).generationId).toBe("w460");
  });

  it("чужая марка, неизвестный кузов, год вне поколения — не сопоставлено", () => {
    expect(autoMatch(donor("W463", 2016, "X5", "BMW"), CATALOG).reason).toBe("NO_BRAND");
    expect(autoMatch(donor("E70", 2016, "X5"), CATALOG).reason).toBe("NO_CANDIDATES");
    expect(autoMatch(donor("W463", 1980), CATALOG).reason).toBe("NO_YEAR_MATCH");
  });

  it("марка пишется по-разному — «Mercedes» и «Mercedes-Benz» одно и то же", () => {
    expect(autoMatch(donor("W463", 2016, "G", "MERCEDES-BENZ"), CATALOG).generationId).toBe("w463");
    expect(autoMatch(donor("W463", 2016, "G", "mercedes benz"), CATALOG).generationId).toBe("w463");
  });

  it("модель «G» не путается с «GL»", () => {
    const withGl = [...CATALOG, gen("x164", "X164", 2006, 2012, "gl", "GL")];
    expect(autoMatch(donor("", 2008, "GL"), withGl).generationId).toBe("x164");
  });
});

describe("ручное правило главнее автоматики", () => {
  const d = donor("W463", 2020);
  it("конкретное поколение", () => {
    expect(resolveFitment(d, { modelId: null, generationId: "w463" }, CATALOG)).toEqual({ generationId: "w463", via: "rule-generation" });
  });
  it("модель — поколение по году донора, кузов отсекает соседей", () => {
    // Марку автоматика не узнала («Мерседес»), владелец указал модель.
    const d2 = donor("W463", 2020, "Гелик", "Мерседес");
    expect(autoMatch(d2, CATALOG).reason).toBe("NO_BRAND");
    expect(resolveFitment(d2, { modelId: "g", generationId: null }, CATALOG)).toEqual({ generationId: "w463a", via: "rule-model" });
    expect(resolveFitment(donor("W463", 2010, "Гелик", "Мерседес"), { modelId: "g", generationId: null }, CATALOG).generationId).toBe("w463");
    // Без кузова годы W461 и W463A перекрываются — честно «несколько вариантов».
    const r = resolveFitment(donor("", 2020), { modelId: "g", generationId: null }, CATALOG);
    expect(r).toMatchObject({ generationId: null, via: "rule-model", reason: "AMBIGUOUS" });
  });
  it("«не связывать»", () => {
    expect(resolveFitment(d, { modelId: null, generationId: null }, CATALOG)).toEqual({ generationId: null, via: "rule-none" });
  });
  it("поколение из правила сняли со справочника — правило молчит, а не врёт", () => {
    expect(resolveFitment(d, { modelId: null, generationId: "gone" }, CATALOG).generationId).toBeNull();
  });
  it("без донора — ничего", () => {
    expect(resolveFitment(null, undefined, CATALOG)).toMatchObject({ generationId: null, reason: "NO_DONOR" });
  });
});

describe("донор из характеристик товара", () => {
  it("читает ключи Bazon и год", () => {
    const rows = [
      { key: "carsrc_mark", value: " Mercedes " },
      { key: "carsrc_model", value: "G" },
      { key: "carsrc_body", value: "W463" },
      { key: "carsrc_year", value: "2016 г." },
      { key: "color", value: "чёрный" },
    ];
    expect(donorFromAttributes(rows)).toEqual({ mark: "Mercedes", model: "G", body: "W463", year: 2016 });
    expect(donorFromAttributes([{ key: "color", value: "x" }])).toBeNull();
  });

  it("год: мусор и невозможные значения — null", () => {
    expect(parseDonorYear("2016-2018")).toBe(2016);
    expect(parseDonorYear("н/д")).toBeNull();
    expect(parseDonorYear(2016)).toBeNull();
    expect(parseDonorYear("3016")).toBeNull();
  });

  it("ключ группы не зависит от регистра, пробелов и дефисов; год в ключ не входит", () => {
    expect(donorKey({ mark: "Mercedes-Benz", model: "G", body: "W 463" })).toBe(donorKey({ mark: "mercedes benz", model: "g", body: "w463" }));
    expect(donorKey({ mark: "Mercedes", model: "G", body: "W463" })).not.toBe(donorKey({ mark: "Mercedes", model: "G", body: "W463A" }));
  });

  it("группы для админки: по ключу, с разбивкой по годам, крупные сверху", () => {
    const { groups, withoutDonor } = groupDonors([
      donor("W463", 2016),
      donor("w463", 2016),
      donor("W463", 2020),
      donor("W166", 2015, "GLE"),
      null,
    ]);
    expect(withoutDonor).toBe(1);
    expect(groups.map((g) => [g.body, g.parts])).toEqual([["W463", 3], ["W166", 1]]);
    expect(groups[0].years).toEqual([{ year: 2016, parts: 2 }, { year: 2020, parts: 1 }]);
  });
});

describe("выбор в форме ↔ правило", () => {
  it("туда и обратно", () => {
    for (const c of ["auto", "none", "gen:abc123", "model:m_1"]) expect(ruleToChoice(choiceToRule(c) ?? undefined)).toBe(c);
  });
  it("чужое значение не принимается", () => {
    expect(choiceToRule("gen:")).toBeNull();
    expect(choiceToRule("drop table")).toBeNull();
    expect(choiceToRule("gen:a b")).toBeNull();
  });
});

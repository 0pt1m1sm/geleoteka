import { describe, expect, it } from "vitest";
import { buildCarFilter } from "@/lib/parts/car-filter";
import type { VehicleModel } from "@/lib/vehicle-catalog-types";

function gen(id: string, code: string, trimIds: string[] = []) {
  return {
    id,
    code,
    yearFrom: 2000,
    yearTo: null,
    defaultTrimId: `${id}-default`,
    trims: trimIds.map((t) => ({ id: t, code: t })) as never,
  };
}

const MODELS: VehicleModel[] = [
  {
    id: "m-c",
    slug: "c-class",
    name: "C-Class",
    description: null,
    engines: null,
    features: [],
    generations: [gen("g-w204", "W204"), gen("g-w205", "W205", ["t-c200"])],
  },
  {
    id: "m-g",
    slug: "g-class",
    name: "G-Class",
    description: null,
    engines: null,
    features: [],
    generations: [gen("g-w463", "W463")],
  },
];

const base = { model: "", generation: "", trim: "", showAll: false };

describe("buildCarFilter", () => {
  it("без модели — без фильтра", () => {
    expect(buildCarFilter(base, MODELS)).toEqual({ scope: { kind: "none" }, partTrims: null });
  });

  it("«Показать всё» без модели — осознанно без фильтра", () => {
    expect(buildCarFilter({ ...base, showAll: true }, MODELS).partTrims).toBeNull();
  });

  it("«Показать все запчасти для C-Class» — все поколения именно этой модели", () => {
    const f = buildCarFilter({ ...base, model: "C-Class", showAll: true }, MODELS);
    expect(f.scope).toEqual({ kind: "model", modelName: "C-Class" });
    expect(f.partTrims).toEqual({
      some: { trim: { generationId: { in: ["g-w204", "g-w205"] } } },
    });
  });

  it("только модель в адресе — тоже вся модель, не весь магазин", () => {
    const f = buildCarFilter({ ...base, model: "C-Class" }, MODELS);
    expect(f.scope.kind).toBe("model");
    expect(f.partTrims).not.toBeNull();
  });

  it("showAll перекрывает поколение — вся модель", () => {
    const f = buildCarFilter(
      { ...base, model: "C-Class", generation: "W205", showAll: true },
      MODELS,
    );
    expect(f.scope.kind).toBe("model");
  });

  it("модель + поколение — фильтр по поколению", () => {
    const f = buildCarFilter({ ...base, model: "C-Class", generation: "W205" }, MODELS);
    expect(f.scope).toEqual({
      kind: "generation",
      modelName: "C-Class",
      generationCode: "W205",
      trimId: null,
    });
    expect(f.partTrims).toEqual({ some: { trim: { generationId: "g-w205" } } });
  });

  it("комплектация — она сама плюс «все варианты» поколения", () => {
    const f = buildCarFilter(
      { ...base, model: "C-Class", generation: "W205", trim: "t-c200" },
      MODELS,
    );
    expect(f.partTrims).toEqual({ some: { trimId: { in: ["t-c200", "g-w205-default"] } } });
    expect(f.scope).toMatchObject({ trimId: "t-c200" });
  });

  it("неизвестное поколение известной модели — сужает до модели", () => {
    const f = buildCarFilter({ ...base, model: "C-Class", generation: "W999" }, MODELS);
    expect(f.scope.kind).toBe("model");
  });

  it("неизвестная модель — без фильтра", () => {
    const f = buildCarFilter({ ...base, model: "Z-Class", showAll: true }, MODELS);
    expect(f.partTrims).toBeNull();
  });

  it("модель без поколений — пустой список, а не «всё»", () => {
    const f = buildCarFilter(
      { ...base, model: "Empty" },
      [{ ...MODELS[0], name: "Empty", generations: [] }],
    );
    expect(f.partTrims).toEqual({ some: { trim: { generationId: { in: [] } } } });
  });
});

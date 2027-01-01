import type { VehicleModel } from "@/lib/vehicle-catalog-types";

/**
 * Фильтр витрины запчастей «под мою машину» — по параметрам адреса.
 *
 *  - модель + поколение (+ комплектация) — подбор под конкретный кузов;
 *  - только модель или модель + `showAll=1` («Показать все запчасти для
 *    C-Class») — все поколения этой модели. Раньше этот случай не фильтровал
 *    вовсе, и покупатель видел весь магазин под заголовком своей модели;
 *  - `showAll=1` без модели — осознанный выход «показать всё».
 *
 * Неизвестная модель (устаревшая ссылка) фильтр не включает; неизвестное
 * поколение известной модели сужает до модели. Что применилось — в `scope`,
 * по нему же витрина подписывает полосу «Ваш автомобиль».
 */
export type CarScope =
  | { kind: "none" }
  | { kind: "model"; modelName: string }
  | { kind: "generation"; modelName: string; generationCode: string; trimId: string | null };

export interface CarFilterParams {
  model: string;
  generation: string;
  trim: string;
  showAll: boolean;
}

export interface CarFilter {
  scope: CarScope;
  /** Условие на `Part.partTrims`, `null` — без фильтра по машине. */
  partTrims: Record<string, unknown> | null;
}

const NO_FILTER: CarFilter = { scope: { kind: "none" }, partTrims: null };

export function buildCarFilter(params: CarFilterParams, models: VehicleModel[]): CarFilter {
  if (!params.model) return NO_FILTER;
  const pickedModel = models.find((m) => m.name === params.model);
  if (!pickedModel) return NO_FILTER;

  const pickedGeneration =
    params.generation && !params.showAll
      ? pickedModel.generations.find((g) => g.code === params.generation)
      : undefined;

  if (pickedGeneration) {
    const defaultTrimId = pickedGeneration.defaultTrimId;
    const specificTrim = params.trim
      ? pickedGeneration.trims?.find((t) => t.id === params.trim)
      : undefined;
    const scope: CarScope = {
      kind: "generation",
      modelName: pickedModel.name,
      generationCode: pickedGeneration.code,
      trimId: specificTrim?.id ?? null,
    };
    if (specificTrim && defaultTrimId) {
      // Конкретная комплектация: её строки + «все варианты» поколения.
      return {
        scope,
        partTrims: { some: { trimId: { in: [specificTrim.id, defaultTrimId] } } },
      };
    }
    // «Не уверен» или неизвестная комплектация — всё поколение.
    return { scope, partTrims: { some: { trim: { generationId: pickedGeneration.id } } } };
  }

  // Сюда же попадает неизвестное поколение (устаревшая ссылка): модель
  // известна — сужаем до неё, а не показываем весь магазин.
  const generationIds = pickedModel.generations.map((g) => g.id);
  return {
    scope: { kind: "model", modelName: pickedModel.name },
    // Пустой список поколений даёт `in: []` — ничего не найдено, а не «всё».
    partTrims: { some: { trim: { generationId: { in: generationIds } } } },
  };
}

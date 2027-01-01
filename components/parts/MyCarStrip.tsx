"use client";

import { useMemo } from "react";
import { useSearchParams } from "next/navigation";
import { useProgressRouter } from "@/components/shared/NavigationProgressProvider";
import { modelDisplayName, trimLabel, type VehicleModel } from "@/lib/vehicle-catalog-types";
import { setMyCar } from "@/lib/my-car-store";
import type { CarScope } from "@/lib/parts/car-filter";

interface Props {
  /** Trim-aware catalog so the strip can resolve a trim id to its label. */
  models: VehicleModel[];
  /** Что фильтр витрины реально применил (см. `buildCarFilter`). */
  scope: CarScope;
}

/**
 * Sticky strip showing the car the catalog is filtered by. Driven by the
 * server-resolved `scope`, so it renders on first paint for bookmark/share-link
 * visits and always matches the filter actually applied: «C-Class · W205»,
 * with the trim label when one is picked, or «C-Class · все поколения» for the
 * model-wide «Показать все запчасти для …».
 *
 * "✕" — clears localStorage AND drops URL params (model/generation/trim). The
 *       picker reappears with fresh state, ready to pick a different vehicle.
 */
export function MyCarStrip({ models, scope }: Props): React.ReactElement | null {
  const nav = useProgressRouter();
  const searchParams = useSearchParams();

  const trimChip = useMemo(() => {
    if (scope.kind !== "generation" || !scope.trimId) return null;
    const m = models.find((mm) => mm.name === scope.modelName);
    const g = m?.generations.find((gg) => gg.code === scope.generationCode);
    const t = (g?.trims ?? []).find((tt) => tt.id === scope.trimId);
    return t ? trimLabel(t) : null;
  }, [scope, models]);

  if (scope.kind === "none") return null;

  function urlWithoutCar(): string {
    const newParams = new URLSearchParams(searchParams.toString());
    newParams.delete("model");
    newParams.delete("generation");
    newParams.delete("trim");
    newParams.delete("showAll");
    const qs = newParams.toString();
    return qs ? `/parts?${qs}` : "/parts";
  }

  function handleClear(): void {
    setMyCar(null);
    nav.replace(urlWithoutCar(), { scroll: false });
    if (typeof window !== "undefined") window.scrollTo({ top: 0, behavior: "smooth" });
  }

  return (
    <div className="sticky top-16 z-30 mb-4 flex items-center gap-3 rounded-lg border border-accent/30 bg-card px-4 py-2 text-sm shadow-sm">
      <span className="text-foreground-muted">Ваш автомобиль:</span>
      <span className="font-medium text-accent">
        {modelDisplayName(scope.modelName)} ·{" "}
        {scope.kind === "generation" ? scope.generationCode : "все поколения"}
        {trimChip && <span className="text-foreground-muted"> · {trimChip}</span>}
      </span>
      <button
        type="button"
        onClick={handleClear}
        aria-label="Сбросить выбранный автомобиль"
        className="ml-auto text-foreground-muted hover:text-[var(--color-error)] transition-colors text-base leading-none"
      >
        ✕
      </button>
    </div>
  );
}

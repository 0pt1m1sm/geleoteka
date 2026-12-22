export const dynamic = "force-dynamic";

import Link from "next/link";
import { LinkPending } from "@/components/shared/LinkPending";
import Image from "next/image";
import { tenantDb } from "@/lib/tenant/scoped-db";
import { formatPrice } from "@/lib/utils";
import { getActiveModelsWithTrims } from "@/lib/vehicle-catalog";
import { MyCarPicker } from "@/components/parts/MyCarPicker";
import { MyCarStrip } from "@/components/parts/MyCarStrip";
import { PartsFilterSidebar, PartsFilterChips } from "@/components/parts/PartsFilterSidebar";
import { PartsSearchBox } from "@/components/parts/PartsSearchBox";
import { CatalogReturnTracker } from "@/components/parts/CatalogReturnTracker";
import { Pagination } from "@/components/ui";
import { pageSeo } from "@/lib/seo";
import { getCMSText } from "@/lib/cms";

export const metadata = pageSeo({
  title: "Запчасти на Гелендваген (Mercedes G-Class) — купить в Москве",
  description:
    "Каталог оригинальных запчастей и аналогов для Гелендвагена: детали в наличии и под заказ, подбор по VIN и поколению W463. Доставка по Москве и России.",
  path: "/parts",
});

const PAGE_SIZE = 24;

interface Props {
  searchParams: Promise<{
    q?: string;
    category?: string;
    oem?: string;
    condition?: string;
    inStock?: string;
    minPrice?: string;
    maxPrice?: string;
    model?: string;
    generation?: string;
    trim?: string;
    showAll?: string;
    page?: string;
  }>;
}

export default async function PartsPage({ searchParams }: Props) {
  // Через шов изоляции: условие по арендатору добавляется само.
  const db = await tenantDb();
  const params = await searchParams;
  const q = params.q?.trim() || "";
  const categorySlug = params.category || "";
  const oemOnly = params.oem === "true";
  const inStockOnly = params.inStock === "true";
  const parsedMinPrice = params.minPrice ? parseInt(params.minPrice, 10) : NaN;
  const parsedMaxPrice = params.maxPrice ? parseInt(params.maxPrice, 10) : NaN;
  const minPrice = Number.isFinite(parsedMinPrice) ? parsedMinPrice : null;
  const maxPrice = Number.isFinite(parsedMaxPrice) ? parsedMaxPrice : null;
  const model = params.model || "";
  const generation = params.generation || "";
  const trimParam = params.trim || "";
  const showAll = params.showAll === "1";
  const hasCarFilter = Boolean(model && generation && !showAll);
  const requestedPage = Math.max(1, parseInt(params.page ?? "1", 10) || 1);

  const [categories, models, partsTitle, partsSubtitle] = await Promise.all([
    db.partCategory.findMany({ orderBy: { sortOrder: "asc" } }),
    getActiveModelsWithTrims(),
    getCMSText("catalog.parts.title"),
    getCMSText("catalog.parts.subtitle"),
  ]);

  // Заглушка Story 2 снята: б/у показываются, у них есть карточка с вариантами
  // и canonical на хозяина.
  const where: Record<string, unknown> = { isActive: true };

  if (q) {
    // Free-text search: name + article only. PartTrim relation isn't text-searchable;
    // the picker is the canonical model entry point.
    where.OR = [
      { name: { contains: q, mode: "insensitive" } },
      { article: { contains: q, mode: "insensitive" } },
    ];
  }

  if (hasCarFilter) {
    // Resolve the picked generation by walking the in-memory catalog (already cached
    // for this request) — saves a roundtrip and keeps the filter shape compact.
    const pickedModel = models.find((m) => m.name === model);
    const pickedGeneration = pickedModel?.generations.find((g) => g.code === generation);
    if (pickedGeneration) {
      const defaultTrimId = pickedGeneration.defaultTrimId;
      const specificTrim = trimParam
        ? pickedGeneration.trims?.find((t) => t.id === trimParam)
        : undefined;
      if (specificTrim && defaultTrimId) {
        // Specific trim picked: match parts tagged with this trim OR the
        // generation's default trim (which represents "fits all variants").
        where.partTrims = {
          some: { trimId: { in: [specificTrim.id, defaultTrimId] } },
        };
      } else {
        // Generation-level filter ("Не уверен" or unknown trim id): include any
        // PartTrim whose trim belongs to this generation.
        where.partTrims = { some: { trim: { generationId: pickedGeneration.id } } };
      }
    }
  }

  if (categorySlug) {
    // Already loaded above for the sidebar — resolve from memory instead of a
    // second roundtrip, same approach as the in-memory car filter resolution.
    const cat = categories.find((c: Record<string, unknown>) => c.slug === categorySlug);
    if (cat) where.categoryId = (cat as Record<string, unknown>).id;
  }

  if (oemOnly) where.isOEM = true;
  // Фильтр по состоянию: покупателю, ищущему подешевле, нужен способ показать
  // только б/у, а ищущему новое — отсечь его.
  const condParam = typeof params.condition === "string" ? params.condition : null;
  if (condParam === "NEW" || condParam === "USED" || condParam === "REFURBISHED") {
    where.condition = condParam;
  }
  // In-stock = on-hand > 0 (StockItem.quantity). Available (− reserved) needs a
  // column-to-column compare Prisma can't express in a where, so the storefront
  // filter uses on-hand; reservations are an internal concept.
  if (inStockOnly) where.stockItems = { some: { quantity: { gt: 0 } } };

  if (minPrice !== null || maxPrice !== null) {
    const priceFilter: Record<string, number> = {};
    if (minPrice !== null) priceFilter.gte = minPrice;
    if (maxPrice !== null) priceFilter.lte = maxPrice;
    where.price = priceFilter;
  }

  const totalCount = await db.part.count({ where });
  const totalPages = Math.max(1, Math.ceil(totalCount / PAGE_SIZE));
  const currentPage = Math.min(requestedPage, totalPages);
  const skip = (currentPage - 1) * PAGE_SIZE;

  const parts = await db.part.findMany({
    where,
    select: {
      id: true,
      slug: true,
      photos: true,
      name: true,
      article: true,
      isOEM: true,
      condition: true,
      price: true,
      compareAtPrice: true,
      category: { select: { name: true, slug: true } },
      stockItems: { select: { quantity: true } },
    },
    orderBy: { name: "asc" },
    take: PAGE_SIZE,
    skip,
  });

  const cats = categories.map((c: Record<string, unknown>) => ({
    name: c.name as string,
    slug: c.slug as string,
  }));

  const buildPageHref = (page: number): string => {
    const sp = new URLSearchParams();
    if (q) sp.set("q", q);
    if (categorySlug) sp.set("category", categorySlug);
    if (oemOnly) sp.set("oem", "true");
    if (inStockOnly) sp.set("inStock", "true");
    if (minPrice !== null) sp.set("minPrice", String(minPrice));
    if (maxPrice !== null) sp.set("maxPrice", String(maxPrice));
    if (model) sp.set("model", model);
    if (generation) sp.set("generation", generation);
    if (trimParam) sp.set("trim", trimParam);
    if (condParam) sp.set("condition", condParam);
    if (showAll) sp.set("showAll", "1");
    if (page > 1) sp.set("page", String(page));
    const qs = sp.toString();
    return qs ? `/parts?${qs}` : "/parts";
  };

  return (
    <div className="mx-auto max-w-7xl px-4 py-12 sm:px-6 lg:px-8">
      <CatalogReturnTracker />
      <div className="text-center mb-8">
        <h1 className="text-display text-4xl font-bold mb-2">{partsTitle}</h1>
        <p className="text-[var(--foreground-muted)]">{partsSubtitle}</p>
      </div>

      <MyCarStrip models={models} />
      {!hasCarFilter && !showAll ? <MyCarPicker models={models} /> : null}

      {/* Mobile-first stack: filter button + main content stack vertically below lg.
          Above lg the sidebar sits to the left of main. */}
      <div className="flex flex-col gap-6 lg:flex-row">
        <PartsFilterSidebar categories={cats} />

        <main className="flex-1 min-w-0">
          <PartsSearchBox currentQuery={q} />
          <PartsFilterChips categories={cats} />

          <div className="text-sm text-[var(--foreground-muted)] mb-4 flex items-center gap-3">
            <span>
              Найдено: {totalCount}
              {totalPages > 1 ? ` · стр. ${currentPage} из ${totalPages}` : null}
            </span>
            {showAll && (
              <span className="badge badge-silver text-xs">Показаны все запчасти</span>
            )}
          </div>

          {totalCount === 0 ? (
            <div className="card text-center py-12">
              <p className="text-[var(--foreground-muted)] mb-4">
                {hasCarFilter
                  ? "Под ваш автомобиль нет деталей в этой категории."
                  : "Ничего не найдено"}
              </p>
              {hasCarFilter && (
                <div className="flex flex-col sm:flex-row gap-3 justify-center">
                  <Link
                    href={`/parts?showAll=1${categorySlug ? `&category=${categorySlug}` : ""}`}
                    className="btn btn-primary"
                  >
                    Показать все запчасти
                    <LinkPending />
                  </Link>
                  <Link href="/booking" className="btn btn-secondary">
                    Заказать через сервис
                  </Link>
                </div>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {parts.map((part: Record<string, unknown>) => {
                const cat = part.category as Record<string, string> | null;
                return (
                  <Link
                    key={part.id as string}
                    href={`/parts/${part.slug as string}`}
                    className="card card-hover group flex flex-col"
                  >
                    {/* Part image */}
                    <div className="aspect-square bg-[var(--background-secondary)] rounded-lg mb-3 flex flex-col items-center justify-center overflow-hidden relative">
                      {(part.photos as string[])?.length > 0 ? (
                        <Image
                          src={(part.photos as string[])[0]}
                          alt={part.name as string}
                          fill
                          sizes="(max-width: 640px) 50vw, (max-width: 1024px) 33vw, 25vw"
                          className="object-cover"
                        />
                      ) : (
                        <>
                          <span className="text-4xl font-black text-[var(--color-accent)] opacity-15">
                            G
                          </span>
                          <span className="text-[10px] font-mono text-[var(--foreground-muted)] opacity-40 mt-1">
                            {part.article as string}
                          </span>
                        </>
                      )}
                    </div>
                    <div className="flex items-center gap-2 mb-2">
                      <span
                        className={`badge text-[10px] ${
                          (part.isOEM as boolean)
                            ? "bg-[var(--color-accent)]/10 text-[var(--color-accent)]"
                            : "badge-silver"
                        }`}
                      >
                        {(part.isOEM as boolean) ? "OEM" : "Аналог"}
                      </span>
                      {/* Состояние обязано быть видно в списке: иначе б/у
                          выглядит как подозрительно дешёвый новый товар. */}
                      {(part.condition as string) !== "NEW" && (
                        <span className="badge badge-silver text-[10px]">
                          {(part.condition as string) === "USED" ? "Б/у" : "Восстановленная"}
                        </span>
                      )}
                      {cat && (
                        <span className="text-[10px] text-[var(--foreground-muted)]">
                          {cat.name}
                        </span>
                      )}
                    </div>
                    <h3 className="text-sm font-medium mb-1 group-hover:text-[var(--color-accent)] transition-colors flex-1">
                      {part.name as string}{" "}
                      {/* Отклик на клик: loading.tsx удалён (он ломал статусы
                          404 и редиректы), а глобальная полоса прогресса клики
                          по ссылкам не покрывает. */}
                      <LinkPending />
                    </h3>
                    <p className="text-xs text-[var(--foreground-muted)] font-mono mb-2">
                      {part.article as string}
                    </p>
                    <div className="flex items-center justify-between mt-auto pt-2 border-t border-[var(--border)]">
                      <div>
                        <span className="font-bold text-[var(--color-accent)]">
                          {formatPrice(part.price as number)}
                        </span>
                        {(part.compareAtPrice as number) ? (
                          <span className="text-xs text-[var(--foreground-muted)] line-through ml-2">
                            {formatPrice(part.compareAtPrice as number)}
                          </span>
                        ) : null}
                      </div>
                      <span
                        className={`text-xs ${
                          (((part.stockItems as Array<{ quantity: number }>)[0]?.quantity ?? 0) > 0)
                            ? "text-[var(--color-success)]"
                            : "text-[var(--foreground-muted)]"
                        }`}
                      >
                        {(((part.stockItems as Array<{ quantity: number }>)[0]?.quantity ?? 0) > 0) ? "В наличии" : "Под заказ"}
                      </span>
                    </div>
                  </Link>
                );
              })}
            </div>
          )}

          <Pagination
            currentPage={currentPage}
            totalPages={totalPages}
            buildHref={buildPageHref}
            ariaLabel="Постраничная навигация по каталогу запчастей"
          />
        </main>
      </div>
    </div>
  );
}

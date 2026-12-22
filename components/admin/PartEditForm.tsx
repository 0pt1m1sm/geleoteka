"use client";

import { useActionState } from "react";
import Link from "next/link";
import { updatePart } from "@/app/actions/parts";
import { AdminFormShell } from "./AdminFormShell";
import { PartTrimPicker } from "./PartTrimPicker";
import { PhotoUploader } from "./PhotoUploader";
import type { VehicleModel } from "@/lib/vehicle-catalog-types";

interface PartData {
  id: string;
  article: string;
  name: string;
  description: string;
  price: number;
  compareAtPrice: number;
  weightGrams: number | null;
  quantity: number;
  barcode: string;
  gtin: string;
  isOEM: boolean;
  isActive: boolean;
  categoryId: string;
  trimIds: string[];
  /** Поколения, выведенные из донора б/у детали (только для показа). */
  donorFitment: string[];
  photos: string[];
  /** Официальное название по каталогу производителя (из справочника номенклатуры). */
  officialName: string | null;
  condition: "NEW" | "USED" | "REFURBISHED";
  conditionNote: string;
  originNote: string;
}

interface Props {
  part: PartData;
  categories: { id: string; name: string }[];
  models: VehicleModel[];
  /** Товар из Bazon: цену, остаток и показ на витрине ведут там. */
  externallyManaged?: boolean;
}

export function PartEditForm({ part, categories, models, externallyManaged = false }: Props) {
  const boundAction = updatePart.bind(null, part.id);
  const [state, formAction, isPending] = useActionState(boundAction, null);

  return (
    <form action={formAction} className="card space-y-4">
      <AdminFormShell error={state?.error}>

      {externallyManaged ? (
        <p className="text-sm text-[var(--foreground-muted)] border border-[var(--border)] rounded-[var(--radius-sm)] p-3">
          Товар из Bazon. Цена, остаток, показ на витрине, состояние, фото, характеристики и заметки о состоянии и
          происхождении берутся из Bazon — меняйте их там, сайт подтянет за несколько минут. Какие характеристики
          показывать, выбирается в{" "}
          <Link href="/admin/settings/product-card" className="underline hover:text-[var(--foreground)]">
            Настройки → Карточка товара
          </Link>
          . Здесь правятся название, описание, категория и совместимость.
        </p>
      ) : null}

      <div className="grid grid-cols-2 gap-4">
        <div>
          <label className="block text-sm font-medium mb-2">Артикул</label>
          <input value={part.article} disabled className="input font-mono opacity-60" />
        </div>
        <div>
          <label htmlFor="categoryId" className="block text-sm font-medium mb-2">Категория</label>
          <select id="categoryId" name="categoryId" defaultValue={part.categoryId} className="input">
            <option value="">Без категории</option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
        </div>
      </div>

      <div>
        <label htmlFor="name" className="block text-sm font-medium mb-2">Название в магазине *</label>
        <input id="name" name="name" required defaultValue={part.name} className="input" />
        {part.officialName && part.officialName !== part.name && (
          <p className="text-xs text-[var(--foreground-muted)] mt-1.5">
            По каталогу производителя: «{part.officialName}» — правится в справочнике номенклатуры.
          </p>
        )}
      </div>

      {part.condition !== "NEW" && (
        <>
          <div className="rounded border border-[var(--border)] p-3">
            <p className="text-sm">
              Состояние:{" "}
              <strong>{part.condition === "USED" ? "б/у" : "восстановленная"}</strong>
            </p>
            <p className="mt-1 text-sm text-[var(--foreground-muted)]">
              Состояние не меняется после создания: от него зависит торговый код
              позиции, а он уже мог уехать в заказы и на этикетку. Ошиблись —
              заведите позицию заново и скройте эту с витрины.
            </p>
          </div>

          <div>
            <label htmlFor="conditionNote" className="block text-sm font-medium mb-2">
              Состояние детали *
            </label>
            <textarea
              id="conditionNote"
              name="conditionNote"
              required
              maxLength={1000}
              defaultValue={part.conditionNote}
              className="input min-h-[80px] resize-y"
            />
          </div>

          <div>
            <label htmlFor="originNote" className="block text-sm font-medium mb-2">
              Происхождение
            </label>
            <input
              id="originNote"
              name="originNote"
              maxLength={500}
              defaultValue={part.originNote}
              className="input"
            />
          </div>
        </>
      )}

      <div>
        <label htmlFor="description" className="block text-sm font-medium mb-2">Описание</label>
        <textarea id="description" name="description" defaultValue={part.description} className="input min-h-[80px] resize-y" />
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
        <div>
          <label htmlFor="price" className="block text-sm font-medium mb-2">Цена (₽) *</label>
          <input id="price" name="price" type="number" required defaultValue={part.price} readOnly={externallyManaged} className={externallyManaged ? "input opacity-60" : "input"} />
        </div>
        <div>
          <label htmlFor="compareAtPrice" className="block text-sm font-medium mb-2">Старая цена</label>
          <input id="compareAtPrice" name="compareAtPrice" type="number" defaultValue={part.compareAtPrice || ""} className="input" />
        </div>
        <div>
          <label htmlFor="quantity" className="block text-sm font-medium mb-2">Кол-во</label>
          <input id="quantity" name="quantity" type="number" defaultValue={part.quantity} readOnly={externallyManaged} className={externallyManaged ? "input opacity-60" : "input"} />
        </div>
        <div>
          <label htmlFor="weightKg" className="block text-sm font-medium mb-2">Вес (кг)</label>
          <input id="weightKg" name="weightKg" type="number" min={0} step="0.001" defaultValue={part.weightGrams ? part.weightGrams / 1000 : ""} className="input" placeholder="2.5" />
        </div>
      </div>

      <div className="grid grid-cols-2 gap-4">
        <div>
          <label htmlFor="barcode" className="block text-sm font-medium mb-2">Штрихкод</label>
          <input id="barcode" name="barcode" defaultValue={part.barcode} className="input font-mono" placeholder="—" />
        </div>
        <div>
          <label htmlFor="gtin" className="block text-sm font-medium mb-2">GTIN</label>
          <input id="gtin" name="gtin" defaultValue={part.gtin} className="input font-mono" placeholder="—" />
        </div>
      </div>

      <div>
        <label className="block text-sm font-medium mb-2">Совместимые варианты</label>
        {part.donorFitment.length > 0 ? (
          <p className="text-xs text-[var(--foreground-muted)] mb-2">
            По донору: {part.donorFitment.join(", ")} — подбирается автоматически, правило меняется в{" "}
            <Link href="/admin/settings/donor-vehicles" className="underline hover:text-[var(--foreground)]">
              «Настройки → Доноры и кузова»
            </Link>
            . Здесь можно добавить совместимость вручную.
          </p>
        ) : null}
        <PartTrimPicker
          name="trimIds"
          initial={part.trimIds}
          models={models}
          hasOtherFitment={part.donorFitment.length > 0}
        />
      </div>

      <div>
        <label className="block text-sm font-medium mb-2">Фотографии</label>
        <PhotoUploader name="photos" initial={part.photos} />
      </div>

      <div className="flex gap-6">
        <label className="flex items-center gap-3 cursor-pointer">
          <input type="checkbox" name="isOEM" defaultChecked={part.isOEM} className="w-4 h-4 accent-[var(--color-accent)]" />
          <span className="text-sm">OEM</span>
        </label>
        <label className="flex items-center gap-3 cursor-pointer">
          {/* Значение чекбокса читается как === "on". Скрытого дублёра не нужно:
            незачёканный чекбокс браузер не шлёт, и сервер получает отсутствие
            поля — это и есть «снято». */}
          {externallyManaged ? (
            <>
              {/* Заблокированный чекбокс браузер не шлёт — значение уходит скрытым
                полем, иначе сервер прочёл бы «снято» как попытку снять с витрины. */}
              <input type="checkbox" checked={part.isActive} disabled readOnly className="w-4 h-4 accent-[var(--color-accent)]" />
              {part.isActive ? <input type="hidden" name="isActive" value="on" /> : null}
            </>
          ) : (
            <input type="checkbox" name="isActive" defaultChecked={part.isActive} className="w-4 h-4 accent-[var(--color-accent)]" />
          )}
          <span className="text-sm">Активна</span>
        </label>
      </div>

      <div className="flex gap-4 pt-2">
        <Link href="/admin/parts" className="btn btn-secondary">Отмена</Link>
        <button type="submit" disabled={isPending} data-loading={isPending || undefined} aria-busy={isPending || undefined} className="btn btn-primary">
          {isPending ? "Сохранение..." : "Сохранить"}
        </button>
      </div>
      </AdminFormShell>
    </form>
  );
}

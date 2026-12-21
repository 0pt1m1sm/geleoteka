import type { PartAttributeRow } from "@/lib/parts/attributes";

/**
 * Строки характеристик в карточке — того же вида, что «Артикул» и «Наличие».
 * Отдаёт фрагмент строк: обёртку (card divide-y) даёт страница.
 */
export function PartAttributeRows({
  rows,
  videoUrl,
}: {
  rows: PartAttributeRow[];
  videoUrl: string | null;
}): React.ReactElement {
  return (
    <>
      {rows.map((r, i) => (
        <div key={`${r.label}-${i}`} className="flex justify-between gap-4 py-3">
          <span className="text-sm text-[var(--foreground-muted)] shrink-0">{r.label}</span>
          <span className="text-sm font-medium text-right break-words min-w-0">{r.value}</span>
        </div>
      ))}
      {videoUrl ? (
        <div className="flex justify-between gap-4 py-3">
          <span className="text-sm text-[var(--foreground-muted)] shrink-0">Видео</span>
          <a
            href={videoUrl}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className="text-sm font-medium text-[var(--color-accent)] hover:underline"
          >
            Смотреть
          </a>
        </div>
      ) : null}
    </>
  );
}

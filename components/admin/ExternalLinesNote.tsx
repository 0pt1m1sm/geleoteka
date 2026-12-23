import { Alert } from "@/components/ui";
import type { DoneConsumeLine } from "@/lib/warehouse/scan-consume";

/** Детали документа, которые лежат и списываются в Bazon, а не на складе сайта. */
export function ExternalLinesNote({ lines }: { lines: DoneConsumeLine[] }): React.ReactElement | null {
  if (!lines.length) return null;
  return (
    <Alert variant="info">
      <p className="font-medium">Детали из Bazon — сканировать их здесь не нужно, спишите продажу в Bazon:</p>
      <ul className="mt-1 list-disc pl-5">
        {lines.map((l) => (
          <li key={l.lineKey}>
            {l.name} · {l.article} · {l.requiredQty} шт.
          </li>
        ))}
      </ul>
    </Alert>
  );
}

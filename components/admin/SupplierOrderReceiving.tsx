"use client";

import { useState, useTransition } from "react";
import { receiveLine, undoReceiveLine } from "@/app/actions/supplier-orders";
import { formatPrice } from "@/lib/utils";

const TYPE_LABELS: Record<string, string> = {
  PART: "Запчасть",
  CUSTOM: "Другое",
  FEE: "Комиссия",
  SERVICE: "Услуга",
};

const TERMINAL = new Set(["RECEIVED", "COMPLETED", "CANCELLED"]);

export interface ReceivingLine {
  lineId: string;
  type: string;
  partId: string | null;
  description: string;
  article: string | null;
  /** Остаток этого товара ведёт Bazon. */
  inBazon: boolean;
  ordered: number;
  received: number;
  unitCost: number;
  totalCost: number;
}

interface Props {
  orderId: string;
  status: string;
  lines: ReceivingLine[];
}

/**
 * Приёмка заказа поставщику: сколько по каждой строке пришло. Остаток на сайте
 * растёт только у своих товаров; товар Bazon приходуют в Bazon.
 */
export function SupplierOrderReceiving({
  orderId,
  status,
  lines,
}: Props): React.ReactElement {
  const [isPending, startTransition] = useTransition();
  const [msg, setMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);


  // DRAFT is not receivable (server enforces OPEN statuses); render read-only
  // with a hint instead of controls that would only error.
  const isDraft = status === "DRAFT";
  const readOnly = TERMINAL.has(status) || isDraft;
  function run(promise: ReturnType<typeof receiveLine>, done: string): void {
    setMsg(null);
    startTransition(async () => {
      const res = await promise;
      if (res.error) {
        setMsg({ kind: "err", text: res.error });
        return;
      }
      setMsg({
        kind: "ok",
        text: `${done}. Всего принято: ${res.received}.${res.stockInBazon ? " Остаток этой детали оформите в Bazon — на сайт он придёт сам." : ""}`,
      });
    });
  }

  function handleLineReceive(lineId: string, qty: number, expectedReceived: number): void {
    if (!isPending) run(receiveLine(orderId, lineId, qty, expectedReceived), "Принято");
  }

  function handleLineUndo(lineId: string, qty: number, expectedReceived: number): void {
    if (!isPending) run(undoReceiveLine(orderId, lineId, qty, expectedReceived), "Приёмка отменена");
  }

  // Undo is legitimate on RECEIVED (the primary case: an over-receipt noticed
  // right after the order auto-completed), but never on manual terminal states
  // or a draft. Independent of `readOnly`, which hides the RECEIVE controls.
  const canUndo = status !== "COMPLETED" && status !== "CANCELLED" && !isDraft;

  return (
    <section aria-label="Приёмка" className="card">
      <h2 className="text-lg font-semibold mb-3">Приёмка ({lines.length})</h2>

      {isDraft && (
        <p className="text-sm text-[var(--foreground-muted)] mb-3">
          Черновик не принимается — переведите заказ в «Заказ размещён», чтобы начать приёмку.
        </p>
      )}

      <div aria-live="polite" className="min-h-[1.25rem] mb-2">
        {msg && <p className={msg.kind === "ok" ? "alert-success" : "alert-error"}>{msg.text}</p>}
      </div>

      <div className="space-y-3">
        {lines.map((line) =>
          line.type === "PART" ? (
            <PartLineRow
              key={line.lineId}
              line={line}
              readOnly={readOnly}
              isPending={isPending}
              onReceive={handleLineReceive}
              canUndo={canUndo && line.received > 0}
              onUndo={handleLineUndo}
            />
          ) : (
            <div
              key={line.lineId}
              className="flex items-center justify-between gap-3 pb-3 border-b border-[var(--border)] last:border-0 last:pb-0 opacity-80"
            >
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-[10px] uppercase text-[var(--foreground-muted)] bg-[var(--background-secondary)] px-1.5 py-0.5 rounded">
                    {TYPE_LABELS[line.type] ?? line.type}
                  </span>
                  <p className="text-sm font-medium truncate">{line.description}</p>
                </div>
                <p className="text-xs text-[var(--foreground-muted)] mt-0.5">
                  {line.ordered} × {formatPrice(line.unitCost)}
                </p>
              </div>
              <p className="font-medium shrink-0">{formatPrice(line.totalCost)}</p>
            </div>
          )
        )}
      </div>
    </section>
  );
}

function PartLineRow({
  line,
  readOnly,
  isPending,
  onReceive,
  canUndo,
  onUndo,
}: {
  line: ReceivingLine;
  readOnly: boolean;
  isPending: boolean;
  onReceive: (lineId: string, qty: number, expectedReceived: number) => void;
  canUndo: boolean;
  onUndo: (lineId: string, qty: number, expectedReceived: number) => void;
}): React.ReactElement {
  const remaining = Math.max(0, line.ordered - line.received);
  const [qty, setQty] = useState(String(remaining > 0 ? remaining : 1));
  const [undoQty, setUndoQty] = useState("1");

  const done = line.received >= line.ordered;
  const over = line.received > line.ordered;

  function submit(): void {
    const n = parseInt(qty, 10);
    if (!Number.isInteger(n) || n <= 0) return;
    onReceive(line.lineId, n, line.received);
  }

  function submitUndo(): void {
    const n = parseInt(undoQty, 10);
    if (!Number.isInteger(n) || n <= 0 || n > line.received) return;
    onUndo(line.lineId, n, line.received);
  }

  return (
    <div className="pb-3 border-b border-[var(--border)] last:border-0 last:pb-0">
      <div className="flex items-center justify-between gap-3">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-[10px] uppercase text-[var(--foreground-muted)] bg-[var(--background-secondary)] px-1.5 py-0.5 rounded">
              {TYPE_LABELS.PART}
            </span>
            <p className="text-sm font-medium truncate">{line.description}</p>
          </div>
          <p className="text-xs font-mono text-[var(--foreground-muted)] mt-0.5">
            {line.article ?? ""}
            {line.inBazon ? " · остаток ведёт Bazon" : ""}
          </p>
        </div>
        <div className="text-right text-sm shrink-0">
          <p>
            Принято:{" "}
            <span className={over ? "font-semibold text-[var(--color-error)]" : "font-medium"}>
              {line.received}
            </span>{" "}
            / {line.ordered}
          </p>
          {done ? (
            <span className="badge bg-[var(--color-success-bg)] text-[var(--color-success)]">
              {over ? "сверх заказа" : "получено"}
            </span>
          ) : (
            <span className="text-xs text-[var(--foreground-muted)]">осталось {remaining}</span>
          )}
        </div>
      </div>

      {!readOnly && (
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <input
            type="number"
            min={1}
            aria-label={`Количество к приёмке: ${line.description}`}
            value={qty}
            onChange={(e) => setQty(e.target.value)}
            className="input w-24"
            disabled={isPending}
          />
          <button type="button" onClick={submit} disabled={isPending} className="btn btn-primary btn-sm">
            Принять
          </button>
        </div>
      )}

      {canUndo && (
        <details className="mt-2">
          <summary className="cursor-pointer select-none text-xs text-[var(--foreground-muted)] hover:text-[var(--foreground)]">
            Отменить приёмку…
          </summary>
          <div className="mt-2 flex flex-wrap items-end gap-2">
            <input
              type="number"
              min={1}
              max={line.received}
              aria-label={`Сколько отменить: ${line.description}`}
              value={undoQty}
              onChange={(e) => setUndoQty(e.target.value)}
              className="input w-24"
              disabled={isPending}
            />
            <button type="button" onClick={submitUndo} disabled={isPending} className="btn btn-secondary btn-sm">
              Отменить
            </button>
          </div>
          <p className="mt-1 text-xs text-[var(--foreground-muted)]">
            {line.inBazon ? "Уменьшит «принято». Остаток поправьте в Bazon." : "Уменьшит «принято» и остаток на сайте."}
          </p>
        </details>
      )}
    </div>
  );
}

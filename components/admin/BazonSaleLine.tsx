import { Badge } from "@/components/ui";
import { retryBazonSale } from "@/app/actions/part-order-admin";
import { formatPrice } from "@/lib/utils";

export interface BazonSaleView {
  id: string;
  status: "QUEUED" | "OPEN" | "ATTENTION" | "DONE" | "CANCELED";
  cancelRequested: boolean;
  externalId: string | null;
  externalNumber: string | null;
  externalState: string | null;
  sum: number | null;
  paid: number | null;
  message: string | null;
}

const STATE: Record<string, string> = {
  draft: "черновик",
  reserve: "в резерве",
  readytoissue: "готова к выдаче",
  packed: "упакована",
  goingtotc: "едет в транспортную",
  issuedtotc: "сдана в транспортную",
  issued: "выдана",
  complete: "завершена",
  canceled: "отменена",
};

export const BAZON_SALE_SELECT = {
  id: true, sourceId: true, status: true, cancelRequested: true, externalId: true, externalNumber: true,
  externalState: true, sum: true, paid: true, message: true,
} as const;

/** Что со сделкой Bazon по этому документу. */
export function BazonSaleLine({ sale }: { sale: BazonSaleView }): React.ReactElement | null {
  // Отправлять было нечего — говорить не о чем.
  if ((sale.status === "DONE" || sale.status === "CANCELED") && !sale.externalId) return null;
  const number = sale.externalNumber ?? sale.externalId;
  const closed = sale.status === "DONE" || sale.status === "CANCELED";
  const state = sale.cancelRequested && !closed
    ? "отменяем"
    : sale.externalState
      ? (STATE[sale.externalState] ?? sale.externalState)
      : sale.status === "QUEUED"
        ? sale.message
          ? "ждёт"
          : "отправляем"
        : "не создана";
  return (
    <div className="mt-4 pt-4 border-t border-[var(--border)] text-sm space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <span>Сделка в Bazon{number ? ` № ${number}` : ""}</span>
        <Badge variant={sale.status === "ATTENTION" ? "warning" : sale.status === "DONE" ? "success" : "neutral"}>{state}</Badge>
        {sale.sum !== null ? (
          <span className="text-[var(--foreground-muted)]">
            {formatPrice(sale.sum)}
            {sale.paid !== null ? ` · оплачено ${formatPrice(sale.paid)}` : ""}
          </span>
        ) : null}
      </div>
      {sale.message ? <p className={sale.status === "ATTENTION" ? "" : "text-[var(--foreground-muted)]"}>{sale.message}</p> : null}
      {sale.status === "ATTENTION" && !sale.cancelRequested ? (
        <form action={retryBazonSale}>
          <input type="hidden" name="saleId" value={sale.id} />
          <button type="submit" className="btn btn-ghost text-xs">
            Попробовать ещё раз
          </button>
        </form>
      ) : null}
    </div>
  );
}

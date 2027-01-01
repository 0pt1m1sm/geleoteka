import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui";
import { accountingVerdict, readCapabilities, type AccountingVerdict } from "@/lib/integrations/bazon/capabilities";

const VERDICT: Record<AccountingVerdict, string> = {
  DEALS: "Продажи оформляют сделками. Создавать сделки с сайта, скорее всего, можно — окончательно покажет первая пробная.",
  MANUAL: "Сделок нет, остаток уменьшают без документов. Похоже на ручной учёт: в нём Bazon не принимает сделки с сайта.",
  UNKNOWN: "Пока непонятно: сделок и продаж за это время не видно или к ним нет доступа.",
};

const STATE: Record<string, string> = {
  draft: "черновики",
  reserve: "в резерве",
  readytoissue: "готовы к выдаче",
  packed: "упакованы",
  goingtotc: "едут в транспортную",
  issued: "выданы",
  issuedtotc: "сданы в транспортную",
  complete: "завершены",
  canceled: "отменены",
};

const METHOD: Record<string, string> = {
  getSales: "сделки",
  getInventoryChanges: "движения товара",
  getOrders: "оплаты",
  getReceipts: "чеки",
  getReturns: "возвраты",
  getIncomes: "поступления",
  getWriteoffs: "списания",
  getMovings: "перемещения",
  getContractors: "клиенты",
  getUsers: "сотрудники",
  getCarsrcs: "машины-доноры",
  getSaleSources: "источники сделок",
  getPaysources: "способы оплаты",
};
const methods = (keys: string[]): string => keys.map((k) => METHOD[k] ?? k).join(", ");

/** Чем в Bazon пользуются — по следам за последние месяцы. */
export function BazonCapabilitiesCard({ raw, checkedAt }: { raw: unknown; checkedAt: (iso: string) => string }): React.ReactElement {
  const c = readCapabilities(raw);
  if (!c) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Чем пользуются в Bazon</CardTitle>
          <CardDescription>Проверка пройдёт сама после ближайшей синхронизации.</CardDescription>
        </CardHeader>
      </Card>
    );
  }
  const sales = Object.entries(c.sales ?? {}).map(([state, n]) => `${STATE[state] ?? state}: ${n}`);
  const rows: Array<[string, string]> = [
    ["Сделки", c.sales ? sales.join(" · ") || "нет" : "не удалось узнать"],
    ...(c.outflow
      ? ([["Расход деталей за 30 дней", `сделкой: ${c.outflow.bySale} · другим документом: ${c.outflow.byOther} · без документа: ${c.outflow.noDocument}`]] as Array<[string, string]>)
      : []),
    ...(
      [
        ["Оплаты", c.counts.payments],
        ["Чеки", c.counts.receipts],
        ["Возвраты", c.counts.returns],
        ["Поступления", c.counts.incomes],
        ["Списания", c.counts.writeoffs],
        ["Клиентов всего", c.counts.contractors],
      ] as Array<[string, number | null]>
    )
      .filter((r): r is [string, number] => r[1] !== null)
      .map(([label, n]): [string, string] => [label, String(n)]),
    ...(c.donors
      ? ([["Машин-доноров", `${c.donors.found} · из просмотренных ${c.donors.sampled} с поколением: ${c.donors.withGeneration}, с VIN: ${c.donors.withVin}`]] as Array<[string, string]>)
      : []),
    ...(c.saleSources.length ? ([["Источники сделок", c.saleSources.join(", ")]] as Array<[string, string]>) : []),
    ...(c.paysources.length ? ([["Способы оплаты", c.paysources.join(", ")]] as Array<[string, string]>) : []),
  ];
  return (
    <Card>
      <CardHeader>
        <CardTitle>Чем пользуются в Bazon</CardTitle>
        <CardDescription>
          За последние {c.windowDays} дней · проверено {checkedAt(c.checkedAt)} · обновляется раз в сутки
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p>{VERDICT[accountingVerdict(c)]}</p>
        <dl className="grid grid-cols-1 sm:grid-cols-[14rem_1fr] gap-x-6 gap-y-1">
          {rows.map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-[var(--foreground-muted)]">{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        {c.denied.length ? <p className="text-[var(--foreground-muted)]">Нет прав у API-пользователя: {methods(c.denied)}.</p> : null}
        {c.failed.length ? <p className="text-[var(--foreground-muted)]">Не ответили, повторим завтра: {methods(c.failed)}.</p> : null}
      </CardContent>
    </Card>
  );
}

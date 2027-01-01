export const dynamic = "force-dynamic";

import { getSession } from "@/lib/auth";
import { redirect } from "next/navigation";
import { tenantDb } from "@/lib/tenant/scoped-db";
import { formatPrice, formatDate } from "@/lib/utils";
import { ExternalWriteOffs } from "@/components/admin/ExternalWriteOffs";
import { BazonSaleLine, type BazonSaleView } from "@/components/admin/BazonSaleLine";
import { OrderStatusChanger } from "@/components/admin/OrderStatusChanger";
import { Card, PageHeader } from "@/components/ui";

export default async function AdminOrdersPage() {
  // Через шов изоляции: условие по арендатору добавляется само.
  const db = await tenantDb();
  const session = await getSession();
  if (!session || (session.permissionRole !== "ADMIN" && session.permissionRole !== "MANAGER")) {
    redirect("/login");
  }

  const orders = await db.partShipment.findMany({
    include: {
      items: {
        include: { part: { select: { name: true, article: true } } },
      },
      user: { select: { name: true, phone: true, email: true } },
    },
    orderBy: { createdAt: "desc" },
    take: 100,
  });

  const sales = (await db.externalSale.findMany({
    where: { orderId: { in: orders.map((o: Record<string, unknown>) => o.id as string) } },
    select: {
      id: true, orderId: true, status: true, cancelRequested: true, externalId: true, externalNumber: true,
      externalState: true, sum: true, paid: true, message: true,
    },
  })) as Array<BazonSaleView & { orderId: string }>;
  const saleOf = new Map(sales.map((s) => [s.orderId, s]));

  const total = orders.length;
  const pending = orders.filter(
    (o: Record<string, unknown>) => o.status === "PROCESSING"
  ).length;

  return (
    <div>
      <PageHeader
        eyebrow="Запчасти"
        title="Заказы запчастей"
        description={`Всего: ${total} · Ожидают: ${pending}`}
      />

      <div className="mb-6">
        <ExternalWriteOffs canConfirm />
      </div>

      {orders.length === 0 ? (
        <Card className="text-center py-12">
          <p className="text-[var(--foreground-muted)]">Заказов пока нет</p>
        </Card>
      ) : (
        <div className="space-y-4">
          {orders.map((order: Record<string, unknown>) => {
            const items = order.items as Array<Record<string, unknown>>;
            const user = order.user as Record<string, string> | null;
            const sale = saleOf.get(order.id as string);

            return (
              <div
                key={order.id as string}
                id={`order-${order.id as string}`}
                className="card"
              >
                {/* Order header */}
                <div className="flex items-start justify-between gap-4 mb-4 pb-4 border-b border-[var(--border)]">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-1">
                      <p className="font-medium">
                        {order.contactName as string}
                      </p>
                      {user ? (
                        <span className="badge badge-silver text-[10px]">
                          Зарегистрирован
                        </span>
                      ) : (
                        <span className="badge text-[10px] bg-[var(--background-secondary)] text-[var(--foreground-muted)]">
                          Гость
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-[var(--foreground-muted)]">
                      {order.contactPhone as string} · {order.contactEmail as string}
                    </p>
                    <p className="text-xs text-[var(--foreground-muted)] mt-1">
                      Заказ #{(order.id as string).slice(0, 8)} ·{" "}
                      {formatDate(order.createdAt as Date)}
                    </p>
                  </div>
                  <div className="text-right shrink-0">
                    <p className="text-xl font-bold text-[var(--color-accent)] mb-2">
                      {formatPrice(order.total as number)}
                    </p>
                    <OrderStatusChanger
                      orderId={order.id as string}
                      currentStatus={order.status as string}
                    />
                  </div>
                </div>

                {/* Items */}
                <div className="space-y-2">
                  <p className="text-xs font-medium text-[var(--foreground-muted)] uppercase tracking-wider mb-2">
                    Позиции ({items.length})
                  </p>
                  {items.map((item) => {
                    const part = item.part as Record<string, string>;
                    return (
                      <div
                        key={item.id as string}
                        className="flex items-center justify-between gap-3 text-sm"
                      >
                        <div className="flex-1 min-w-0">
                          <p className="truncate">{part.name}</p>
                          <p className="text-xs text-[var(--foreground-muted)] font-mono">
                            {part.article}
                          </p>
                        </div>
                        <div className="text-right shrink-0 text-xs text-[var(--foreground-muted)]">
                          {item.quantity as number} ×{" "}
                          {formatPrice(item.unitPrice as number)}
                        </div>
                        <div className="w-24 text-right font-medium">
                          {formatPrice(
                            (item.unitPrice as number) * (item.quantity as number)
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {sale ? <BazonSaleLine sale={sale} /> : null}

                {/* Notes */}
                {order.notes ? (
                  <div className="mt-4 pt-4 border-t border-[var(--border)]">
                    <p className="text-xs font-medium text-[var(--foreground-muted)] uppercase tracking-wider mb-1">
                      Комментарий
                    </p>
                    <p className="text-sm text-[var(--foreground-muted)] italic">
                      «{order.notes as string}»
                    </p>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// Отгрузка заказа запчастей: что происходит со складом, когда заказ впервые
// становится «Отправлен»/«Выполнен». Один путь для обоих входов — смены статуса
// менеджером и подтверждения отгрузки на упаковке.
import type { DbClientPort } from "@/lib/wms/public";
import { isFullyPacked } from "@/lib/warehouse/pack";
import { consumeApprovedEstimateParts } from "./consume-parts";
import { dispatchOrderHolds, lockStockOwner } from "./external-stock";

/**
 * Списать (или передать на внешнее списание) всё, что уходит с заказом.
 * Вызывать в транзакции и ДО смены статуса: `isFullyPacked` смотрит только на
 * заказы в работе.
 *
 * Розничный заказ списан ещё при продаже либо держит брони на чужой остаток;
 * заказ из сделки несёт детали согласованной сметы. Наши строки сметы не
 * трогаем, если заказ уже полностью упакован: они списаны по скану.
 */
export async function dispatchOrderStock(
  tx: DbClientPort,
  input: { orderId: string; dealId: string; actorId?: string },
): Promise<void> {
  await lockStockOwner(tx);
  await dispatchOrderHolds(tx, { orderId: input.orderId, actorId: input.actorId });
  const retailLines = (await tx.partOrderItem.count({ where: { orderId: input.orderId } })) as number;
  const packed = await isFullyPacked(tx, input.orderId);
  if (retailLines > 0 && packed) return;
  await consumeApprovedEstimateParts(tx, {
    dealId: input.dealId,
    sourceType: "PartShipment",
    sourceId: input.orderId,
    actorId: input.actorId,
    externalOnly: packed,
  });
}

/**
 * Смена режима подключения вместе с передачей склада.
 *
 * Режим решает, чей остаток (lib/fulfillment/external-stock.ts), поэтому менять
 * его отдельной записью нельзя: между «Bazon выключен» и «склад принят» нашлись
 * бы детали, которые уже отданы, но нигде не списаны.
 */

import { modeOwnsStock, takeOverStock } from "@/lib/fulfillment/external-stock";

/* eslint-disable @typescript-eslint/no-explicit-any -- Prisma-клиент без типов (см. geleoteka-conventions) */
type Db = any;

export interface ModeChange {
  from: string;
  to: string;
  /** Заполнено, когда склад перешёл от Bazon к сайту. */
  takeover: { consumed: number; released: number } | null;
}

export async function changeBazonMode(
  db: Db,
  input: { connectionId: string; to: string; data?: Record<string, unknown>; actorId?: string },
): Promise<ModeChange> {
  return db.$transaction(
    async (tx: Db): Promise<ModeChange> => {
      // Ждём, пока закончатся начатые записи прохода и расходы со склада: они
      // держат эту строку на чтение.
      const rows = (await tx.$queryRaw`
        SELECT mode::text AS mode FROM "IntegrationConnection" WHERE id = ${input.connectionId} FOR UPDATE
      `) as Array<{ mode: string }>;
      const from = rows[0]?.mode ?? "OFF";
      await tx.integrationConnection.update({ where: { id: input.connectionId }, data: { ...input.data, mode: input.to } });
      const takeover = modeOwnsStock(from) && !modeOwnsStock(input.to) ? await takeOverStock(tx, { actorId: input.actorId }) : null;
      return { from, to: input.to, takeover };
    },
    { timeout: 30_000, maxWait: 10_000 },
  );
}

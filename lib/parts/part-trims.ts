/**
 * Ручная совместимость товара (карточка в админке, CSV-импорт).
 *
 * У товара бывают два вида связей с комплектациями (PartTrim.source):
 * MANUAL — задал человек, DONOR — выведена из донора б/у детали
 * (lib/parts/donor-fitment-sync.ts). Человек заменяет только свои связи:
 * связи по донору пересчитываются сами и при сохранении карточки не теряются.
 * Если человек явно выбрал ту же комплектацию, что дал донор, она становится
 * ручной — его решение главнее и переживёт смену правила донора.
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- Prisma-клиент без типов (см. geleoteka-conventions) */
type Tx = any;

export const MANUAL_SOURCE = "MANUAL";
export const DONOR_SOURCE = "DONOR";

export async function replaceManualTrims(tx: Tx, partId: string, trimIds: readonly string[]): Promise<void> {
  await tx.partTrim.deleteMany({
    where: {
      partId,
      OR: [{ source: { not: DONOR_SOURCE } }, ...(trimIds.length ? [{ trimId: { in: [...trimIds] } }] : [])],
    },
  });
  if (trimIds.length > 0) {
    await tx.partTrim.createMany({
      data: trimIds.map((trimId) => ({ partId, trimId, source: MANUAL_SOURCE })),
      skipDuplicates: true,
    });
  }
}

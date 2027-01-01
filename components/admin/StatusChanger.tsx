"use client";

import { useRouter } from "next/navigation";
import { updateRepairOrderStatus } from "@/app/actions/admin";
import { REPAIR_ORDER_STATUS_LABELS } from "@/lib/utils";
import { toast } from "@/lib/ui/toast";

const STATUSES = ["SCHEDULED", "IN_PROGRESS", "READY", "COMPLETED", "CANCELLED"];

export function StatusChanger({
  repairOrderId,
  currentStatus,
}: {
  repairOrderId: string;
  currentStatus: string;
}) {
  const router = useRouter();

  async function handleChange(e: React.ChangeEvent<HTMLSelectElement>) {
    try {
      const { writeOffInBazon } = await updateRepairOrderStatus(repairOrderId, e.target.value);
      toast.success("Статус обновлён");
      if (writeOffInBazon.length) {
        toast.info(`Спишите в Bazon: ${writeOffInBazon.join(", ")}. До этого деталь на сайте не продаётся.`, { duration: 15000 });
      }
    } catch {
      toast.error("Не удалось обновить статус");
    }
    router.refresh();
  }

  return (
    <select
      value={currentStatus}
      onChange={handleChange}
      aria-label="Статус заказа-наряда"
      className={`input text-xs py-1 px-2 w-auto status-${currentStatus.toLowerCase()}`}
    >
      {STATUSES.map((s) => (
        <option key={s} value={s}>
          {REPAIR_ORDER_STATUS_LABELS[s] ?? s}
        </option>
      ))}
    </select>
  );
}

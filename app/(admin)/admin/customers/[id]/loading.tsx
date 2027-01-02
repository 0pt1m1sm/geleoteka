import { Skeleton } from "@/components/ui";
import { TopProgressBar } from "@/components/shared/TopProgressBar";

/**
 * Customer detail loading skeleton. Fires immediately when the row is tapped
 * so the manager sees the navigation registered — without this, the previous
 * page sits unchanged for the full SSR round-trip (this page runs a 6-query
 * Promise.all before it can render).
 *
 * Layout mirrors the real page: header strip + 2-col grid (profile/tabs card
 * + sidebar tasks/log card on lg, single column on mobile).
 */
export default function CustomerLoading(): React.ReactElement {
  return (
    <>
      <TopProgressBar />
      <div>
        <div className="mb-6 flex items-end justify-between gap-4">
          <div className="space-y-2">
            <Skeleton className="h-3 w-20" />
            <Skeleton className="h-8 w-64" />
            <Skeleton className="h-4 w-40" />
          </div>
          <Skeleton className="h-8 w-24" />
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-[1fr_320px] gap-6">
          <div className="space-y-4">
            <div className="card space-y-3" aria-hidden>
              <Skeleton className="h-5 w-32" />
              <Skeleton className="h-12 w-full" />
              <Skeleton className="h-12 w-full" />
            </div>
            <div className="card space-y-3" aria-hidden>
              <Skeleton className="h-5 w-32" />
              <Skeleton className="h-12 w-full" />
              <Skeleton className="h-12 w-full" />
            </div>
          </div>
          <div className="space-y-4">
            <div className="card space-y-2" aria-hidden>
              <Skeleton className="h-5 w-28" />
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

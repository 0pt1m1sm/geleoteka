/** Badge background/text classes per PermissionRole, shared across admin user pages. */

export const ROLE_BADGE_CLASS: Record<string, string> = {
  ADMIN: "bg-[var(--color-accent)]/15 text-[var(--color-accent)]",
  MANAGER: "bg-[var(--color-info-bg,rgba(59,130,246,0.12))] text-[var(--color-info,#3b82f6)]",
  CLIENT: "bg-[var(--background-secondary)] text-[var(--foreground-muted)]",
  MASTER: "bg-[var(--color-success-bg)] text-[var(--color-success)]",
  WAREHOUSE_WORKER: "bg-[var(--background-secondary)] text-[var(--foreground-muted)]",
  NONE: "bg-[var(--color-error-bg)] text-[var(--color-error)]",
};

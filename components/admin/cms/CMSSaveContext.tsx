"use client";

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { createSaveRegistry, type Saver, type SaveResult } from "./save-registry";

/**
 * Coordinates per-section "Save all" semantics for the CMS admin page.
 *
 * Each editor (CMSTextEditor / CMSRichtextEditor / CMSListEditor) registers
 * a save function on mount. CMSGroupSection's single "Save all" button calls
 * every registered save in parallel and surfaces aggregate status.
 *
 * Editors detect via `useCMSSaveSection() != null` and hide their own save
 * button when a section-level coordinator is available — preserving their
 * standalone behavior on any future page that doesn't wrap them in a
 * provider.
 */

export type { SaveResult };

interface RegisterContextValue {
  registerSaver: (key: string, saver: Saver) => () => void;
  /** Вернуть результат из эффекта: он снимает отметку при размонтировании. */
  reportDirty: (key: string, dirty: boolean) => () => void;
}

interface StatusContextValue {
  saving: boolean;
  error: string | null;
  savedCount: number | null;
  dirty: number;
  saveAll: () => void;
}

const CMSSaveRegisterContext = createContext<RegisterContextValue | null>(null);
const CMSSaveStatusContext = createContext<StatusContextValue | null>(null);

export function useCMSSaveSection(): RegisterContextValue | null {
  return useContext(CMSSaveRegisterContext);
}

export function useCMSSectionStatus(): StatusContextValue {
  const ctx = useContext(CMSSaveStatusContext);
  if (!ctx) throw new Error("useCMSSectionStatus must be inside CMSSaveSectionProvider");
  return ctx;
}

export function CMSSaveSectionProvider({ children }: { children: ReactNode }): React.ReactElement {
  const [registry] = useState(createSaveRegistry);
  const [dirty, setDirty] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedCount, setSavedCount] = useState<number | null>(null);

  const reportDirty = useCallback((key: string, isDirty: boolean): (() => void) => {
    const unmark = registry.markDirty(key, isDirty);
    setDirty(registry.dirtyCount());
    // Итог прошлого сохранения сбрасывает только новая правка. Поле, ставшее
    // чистым, — следствие самого сохранения: сбрось он итог, «Сохранено» и
    // ошибка соседнего поля исчезали бы сразу после появления.
    if (isDirty) {
      setSavedCount(null);
      setError(null);
    }
    return () => {
      unmark();
      setDirty(registry.dirtyCount());
    };
  }, [registry]);

  const saveAll = useCallback((): void => {
    setSaving(true);
    setError(null);
    setSavedCount(null);
    void (async () => {
      const results = await Promise.all(registry.savers().map(async ([key, saver]) => {
        try {
          return { key, ...(await saver()) };
        } catch (e) {
          return { key, ok: false, saved: false, error: e instanceof Error ? e.message : "Ошибка" };
        }
      }));
      const fails = results.filter((r) => !r.ok);
      const saves = results.filter((r) => r.saved && r.ok).length;
      setSaving(false);
      if (fails.length > 0) {
        setError(`Не удалось сохранить ${fails.length} ${fails.length === 1 ? "поле" : "поля"}: ${fails.map((f) => f.key).join(", ")}`);
        return;
      }
      setSavedCount(saves);
    })();
  }, [registry]);

  const registerContextValue = useMemo(
    () => ({ registerSaver: registry.registerSaver, reportDirty }),
    [registry, reportDirty],
  );
  const statusContextValue = useMemo(
    () => ({ saving, error, savedCount, dirty, saveAll }),
    [saving, error, savedCount, dirty, saveAll],
  );

  return (
    <CMSSaveRegisterContext.Provider value={registerContextValue}>
      <CMSSaveStatusContext.Provider value={statusContextValue}>
        {children}
      </CMSSaveStatusContext.Provider>
    </CMSSaveRegisterContext.Provider>
  );
}

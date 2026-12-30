export interface SaveResult {
  ok: boolean;
  error?: string;
  /** True only when the editor is dirty AND save was needed. */
  saved: boolean;
}

export type Saver = () => Promise<SaveResult>;

export interface SaveRegistry {
  /** Возвращает отмену регистрации. */
  registerSaver: (key: string, saver: Saver) => () => void;
  /** Возвращает снятие отметки — для размонтирования редактора. */
  markDirty: (key: string, dirty: boolean) => () => void;
  dirtyCount: () => number;
  savers: () => Array<[string, Saver]>;
}

/**
 * Реестр редакторов одного раздела CMS.
 *
 * Функция сохранения и отметка «изменено» живут НЕЗАВИСИМО. Редактор
 * перерегистрирует функцию на каждое нажатие клавиши (в ней замкнут текущий
 * текст), а об изменённости сообщает только при её смене. Если отмена
 * регистрации снимает и отметку, она пропадает на втором символе и больше не
 * возвращается: поле «Не сохранено», а кнопка раздела — «Нет изменений».
 */
export function createSaveRegistry(): SaveRegistry {
  const savers = new Map<string, Saver>();
  const dirtyKeys = new Set<string>();
  return {
    registerSaver(key, saver) {
      savers.set(key, saver);
      return () => {
        if (savers.get(key) === saver) savers.delete(key);
      };
    },
    markDirty(key, dirty) {
      if (dirty) dirtyKeys.add(key);
      else dirtyKeys.delete(key);
      return () => {
        dirtyKeys.delete(key);
      };
    },
    dirtyCount: () => dirtyKeys.size,
    savers: () => Array.from(savers.entries()),
  };
}

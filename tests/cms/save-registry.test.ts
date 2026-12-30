import { describe, expect, it } from "vitest";
import { createSaveRegistry, type Saver } from "@/components/admin/cms/save-registry";

const saverOf = (): Saver => async () => ({ ok: true, saved: true });

describe("реестр сохранения раздела CMS", () => {
  it("отметка «изменено» переживает перерегистрацию на каждом символе", () => {
    const reg = createSaveRegistry();
    // Порядок как в React: сначала отмена прошлого эффекта, затем новый;
    // markDirty повторно НЕ вызывается — dirty остаётся true.
    let off = reg.registerSaver("rentals.seo.text", saverOf());
    reg.markDirty("rentals.seo.text", true);
    for (let i = 0; i < 3; i++) {
      off();
      off = reg.registerSaver("rentals.seo.text", saverOf());
      expect(reg.dirtyCount()).toBe(1);
    }
  });

  it("сохраняется последняя версия, а не та, что была при первом символе", () => {
    const reg = createSaveRegistry();
    const first = saverOf();
    const last = saverOf();
    const off = reg.registerSaver("k", first);
    off();
    reg.registerSaver("k", last);
    off(); // запоздалая отмена старой регистрации не снимает новую
    expect(reg.savers()).toEqual([["k", last]]);
  });

  it("возврат к исходному тексту и размонтирование снимают отметку", () => {
    const reg = createSaveRegistry();
    reg.markDirty("a", true);
    const offB = reg.markDirty("b", true);
    expect(reg.dirtyCount()).toBe(2);
    reg.markDirty("a", false);
    expect(reg.dirtyCount()).toBe(1);
    offB();
    expect(reg.dirtyCount()).toBe(0);
  });
});

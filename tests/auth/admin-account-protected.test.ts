import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/audit", () => ({ recordAudit: vi.fn() }));

const findUnique = vi.fn();
const update = vi.fn();
const create = vi.fn();
vi.mock("@/lib/db", () => ({
  db: {
    user: {
      findUnique: (...a: unknown[]) => findUnique(...a),
      update: (...a: unknown[]) => update(...a),
      create: (...a: unknown[]) => create(...a),
    },
  },
}));
const requireRole = vi.fn();
vi.mock("@/lib/auth", () => ({ requireRole: () => requireRole() }));
const sendSms = vi.fn();
vi.mock("@/lib/sms", () => ({ sendSms: (...a: unknown[]) => sendSms(...a) }));

import { createUser, resetUserPassword, updateUserContacts } from "@/app/actions/user-management";

const CONTACTS = { name: "Имя", email: "mine@mail.ru", phone: "+79990000000" };

beforeEach(() => {
  vi.clearAllMocks();
  requireRole.mockResolvedValue({ id: "me", name: "Я", permissionRole: "MANAGER" });
});

/**
 * Пароль восстанавливают по email, поэтому право сменить чужой email равно
 * праву войти чужой учёткой. У менеджера такого права на администратора нет.
 */
describe("учётка администратора", () => {
  it("менеджер не меняет ей пароль и контакты", async () => {
    findUnique.mockResolvedValue({ name: "Босс", email: "boss@mail.ru", permissionRole: "ADMIN" });
    expect((await resetUserPassword("boss")).ok).toBe(false);
    expect((await updateUserContacts("boss", CONTACTS)).ok).toBe(false);
    expect(update).not.toHaveBeenCalled();
  });

  it("другой администратор — может", async () => {
    requireRole.mockResolvedValue({ id: "me", name: "Я", permissionRole: "ADMIN" });
    findUnique.mockResolvedValue({ name: "Босс", email: "boss@mail.ru", permissionRole: "ADMIN" });
    expect((await resetUserPassword("boss")).ok).toBe(true);
    expect((await updateUserContacts("boss", CONTACTS)).ok).toBe(true);
  });
});

it("сброс клиенту: пароль показан сотруднику, СМС не уходит, старые входы закрыты", async () => {
  findUnique.mockResolvedValue({ name: "Клиент", email: "c@mail.ru", permissionRole: "CLIENT" });
  const res = await resetUserPassword("c1");
  expect(res).toMatchObject({ ok: true, tempPassword: expect.any(String) });
  expect(sendSms).not.toHaveBeenCalled();
  expect(update.mock.calls[0]?.[0]).toMatchObject({
    data: { isTempPassword: false, sessionsRevokedAt: expect.any(Date) },
  });
});

it("новый аккаунт: пароль показан администратору, СМС не уходит", async () => {
  create.mockResolvedValue({ id: "new" });
  const fd = new FormData();
  for (const [k, v] of Object.entries({ ...CONTACTS, permissionRole: "CLIENT" })) fd.set(k, v);
  const res = await createUser(null, fd);
  expect(res).toMatchObject({ ok: true, userId: "new", tempPassword: expect.any(String) });
  expect(sendSms).not.toHaveBeenCalled();
});

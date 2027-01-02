import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const findUnique = vi.fn();
vi.mock("@/lib/db", () => ({
  db: { user: { findUnique: (...a: unknown[]) => findUnique(...a) } },
}));

/** Отложенная работа: сначала ответ человеку, потом поиск учётки и отправка. */
const deferred: Array<() => Promise<void>> = [];
vi.mock("next/server", () => ({
  after: (fn: () => Promise<void>) => void deferred.push(fn),
}));
const redirect = vi.fn((url: string) => {
  throw new Error(`REDIRECT ${url}`);
});
vi.mock("next/navigation", () => ({ redirect: (url: string) => redirect(url) }));

const clientIp = vi.fn();
const recordAudit = vi.fn();
vi.mock("@/lib/audit", () => ({
  clientIp: () => clientIp(),
  recordAudit: (...a: unknown[]) => recordAudit(...a),
}));

const sendPasswordResetCodeEmail = vi.fn();
const recordOutboundEmail = vi.fn();
const markOutboundEmailSent = vi.fn();
const markOutboundEmailFailed = vi.fn();
vi.mock("@/lib/email", () => ({
  generateOutboundMessageId: () => "<m1@test>",
  isPlausibleEmail: (v: string) => !v.endsWith("@example.test"),
  sendPasswordResetCodeEmail: (...a: unknown[]) => sendPasswordResetCodeEmail(...a),
  recordOutboundEmail: (...a: unknown[]) => recordOutboundEmail(...a),
  markOutboundEmailSent: (...a: unknown[]) => markOutboundEmailSent(...a),
  markOutboundEmailFailed: (...a: unknown[]) => markOutboundEmailFailed(...a),
}));
vi.mock("@/lib/email/send", () => ({ APP_URL: "https://geleoteka.ru" }));
vi.mock("@/lib/settings", () => ({
  getSetting: async (key: string) =>
    key === "MAIL_SYNC_SOURCES"
      ? '[{"mailbox":"Sales@geleoteka.ru","folder":"INBOX","role":"INBOUND"}]'
      : null,
}));
const sendSms = vi.fn();
vi.mock("@/lib/sms", () => ({ sendSms: (...a: unknown[]) => sendSms(...a) }));

const setSessionCookie = vi.fn();
vi.mock("@/lib/auth", () => ({
  createToken: () => "TOKEN",
  setSessionCookie: (...a: unknown[]) => setSessionCookie(...a),
}));

const issue = vi.fn();
const confirm = vi.fn();
vi.mock("@/lib/password-reset/core", async (original) => ({
  ...(await original<typeof import("@/lib/password-reset/core")>()),
  issuePasswordResetCode: (...a: unknown[]) => issue(...a),
  confirmPasswordResetCode: (...a: unknown[]) => confirm(...a),
}));

import { confirmResetPasswordAction } from "@/app/actions/confirm-reset-password";
import { requestPasswordResetAction } from "@/app/actions/request-password-reset";
import { renderPasswordReset } from "@/lib/email/templates/password-reset";
import { RESET_EMAIL_LIMIT, RESET_IP_LIMIT, resetEmailThrottle, resetIpThrottle } from "@/lib/rate-limit";

const CLIENT = {
  id: "u1",
  name: "Клиент",
  email: "client@mail.ru",
  permissionRole: "CLIENT",
  deletedAt: null,
};

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
}
async function request(email: string): Promise<unknown> {
  const state = await requestPasswordResetAction(null, form({ email }));
  while (deferred.length) await deferred.shift()!();
  return state;
}

beforeEach(() => {
  vi.clearAllMocks();
  deferred.length = 0;
  resetEmailThrottle.reset();
  resetIpThrottle.reset();
  clientIp.mockResolvedValue("10.0.0.1");
  findUnique.mockResolvedValue(CLIENT);
  issue.mockResolvedValue({ status: "issued", code: "482913", expiresAt: new Date() });
  sendPasswordResetCodeEmail.mockResolvedValue({ success: true });
});

describe("запрос кода", () => {
  it("отправляет код письмом, не СМС, и не пишет его в CRM", async () => {
    await expect(request(" Client@Mail.ru ")).resolves.toEqual({ sentTo: "client@mail.ru" });

    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { email: "client@mail.ru" } }),
    );
    expect(sendPasswordResetCodeEmail).toHaveBeenCalledWith(
      "client@mail.ru",
      { code: "482913", confirmUrl: "https://geleoteka.ru/reset-password/confirm", ttlMinutes: 15 },
      { messageId: "<m1@test>" },
    );
    expect(sendSms).not.toHaveBeenCalled();
    expect(JSON.stringify(recordOutboundEmail.mock.calls)).not.toContain("482913");
    expect(markOutboundEmailSent).toHaveBeenCalledWith("<m1@test>");
  });

  it("отвечает до поиска учётки — одинаково для любого адреса", async () => {
    const state = await requestPasswordResetAction(null, form({ email: "nobody@mail.ru" }));
    expect(state).toEqual({ sentTo: "nobody@mail.ru" });
    expect(findUnique).not.toHaveBeenCalled();
  });

  it.each([
    ["нет такой учётки", null],
    ["учётка удалена", { ...CLIENT, deletedAt: new Date() }],
    ["вход закрыт", { ...CLIENT, permissionRole: "NONE" }],
    ["адрес-заглушка", { ...CLIENT, email: "x@example.test" }],
    ["сотрудник на общем ящике CRM", { ...CLIENT, permissionRole: "ADMIN", email: "sales@geleoteka.ru" }],
  ])("не отправляет и не выдаёт причину: %s", async (_label, user) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    findUnique.mockResolvedValue(user);
    await expect(request("someone@mail.ru")).resolves.toEqual({ sentTo: "someone@mail.ru" });
    expect(issue).not.toHaveBeenCalled();
    expect(sendPasswordResetCodeEmail).not.toHaveBeenCalled();
  });

  it("сотруднику на личный адрес код уходит", async () => {
    findUnique.mockResolvedValue({ ...CLIENT, permissionRole: "MANAGER" });
    await request("client@mail.ru");
    expect(sendPasswordResetCodeEmail).toHaveBeenCalledTimes(1);
  });

  it("отмечает в CRM, что письмо не ушло", async () => {
    sendPasswordResetCodeEmail.mockResolvedValue({ success: false, error: "550" });
    await request("client@mail.ru");
    expect(markOutboundEmailFailed).toHaveBeenCalledWith("<m1@test>", "550");
  });

  it("ограничивает письма на один адрес и запросы с одного IP", async () => {
    for (let i = 0; i < RESET_EMAIL_LIMIT; i += 1) await request("client@mail.ru");
    await expect(request("client@mail.ru")).resolves.toHaveProperty("error");
    expect(issue).toHaveBeenCalledTimes(RESET_EMAIL_LIMIT);

    for (let i = RESET_EMAIL_LIMIT; i < RESET_IP_LIMIT; i += 1) await request(`a${i}@mail.ru`);
    await expect(request("fresh@mail.ru")).resolves.toHaveProperty("error");
    clientIp.mockResolvedValue("10.0.0.2");
    await expect(request("fresh@mail.ru")).resolves.toEqual({ sentTo: "fresh@mail.ru" });
  });

  it("не принимает телефон вместо email", async () => {
    await expect(request("+79990000000")).resolves.toHaveProperty("error");
    expect(deferred).toHaveLength(0);
  });
});

describe("новый пароль по коду", () => {
  const FIELDS = { email: "client@mail.ru", code: " 482 913 ", newPassword: "new-pass" };

  it.each([
    ["CLIENT", "/cabinet"],
    ["MANAGER", "/admin"],
  ])("%s после смены попадает в %s", async (permissionRole, url) => {
    findUnique.mockResolvedValue({ ...CLIENT, permissionRole });
    confirm.mockResolvedValue({ status: "confirmed", usedAt: new Date() });
    await expect(confirmResetPasswordAction(null, form(FIELDS))).rejects.toThrow(`REDIRECT ${url}`);
    expect(confirm.mock.calls[0]?.[1]).toMatchObject({
      userId: "u1",
      email: "client@mail.ru",
      code: "482913",
    });
    expect(setSessionCookie).toHaveBeenCalledWith("TOKEN");
    expect(recordAudit).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["удалённой", { ...CLIENT, deletedAt: new Date() }],
    ["заблокированной", { ...CLIENT, permissionRole: "NONE" }],
  ])("%s учётке пароль не меняет", async (_label, user) => {
    findUnique.mockResolvedValue(user);
    const res = await confirmResetPasswordAction(null, form(FIELDS));
    expect(res.error).toContain("Код неверен");
    expect(confirm).not.toHaveBeenCalled();
    expect(setSessionCookie).not.toHaveBeenCalled();
  });

  it("с неверным кодом не впускает", async () => {
    confirm.mockResolvedValue({ status: "invalid" });
    const res = await confirmResetPasswordAction(null, form(FIELDS));
    expect(res.error).toContain("Код неверен");
    expect(setSessionCookie).not.toHaveBeenCalled();
  });
});

describe("письмо", () => {
  it("код есть в тексте, но не в теме и не в превью", () => {
    const mail = renderPasswordReset({
      code: "482913",
      confirmUrl: "https://geleoteka.ru/reset-password/confirm",
      ttlMinutes: 15,
    });
    expect(mail.text).toContain("482913");
    expect(mail.text).toContain("https://geleoteka.ru/reset-password/confirm");
    expect(mail.subject).not.toContain("482913");
    expect(mail.html.split("482913")).toHaveLength(2);
    expect(mail.html.indexOf("482913")).toBeGreaterThan(mail.html.indexOf("Здравствуйте"));
  });
});

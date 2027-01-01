import { afterEach, describe, expect, it, vi } from "vitest";

import { s3Store, type FileStore } from "@/lib/backup/storage";
import { archivePhotos, PHOTO_PREFIX, photoKey } from "@/lib/integrations/bazon/photo-archive";

const url = (n: number): string => `https://static.baz-on.ru/pub/c1/productphoto/${n}.jpg`;
const keyOf = (n: number): string => `${PHOTO_PREFIX}static.baz-on.ru/pub/c1/productphoto/${n}.jpg`;

function memoryStore(initial: Array<[string, number]> = []): FileStore & { files: Map<string, number> } {
  const files = new Map(initial);
  return {
    files,
    listAll: async (p) => new Map([...files].filter(([k]) => k.startsWith(p))),
    putFile: async (k, d) => void files.set(k, d.length),
  };
}
const image = (size = 10, type = "image/jpeg"): Response => new Response(new Uint8Array(size), { headers: { "content-type": type } });
const run = (urls: string[], store: FileStore, fetchImpl: unknown, extra: object = {}) =>
  archivePhotos({ urls, store, budgetMs: 5_000, fetchImpl: fetchImpl as typeof fetch, ...extra });

describe("архив фото из Bazon", () => {
  it("докачивает только новое, повторы не считает дважды", async () => {
    const store = memoryStore([[keyOf(1), 7]]);
    const fetchImpl = vi.fn(async () => image());
    expect(await run([url(1), url(2), url(2), url(3)], store, fetchImpl)).toEqual({ total: 3, saved: 2, left: 0, failed: 0, bytes: 27 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect((await run([url(1), url(2), url(3)], store, fetchImpl)).saved).toBe(0);
  });

  it("чужие адреса не трогает", async () => {
    const fetchImpl = vi.fn(async () => image());
    const alien = ["http://static.baz-on.ru/a.jpg", "https://baz-on.ru.evil.com/a.jpg", "https://169.254.169.254/a", "/api/images/1", "мусор"];
    expect(alien.map(photoKey)).toEqual(alien.map(() => null));
    expect((await run(alien, memoryStore(), fetchImpl)).total).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("обрыв повторяет, битое фото пропускает, не картинку не сохраняет", async () => {
    const store = memoryStore();
    let first = true;
    const r = await run([url(1), url(2), url(3)], store, async (u: string) => {
      if (u === url(1) && first) {
        first = false;
        throw new Error("обрыв");
      }
      if (u === url(2)) return new Response("нет", { status: 404 });
      return u === url(3) ? image(5, "text/html") : image();
    });
    expect(r).toMatchObject({ saved: 1, failed: 2, left: 0 });
    expect([...store.files.keys()]).toEqual([keyOf(1)]);
  });

  it("массовый отказ Bazon — ошибка, а не «готово»", async () => {
    const urls = Array.from({ length: 30 }, (_, i) => url(i));
    await expect(run(urls, memoryStore(), async () => new Response("", { status: 503 }))).rejects.toThrow("не отдал 30");
  });

  it("не выходит за предел хранилища", async () => {
    const store = memoryStore([[keyOf(0), 90]]);
    await expect(run([url(1)], store, async () => image(20), { limitBytes: 100 })).rejects.toThrow("предела");
    expect(store.files.size).toBe(1);
  });

  it("время вышло — говорит, сколько осталось", async () => {
    const r = await run([url(1), url(2)], memoryStore(), async () => image(), { budgetMs: 0 });
    expect(r).toMatchObject({ saved: 0, left: 2 });
  });
});

describe("список файлов хранилища", () => {
  afterEach(() => vi.unstubAllGlobals());
  const store = () => s3Store({ endpoint: "https://s3.test", region: "ru-1", bucket: "b", accessKeyId: "a", secretAccessKey: "s" });
  const page = (key: string, size: number, next?: string): string =>
    `<R><IsTruncated>${next !== undefined}</IsTruncated>${next ? `<NextContinuationToken>${next}</NextContinuationToken>` : ""}<Contents><Key>${key}</Key><Size>${size}</Size></Contents></R>`;

  it("читает все страницы", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (r: Request) => {
      asked.push(r.url);
      return new Response(r.url.includes("continuation-token") ? page("p/2", 5) : page("p/1", 3, "T+1/="));
    });
    expect([...(await store().listAll("p/"))]).toEqual([["p/1", 3], ["p/2", 5]]);
    expect(asked[1]).toContain("continuation-token=T%2B1%2F%3D");
  });

  it("обрезанный список без продолжения — ошибка", async () => {
    vi.stubGlobal("fetch", async () => new Response(page("p/1", 3, "")));
    await expect(store().listAll("p/")).rejects.toThrow("целиком");
  });
});

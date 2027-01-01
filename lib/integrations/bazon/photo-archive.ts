/**
 * Копия фото товаров из Bazon в нашем хранилище.
 *
 * Фото на витрине показываются прямо с серверов Bazon и пропали бы вместе с
 * аккаунтом. Здесь только сохраняем файлы; переключение витрины на них — часть
 * ухода с Bazon (docs/integrations/stock-provider-switch.md).
 *
 * Имя файла повторяет путь в адресе Bazon, поэтому таблица соответствий не
 * нужна: по `Part.photos` всегда видно, где лежит копия. Сохранённое не
 * удаляем: фото проданной детали ещё может понадобиться при споре.
 */

import type { FileStore } from "@/lib/backup/storage";
import { isAllowedPhotoHost } from "./catalog";

export const PHOTO_PREFIX = "bazon-photos/";
/**
 * Хранилище — общее с резервными копиями базы, тариф на 1 ГБ. Останавливаемся
 * раньше: вытеснить копию базы или выйти за тариф хуже, чем не сохранить фото.
 */
export const PHOTO_LIMIT_BYTES = 900 * 1024 * 1024;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const PARALLEL = 4;

export interface PhotoArchiveResult {
  /** Сколько разных фото сейчас у товаров. */
  total: number;
  saved: number;
  /** Не успели за отведённое время — доделает следующий вызов. */
  left: number;
  failed: number;
  /** Сколько занимает архив после прохода. */
  bytes: number;
}

/** Куда ложится фото; null — адрес не из Bazon. */
export function photoKey(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || !isAllowedPhotoHost(u.hostname) || u.pathname.length < 2) return null;
  return `${PHOTO_PREFIX}${u.hostname}${u.pathname}`;
}

async function download(url: string, fetchImpl: typeof fetch): Promise<{ data: Buffer; type: string } | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // Без переадресаций: адрес проверен, а куда уведёт ответ — нет.
      const res = await fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(20_000) });
      const type = res.headers.get("content-type")?.split(";")[0] ?? "";
      if (!res.ok || !type.startsWith("image/")) return null;
      const data = Buffer.from(await res.arrayBuffer());
      return data.length > 0 && data.length <= MAX_FILE_BYTES ? { data, type } : null;
    } catch {
      // Обрыв или таймаут — пробуем ещё раз.
    }
  }
  return null;
}

export async function archivePhotos(input: {
  urls: readonly string[];
  store: FileStore;
  budgetMs: number;
  limitBytes?: number;
  fetchImpl?: typeof fetch;
}): Promise<PhotoArchiveResult> {
  const deadline = Date.now() + input.budgetMs;
  const limit = input.limitBytes ?? PHOTO_LIMIT_BYTES;
  const wanted = new Map<string, string>();
  for (const url of input.urls) {
    const key = photoKey(url);
    if (key) wanted.set(key, url);
  }
  const stored = await input.store.listAll(PHOTO_PREFIX);
  let bytes = [...stored.values()].reduce((a, b) => a + b, 0);
  const queue = [...wanted].filter(([key]) => !stored.get(key));
  const result: PhotoArchiveResult = { total: wanted.size, saved: 0, left: 0, failed: 0, bytes };

  let next = 0;
  let full = false;
  const worker = async (): Promise<void> => {
    while (next < queue.length && !full && Date.now() < deadline) {
      const [key, url] = queue[next++];
      const photo = await download(url, input.fetchImpl ?? fetch);
      if (!photo) {
        result.failed += 1;
        continue;
      }
      if (bytes + photo.data.length > limit) {
        full = true;
        break;
      }
      bytes += photo.data.length;
      await input.store.putFile(key, photo.data, photo.type);
      result.saved += 1;
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  if (full) throw new Error("backup: архив фото дошёл до предела хранилища — нужен тариф больше");
  // Единичные битые фото — норма; массовый отказ значит, что архива нет.
  if (result.failed > Math.max(10, wanted.size * 0.05)) {
    throw new Error(`backup: Bazon не отдал ${result.failed} фото из ${wanted.size}`);
  }
  return { ...result, left: queue.length - next, bytes };
}

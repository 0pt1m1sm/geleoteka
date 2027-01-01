import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Сторож: остаток пишут только известные места.
 *
 * Правило «проданный б/у уходит с витрины» когда-то было подключено к 3 путям
 * из 7, и гейт при этом был зелёным. Теперь путь один — lib/stock/holds.ts, он
 * сам снимает проданное. Любой другой файл, который пишет `onHand`, обязан
 * попасть в список осознанно.
 */
const ROOT = join(__dirname, "..", "..");

const KNOWN = new Map([
  ["lib/stock/holds.ts", "единственное место, где остаток меняется"],
  ["lib/stock/sold-out.ts", "читает остаток, чтобы снять проданное"],
  ["app/actions/parts.ts", "начальный остаток новой карточки; б/у с нулём снимает сразу"],
  ["app/api/parts/import/route.ts", "начальный остаток новой карточки; импорт заводит только новые детали"],
  ["app/actions/supplier-orders.ts", "читает остаток, решая, пустой ли черновик"],
]);

/** `onHand: <значение>`, но не выборка (`true`) и не тип (`number`). */
const WRITES = /\bonHand:(?!\s*(?:true|number)\b)/;

function filesWith(pattern: RegExp): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) {
        if (e.name !== "generated") walk(rel);
      } else if (/\.tsx?$/.test(e.name) && pattern.test(readFileSync(join(ROOT, rel), "utf8"))) found.push(rel);
    }
  };
  for (const d of ["app", "components", "lib"]) walk(d);
  return found.sort();
}

describe("кто меняет остаток", () => {
  it("список мест закрыт", () => {
    expect(filesWith(WRITES)).toEqual([...KNOWN.keys()].sort());
  });

  it("брони пишет только lib/stock/holds.ts", () => {
    expect(filesWith(/partHold\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\(/)).toEqual(["lib/stock/holds.ts"]);
  });

  it("новая б/у карточка с нулевым остатком не попадает на витрину", () => {
    expect(readFileSync(join(ROOT, "app/actions/parts.ts"), "utf8")).toContain("syncSoldOutUsedPart(");
  });
});

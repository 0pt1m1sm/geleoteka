import { describe, expect, it } from "vitest";

describe("vitest infra", () => {
  it("resolves the @ path alias against repo modules", async () => {
    const { OPEN_HOLD_STATUSES } = await import("@/lib/stock/available");
    expect(OPEN_HOLD_STATUSES).toContain("HELD");
  });
});

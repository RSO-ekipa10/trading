import { describe, expect, it } from "vitest";
import { randomIds, systemClock } from "../../src/adapters/system.js";

describe("systemClock", () => {
  it("gives a new Date with the current time on every call", () => {
    const before = Date.now();
    const a = systemClock.now();
    const b = systemClock.now();
    expect(a).not.toBe(b);
    expect(a.getTime()).toBeGreaterThanOrEqual(before);
    expect(b.getTime()).toBeGreaterThanOrEqual(a.getTime());
  });
});

describe("randomIds", () => {
  const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  it("makes version 7 UUIDs that sort in the order they were made", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      ids.push(randomIds.newId());
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    for (const id of ids) expect(id).toMatch(UUID_V7);
    expect([...ids].sort()).toEqual(ids);
  });

  it("does not repeat itself", () => {
    const made = new Set(Array.from({ length: 1000 }, () => randomIds.newId()));
    expect(made.size).toBe(1000);
  });
});

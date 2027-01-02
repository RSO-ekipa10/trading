import { describe, expect, it } from "vitest";
import { INBOX_MARGIN_MS, STREAM_AGE_DAYS, inboxRetentionFor, streamMaxAgeMs } from "../../src/adapters/retention.js";
import { DAY_MS } from "../../src/usecases/support.js";

describe("retention", () => {
  it("accepts a stream age of 1 to 365 days and defaults to 30", () => {
    expect(STREAM_AGE_DAYS).toEqual({ min: 1, default: 30, max: 365 });
  });

  it("counts a day as 86 400 000 ms", () => {
    expect(DAY_MS).toBe(86_400_000);
    expect(streamMaxAgeMs(1)).toBe(DAY_MS);
    expect(streamMaxAgeMs(STREAM_AGE_DAYS.default)).toBe(30 * 86_400_000);
  });

  it("holds an inbox entry one day beyond the stream's age, whatever the setting", () => {
    expect(INBOX_MARGIN_MS).toBe(DAY_MS);
    for (const days of [STREAM_AGE_DAYS.min, 7, STREAM_AGE_DAYS.default, STREAM_AGE_DAYS.max]) {
      expect(inboxRetentionFor(streamMaxAgeMs(days))).toBe(streamMaxAgeMs(days + 1));
    }
  });
});

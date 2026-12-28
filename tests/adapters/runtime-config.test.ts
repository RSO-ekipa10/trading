import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RuntimeConfigWatcher, RuntimeSettingsHolder } from "../../src/adapters/runtime-config.js";
import { DEFAULT_RUNTIME_SETTINGS } from "../../src/config.js";
import type { RuntimeSettings } from "../../src/config.js";
import { RecordingLogger } from "../support/fakes.js";

describe("RuntimeSettingsHolder", () => {
  it("serves the rules it was given until it is given others, and keeps its own copy", () => {
    const initial: RuntimeSettings = { logLevel: "info", tradingRules: { orderAmountMax: 10, maxOffersPerSide: 4, ordersEnabled: true, userTradesPerDayMax: 3, tenantTradesPerDayMax: 9 } };
    const holder = new RuntimeSettingsHolder(initial);
    initial.tradingRules.orderAmountMax = 99;
    expect(holder.current().orderAmountMax).toBe(10);

    holder.replace({ logLevel: "warn", tradingRules: { orderAmountMax: 5, maxOffersPerSide: 2, ordersEnabled: false, userTradesPerDayMax: 2, tenantTradesPerDayMax: 8 } });
    expect(holder.current()).toEqual({ orderAmountMax: 5, maxOffersPerSide: 2, ordersEnabled: false, userTradesPerDayMax: 2, tenantTradesPerDayMax: 8 });
    expect(holder.settings().logLevel).toBe("warn");
  });
});

describe("RuntimeConfigWatcher", () => {
  let dir: string;
  let file: string;
  const logger = new RecordingLogger();

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "trading-runtime-"));
    file = join(dir, "runtime.env");
    logger.lines.length = 0;
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("applies a changed file once, skips an unchanged one, and warns once about a file that is missing", async () => {
    const applied: RuntimeSettings[] = [];
    const watcher = new RuntimeConfigWatcher({ path: file, intervalMs: 60_000, defaults: DEFAULT_RUNTIME_SETTINGS, logger, onChange: (settings) => applied.push(settings) });

    expect(await watcher.checkNow()).toBe(false);
    expect(await watcher.checkNow()).toBe(false);
    expect(logger.messages("warn")).toHaveLength(1);
    expect(applied).toEqual([]);

    await writeFile(file, "ORDERS_ENABLED=false\nNOT_A_KEY=1\n");
    expect(await watcher.checkNow()).toBe(true);
    expect(applied.at(-1)?.tradingRules.ordersEnabled).toBe(false);
    expect(logger.messages("warn")).toContain("Ignored a setting of the runtime configuration file");
    expect(await watcher.checkNow()).toBe(false);
    expect(applied).toHaveLength(1);

    await writeFile(file, "MAX_OFFERS_PER_SIDE=3\n");
    expect(await watcher.checkNow()).toBe(true);
    expect(applied.at(-1)?.tradingRules).toEqual({ ...DEFAULT_RUNTIME_SETTINGS.tradingRules, maxOffersPerSide: 3 });
  });

  it("warns again when the file goes missing a second time", async () => {
    const watcher = new RuntimeConfigWatcher({ path: file, intervalMs: 60_000, defaults: DEFAULT_RUNTIME_SETTINGS, logger, onChange: () => undefined });
    await watcher.checkNow();
    await writeFile(file, "ORDERS_ENABLED=false\n");
    await watcher.checkNow();
    await rm(file);
    await watcher.checkNow();

    expect(logger.messages("warn")).toHaveLength(2);
  });

  it("keeps a pause in force when its line is misspelled later, and lifts it only when the line is deleted", async () => {
    const holder = new RuntimeSettingsHolder(DEFAULT_RUNTIME_SETTINGS);
    const watcher = new RuntimeConfigWatcher({
      path: file,
      intervalMs: 60_000,
      defaults: DEFAULT_RUNTIME_SETTINGS,
      current: () => holder.settings(),
      logger,
      onChange: (settings) => holder.replace(settings),
    });

    await writeFile(file, "ORDERS_ENABLED=false\nORDER_AMOUNT_MAX=250\n");
    await watcher.checkNow();
    expect(holder.current()).toMatchObject({ ordersEnabled: false, orderAmountMax: 250 });

    await writeFile(file, "ORDERS_ENABLED=flase\nORDER_AMOUNT_MAX=25O\n");
    expect(await watcher.checkNow()).toBe(true);
    expect(holder.current()).toMatchObject({ ordersEnabled: false, orderAmountMax: 250 });
    expect(logger.messages("warn")).toContain("Ignored a setting of the runtime configuration file");

    await writeFile(file, "# the pause is over\n");
    await watcher.checkNow();
    expect(holder.current()).toEqual(DEFAULT_RUNTIME_SETTINGS.tradingRules);
  });

  it("pauses orders when the first read of the file has an invalid ORDERS_ENABLED, and logs it", async () => {
    const holder = new RuntimeSettingsHolder(DEFAULT_RUNTIME_SETTINGS);
    const watcher = new RuntimeConfigWatcher({ path: file, intervalMs: 60_000, defaults: DEFAULT_RUNTIME_SETTINGS, current: () => holder.settings(), logger, onChange: (settings) => holder.replace(settings) });

    await writeFile(file, "ORDERS_ENABLED=flase\n");
    await watcher.checkNow();

    expect(holder.current().ordersEnabled).toBe(false);
    expect(logger.lines.filter((line) => line.level === "warn").map((line) => line.fields)).toContainEqual({ file, problem: "ORDERS_ENABLED counts as false until the file holds a valid value" });

    await writeFile(file, "ORDERS_ENABLED=true\n");
    await watcher.checkNow();
    expect(holder.current().ordersEnabled).toBe(true);
  });

  it("lets a key of the environment win over the file", async () => {
    const holder = new RuntimeSettingsHolder(DEFAULT_RUNTIME_SETTINGS);
    const watcher = new RuntimeConfigWatcher({ path: file, intervalMs: 60_000, defaults: DEFAULT_RUNTIME_SETTINGS, envKeys: ["ORDER_AMOUNT_MAX"], logger, onChange: (settings) => holder.replace(settings) });

    await writeFile(file, "ORDER_AMOUNT_MAX=7\nMAX_OFFERS_PER_SIDE=7\n");
    await watcher.checkNow();

    expect(holder.current()).toMatchObject({ orderAmountMax: 100_000, maxOffersPerSide: 7 });
  });

  it("reads the file at start and then on every poll until it is stopped", async () => {
    vi.useFakeTimers();
    try {
      const applied: RuntimeSettings[] = [];
      await writeFile(file, "LOG_LEVEL=debug\n");
      const watcher = new RuntimeConfigWatcher({ path: file, intervalMs: 1000, defaults: DEFAULT_RUNTIME_SETTINGS, logger, onChange: (settings) => applied.push(settings) });

      await watcher.start();
      expect(applied.map((settings) => settings.logLevel)).toEqual(["debug"]);

      await writeFile(file, "LOG_LEVEL=warn\n");
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() => expect(applied.map((settings) => settings.logLevel)).toEqual(["debug", "warn"]));

      await watcher.stop();
      await writeFile(file, "LOG_LEVEL=error\n");
      await vi.advanceTimersByTimeAsync(5000);
      expect(applied).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

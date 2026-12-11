import { readFile } from "node:fs/promises";
import { parseRuntimeFile } from "../config.js";
import type { RuntimeSettings } from "../config.js";
import type { Logger, TradingRules, TradingRulesSource } from "../usecases/ports.js";

/** The settings in force. The use cases ask it for the trading rules on every request, so a change applies at once. */
export class RuntimeSettingsHolder implements TradingRulesSource {
  private held: RuntimeSettings;

  constructor(initial: RuntimeSettings) {
    this.held = RuntimeSettingsHolder.copy(initial);
  }

  private static copy({ logLevel, tradingRules }: RuntimeSettings): RuntimeSettings {
    return { logLevel, tradingRules: { ...tradingRules } };
  }

  current(): TradingRules {
    return this.held.tradingRules;
  }

  settings(): RuntimeSettings {
    return this.held;
  }

  replace(next: RuntimeSettings): void {
    this.held = RuntimeSettingsHolder.copy(next);
  }
}

export interface RuntimeConfigWatcherOptions {
  /** RUNTIME_CONFIG_FILE: a file in a mounted ConfigMap directory; a subPath mount would never see an update. */
  path: string;
  intervalMs: number;
  /** Defaults and environment. A key the file leaves out goes back to these. */
  defaults: RuntimeSettings;
  /** Runtime keys that the environment sets: they keep their environment value whatever the file says (ADR-037). */
  envKeys?: readonly string[];
  /** The settings running now. An invalid value in the file keeps the one from here; without it, the default. */
  current?: () => RuntimeSettings;
  logger: Logger;
  /** Gets the new settings whenever the content of the file changes, and once at start if the file is there. */
  onChange: (settings: RuntimeSettings) => void;
}

/**
 * Applies the runtime file while the service runs (ADR-037). The kubelet updates a mounted ConfigMap by swapping a
 * symlink, which file events report unreliably, so the file is read every `intervalMs` and compared with what was read
 * last. A file that is missing or unreadable leaves the settings alone and is logged once until it is back.
 */
export class RuntimeConfigWatcher {
  private seen: string | null = null;
  private applied = false;
  private readFailed = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly options: RuntimeConfigWatcherOptions) {}

  /** Reads now and then every `intervalMs` until stop(). */
  async start(): Promise<void> {
    await this.checkNow();
    this.timer = setInterval(() => void this.checkNow(), this.options.intervalMs);
    this.timer.unref();
  }

  stop(): Promise<void> {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    return Promise.resolve();
  }

  /** Reads the file once. True when its content changed and `onChange` ran. */
  async checkNow(): Promise<boolean> {
    const content = await this.readFile();
    if (content === null || content === this.seen) return false;
    this.seen = content;
    this.apply(content);
    return true;
  }

  private async readFile(): Promise<string | null> {
    const { path, logger } = this.options;
    try {
      const content = await readFile(path, "utf8");
      this.readFailed = false;
      return content;
    } catch (error) {
      if (!this.readFailed) logger.warn({ file: path, err: error }, "The runtime configuration file cannot be read; keeping the current settings");
      this.readFailed = true;
      return null;
    }
  }

  private apply(content: string): void {
    const { path, defaults, envKeys, current, logger, onChange } = this.options;
    // The first read has nothing from the file in force yet: a typo in ORDERS_ENABLED then pauses instead of resuming.
    const inForce = this.applied ? (current?.() ?? defaults) : null;
    const { settings, problems } = parseRuntimeFile(content, defaults, envKeys, inForce);
    this.applied = true;
    for (const problem of problems) logger.warn({ file: path, problem }, "Ignored a setting of the runtime configuration file");
    onChange(settings);
    logger.info({ file: path, logLevel: settings.logLevel, tradingRules: settings.tradingRules }, "Applied the runtime configuration");
  }
}

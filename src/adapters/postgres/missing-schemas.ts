import type { Logger } from "../../usecases/ports.js";

/**
 * Reports the registered tenants whose schema is gone: each once for as long as it lasts, however many tries of the
 * start and later looks meet it.
 */
export class MissingSchemas {
  private readonly reported = new Set<string>();

  constructor(private readonly logger: Logger) {}

  found(schema: string): void {
    if (this.reported.has(schema)) return;
    this.reported.add(schema);
    this.logger.error({ schema, needsPerson: true }, "The schema of a registered tenant is gone or incomplete; it has to be restored");
  }

  /** The schema is there, so its next loss is a new one. */
  restored(schema: string): void {
    this.reported.delete(schema);
  }
}

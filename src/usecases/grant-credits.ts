import { decideGrant } from "../domain/accounts.js";
import { parseTenantId } from "../domain/tenant.js";
import { parseCreditAmount } from "../domain/units.js";
import { emptyUserAccount, parseUserId, userStreamId } from "../domain/ledger.js";
import { TenantNotReady, ValidationFailed, guardDomain } from "./errors.js";
import type { UseCaseDeps } from "./ports.js";
import { withConflictRetry } from "./support.js";
import type { GrantCreditsInput, GrantCreditsUseCase } from "./use-cases.js";

const VISIBLE_ASCII_ID = /^[\x21-\x7e]{1,128}$/;

function refuse(field: string, message: string): never {
  throw new ValidationFailed([{ field, message }]);
}

/** Parses the ids and the amount and checks the grant id and the reason, before any store is touched. */
function validate(input: GrantCreditsInput) {
  const tenantId = guardDomain(() => parseTenantId(input.tenantId));
  const userId = guardDomain(() => parseUserId(input.userId));
  const amount = guardDomain(() => parseCreditAmount(input.amount));
  if (!VISIBLE_ASCII_ID.test(input.grantId)) refuse("grantId", "grantId must be 1 to 128 visible ASCII characters");
  if (input.reason.trim() === "") refuse("reason", "reason must not be empty");
  return { tenantId, userId, amount };
}

/**
 * Test credits for one user. The only way to create credits without a deposit, so it is meant for seed data of a
 * local run, never as a starting bonus. The grant id is the business key: granting the same id again changes nothing.
 */
export class GrantCredits implements GrantCreditsUseCase {
  constructor(private readonly deps: UseCaseDeps) {}

  async execute(input: GrantCreditsInput): Promise<"granted" | "duplicate"> {
    const { grantId, reason } = input;
    const { tenantId, userId, amount } = validate(input);

    const tenant = await this.deps.store.forTenant(tenantId);
    if (tenant === null) throw new TenantNotReady();

    const outcome = await withConflictRetry(() =>
      tenant.transaction(async ({ ledger, accounts }) => {
        if ((await ledger.findByKey("CreditsGranted", grantId)) !== null) return "duplicate" as const;
        const recordedAt = this.deps.clock.now();
        const current = (await accounts.load(userStreamId(userId), { lock: true, marketIds: [] })) ?? emptyUserAccount(userId);
        const { streamId, expectedVersion, events, next } = guardDomain(() => decideGrant(current, { grantId, credits: amount, reason }));
        await ledger.append({ streamId, expectedVersion, events, meta: { correlationId: grantId, causationId: grantId, actor: "seed" }, recordedAt });
        await accounts.save(next, recordedAt);
        return "granted" as const;
      }),
    );
    const message = outcome === "granted" ? "Credits granted" : "The grant was credited before; nothing changed";
    this.deps.logger.info({ tenantId, userId, grantId, outcome }, message);
    return outcome;
  }
}

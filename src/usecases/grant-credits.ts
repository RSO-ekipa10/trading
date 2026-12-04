import { decideGrant } from "../domain/accounts.js";
import { emptyUserAccount, parseUserId, userStreamId } from "../domain/ledger.js";
import { parseTenantId } from "../domain/tenant.js";
import { parseCreditAmount } from "../domain/units.js";
import { TenantNotReady, ValidationFailed, guardDomain } from "./errors.js";
import type { UseCaseDeps } from "./ports.js";
import { withConflictRetry } from "./support.js";
import type { GrantCreditsInput, GrantCreditsUseCase } from "./use-cases.js";

const GRANT_ID = /^[\x21-\x7e]{1,128}$/;

/** What the grant needs to be valid, checked before any store is touched. */
function checked(input: GrantCreditsInput) {
  const tenantId = guardDomain(() => parseTenantId(input.tenantId));
  const userId = guardDomain(() => parseUserId(input.userId));
  const amount = guardDomain(() => parseCreditAmount(input.amount));
  if (!GRANT_ID.test(input.grantId)) throw new ValidationFailed([{ field: "grantId", message: "grantId must be 1 to 128 visible ASCII characters" }]);
  if (input.reason.trim() === "") throw new ValidationFailed([{ field: "reason", message: "reason must not be empty" }]);
  return { tenantId, userId, amount };
}

/**
 * Test credits for one user. The only way to create credits without a deposit, so it is meant for seed data of a
 * local run, never as a starting bonus. The grant id is the business key: granting the same id again changes nothing.
 */
export class GrantCredits implements GrantCreditsUseCase {
  constructor(private readonly deps: UseCaseDeps) {}

  async execute(input: GrantCreditsInput): Promise<"granted" | "duplicate"> {
    const { store, clock, logger } = this.deps;
    const { tenantId, userId, amount } = checked(input);
    const tenant = await store.forTenant(tenantId);
    if (tenant === null) throw new TenantNotReady();

    const outcome = await withConflictRetry(() =>
      tenant.transaction(async ({ ledger, accounts }) => {
        if ((await ledger.findByKey("CreditsGranted", input.grantId)) !== null) return "duplicate" as const;
        const now = clock.now();
        const stored = await accounts.load(userStreamId(userId), { lock: true, marketIds: [] });
        const decided = guardDomain(() => decideGrant(stored ?? emptyUserAccount(userId), { grantId: input.grantId, credits: amount, reason: input.reason }));
        await ledger.append({
          streamId: decided.streamId,
          expectedVersion: decided.expectedVersion,
          events: decided.events,
          meta: { correlationId: input.grantId, causationId: input.grantId, actor: "seed" },
          recordedAt: now,
        });
        await accounts.save(decided.next, now);
        return "granted" as const;
      }),
    );
    logger.info({ tenantId, userId, grantId: input.grantId, outcome }, outcome === "granted" ? "Credits granted" : "The grant was credited before; nothing changed");
    return outcome;
  }
}

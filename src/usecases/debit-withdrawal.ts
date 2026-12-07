import { decideDebit } from "../domain/accounts.js";
import { DomainError } from "../domain/errors.js";
import { emptyUserAccount, parseUserId, userStreamId } from "../domain/ledger.js";
import { parseTenantId } from "../domain/tenant.js";
import { parseCreditAmount } from "../domain/units.js";
import { IdempotencyKeyReused, ValidationFailed, fromDomainError, guardDomain } from "./errors.js";
import type { UseCaseDeps } from "./ports.js";
import { DEBIT_SCOPE, requestHash, serviceMeta, withConflictRetry } from "./support.js";
import type { DebitInput, DebitResult, DebitWithdrawalUseCase } from "./use-cases.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The request after its fields have been checked and normalised. */
function checked(input: DebitInput) {
  const withdrawalId = input.withdrawalId.toLowerCase();
  if (!UUID.test(withdrawalId)) throw new ValidationFailed([{ field: "withdrawalId", message: "withdrawalId must be a UUID" }]);
  const tenantId = guardDomain(() => parseTenantId(input.tenantId));
  const userId = guardDomain(() => parseUserId(input.userId));
  const amount = guardDomain(() => parseCreditAmount(input.amount));
  if (input.idempotencyKey !== undefined && input.idempotencyKey.toLowerCase() !== withdrawalId) {
    throw new ValidationFailed([{ field: "Idempotency-Key", message: "The Idempotency-Key header must equal the withdrawalId" }]);
  }
  return { withdrawalId, tenantId, userId, amount };
}

/**
 * Takes the credits of a withdrawal out of a user's balance, for payments' withdrawal saga. Whole credits only, and
 * final in both outcomes: a debit and a refusal for too few credits are both kept under the withdrawal id, so a repeat
 * answers the same and a deposit that arrives later never turns an old refusal into a debit.
 *
 * Payments is a trusted caller, so an unknown tenant is provisioned. The idempotency key lives inside one tenant's
 * tables and cannot see a first call made for another tenant, so the withdrawal directory remembers each withdrawal's
 * tenant: the same id for a different tenant is refused.
 */
export class DebitWithdrawal implements DebitWithdrawalUseCase {
  constructor(private readonly deps: UseCaseDeps) {}

  async execute(input: DebitInput): Promise<DebitResult> {
    const { store, clock, logger } = this.deps;
    const { withdrawalId, tenantId, userId, amount } = checked(input);
    const fingerprint = requestHash({ withdrawalId, tenantId, userId, amount });
    const tenant = await store.ensureTenant(tenantId, clock.now());

    const answer = await withConflictRetry(() =>
      tenant.transaction(async ({ withdrawalDirectory, idempotency, accounts, ledger }): Promise<DebitResult> => {
        const now = clock.now();
        if ((await withdrawalDirectory.register(withdrawalId, tenantId, now)) !== tenantId) {
          throw new IdempotencyKeyReused("The withdrawal was debited in another tenant");
        }
        const claim = await idempotency.claim({ scope: DEBIT_SCOPE, key: withdrawalId, requestHash: fingerprint, now });
        if (claim.kind === "mismatch") throw new IdempotencyKeyReused();
        if (claim.kind === "replay") return claim.result as DebitResult;

        const stored = await accounts.load(userStreamId(userId), { lock: true, marketIds: [] });
        const account = stored ?? emptyUserAccount(userId);
        let result: DebitResult = { kind: "debited", withdrawalId };
        try {
          const debit = decideDebit(account, { withdrawalId, credits: amount });
          await ledger.append({ streamId: debit.streamId, expectedVersion: debit.expectedVersion, events: debit.events, meta: serviceMeta(input.caller), recordedAt: now });
          await accounts.save(debit.next, now);
        } catch (error) {
          if (!(error instanceof DomainError)) throw error;
          if (error.code !== "insufficient_credits") throw fromDomainError(error);
          result = { kind: "insufficient_credits", withdrawalId };
        }
        // The refusal is committed as well: nothing was written but this key.
        await idempotency.complete(DEBIT_SCOPE, withdrawalId, result);
        return result;
      }),
    );
    logger.info({ tenantId, withdrawalId, correlationId: input.caller.correlationId, client: input.caller.client, outcome: answer.kind }, "Withdrawal debit answered");
    return answer;
  }
}

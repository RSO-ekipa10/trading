import { decideDeposit, decideRefund } from "../domain/accounts.js";
import type { StreamDecision } from "../domain/accounts.js";
import type { PaymentEventNotice } from "../domain/consumed.js";
import { withdrawalRefundedEvent } from "../domain/events.js";
import { emptyUserAccount, parseStreamId, userStreamId } from "../domain/ledger.js";
import { wholeCredits } from "../domain/units.js";
import { guardDomain } from "./errors.js";
import type { TenantRepositories, UseCaseDeps } from "./ports.js";
import { PAYMENT_EVENTS_CONSUMER, eventContext, eventMeta, outboxMessage, withConflictRetry } from "./support.js";
import type { PaymentEventResult, RecordPaymentEventUseCase } from "./use-cases.js";

type DepositNotice = Extract<PaymentEventNotice, { kind: "deposit_succeeded" }>;
type FailureNotice = Extract<PaymentEventNotice, { kind: "withdrawal_failed" }>;

/**
 * Applies the events of payments that move credits: DepositSucceeded credits a deposit, WithdrawalFailed gives a
 * debited withdrawal back. Each is handled in one transaction together with its inbox entry, and is safe to see twice:
 * the inbox stops a redelivered event, and the ledger's business key stops the same deposit or withdrawal arriving in
 * another event.
 *
 * A refund is exactly what the debit took, written to the stream the debit was written to, whatever the event says;
 * a refund can therefore never create credits. A failure for a withdrawal that was never debited is logged as an
 * error and changes nothing (and is not retried, since a retry could not change it).
 * Payments is a trusted sender, so an unknown tenant is provisioned.
 */
export class RecordPaymentEvent implements RecordPaymentEventUseCase {
  constructor(private readonly deps: UseCaseDeps) {}

  async execute(notice: PaymentEventNotice): Promise<PaymentEventResult> {
    const { store, clock, logger } = this.deps;
    const tenant = await store.ensureTenant(notice.tenantId, clock.now());

    const result = await withConflictRetry(() =>
      tenant.transaction(async (repositories): Promise<PaymentEventResult> => {
        const now = clock.now();
        const isNew = await repositories.inbox.record({ consumer: PAYMENT_EVENTS_CONSUMER, eventId: notice.eventId, eventType: notice.eventType, processedAt: now });
        if (!isNew) return "duplicate";
        return notice.kind === "deposit_succeeded" ? this.credit(repositories, notice, now) : this.refund(repositories, notice, now);
      }),
    );
    logger.info({ tenantId: notice.tenantId, eventId: notice.eventId, kind: notice.kind, result, userId: notice.userId, correlationId: notice.correlationId }, "Payment event processed");
    return result;
  }

  private async credit(repositories: TenantRepositories, notice: DepositNotice, now: Date): Promise<PaymentEventResult> {
    if ((await repositories.ledger.findByKey("DepositCredited", notice.depositId)) !== null) return "duplicate";
    const stored = await repositories.accounts.load(userStreamId(notice.userId), { lock: true, marketIds: [] });
    const decided = guardDomain(() => decideDeposit(stored ?? emptyUserAccount(notice.userId), { depositId: notice.depositId, credits: notice.amount }));
    await this.persist(repositories, decided, notice, now);
    return "credited";
  }

  private async refund(repositories: TenantRepositories, notice: FailureNotice, now: Date): Promise<PaymentEventResult> {
    const { logger } = this.deps;
    const { withdrawalId } = notice;
    if ((await repositories.ledger.findByKey("WithdrawalRefunded", withdrawalId)) !== null) return "duplicate";

    const debit = await repositories.ledger.findByKey("WithdrawalDebited", withdrawalId);
    if (debit === null) {
      logger.error({ tenantId: notice.tenantId, withdrawalId, userId: notice.userId, eventId: notice.eventId }, "WithdrawalFailed for a withdrawal that was never debited; nothing refunded");
      return "no_debit";
    }
    const owner = parseStreamId(debit.streamId);
    if (debit.type !== "WithdrawalDebited" || owner?.kind !== "user") throw new Error(`The debit of ${withdrawalId} is not on a user stream`);
    const debitedCredits = wholeCredits(debit.data.amountMicro);
    if (owner.userId !== notice.userId || debitedCredits !== notice.amount) {
      logger.error(
        { tenantId: notice.tenantId, withdrawalId, eventUserId: notice.userId, debitedUserId: owner.userId, eventAmount: notice.amount, debitedMicro: debit.data.amountMicro },
        "WithdrawalFailed differs from the debit; refunding what the debit took to the account it was taken from",
      );
    }

    const account = await repositories.accounts.load(debit.streamId, { lock: true, marketIds: [] });
    if (account === null) throw new Error(`The account ${debit.streamId} of a debit has no projection`);
    const decided = guardDomain(() => decideRefund(account, { withdrawalId, debitedMicro: debit.data.amountMicro }));
    await this.persist(repositories, decided, notice, now);

    const trace = { correlationId: notice.correlationId ?? notice.eventId, causationId: notice.eventId };
    const published = withdrawalRefundedEvent({ withdrawalId, userId: owner.userId, amount: debitedCredits, refundedAt: now.toISOString() }, eventContext(this.deps, notice.tenantId, trace, now));
    await repositories.outbox.add(outboxMessage("WithdrawalRefunded", published, withdrawalId, now));
    return "refunded";
  }

  private async persist(repositories: TenantRepositories, decided: StreamDecision, notice: PaymentEventNotice, now: Date): Promise<void> {
    const { streamId, expectedVersion, events, next } = decided;
    await repositories.ledger.append({ streamId, expectedVersion, events, meta: eventMeta(notice), recordedAt: now });
    await repositories.accounts.save(next, now);
  }
}

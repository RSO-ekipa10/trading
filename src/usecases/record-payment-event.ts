import { wholeCredits } from "../domain/units.js";
import { decideDeposit, decideRefund } from "../domain/accounts.js";
import type { StreamDecision } from "../domain/accounts.js";
import type { PaymentEventNotice } from "../domain/consumed.js";
import { withdrawalRefundedEvent } from "../domain/events.js";
import { emptyUserAccount, parseStreamId, userStreamId } from "../domain/ledger.js";
import { guardDomain } from "./errors.js";
import type { RecordedLedgerEvent, TenantRepositories, UseCaseDeps } from "./ports.js";
import { PAYMENT_EVENTS_CONSUMER, eventContext, eventMeta, handledOnce, outboxMessage, tenantOfEvent } from "./support.js";
import type { Handled } from "./support.js";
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
 * error for a person and changes nothing (and is not retried, since a retry could not change it).
 * Payments is a trusted sender, so an unknown tenant is provisioned.
 */
export class RecordPaymentEvent implements RecordPaymentEventUseCase {
  constructor(private readonly deps: UseCaseDeps) {}

  async execute(notice: PaymentEventNotice): Promise<PaymentEventResult> {
    const tenant = await tenantOfEvent(this.deps.store, PAYMENT_EVENTS_CONSUMER, notice, this.deps.clock.now());

    const result = tenant === null ? "duplicate" : await handledOnce(this.deps.logger, () => tenant.transaction((repositories) => this.handle(repositories, notice)));

    const { tenantId, eventId, kind, userId, correlationId } = notice;
    this.deps.logger.info({ tenantId, eventId, kind, result, userId, correlationId }, "Payment event processed");
    return result;
  }

  /** The inbox entry first, so that a second delivery stops before it reads anything else. */
  private async handle(repositories: TenantRepositories, notice: PaymentEventNotice): Promise<Handled<PaymentEventResult>> {
    const now = this.deps.clock.now();
    const { eventId, eventType } = notice;
    const firstSeen = await repositories.inbox.record({ consumer: PAYMENT_EVENTS_CONSUMER, eventId, eventType, processedAt: now });
    if (!firstSeen) return { result: "duplicate" };
    if (notice.kind === "deposit_succeeded") return { result: await this.credit(repositories, notice, now) };
    return this.refund(repositories, notice, now);
  }

  private async credit(repositories: TenantRepositories, notice: DepositNotice, now: Date): Promise<PaymentEventResult> {
    const { depositId, userId, amount } = notice;
    if ((await repositories.ledger.findByKey("DepositCredited", depositId)) !== null) return "duplicate";
    const current = (await repositories.accounts.load(userStreamId(userId), { lock: true, marketIds: [] })) ?? emptyUserAccount(userId);
    await this.store(repositories, guardDomain(() => decideDeposit(current, { depositId, credits: amount })), notice, now);
    return "credited";
  }

  private async refund(repositories: TenantRepositories, notice: FailureNotice, now: Date): Promise<Handled<PaymentEventResult>> {
    const { withdrawalId } = notice;
    if ((await repositories.ledger.findByKey("WithdrawalRefunded", withdrawalId)) !== null) return { result: "duplicate" };

    const debit = await repositories.ledger.findByKey("WithdrawalDebited", withdrawalId);
    if (debit === null) {
      const fields = { tenantId: notice.tenantId, withdrawalId, eventId: notice.eventId, correlationId: notice.correlationId };
      return { result: "no_debit", forPerson: { fields, message: "WithdrawalFailed for a withdrawal that was never debited; nothing refunded" } };
    }
    const { ownerId, credits, debitedMicro, forPerson } = this.readDebit(debit, notice);

    const account = await repositories.accounts.load(debit.streamId, { lock: true, marketIds: [] });
    if (account === null) throw new Error(`The account of the debit of ${withdrawalId} has no projection`);
    await this.store(repositories, guardDomain(() => decideRefund(account, { withdrawalId, debitedMicro })), notice, now);

    const trace = { correlationId: notice.correlationId ?? notice.eventId, causationId: notice.eventId };
    const context = eventContext(this.deps, notice.tenantId, trace, now);
    const published = withdrawalRefundedEvent({ withdrawalId, userId: ownerId, amount: credits, refundedAt: now.toISOString() }, context);
    await repositories.outbox.add(outboxMessage("WithdrawalRefunded", published, withdrawalId, now));
    return { result: "refunded", forPerson };
  }

  /** What the debit took and from whom. The debit wins over the event, and a person learns that they differ. */
  private readDebit(debit: RecordedLedgerEvent, notice: FailureNotice): { ownerId: string; credits: number; debitedMicro: number; forPerson: Handled<PaymentEventResult>["forPerson"] } {
    const owner = parseStreamId(debit.streamId);
    if (debit.type !== "WithdrawalDebited" || owner?.kind !== "user") throw new Error(`The debit of ${notice.withdrawalId} is not on a user stream`);
    const { amountMicro } = debit.data;
    const credits = wholeCredits(amountMicro);
    const debited = { ownerId: owner.userId, credits, debitedMicro: amountMicro };
    const sameUser = owner.userId === notice.userId;
    if (sameUser && credits === notice.amount) return { ...debited, forPerson: undefined };
    const { tenantId, withdrawalId, eventId, correlationId, amount: eventAmount } = notice;
    return {
      ...debited,
      forPerson: {
        fields: { tenantId, withdrawalId, eventId, correlationId, sameUser, eventAmount, debitedMicro: amountMicro },
        message: "WithdrawalFailed differs from the debit; refunded what the debit took to the account it was taken from",
      },
    };
  }

  private async store(repositories: TenantRepositories, decision: StreamDecision, notice: PaymentEventNotice, recordedAt: Date): Promise<void> {
    const { streamId, expectedVersion, events, next } = decision;
    await repositories.ledger.append({ streamId, expectedVersion, events, meta: eventMeta(notice), recordedAt });
    await repositories.accounts.save(next, recordedAt);
  }
}

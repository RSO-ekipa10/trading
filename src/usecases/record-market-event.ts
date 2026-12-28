import type { MarketEventNotice } from "../domain/consumed.js";
import { marketSettledEvent } from "../domain/events.js";
import { botStreamId, emptyUserAccount, userStreamId } from "../domain/ledger.js";
import { applyClosed, applyOpened, applyResolved, markSettled, needsSettlement } from "../domain/market-state.js";
import type { Applied, MarketState } from "../domain/market-state.js";
import { decideRefundSettlement, decideSettlement } from "../domain/settlement.js";
import { guardDomain } from "./errors.js";
import type { TenantRepositories, UseCaseDeps } from "./ports.js";
import { MARKET_EVENTS_CONSUMER, eventContext, eventMeta, handledOnce, outboxMessage, tenantOfEvent } from "./support.js";
import type { Handled } from "./support.js";
import type { MarketEventResult, RecordMarketEventUseCase } from "./use-cases.js";

/** The copy after the event, under markets' version rule: an event with a version no higher than the copy's changes nothing. */
function applyTo(copy: MarketState | null, notice: MarketEventNotice, now: Date): Applied {
  if (notice.kind === "market_opened") return applyOpened(copy, notice.facts, now);
  if (notice.kind === "market_closed") return applyClosed(copy, notice.facts, now);
  return applyResolved(copy, notice.facts, now);
}

/**
 * Follows the market events of the markets service. Each event is handled in one transaction together with its inbox
 * row. Events may repeat, come late or come out of order; since the copy only takes a higher version, no order of
 * arrival rolls a market back and a resolved copy stays resolved. Events of one market queue up on the lock of its
 * copy. When a funding or another event creates the copy between our read and our insert, the copy is read again under
 * its lock and the event is applied to that.
 *
 * Closing and resolving cancel the bot's offers; resolving also settles the market, once (the ledger's business keys
 * and `settledAt` both turn a second settlement away). The sender is trusted, so an unknown tenant gets provisioned.
 */
export class RecordMarketEvent implements RecordMarketEventUseCase {
  constructor(private readonly deps: UseCaseDeps) {}

  async execute(notice: MarketEventNotice): Promise<MarketEventResult> {
    const { clock, logger, store } = this.deps;
    const tenant = await tenantOfEvent(store, MARKET_EVENTS_CONSUMER, notice, clock.now());
    const { marketId } = notice.facts;

    const result = tenant === null ? "duplicate" : await handledOnce(logger, () => tenant.transaction((repositories) => this.handle(repositories, notice)));
    logger.info({ tenantId: notice.tenantId, marketId, eventId: notice.eventId, kind: notice.kind, result, correlationId: notice.correlationId }, "Market event processed");
    return result;
  }

  private async handle(repositories: TenantRepositories, notice: MarketEventNotice): Promise<Handled<MarketEventResult>> {
    const now = this.deps.clock.now();
    const fresh = await repositories.inbox.record({ consumer: MARKET_EVENTS_CONSUMER, eventId: notice.eventId, eventType: notice.eventType, processedAt: now });
    if (!fresh) return { result: "duplicate" };

    const applied = await this.updateCopy(repositories, notice, now);
    const { marketId } = notice.facts;

    if (notice.kind === "market_opened") {
      if (applied.kind === "stale") return { result: applied.kind };
      // A market belongs to one tenant for good; funding registers it in the same order.
      const owner = await repositories.marketDirectory.register(marketId, notice.tenantId, now);
      if (owner !== notice.tenantId) throw new Error(`The market ${marketId} is registered for another tenant than ${notice.tenantId}`);
      return { result: applied.kind };
    }

    if (applied.kind !== "stale") await repositories.botOrders.clear(marketId);
    if (notice.kind === "market_resolved") {
      const forPerson = this.contradiction(notice, applied);
      if (!needsSettlement(applied.state)) return { result: applied.kind, forPerson };
      await this.settle(repositories, applied.state, notice, now);
      return { result: "settled", forPerson };
    }
    return { result: applied.kind };
  }

  /** Reads the copy under its lock, applies the event and stores the result; an insert that loses a race is retried on the winner. */
  private async updateCopy(repositories: TenantRepositories, notice: MarketEventNotice, now: Date): Promise<Applied> {
    const { marketStates } = repositories;
    const { marketId } = notice.facts;
    const copy = await marketStates.find(marketId, { lock: true });
    const first = applyTo(copy, notice, now);
    if (first.kind === "stale") return first;
    if (copy !== null) {
      await marketStates.update(first.state);
      return first;
    }
    if (await marketStates.insert(first.state)) return first;

    const winner = await marketStates.find(marketId, { lock: true });
    if (winner === null) throw new Error(`The market ${marketId} vanished between an insert and a read`);
    const second = applyTo(winner, notice, now);
    if (second.kind !== "stale") await marketStates.update(second.state);
    return second;
  }

  /**
   * Markets resolves a market once, so a second MarketResolved with another outcome breaks its contract. It changes
   * nothing, because the ledger settles the outcome that is stored, and is logged for a person.
   */
  private contradiction(notice: Extract<MarketEventNotice, { kind: "market_resolved" }>, applied: Applied): Handled<MarketEventResult>["forPerson"] {
    if (applied.kind !== "stale") return undefined;
    const { outcome: stored, version: storedVersion } = applied.state;
    const { marketId, outcome: eventOutcome, version: eventVersion } = notice.facts;
    if (stored === null || stored === eventOutcome) return undefined;
    return {
      fields: {
        tenantId: notice.tenantId,
        marketId,
        eventId: notice.eventId,
        storedOutcome: stored,
        eventOutcome,
        storedVersion,
        eventVersion,
        correlationId: notice.correlationId,
      },
      message: "A MarketResolved contradicts the market's outcome; ignored",
    };
  }

  /**
   * YES or NO: each winning share, the bot account's too, pays one microcredit. INVALID: every share is voided and each
   * trader gets back what it paid. Either way what is left of the bot account goes to the creator, all in the
   * resolution's transaction. Locks: the market copy (held), the bot account, then the holders by stream id, with the
   * creator among them whether or not it holds a position, and everyone who paid in. No trade can be added after the
   * payments are read, because every trade takes the market's lock first.
   */
  private async settle(repositories: TenantRepositories, market: MarketState, notice: MarketEventNotice, now: Date): Promise<void> {
    const { marketId, outcome } = market;
    if (outcome === null) throw new Error(`The resolved market ${marketId} has no outcome`);
    const bot = await repositories.accounts.load(botStreamId(marketId), { lock: true, marketIds: [marketId] });
    // Whoever funded the market owns the bot account; the creator on the copy is the fallback.
    const creatorId = bot?.ownerId ?? market.creatorId;
    if (creatorId === null) throw new Error(`The resolved market ${marketId} has no creator`);

    const creatorStream = userStreamId(creatorId);
    const payments = outcome === "INVALID" ? await repositories.ledger.marketPayments(marketId) : [];
    const alsoStreamIds = [creatorStream, ...payments.map((payment) => payment.streamId)];
    const holders = await repositories.accounts.holdersOf(marketId, { lock: true, alsoStreamIds });
    const accounts = holders.some((account) => account.streamId === creatorStream) ? holders : [...holders, emptyUserAccount(creatorId)];
    const settlement = guardDomain(() =>
      outcome === "INVALID"
        ? decideRefundSettlement({ marketId, creatorId, fundingMicro: market.fundingMicro, bot, accounts, payments })
        : decideSettlement({ marketId, outcome, creatorId, bot, accounts }),
    );

    const meta = eventMeta(notice);
    for (const part of settlement.decisions) {
      await repositories.ledger.append({ streamId: part.streamId, expectedVersion: part.expectedVersion, events: part.events, meta, recordedAt: now });
      await repositories.accounts.save(part.next, now);
    }
    await repositories.marketStates.update(markSettled(market, settlement.summary, now));

    const { summary } = settlement;
    const trace = { correlationId: notice.correlationId ?? notice.eventId, causationId: notice.eventId };
    const settled = marketSettledEvent(
      {
        marketId,
        outcome,
        creatorId,
        payoutTotalMicro: summary.payoutTotalMicro,
        payoutCount: summary.payoutCount,
        returnedToCreatorMicro: summary.returnedToCreatorMicro,
        settledAt: now.toISOString(),
      },
      eventContext(this.deps, notice.tenantId, trace, now),
    );
    await repositories.outbox.add(outboxMessage("MarketSettled", settled, marketId, now));
    this.deps.logger.info({ tenantId: notice.tenantId, marketId, outcome, ...summary }, "Market settled");
  }
}

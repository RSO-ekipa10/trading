import { decideFunding } from "../domain/accounts.js";
import { marketFundedEvent } from "../domain/events.js";
import { botStreamId, emptyBotAccount, emptyUserAccount, parseMarketId, parseUserId, userStreamId } from "../domain/ledger.js";
import { newFundedMarket, recordFunding } from "../domain/market-state.js";
import { parseTenantId } from "../domain/tenant.js";
import { creditsToMicro, parseCreditAmount } from "../domain/units.js";
import { IdempotencyKeyReused, ValidationFailed, guardDomain } from "./errors.js";
import type { TenantRepositories, UseCaseDeps } from "./ports.js";
import { FUNDING_SCOPE, eventContext, outboxMessage, requestHash, serviceMeta, withConflictRetry } from "./support.js";
import type { FundMarketInput, FundMarketResult, FundMarketUseCase, MarketFunding } from "./use-cases.js";

interface Request {
  marketId: string;
  tenantId: string;
  creatorId: string;
  amount: number;
}

/** Validates the fields; the Idempotency-Key must be the market id, so one market is funded once. */
function parseRequest(input: FundMarketInput): Request {
  const request: Request = {
    marketId: guardDomain(() => parseMarketId(input.marketId)),
    tenantId: guardDomain(() => parseTenantId(input.tenantId)),
    creatorId: guardDomain(() => parseUserId(input.creatorId, "creatorId")),
    amount: guardDomain(() => parseCreditAmount(input.amount)),
  };
  const key = input.idempotencyKey?.toLowerCase();
  if (key !== request.marketId) {
    throw new ValidationFailed([{ field: "Idempotency-Key", message: "The Idempotency-Key header must equal the marketId" }]);
  }
  return request;
}

/** What the key table hands back is JSON, so the date has to be made one again. */
function fundingFromStored(stored: unknown): MarketFunding {
  const row = stored as { marketId: string; amount: number; fundedAt: string };
  return { marketId: row.marketId, amount: row.amount, fundedAt: new Date(row.fundedAt) };
}

/**
 * Funds a market on behalf of the service that opens markets: the creator's credits become pairs held by the market's
 * bot account (one microcredit each). One transaction covers the key (the market id), the market copy, the directory
 * entry, both ledger streams and the MarketFunded outbox row. Only a funding that completed is stored under the key, so
 * a refusal (too few credits, a closed market) undoes all of it, the copy too, and the call can be made again.
 *
 * Locks are taken market copy, directory, bot account, creator account, the order RecordMarketEvent uses for the first
 * two, so the two cannot wait on each other. The caller is trusted, which is why an unknown tenant gets provisioned.
 */
export class FundMarket implements FundMarketUseCase {
  constructor(private readonly deps: UseCaseDeps) {}

  async execute(input: FundMarketInput): Promise<FundMarketResult> {
    const request = parseRequest(input);
    const { clock, logger, store } = this.deps;
    const tenant = await store.ensureTenant(request.tenantId, clock.now());
    const fingerprint = requestHash(request);

    const result = await withConflictRetry(() =>
      tenant.transaction(async (repositories) => {
        const now = clock.now();
        const claim = await repositories.idempotency.claim({ scope: FUNDING_SCOPE, key: request.marketId, requestHash: fingerprint, now });
        switch (claim.kind) {
          case "mismatch":
            throw new IdempotencyKeyReused();
          case "replay":
            return { funding: fundingFromStored(claim.result), created: false };
          case "claimed":
            return { funding: await this.fund(repositories, request, input, now), created: true };
        }
      }),
    );
    logger.info(
      { tenantId: request.tenantId, marketId: request.marketId, client: input.caller.client, correlationId: input.caller.correlationId, created: result.created },
      result.created ? "Market funded" : "Funding repeated; answered from its Idempotency-Key",
    );
    return result;
  }

  /** The first funding of the market, inside the transaction that holds its key. */
  private async fund(repositories: TenantRepositories, request: Request, input: FundMarketInput, now: Date): Promise<MarketFunding> {
    const { marketId, tenantId, creatorId, amount } = request;
    await this.markCopyFunded(repositories, request, now);
    const owner = await repositories.marketDirectory.register(marketId, tenantId, now);
    if (owner !== tenantId) throw new IdempotencyKeyReused("The market belongs to another tenant");

    const botAccount = (await repositories.accounts.load(botStreamId(marketId), { lock: true, marketIds: [marketId] })) ?? emptyBotAccount(marketId, creatorId);
    const creatorAccount = (await repositories.accounts.load(userStreamId(creatorId), { lock: true, marketIds: [] })) ?? emptyUserAccount(creatorId);
    const decision = guardDomain(() => decideFunding(creatorAccount, botAccount, { marketId, creatorId, credits: amount }));
    for (const part of [decision.bot, decision.creator]) {
      await repositories.ledger.append({ streamId: part.streamId, expectedVersion: part.expectedVersion, events: part.events, meta: serviceMeta(input.caller), recordedAt: now });
      await repositories.accounts.save(part.next, now);
    }

    const event = marketFundedEvent({ marketId, creatorId, amount, fundedAt: now.toISOString() }, eventContext(this.deps, tenantId, input.caller, now));
    await repositories.outbox.add(outboxMessage("MarketFunded", event, marketId, now));
    const funding = { marketId, amount, fundedAt: now };
    await repositories.idempotency.complete(FUNDING_SCOPE, marketId, { ...funding, fundedAt: now.toISOString() });
    return funding;
  }

  /** Creates the copy as "funded", or adds the funding to the one MarketOpened made first (either may come first). */
  private async markCopyFunded(repositories: TenantRepositories, request: Request, now: Date): Promise<void> {
    const { marketId, creatorId, amount } = request;
    const fundingMicro = creditsToMicro(amount);
    const { marketStates } = repositories;
    let copy = await marketStates.find(marketId, { lock: true });
    if (copy === null) {
      const inserted = await marketStates.insert(newFundedMarket(marketId, creatorId, fundingMicro, now));
      if (inserted) return;
      // An opening event slipped in since the read; fund the row it made.
      copy = await marketStates.find(marketId, { lock: true });
      if (copy === null) throw new Error(`The market ${marketId} vanished between an insert and a read`);
    }
    if (copy.creatorId !== null && copy.creatorId !== creatorId) throw new IdempotencyKeyReused("The market was opened by another creator");
    await marketStates.update(guardDomain(() => recordFunding(copy, creatorId, fundingMicro, now)));
  }
}

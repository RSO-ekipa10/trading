import { botStreamId, parseMarketId } from "../domain/ledger.js";
import { assertOffersAccepted } from "../domain/market-state.js";
import { assertOffersBacked, parseOffers } from "../domain/order-book.js";
import { MarketNotOpen, NotFound, StaleSequence, ValidationFailed, guardDomain } from "./errors.js";
import { botBookOf } from "./get-bot-book.js";
import type { RuleDeps, TenantRepositories } from "./ports.js";
import { storeOfMarket } from "./support.js";
import type { BotBook, ReplaceBotOrdersInput, ReplaceBotOrdersUseCase } from "./use-cases.js";

const isSequence = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;

/**
 * Replaces the bot's offers in one market (ADR-041), in one transaction. The checks come in this order:
 *  1. `basedOnSequence` equals the trade sequence of the market copy (locked), otherwise a trade has happened and the
 *     bot reads again;
 *  2. the copy accepts offers: funded or open, before its close time;
 *  3. the offers pass the domain checks (grid, one per price, at most MAX_OFFERS_PER_SIDE a side, not crossed);
 *  4. the bot account backs them: per side, offered shares do not exceed its holding plus its credits, so the book
 *     stays fillable after any fill.
 * An empty list cancels every offer. The bot account is only read: offers move no shares.
 */
export class ReplaceBotOrders implements ReplaceBotOrdersUseCase {
  constructor(private readonly deps: RuleDeps) {}

  async execute(input: ReplaceBotOrdersInput): Promise<BotBook> {
    const marketId = guardDomain(() => parseMarketId(input.marketId));
    if (!isSequence(input.basedOnSequence)) {
      throw new ValidationFailed([{ field: "basedOnSequence", message: "basedOnSequence must be a non-negative integer" }]);
    }
    const { tenantId, tenant } = await storeOfMarket(this.deps.store, marketId);

    const book = await tenant.transaction((repositories) => this.replace(repositories, { ...input, marketId }, tenantId));

    const { correlationId, client } = input.caller;
    this.deps.logger.info({ tenantId, marketId, client, correlationId, offers: book.offers.length }, "Bot offers replaced");
    return book;
  }

  private async replace({ marketStates, accounts, botOrders }: TenantRepositories, input: ReplaceBotOrdersInput, tenantId: string): Promise<BotBook> {
    const { marketId } = input;
    const market = await marketStates.find(marketId, { lock: true });
    if (market === null) throw new NotFound();
    // Taken once the lock is held: a wait for the row (an order, a settlement) must not leave the close time stale.
    const now = this.deps.clock.now();
    if (input.basedOnSequence !== market.tradeSequence) throw new StaleSequence(market.tradeSequence);
    guardDomain(() => assertOffersAccepted(market, now));

    // One reading for the check and for the book that goes back, so the two cannot differ.
    const { maxOffersPerSide } = this.deps.rules.current();
    const offers = guardDomain(() => parseOffers(input.offers, maxOffersPerSide));
    const bot = await accounts.load(botStreamId(marketId), { lock: true, marketIds: [marketId] });
    if (bot === null) throw new MarketNotOpen("The market has no bot account yet");
    guardDomain(() => assertOffersBacked(offers, bot));

    await botOrders.replace(marketId, offers, offers.length === 0 ? null : market.tradeSequence, now);
    return botBookOf(tenantId, market, bot, await botOrders.get(marketId), maxOffersPerSide);
  }
}

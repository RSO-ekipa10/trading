import { DomainError } from "../domain/errors.js";
import { nonEmptyPositions, replayStream } from "../domain/ledger.js";
import type { AccountState } from "../domain/ledger.js";
import { NotFound } from "./errors.js";
import type { AccountRepository, Clock, LedgerRepository, Logger, RecordedLedgerEvent, Store } from "./ports.js";
import type { ProjectionDifference, ReplayInput, ReplayLedgerUseCase, ReplayReport } from "./use-cases.js";

/** Events fetched per round trip: the ledger is folded as it streams past, never held in one result. */
const BATCH_SIZE = 1000;

const textOrder = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The events of every stream, by stream id, and how many events there were. */
async function readLedger(ledger: LedgerRepository, batchSize: number) {
  const streams = new Map<string, RecordedLedgerEvent[]>();
  let events = 0;
  for (let position = 0; ; ) {
    const batch = await ledger.readAll(position, batchSize);
    if (batch.length === 0) return { streams, events };
    for (const event of batch) {
      const own = streams.get(event.streamId);
      if (own) own.push(event);
      else streams.set(event.streamId, [event]);
    }
    events += batch.length;
    position = batch[batch.length - 1]?.position ?? position;
  }
}

/** The state of each stream after its events, plus the streams that cannot be folded and why. */
function fold(streams: ReadonlyMap<string, readonly RecordedLedgerEvent[]>) {
  const states = new Map<string, AccountState>();
  const unfoldable = new Map<string, string>();
  for (const [streamId, events] of streams) {
    try {
      states.set(streamId, replayStream(streamId, events));
    } catch (error) {
      if (!(error instanceof DomainError) || error.code !== "invariant_violated") throw error;
      unfoldable.set(streamId, error.message);
    }
  }
  return { states, unfoldable };
}

/** How the stored projection of one stream departs from the replayed one (empty when they agree). */
function compare(streamId: string, replayed: AccountState | undefined, stored: AccountState | undefined): ProjectionDifference[] {
  if (replayed === undefined && stored === undefined) return [];
  if (stored === undefined) return [{ streamId, what: "missing", expected: { balanceMicro: replayed?.balanceMicro, version: replayed?.version }, actual: null }];
  if (replayed === undefined) return [{ streamId, what: "extra", expected: null, actual: { balanceMicro: stored.balanceMicro, version: stored.version } }];

  const found: ProjectionDifference[] = [];
  if (replayed.balanceMicro !== stored.balanceMicro) found.push({ streamId, what: "balance", expected: replayed.balanceMicro, actual: stored.balanceMicro });
  if (replayed.version !== stored.version) found.push({ streamId, what: "version", expected: replayed.version, actual: stored.version });
  // Settlement pays the owner found in the projection.
  if (replayed.ownerId !== stored.ownerId) found.push({ streamId, what: "owner", expected: replayed.ownerId, actual: stored.ownerId });
  const want = nonEmptyPositions(replayed);
  const have = nonEmptyPositions(stored);
  for (const marketId of new Set([...Object.keys(want), ...Object.keys(have)])) {
    const a = want[marketId];
    const b = have[marketId];
    if (a?.yesMicro !== b?.yesMicro || a?.noMicro !== b?.noMicro) found.push({ streamId, what: "position", marketId, expected: a ?? null, actual: b ?? null });
  }
  return found;
}

async function rewrite(accounts: AccountRepository, states: ReadonlyMap<string, AccountState>, now: Date): Promise<void> {
  await accounts.clear();
  for (const streamId of [...states.keys()].sort(textOrder)) {
    const state = states.get(streamId);
    if (state) await accounts.save(state, now);
  }
}

/**
 * Proves that the stored balances and positions are what the ledger says: every stream is folded with `evolve` and
 * compared with the projections, and with `rebuild` the projections are replaced by the folded ones.
 *
 * Everything runs in one transaction that takes the replay lock first, so ledger and projections are read as one
 * consistent state and a live system shows no false difference; appends wait meanwhile. A difference is reported even
 * when it is then rebuilt. A stream whose events break an invariant is reported as "unfoldable" and does not hide
 * the others; while one exists nothing is rebuilt, because its stored row is the only trace of it.
 */
export class ReplayLedger implements ReplayLedgerUseCase {
  /** `batchSize` lets a test cross a batch boundary with a few events. */
  constructor(
    private readonly deps: { store: Store; clock: Clock; logger: Logger },
    private readonly batchSize = BATCH_SIZE,
  ) {}

  async execute({ tenantId, rebuild }: ReplayInput): Promise<ReplayReport> {
    const { store, clock, logger } = this.deps;
    const tenant = await store.forTenant(tenantId);
    if (tenant === null) throw new NotFound("The tenant is not registered in this service");

    const report = await tenant.transaction(async ({ ledger, accounts }): Promise<ReplayReport> => {
      await ledger.lockForReplay();
      const { streams, events } = await readLedger(ledger, this.batchSize);
      const { states, unfoldable } = fold(streams);
      const stored = new Map((await accounts.all()).map((account) => [account.streamId, account]));

      const streamIds = [...new Set([...states.keys(), ...unfoldable.keys(), ...stored.keys()])].sort(textOrder);
      const differences = streamIds.flatMap((streamId): ProjectionDifference[] => {
        const reason = unfoldable.get(streamId);
        if (reason === undefined) return compare(streamId, states.get(streamId), stored.get(streamId));
        const row = stored.get(streamId);
        return [{ streamId, what: "unfoldable", expected: reason, actual: row ? { balanceMicro: row.balanceMicro, version: row.version } : null }];
      });

      const rebuilt = rebuild && unfoldable.size === 0;
      if (rebuilt) await rewrite(accounts, states, clock.now());
      return { tenantId, events, streams: streams.size, differences, rebuilt };
    });

    logger.info({ tenantId, events: report.events, streams: report.streams, differences: report.differences.length, rebuilt: report.rebuilt }, "Ledger replayed");
    return report;
  }
}

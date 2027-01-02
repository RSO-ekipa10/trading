import { DAY_MS } from "../usecases/support.js";

// STREAM_MAX_AGE_DAYS is the one setting behind every retention in the service. main.ts turns it into milliseconds once
// and gives that number to the stream (as its max age) and to the relay (for its purges), so they cannot disagree.

/** A month by default, so that a service started late still finds the older events. The chart's schema repeats the bounds. */
export const STREAM_AGE_DAYS = { min: 1, default: 30, max: 365 } as const;

/** Once the stream has dropped a message, the published outbox row it came from has nothing left to protect. */
export const streamMaxAgeMs = (days: number): number => days * DAY_MS;

/** Extra time for clocks that differ and for a consumer that was down when its event arrived. */
export const INBOX_MARGIN_MS = DAY_MS;

/**
 * An inbox entry outlives the stream's messages by the margin: the streams trading reads all use the same max age, so a
 * redelivery cannot arrive later and an older entry could never match one.
 */
export const inboxRetentionFor = (maxAgeMs: number): number => INBOX_MARGIN_MS + maxAgeMs;

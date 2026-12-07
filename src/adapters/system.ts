import { v7 as uuidv7 } from "uuid";
import type { Clock, IdGenerator } from "../usecases/ports.js";

export const systemClock: Clock = { now: () => new Date() };

/** UUIDv7s made here: they sort by creation time, which the market list and its cursor rely on. */
export const randomIds: IdGenerator = { newId: () => uuidv7() };

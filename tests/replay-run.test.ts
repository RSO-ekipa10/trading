import { describe, expect, it } from "vitest";
import { replayTenants } from "../src/replay-run.js";
import type { ProjectionDifference, ReplayInput, ReplayLedgerUseCase, ReplayReport } from "../src/usecases/use-cases.js";

/** A replay that answers from a table, or throws what the table holds for the tenant. */
function replayStub(answers: Record<string, Partial<ReplayReport> | Error>): ReplayLedgerUseCase & { asked: ReplayInput[] } {
  const asked: ReplayInput[] = [];
  return {
    asked,
    execute(input) {
      asked.push(input);
      const answer = answers[input.tenantId] ?? new Error("no answer");
      if (answer instanceof Error) return Promise.reject(answer);
      return Promise.resolve({ tenantId: input.tenantId, events: 0, streams: 0, differences: [], rebuilt: false, ...answer });
    },
  };
}

const balanceOff: ProjectionDifference = { streamId: "account:u1", what: "balance", expected: 500, actual: 400 };

async function run(replay: ReplayLedgerUseCase, tenantIds: string[], rebuild = false) {
  const lines: string[] = [];
  const code = await replayTenants(replay, tenantIds, rebuild, (line) => lines.push(line));
  return { code, lines };
}

describe("replayTenants", () => {
  it("prints one line per tenant and succeeds when every projection equals its replay", async () => {
    const replay = replayStub({ a: { events: 7, streams: 3 }, b: { events: 0, streams: 0 } });
    const { code, lines } = await run(replay, ["a", "b"]);
    expect(code).toBe(0);
    expect(lines).toEqual(["tenant a: 7 events, 3 streams, 0 differences", "tenant b: 0 events, 0 streams, 0 differences"]);
    expect(replay.asked).toEqual([
      { tenantId: "a", rebuild: false },
      { tenantId: "b", rebuild: false },
    ]);
  });

  it("lists each difference under its tenant and fails, whether or not it was rebuilt", async () => {
    const replay = replayStub({ a: { events: 2, streams: 1, differences: [balanceOff], rebuilt: true } });
    const { code, lines } = await run(replay, ["a"], true);
    expect(code).toBe(1);
    expect(lines).toEqual(["tenant a: 2 events, 1 streams, 1 differences (projections rebuilt)", `  ${JSON.stringify(balanceOff)}`]);
    expect(replay.asked).toEqual([{ tenantId: "a", rebuild: true }]);
  });

  it("says when a rebuild was asked for and refused", async () => {
    const unfoldable: ProjectionDifference = { streamId: "bot:m1", what: "unfoldable", expected: "broken", actual: null };
    const { lines } = await run(replayStub({ a: { differences: [unfoldable], rebuilt: false } }), ["a"], true);
    expect(lines[0]).toBe("tenant a: 0 events, 0 streams, 1 differences (rebuild refused: a stream cannot be folded)");
  });

  it("reports a tenant that fails and goes on with the next one", async () => {
    const replay = replayStub({ a: new Error("The tenant is not registered in this service"), b: { events: 1, streams: 1 } });
    const { code, lines } = await run(replay, ["a", "b"]);
    expect(code).toBe(1);
    expect(lines).toEqual(["tenant a: replay failed: The tenant is not registered in this service", "tenant b: 1 events, 1 streams, 0 differences"]);
  });

  it("says so when there is no tenant, and does not fail", async () => {
    const replay = replayStub({});
    const { code, lines } = await run(replay, []);
    expect(code).toBe(0);
    expect(lines).toEqual(["No tenant is registered."]);
    expect(replay.asked).toEqual([]);
  });
});

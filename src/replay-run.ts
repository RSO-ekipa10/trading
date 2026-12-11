import type { ReplayLedgerUseCase, ReplayReport } from "./usecases/use-cases.js";

/** What a tenant with differences or a refused rebuild is followed by on the same line. */
function summary(report: ReplayReport, rebuild: boolean): string {
  const { events, streams, differences } = report;
  const head = `${events} events, ${streams} streams, ${differences.length} differences`;
  if (report.rebuilt) return `${head} (projections rebuilt)`;
  return rebuild ? `${head} (rebuild refused: a stream cannot be folded)` : head;
}

/**
 * Replays each tenant in turn and writes what it found through `print`. One tenant that fails does not stop the
 * others. Returns the process exit code: 0 only when every tenant replayed and no stored projection differed.
 */
export async function replayTenants(
  replay: ReplayLedgerUseCase,
  tenantIds: readonly string[],
  rebuild: boolean,
  print: (line: string) => void,
): Promise<number> {
  if (tenantIds.length === 0) {
    print("No tenant is registered.");
    return 0;
  }
  let code = 0;
  for (const tenantId of tenantIds) {
    try {
      const report = await replay.execute({ tenantId, rebuild });
      print(`tenant ${tenantId}: ${summary(report, rebuild)}`);
      for (const difference of report.differences) print(`  ${JSON.stringify(difference)}`);
      if (report.differences.length > 0) code = 1;
    } catch (error) {
      print(`tenant ${tenantId}: replay failed: ${error instanceof Error ? error.message : String(error)}`);
      code = 1;
    }
  }
  return code;
}

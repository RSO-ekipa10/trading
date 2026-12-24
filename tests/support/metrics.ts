import type { Registry } from "prom-client";

/** The samples of one metric as a scrape would read them now; of a histogram, its buckets, sum and count. */
export async function samplesOf(registry: Registry, name: string): Promise<{ labels: Record<string, unknown>; value: number }[]> {
  const metric = registry.getSingleMetric(name);
  if (metric === undefined) throw new Error(`No metric called ${name}`);
  const { values } = await metric.get();
  return values.map(({ labels, value }) => ({ labels: { ...labels }, value }));
}

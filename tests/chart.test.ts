import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// helm lint and kubeconform accept a chart without the digest, so only these tests notice it being dropped.
function chartFile(relativePath: string): string {
  return readFileSync(new URL(`../${relativePath}`, import.meta.url), "utf8");
}

describe("image digest in the chart", () => {
  it("appends the digest to the image reference when image.digest is set", () => {
    const deployment = chartFile("helm/templates/deployment.yaml");
    expect(deployment).toContain('image: "{{ $image.repository }}:{{ $image.tag }}{{ with $image.digest }}@{{ . }}{{ end }}"');
  });

  it("defaults image.digest to empty, which leaves the image pulled by tag", () => {
    expect(chartFile("helm/values.yaml")).toMatch(/^ {2}digest: ""$/m);
  });

  describe("schema pattern", () => {
    const schema = JSON.parse(chartFile("helm/values.schema.json")) as {
      properties: { image: { properties: { digest: { pattern: string } } } };
    };
    const accepts = (value: string): boolean => new RegExp(schema.properties.image.properties.digest.pattern).test(value);

    it.each(["", `sha256:${"0".repeat(64)}`, `sha256:${"abcdef0123456789".repeat(4)}`])("accepts %j", (value) => {
      expect(accepts(value)).toBe(true);
    });

    it.each(["latest", "sha256:abc", `sha256:${"A".repeat(64)}`, `sha256:${"a".repeat(65)}`, `sha512:${"a".repeat(64)}`])(
      "rejects %j",
      (value) => {
        expect(accepts(value)).toBe(false);
      },
    );
  });
});

describe("runtime settings in the chart", () => {
  const schema = JSON.parse(chartFile("helm/values.schema.json")) as {
    properties: {
      env: { properties: Record<"RUNTIME_CONFIG_POLL_MS" | "DATABASE_POOL_MAX", { pattern: string }> };
      runtime: { properties: Record<"ORDER_AMOUNT_MAX" | "MAX_OFFERS_PER_SIDE", { pattern: string }> };
    };
  };
  const accepts = (pattern: string, value: string): boolean => new RegExp(pattern).test(value);

  // The bounds of src/config.ts, as the schema must say them: the edges and the values just outside them.
  it.each([
    ["RUNTIME_CONFIG_POLL_MS", schema.properties.env.properties.RUNTIME_CONFIG_POLL_MS.pattern, ["1000", "9999", "10000", "999999", "1000000", "3599999", "3600000"], ["999", "3600001", "0", "01000", "1e3"]],
    ["DATABASE_POOL_MAX", schema.properties.env.properties.DATABASE_POOL_MAX.pattern, ["1", "5", "9", "10", "49", "50"], ["0", "51", "100", "05", "-1"]],
    ["ORDER_AMOUNT_MAX", schema.properties.runtime.properties.ORDER_AMOUNT_MAX.pattern, ["1", "99999", "100000", "1000000"], ["0", "1000001", "010", "-1"]],
    ["MAX_OFFERS_PER_SIDE", schema.properties.runtime.properties.MAX_OFFERS_PER_SIDE.pattern, ["1", "9", "10", "49", "50"], ["0", "51", "100", "05"]],
  ])("bounds %s like the service does", (_name, pattern, inside, outside) => {
    for (const value of inside) expect(accepts(pattern, value), value).toBe(true);
    for (const value of outside) expect(accepts(pattern, value), value).toBe(false);
  });

  it("reads the secret settings from the optional Secret named in existingSecret and keeps DATABASE_URL out of the ConfigMap values", () => {
    const schemaText = chartFile("helm/values.schema.json");
    expect(chartFile("helm/templates/deployment.yaml")).toContain("secretRef: { name: {{ .Values.existingSecret }}, optional: true }");
    expect(chartFile("helm/values.yaml")).toMatch(/^existingSecret: trading-env$/m);
    expect(JSON.parse(schemaText)).toMatchObject({ required: expect.arrayContaining(["existingSecret"]) as unknown });
    expect(schemaText).toMatch(/"enum": \[[^\]]*"DATABASE_URL"/);
  });

  it("mounts the runtime ConfigMap as a directory and keeps it out of the checksum of the environment ConfigMap", () => {
    const deployment = chartFile("helm/templates/deployment.yaml");
    expect(deployment).toContain('mountPath: {{ include "trading.runtimeDir" . }}');
    expect(deployment).not.toMatch(/subPath:/);
    expect(deployment).toContain('"/configmap.yaml") . | sha256sum');
    expect(deployment).not.toContain("runtime-configmap.yaml");
  });
});

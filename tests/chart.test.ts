import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// helm lint and kubeconform accept a chart without the digest, so only these tests notice it being dropped.
function chartFile(relativePath: string): string {
  return readFileSync(new URL(`../${relativePath}`, import.meta.url), "utf8");
}

describe("image digest in the chart", () => {
  it("appends the digest to the image reference when image.digest is set", () => {
    const deployment = chartFile("helm/templates/deployment.yaml");
    expect(deployment).toContain('{{ with $image.digest }}@{{ . }}{{ end }}');
    expect(deployment).toContain('image: "{{ $image.repository }}:{{ $image.tag }}');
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

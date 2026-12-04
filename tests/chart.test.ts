import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// helm lint and kubeconform pass without the digest, so nothing else would notice it being dropped from the chart.
const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

describe("the image reference in the chart", () => {
  it("pulls by digest when the pipeline passes image.digest, and by tag otherwise", () => {
    expect(read("helm/templates/deployment.yaml")).toContain(
      'image: "{{ .Values.image.repository }}:{{ .Values.image.tag }}{{ with .Values.image.digest }}@{{ . }}{{ end }}"',
    );
    expect(read("helm/values.yaml")).toMatch(/^ {2}digest: ""$/m);
  });

  it("accepts only an empty digest or sha256 with 64 hex digits", () => {
    const schema = JSON.parse(read("helm/values.schema.json")) as {
      properties: { image: { properties: { digest: { pattern: string } } } };
    };
    const pattern = new RegExp(schema.properties.image.properties.digest.pattern);
    expect(pattern.test("")).toBe(true);
    expect(pattern.test(`sha256:${"a".repeat(64)}`)).toBe(true);
    expect(pattern.test("sha256:abc")).toBe(false);
    expect(pattern.test(`sha256:${"A".repeat(64)}`)).toBe(false);
    expect(pattern.test("latest")).toBe(false);
  });
});

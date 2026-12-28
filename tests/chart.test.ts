import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MIGRATION_LOCK_WAIT_MS } from "../src/adapters/postgres/migrate.js";
import { MIGRATION_ATTEMPTS, MIGRATION_PAUSE_MS } from "../src/migration-retry.js";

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
      env: { properties: Record<"RUNTIME_CONFIG_POLL_MS" | "DATABASE_POOL_MAX" | "OUTBOX_POLL_MS" | "STREAM_MAX_AGE_DAYS" | "NATS_URL", { pattern: string }> };
      runtime: { properties: Record<"ORDER_AMOUNT_MAX" | "MAX_OFFERS_PER_SIDE" | "USER_TRADES_PER_DAY_MAX" | "TENANT_TRADES_PER_DAY_MAX", { pattern: string }> };
    };
  };
  const accepts = (pattern: string, value: string): boolean => new RegExp(pattern).test(value);

  // The bounds of src/config.ts, as the schema must say them: the edges and the values just outside them.
  it.each([
    ["RUNTIME_CONFIG_POLL_MS", schema.properties.env.properties.RUNTIME_CONFIG_POLL_MS.pattern, ["1000", "9999", "10000", "999999", "1000000", "3599999", "3600000"], ["999", "3600001", "0", "01000", "1e3"]],
    ["DATABASE_POOL_MAX", schema.properties.env.properties.DATABASE_POOL_MAX.pattern, ["1", "5", "9", "10", "49", "50"], ["0", "51", "100", "05", "-1"]],
    ["OUTBOX_POLL_MS", schema.properties.env.properties.OUTBOX_POLL_MS.pattern, ["50", "99", "100", "9999", "10000", "59999", "60000"], ["49", "60001", "0", "050", "1e3"]],
    ["STREAM_MAX_AGE_DAYS", schema.properties.env.properties.STREAM_MAX_AGE_DAYS.pattern, ["1", "9", "30", "99", "100", "299", "300", "359", "360", "365"], ["0", "366", "400", "01", "-1"]],
    ["NATS_URL", schema.properties.env.properties.NATS_URL.pattern, ["nats://nats:4222", "tls://nats.example.org:4222"], ["http://nats:4222", "nats://", "nats://a b", "nats"]],
    ["ORDER_AMOUNT_MAX", schema.properties.runtime.properties.ORDER_AMOUNT_MAX.pattern, ["1", "99999", "100000", "1000000"], ["0", "1000001", "010", "-1"]],
    ["MAX_OFFERS_PER_SIDE", schema.properties.runtime.properties.MAX_OFFERS_PER_SIDE.pattern, ["1", "9", "10", "49", "50"], ["0", "51", "100", "05"]],
    ["USER_TRADES_PER_DAY_MAX", schema.properties.runtime.properties.USER_TRADES_PER_DAY_MAX.pattern, ["1", "300", "999999", "1000000"], ["0", "1000001", "0300", "-1"]],
    ["TENANT_TRADES_PER_DAY_MAX", schema.properties.runtime.properties.TENANT_TRADES_PER_DAY_MAX.pattern, ["1", "1000", "999999", "1000000"], ["0", "1000001", "01000", "-1"]],
  ])("bounds %s like the service does", (_name, pattern, inside, outside) => {
    for (const value of inside) expect(accepts(pattern, value), value).toBe(true);
    for (const value of outside) expect(accepts(pattern, value), value).toBe(false);
  });

  it("mounts the runtime ConfigMap as a directory and keeps it out of the checksum of the environment ConfigMap", () => {
    const deployment = chartFile("helm/templates/deployment.yaml");
    expect(deployment).toContain('mountPath: {{ include "trading.runtimeDir" . }}');
    expect(deployment).not.toMatch(/subPath:/);
    expect(deployment).toContain('"/configmap.yaml") . | sha256sum');
    expect(deployment).not.toContain("runtime-configmap.yaml");
  });
});

// Without any one of these the chart still renders, and the secrets are back in the environment or cannot be read.
describe("the Secret as files", () => {
  const deployment = chartFile("helm/templates/deployment.yaml").replace(/\r\n/g, "\n");
  const schema = JSON.parse(chartFile("helm/values.schema.json")) as { required: string[]; properties: { env: { propertyNames: { not: { enum: string[] } } } } };

  it("is no part of the environment: only the ConfigMap is, and it takes neither DATABASE_URL nor SECRETS_DIR", () => {
    expect(deployment).toMatch(/^ {10}envFrom:\n {12}- configMapRef: .*\n {10}env:\n {12}- \{ name: SECRETS_DIR, value: \/run\/secrets\/app \}\n {10}\S/m);
    expect(deployment).not.toMatch(/secretRef|secretKeyRef/);
    expect(schema.properties.env.propertyNames.not.enum).toEqual(expect.arrayContaining(["DATABASE_URL", "SECRETS_DIR"]));
  });

  it("is a volume of the Secret that existingSecret names, which may be missing, mounted read-only where SECRETS_DIR says", () => {
    expect(deployment).toMatch(/^ {8}- name: app-secrets\n {10}secret: \{ secretName: \{\{ \.Values\.existingSecret \}\}, optional: true, defaultMode: 0400 \}$/m);
    expect(deployment).toMatch(/^ {12}- \{ name: app-secrets, mountPath: \/run\/secrets\/app, readOnly: true \}$/m);
    expect(chartFile("helm/values.yaml")).toMatch(/^existingSecret: trading-env\r?$/m);
    expect(schema.required).toContain("existingSecret");
  });

  it("belongs to the group the service runs as: the files are root's and closed to everybody else", () => {
    expect(chartFile("helm/templates/_helpers.tpl")).toContain("runAsGroup: {{ . }}");
    expect(deployment).toMatch(/include "trading\.podSecurityContext" 1000 \| nindent 8 \}\}\n(?: {8}#.*\n)* {8}fsGroup: 1000$/m);
  });
});

describe("the startup probe", () => {
  const CONNECT_TIMEOUT_MS = 3000;

  it("outlasts the attempts to migrate a database that is slow to come up, or the Pod is restarted in the middle of them", () => {
    const values = chartFile("helm/values.yaml");
    const startup = /^ {2}startup:\r?\n(?: {4}.*\r?\n)+/m.exec(values)?.[0] ?? "";
    const threshold = Number(/failureThreshold: (\d+)/.exec(startup)?.[1]);
    const period = Number(/periodSeconds: (\d+)/.exec(startup)?.[1]);
    const worstCaseMs = MIGRATION_ATTEMPTS * (CONNECT_TIMEOUT_MS + MIGRATION_LOCK_WAIT_MS + 1000 + MIGRATION_PAUSE_MS);
    expect(threshold * period * 1000).toBeGreaterThan(worstCaseMs);
    const deadline = Number(/^ {2}progressDeadlineSeconds: (\d+)\r?$/m.exec(chartFile("helm/templates/deployment.yaml"))?.[1]);
    expect(deadline).toBeGreaterThan(threshold * period);
  });
});

describe("two replicas", () => {
  it("run in prod, one by default, and never more: the database role has connections for two Pods", () => {
    const schema = JSON.parse(chartFile("helm/values.schema.json")) as { properties: { replicaCount: { minimum: number; maximum: number } } };
    const poolMax = Number(/^ {2}DATABASE_POOL_MAX: "(\d+)"\r?$/m.exec(chartFile("helm/values-prod.yaml"))?.[1]);
    expect(chartFile("helm/values-prod.yaml")).toMatch(/^replicaCount: 2\r?$/m);
    expect(chartFile("helm/values.yaml")).toMatch(/^replicaCount: 1\r?$/m);
    expect(schema.properties.replicaCount).toMatchObject({ minimum: 1, maximum: 2 });
    // The commands open a pool of 2 beside the Pods.
    for (const command of ["seed-credits", "replay", "parked"]) expect(chartFile(`src/${command}.ts`)).toContain("createPool(url, 2, logger)");
    expect(schema.properties.replicaCount.maximum * poolMax + 2).toBe(10);
  });

  it("are replaced one at a time, without a third Pod", () => {
    expect(chartFile("helm/templates/deployment.yaml").replace(/\r\n/g, "\n")).toMatch(
      /^ {2}strategy:\n {4}type: RollingUpdate\n {4}rollingUpdate:\n(?: {6}#.*\n)* {6}maxSurge: 0\n {6}maxUnavailable: 1$/m,
    );
  });

  it("go to different machines when there are two, and still start on one", () => {
    expect(chartFile("helm/templates/deployment.yaml").replace(/\r\n/g, "\n")).toMatch(
      /^ {6}topologySpreadConstraints:\n {8}- maxSkew: 1\n {10}topologyKey: kubernetes\.io\/hostname\n {10}whenUnsatisfiable: ScheduleAnyway\n {10}labelSelector:\n {12}matchLabels:\n {14}\{\{- include "trading\.selectorLabels" \. \| nindent 14 \}\}\n/m,
    );
  });

  it("keep one Pod through a drain; a single replica has no budget, which would block every drain", () => {
    const pdb = chartFile("helm/templates/pdb.yaml").replace(/\r\n/g, "\n");
    const [beforeGuard, guarded] = pdb.split("{{- if gt (int .Values.replicaCount) 1 }}\n");
    expect(beforeGuard).not.toContain("kind:");
    expect(guarded).toContain("kind: PodDisruptionBudget\n");
    expect(guarded).toMatch(/^ {2}minAvailable: 1$/m);
    expect(guarded).toContain('matchLabels:\n      {{- include "trading.selectorLabels" . | nindent 6 }}\n{{- end }}');
    // The Pod of `helm test` has these labels too.
    expect(guarded).toContain("matchExpressions:\n      - { key: app.kubernetes.io/component, operator: NotIn, values: [smoke-test] }\n");
    expect(chartFile("helm/templates/tests/smoke-test.yaml")).toContain("app.kubernetes.io/component: smoke-test");
  });
});

describe("the headless Service of the gRPC port", () => {
  it("has no cluster address, so DNS lists the Pods, and only the gRPC port", () => {
    const service = chartFile("helm/templates/service-grpc.yaml").replace(/\r\n/g, "\n");
    expect(service).toContain("name: {{ include \"trading.fullname\" . }}-grpc\n");
    expect(service).toContain("\n  clusterIP: None\n");
    expect(service.match(/- name: \S+/g)).toEqual(["- name: grpc"]);
    expect(service).toContain("port: {{ .Values.service.grpcPort }}");
    expect(service).toContain('include "trading.selectorLabels" .');
  });
});

describe("the NetworkPolicy", () => {
  const policy = chartFile("helm/templates/networkpolicy.yaml").replace(/\r\n/g, "\n");
  const schema = JSON.parse(chartFile("helm/values.schema.json")) as {
    required: string[];
    definitions: { apps: { items: { pattern: string } } };
    properties: { networkPolicy: { required: string[]; additionalProperties: boolean; properties: Record<"internal" | "grpc", { properties: { allowedApps: { $ref: string } } }> & { egress: { required: string[] } } } };
  };

  it("is rendered only when networkPolicy.enabled is set, and that is off by default", () => {
    expect(policy.startsWith("{{- if .Values.networkPolicy.enabled }}")).toBe(true);
    expect(policy.trimEnd().endsWith("{{- end }}")).toBe(true);
    expect(chartFile("helm/values.yaml")).toMatch(/^networkPolicy:\r?\n {2}enabled: false$/m);
  });

  it("admits the gateway and the smoke test to the public port, and the listed apps, not the gateway, to the internal one", () => {
    const [publicRule = "", internalRule = ""] = policy.split("  ingress:\n")[1]?.split("  egress:\n")[0]?.split("    # Funding") ?? [];
    expect(publicRule).toContain("{ port: http, protocol: TCP }");
    expect(publicRule).toContain("gatewayNamespaceLabels");
    expect(publicRule).toContain("app.kubernetes.io/component: smoke-test");
    expect(internalRule).toContain("{ port: internal, protocol: TCP }");
    expect(internalRule).toContain(".Values.networkPolicy.internal.allowedApps");
    expect(internalRule).not.toContain("gateway");
  });

  it("admits its own list of apps, payments by default, to the gRPC port", () => {
    const grpcRule = policy.split("    # The gRPC debit")[1]?.split("  egress:\n")[0];
    expect(grpcRule).toContain("{ port: grpc, protocol: TCP }");
    expect(grpcRule).toContain(".Values.networkPolicy.grpc.allowedApps");
    expect(grpcRule).not.toContain("internal");
    expect(chartFile("helm/values.yaml")).toMatch(/^ {2}grpc:\r?\n {4}allowedApps:\r?\n {6}- payments\r?\n(?! {6}-)/m);
  });

  it("opens egress to PostgreSQL, NATS, the identity provider and DNS, beside the traces, and leaves the smoke test Pod out", () => {
    expect(policy).toContain('range $target := list "postgres" "nats" "keycloak"');
    expect(policy).toContain("{ port: 53, protocol: UDP }");
    expect(policy).toContain("{ key: app.kubernetes.io/component, operator: NotIn, values: [smoke-test] }");
    expect(policy).toContain("policyTypes: [Ingress, Egress]");
  });

  it("opens egress to the store of the traces with tracing.endpoint alone, and to nothing more without it", () => {
    const egress = policy.split("  egress:\n")[1] ?? "";
    const [, guarded = ""] = /^ {4}\{\{- if \.Values\.tracing\.endpoint \}\}\n([\s\S]*?)^ {4}\{\{- end \}\}$/m.exec(egress) ?? [];
    expect(guarded.replace(/^ *#.*\n/gm, "")).toBe(
      [
        '    {{- include "trading.checkTracingPort" . }}',
        "    - ports:",
        "        - { port: {{ .Values.networkPolicy.egress.tempo.port }}, protocol: TCP }",
        "      to:",
        "        - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: {{ quote .Values.networkPolicy.egress.tempo.namespace }} } }",
        "",
      ].join("\n"),
    );
    const without = egress.replace(guarded, "");
    expect(without).not.toContain("tempo");
    // One rule for the three targets in the loop, one for DNS.
    expect(without.match(/- ports:/g)).toHaveLength(2);
    expect(chartFile("helm/values.yaml")).toMatch(/^ {4}tempo:\r?\n {6}namespace: monitoring\r?\n {6}port: 4318$/m);
    expect(schema.properties.networkPolicy.properties.egress.required).toContain("tempo");
  });

  // The rendered chart, where helm is installed.
  describe.skipIf(spawnSync("helm", ["version"]).status !== 0)("rendered with the prod values", () => {
    const render = (endpoint: string, port: number) => {
      const chart = fileURLToPath(new URL("../helm", import.meta.url));
      const settings = `tracing.endpoint=${endpoint},networkPolicy.egress.tempo.port=${port}`;
      return spawnSync("helm", ["template", "trading", chart, "-f", `${chart}/values-prod.yaml`, "--set", settings], { encoding: "utf8" });
    };
    /** The rules that let the Pods out to the namespace monitoring, each with its port. */
    const portsOf = (rendered: string): number[] => {
      const out = rendered.split(/^---$/m).find((text) => /^kind: NetworkPolicy$/m.test(text))?.split("  egress:\n")[1] ?? "";
      const rules = out.split("- ports:").slice(1);
      expect(rules.length).toBeGreaterThan(0);
      return rules.filter((rule) => rule.includes('kubernetes.io/metadata.name: "monitoring"')).map((rule) => Number(/port: (\d+), protocol: TCP/.exec(rule)?.[1]));
    };

    it("has neither the address nor the rule without an endpoint", () => {
      const { status, stdout, stderr } = render("", 4318);
      expect(status, stderr).toBe(0);
      expect(stdout).not.toContain("OTEL_EXPORTER_OTLP_ENDPOINT");
      expect(portsOf(stdout)).toEqual([]);
    });

    it.each([
      ["http://tempo.monitoring:4318", 4318],
      ["https://tempo.example:14318/otlp", 14318],
      ["http://tempo.example", 80],
      ["https://tempo.example/otlp", 443],
    ])("sends to %s through a rule for port %s, and refuses a rule for another port", (endpoint, port) => {
      const { status, stdout, stderr } = render(endpoint, port);
      expect(status, stderr).toBe(0);
      expect(stdout).toContain(`OTEL_EXPORTER_OTLP_ENDPOINT: "${endpoint}"`);
      expect(portsOf(stdout)).toEqual([port]);

      const refused = render(endpoint, port + 1);
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain(`networkPolicy.egress.tempo.port must be the port of tracing.endpoint, ${port}`);
    });
  });

  it("is part of the values schema, which asks for every part of it and refuses unknown ones", () => {
    expect(schema.required).toContain("networkPolicy");
    expect(schema.properties.networkPolicy.required).toEqual(["enabled", "gatewayNamespaceLabels", "gatewayPodLabels", "internal", "grpc", "metrics", "egress"]);
    expect(schema.properties.networkPolicy.additionalProperties).toBe(false);
  });

  it("takes label values as the Kubernetes name of an app, not free text", () => {
    const { internal, grpc } = schema.properties.networkPolicy.properties;
    for (const rule of [internal, grpc]) expect(rule.properties.allowedApps.$ref).toBe("#/definitions/apps");
    const pattern = new RegExp(schema.definitions.apps.items.pattern);
    for (const value of ["markets", "market-maker", "a", "app.v1_x"]) expect(pattern.test(value), value).toBe(true);
    for (const value of ["", "-markets", "markets-", "a b", "a/b"]) expect(pattern.test(value), value).toBe(false);
  });
});

describe("the endpoint of the traces", () => {
  const schema = JSON.parse(chartFile("helm/values.schema.json")) as Record<string, any>;

  it("is empty by default, and becomes OTEL_EXPORTER_OTLP_ENDPOINT only when it is not", () => {
    expect(chartFile("helm/values.yaml")).toMatch(/^tracing:\r?\n {2}endpoint: ""$/m);
    expect(chartFile("helm/templates/configmap.yaml")).toMatch(/^ {2}\{\{- with \.Values\.tracing\.endpoint \}\}\r?\n {2}OTEL_EXPORTER_OTLP_ENDPOINT: \{\{ \. \| quote \}\}\r?\n {2}\{\{- end \}\}$/m);
  });

  it("is an http or https URL without credentials, which the ConfigMap would show, and never set through env", () => {
    const endpoint = new RegExp(schema.properties.tracing.properties.endpoint.pattern);
    for (const url of ["", "http://tempo.monitoring:4318", "https://traces.example/otlp"]) expect(endpoint.test(url), url).toBe(true);
    for (const url of ["tempo:4318", "grpc://tempo:4317", "https://user:password@traces.example", "http://tempo:4318 ", "http://tempo:4318?a=b", "http://tempo:4318#a"]) expect(endpoint.test(url), url).toBe(false);
    expect(schema.properties.env.propertyNames.not.enum).toEqual(expect.arrayContaining(["OTEL_EXPORTER_OTLP_ENDPOINT", "SERVICE_VERSION"]));
  });
});

// Without any one of these the chart still renders, and Prometheus silently scrapes nothing.
describe("the metrics port", () => {
  const deployment = chartFile("helm/templates/deployment.yaml");
  const schema = JSON.parse(chartFile("helm/values.schema.json")) as Record<string, any>;

  it("is 9464, one value for the container, the annotations and the service", () => {
    expect(chartFile("helm/values.yaml")).toMatch(/^metrics:\r?\n {2}port: 9464$/m);
    expect(deployment).toMatch(/name: metrics\s+containerPort: \{\{ \.Values\.metrics\.port \}\}/);
    expect(deployment).toContain('"prometheus.io/scrape" "true" "prometheus.io/port" (toString .Values.metrics.port) "prometheus.io/path" "/metrics"');
    expect(chartFile("helm/templates/configmap.yaml")).toContain("METRICS_PORT: {{ .Values.metrics.port | quote }}");
  });

  it("cannot be set twice or to a port of the service", () => {
    expect(chartFile("helm/templates/_helpers.tpl")).toContain('append (values (include "trading.ports" . | fromYaml)) (.Values.metrics.port | float64)');
    expect(schema.properties.env.propertyNames.not.enum).toContain("METRICS_PORT");
    expect(new RegExp(schema.properties.podAnnotations.propertyNames.not.pattern).test("prometheus.io/port")).toBe(true);
  });

  it("is open in the network policy to the namespace monitoring only, and stays out of the Service", () => {
    expect(chartFile("helm/values.yaml")).toMatch(/^ {2}metrics:\r?\n {4}namespace: monitoring$/m);
    expect(chartFile("helm/templates/networkpolicy.yaml")).toMatch(
      /- \{ port: metrics, protocol: TCP \}\s+from:\s+- namespaceSelector: \{ matchLabels: \{ kubernetes\.io\/metadata\.name: \{\{ quote \.Values\.networkPolicy\.metrics\.namespace \}\} \} \}/,
    );
    expect(chartFile("helm/templates/service.yaml") + chartFile("helm/templates/service-grpc.yaml")).not.toContain("metrics");
  });
});

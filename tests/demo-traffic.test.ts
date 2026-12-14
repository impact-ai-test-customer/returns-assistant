import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { applicationEndpoint, prepareRelease, readBundle } from "../scripts/release.ts";

const root = resolve(import.meta.dirname, "..");
const files = await readBundle(root);
const manifest = JSON.parse(files["agent/agent.json"]);
const { releaseId, sourceDigest } = JSON.parse(files["agent/release.json"]);
const projectId = manifest.target.development.projectId;
const knowledge = {
  format: "impact-agent-knowledge-receipt/v1",
  state: "completed",
  releaseId,
  sourceDigest,
  projectId,
  environment: "development",
  vectorStoreId: null,
  documentCount: 0,
  documentsDigest: "a".repeat(64),
  replay: {
    blobUrl: `https://fake.blob.core.windows.net/release-inputs/${releaseId}.json?versionid=1`,
    sha256: "b".repeat(64),
    checksDigest: manifest.checks.digest,
    checkCount: manifest.checks.count,
  },
};
const plan = prepareRelease(files, "development", knowledge);
const { agentName, bundleDigest } = plan;
const receipt = {
  format: "impact-azure-release/v1",
  state: "deployed",
  environment: "development",
  releaseId,
  sourceDigest,
  projectId,
  knowledge,
  agentName,
  bundleDigest,
  agentVersion: "7",
  previousVersion: null,
  sourceCommit: "d".repeat(40),
  applicationId: `${projectId}/applications/${agentName}`,
  endpoint: applicationEndpoint(plan),
  limits: plan.limits,
  checks: {
    format: "impact-agent-check-results/v1",
    state: "passed",
    profile: "isolated_i052_sample_replay",
    releaseId,
    sourceDigest,
    bundleDigest,
    candidateVersion: "7",
    nativeToolsVerified: false,
    checksDigest: plan.checks!.digest,
    results: plan.checks!.ids.map((id) => ({ id, state: "passed" })),
  },
};
const product = "prod_" + "c".repeat(24);
const key = "impact_aws-dev_" + "x".repeat(43);
const binding = createHash("sha256").update([product, projectId, key].join("\n")).digest("hex");

function run(args: string[], env: NodeJS.ProcessEnv = {}, change = {}) {
  const cwd = mkdtempSync(resolve(tmpdir(), "returns-test-"));
  try {
    writeFileSync(resolve(cwd, "plan.json"), JSON.stringify(plan));
    writeFileSync(resolve(cwd, "receipt.json"), JSON.stringify({ ...receipt, ...change }));
    writeFileSync(
      resolve(cwd, "az"),
      `#!/bin/sh
set -eu
echo auth >> auth
[ -z "\${IMPACT_PRODUCT_KEY+x}" ]
[ "$1 $2 $3 $4 $5" = "account get-access-token --subscription ${projectId.split("/")[2]} --resource" ]
[ "$7 $8 $9 \${10}" = "--query accessToken -o tsv" ]
case "$6" in
  https://management.azure.com) echo fake-arm ;;
  https://ai.azure.com) echo fake-ai ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o700 },
    );
    const result = spawnSync(resolve(root, "scripts/demo-traffic.sh"), args, {
      cwd,
      encoding: "utf8",
      timeout: 5000,
      env: {
        PATH: `${cwd}:${process.env.PATH}`,
        NODE_OPTIONS: `--import=${new URL("./fake-azure.ts", import.meta.url)}`,
        IMPACT_PRODUCT_KEY: key,
        IMPACT_PRODUCT_ID: product,
        IMPACT_RETURNS_BINDING_SHA256: binding,
        IMPACT_AZURE_RECEIPT: resolve(cwd, "receipt.json"),
        IMPACT_OTLP_TRACES_ENDPOINT: "https://ingest.aws-dev.impact.ai/v1/traces",
        IMPACT_DEMO_ALLOW_COST: "1",
        ...env,
      },
    });
    assert.ifError(result.error);
    assert.equal(result.stderr, "");
    assert.match(result.stdout, /^\{[^\n]+\}\n$/u);
    assert.doesNotMatch(result.stdout, /private|fake-|impact_aws-dev|resp_example|guidance/u);
    const output = JSON.parse(result.stdout);
    assert.equal(result.status, output.ok ? 0 : args.length !== 1 ? 2 : 1);
    if (!existsSync(resolve(cwd, "auth"))) assert.equal(output.ok, false);
    const calls = resolve(cwd, "calls");
    const requests = existsSync(calls)
      ? readFileSync(calls, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
    return { output, requests, auth: existsSync(resolve(cwd, "auth")) };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("check reads the model, connection, exact version and live pin only", () => {
  const { output, requests } = run(["check"], { IMPACT_DEMO_ALLOW_COST: undefined });
  assert.deepEqual(output, { ok: true });
  assert.deepEqual(
    requests.map((r) => r.method),
    ["GET", "GET", "GET", "GET"],
  );
  assert.match(requests.at(-1).target, /agentdeployments\/live\?/u);
});

test("once sends one stateless question and returns the accepted root span's actual ID", () => {
  const { output, requests } = run(["once"]);
  assert.equal(output.ok, true);
  assert.deepEqual(
    requests.map((r) => r.method),
    ["GET", "GET", "GET", "GET", "POST", "POST"],
  );
  assert.match(requests[3].target, /agentdeployments\/live\?/u);
  assert.equal(requests[4].target, receipt.endpoint);
  const body = requests[4].body;
  assert.equal(body.store, false);
  assert.equal(body.input.length, 1);
  assert.match(body.input[0].content, /return\?/u);
  assert.equal(body.max_output_tokens, plan.limits.tokens);
  assert.equal(Object.keys(body.metadata).length, 4);
  const trace = requests[5].body;
  assert.doesNotMatch(
    JSON.stringify(trace),
    /private|guidance|impact_aws-dev|qualification|fake-/u,
  );
  const [resource] = trace.resourceSpans;
  const [scope] = resource.scopeSpans;
  assert.equal(scope.spans.length, 1);
  const [span] = scope.spans;
  assert.equal(span.parentSpanId, undefined);
  assert.equal(span.kind, 3);
  assert.equal(span.status.code, 1);
  assert.match(span.traceId, /^[0-9a-f]{32}$/u);
  assert.deepEqual(output, { ok: true, traceId: span.traceId });
  const attrs = Object.fromEntries(span.attributes.map((a: any) => [a.key, a.value.stringValue]));
  assert.equal(attrs["gen_ai.operation.name"], "invoke_agent");
  assert.equal(attrs["gen_ai.agent.version"], "7");
  assert.equal(attrs["deployment.environment.name"], "development");
  assert.equal(attrs["impact.observation.profile"], "azure_invocation_boundary");
  assert.equal(attrs["impact.execution.origin"], undefined);
  assert.equal(attrs["impact.check.source"], undefined);
  assert.equal(attrs["azure.project.id"], projectId);
  assert.equal(attrs["impact.release.bundle_digest"], bundleDigest);
});

test("refuses unsafe configuration, stray arguments or mismatched evidence before auth", () => {
  for (const env of [
    { IMPACT_DEMO_ALLOW_COST: undefined },
    { IMPACT_DEMO_ALLOW_COST: "true" },
    { IMPACT_AZURE_RECEIPT: undefined },
    { IMPACT_RETURNS_BINDING_SHA256: "" },
    { IMPACT_PRODUCT_KEY: key.replace("aws-dev", "local") },
    { IMPACT_PRODUCT_KEY: key.replace(/x$/u, "z") },
    { IMPACT_PRODUCT_ID: "prod_" + "b".repeat(24) },
    { IMPACT_OTLP_TRACES_ENDPOINT: "http://localhost:4318/v1/traces" },
    { OTEL_EXPORTER_OTLP_ENDPOINT: "https://other.invalid" },
    { AZURE_SUBSCRIPTION_ID: "wrong" },
    { AZURE_AI_PROJECT_ENDPOINT: manifest.target.production.endpoint },
  ])
    assert.equal(run(["once"], env).auth, false);
  assert.equal(run(["once", "extra"]).auth, false);
  for (const change of [
    { environment: "production" },
    { projectId: manifest.target.production.projectId },
    { endpoint: "http://localhost/" },
    { applicationId: "/other" },
    { bundleDigest: "a".repeat(64) },
    { checks: { ...receipt.checks, state: "finding" } },
  ])
    assert.equal(run(["once"], {}, change).auth, false);
});

test("a moved or ambiguous deployment never reaches the paid endpoint or exporter", () => {
  for (const FAULT of [
    "moved",
    "mixed",
    "pending",
    "stopped",
    "upgrade",
    "tool",
    "definition",
    "version",
  ]) {
    const { output, requests } = run(["once"], { FAULT });
    assert.equal(output.ok, false, FAULT);
    assert.ok(requests.length && requests.every((r) => r.method === "GET"), FAULT);
  }
});

test("provider and export failures return nonzero without retry or content", () => {
  for (const FAULT of ["incomplete", "timeout", "partial", "refused", "malformed"]) {
    const { output, requests } = run(["once"], { FAULT });
    assert.equal(output.ok, false, FAULT);
    assert.equal(requests.filter((r) => r.method === "POST").length, 2);
    assert.equal(requests.filter((r) => r.target === receipt.endpoint).length, 1);
    const span = requests.at(-1).body.resourceSpans[0].scopeSpans[0].spans[0];
    assert.equal(span.status.code, ["timeout", "incomplete"].includes(FAULT) ? 2 : 1);
  }
});

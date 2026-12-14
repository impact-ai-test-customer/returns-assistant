import assert from "node:assert/strict";
import test from "node:test";
import { invokeQualification, type Receipt, type ReleasePlan } from "../scripts/release.ts";

const binding = {
  projectId: "/projects/local",
  endpoint: "https://project.invalid",
  model: { deployment: "local", name: "local", version: "1" },
  toolConnections: {},
  vectorStores: [],
};
const plan: ReleasePlan = {
  selected: binding,
  development: binding,
  production: { ...binding, projectId: "/projects/unused" },
  environment: "development",
  agentName: "test-agent",
  sourceId: "local",
  sourceDigest: "a".repeat(64),
  bundleDigest: "b".repeat(64),
  releaseId: "local",
  limits: { tokens: 6000, secondsPerTurn: 45 },
  definition: { kind: "prompt", model: "local", instructions: "Local only", tools: [] },
  connections: [],
  guardRuleCount: 0,
  replayOperations: [],
  knowledge: undefined,
  checks: undefined,
};
const receipt: Receipt = {
  format: "impact-azure-release/v1",
  state: "deployed",
  environment: plan.environment,
  projectId: binding.projectId,
  agentName: plan.agentName,
  agentVersion: "7",
  previousVersion: null,
  sourceCommit: "0".repeat(40),
  sourceDigest: plan.sourceDigest,
  bundleDigest: plan.bundleDigest,
  releaseId: plan.releaseId,
  limits: plan.limits,
  endpoint: "https://ignored.invalid",
  applicationId: "/ignored",
};

test("qualification checks the live pin then sends one stateless request with four metadata fields", async () => {
  const requests: { url: string; init?: RequestInit }[] = [];
  const result = await invokeQualification(
    plan,
    receipt,
    "Synthetic return question",
    () => "local",
    async (url, init) => {
      requests.push({ url: String(url), init });
      if (init?.method === "GET")
        return Response.json({
          properties: {
            state: "Running",
            provisioningState: "Succeeded",
            agents: [{ agentName: plan.agentName, agentVersion: receipt.agentVersion }],
          },
        });
      return Response.json({
        id: "resp_local",
        status: "completed",
        output: [
          { type: "message", content: [{ type: "output_text", text: "Synthetic reply" }] },
          { type: "function_call", arguments: "Synthetic tool payload" },
        ],
      });
    },
  );
  assert.deepEqual(
    requests.map(({ init }) => init?.method),
    ["GET", "POST"],
  );
  assert.match(requests[0].url, /\/agentdeployments\/live\?/u);
  assert.equal(new URL(requests[1].url).origin, binding.endpoint);
  assert.deepEqual(JSON.parse(String(requests[1].init?.body)), {
    input: [{ role: "user", content: "Synthetic return question" }],
    max_output_tokens: plan.limits.tokens,
    store: false,
    metadata: {
      impact_source: plan.sourceDigest,
      impact_release: plan.releaseId,
      impact_agent_version: receipt.agentVersion,
      impact_environment: plan.environment,
    },
  });
  assert.equal(result.responseId, "resp_local");
  assert.equal(result.rules, "not_evaluated");
  assert.doesNotMatch(
    JSON.stringify(result),
    /Synthetic/u,
    "qualification must omit conversation content",
  );
});

test("ordinary invocation and qualification never export content, even for the same question", async () => {
  const { createAzureInvoker } = await import("../scripts/invoke.ts");
  const { returnsQuestion } = await import("../scripts/returns-story.ts");
  const exports: string[] = [];
  const observation = { endpoint: "https://example.invalid/v1/traces", productKey: "fake" };
  const fetcher: typeof fetch = async (url, init) => {
    if (String(url) === observation.endpoint) {
      exports.push(String(init?.body));
      return Response.json({});
    }
    if (init?.method === "GET")
      return Response.json({
        properties: {
          state: "Running",
          provisioningState: "Succeeded",
          agents: [{ agentName: plan.agentName, agentVersion: receipt.agentVersion }],
        },
      });
    return Response.json({
      id: "resp_local",
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Have your order number ready." }],
        },
      ],
    });
  };
  const getToken = () => "fake";
  const deps = { plan, receipt, getToken, fetcher, observation };
  await invokeQualification(plan, receipt, returnsQuestion, getToken, fetcher, observation);
  const ordinary = createAzureInvoker(deps);
  await ordinary.invoke(returnsQuestion);
  await ordinary.flush();
  assert.equal(exports.length, 2);
  for (const body of exports)
    assert.doesNotMatch(body, /input\.value|output\.value|What should|Have your/u);
  const demo = createAzureInvoker({ ...deps, captureReturnsDemo: true });
  await assert.rejects(demo.invoke("Other message"), /unsafe_demo_input/u);
  const production = createAzureInvoker({
    ...deps,
    plan: { ...plan, environment: "production" },
    captureReturnsDemo: true,
  });
  await assert.rejects(production.invoke(returnsQuestion), /unsafe_demo_input/u);
  assert.equal(exports.length, 2);
});

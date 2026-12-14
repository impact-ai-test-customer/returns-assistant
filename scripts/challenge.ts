/** Offline exercise. Only the check and release gate are real. Never use Azure or retained inputs. */
import { readFileSync } from "node:fs";
import { checksDigest, type SavedCheck } from "./checks.ts";
import { JUDGES_METHOD } from "./judges.ts";
import { runRelease, type ProviderCall, type ReleasePlan } from "./release.ts";

const lines = readFileSync(0, "utf8")
  .replace(/\r?\n$/u, "")
  .split(/\r?\n/u);
const [message, reply] = lines;
if (
  lines.length !== 2 ||
  lines.some((line) => !line.trim() || /[\r\0]/u.test(line)) ||
  message.length > 2000 ||
  reply.length > 4000
) {
  console.error("Supply two lines of synthetic text: question (max 2000), then reply (max 4000).");
  process.exit(1);
}

const sample = { id: "local", title: "Order lookup", message };
const check: SavedCheck = {
  ...sample,
  id: "sample:local",
  judges: ["no_secret_asked"],
  sample: { ...sample, record: {}, judge: "no_secret_asked" },
};
const model = { deployment: "local", name: "supplied", version: "1" };
const binding = {
  projectId: "/accounts/local/projects/local",
  endpoint: "https://local.invalid",
  model,
  toolConnections: {},
  vectorStores: [],
};
const plan: ReleasePlan = {
  environment: "development",
  selected: binding,
  development: binding,
  production: { ...binding, projectId: "/accounts/local/projects/unused" },
  agentName: "local",
  sourceId: "local",
  sourceDigest: checksDigest(sample),
  bundleDigest: checksDigest(check),
  releaseId: "local",
  definition: { kind: "prompt", model: model.deployment, instructions: "Local only", tools: [] },
  checks: { digest: checksDigest([check]), count: 1, ids: [check.id] },
  guardRuleCount: 1,
  limits: { tokens: 6000, secondsPerTurn: 45 },
  connections: [],
  replayOperations: [],
  knowledge: undefined,
};

// A different candidate is available. Only the real gate can request a change to the local pin.
let pin = "0";
const candidate = {
  name: plan.agentName,
  version: "1",
  definition: plan.definition,
  metadata: { impact_bundle: plan.bundleDigest, impact_source: plan.sourceDigest },
};
const simulate: ProviderCall = async (url, method = "GET", body) => {
  const path = new URL(url).pathname;
  if (path.endsWith("/agentdeployments/live")) {
    if (method === "PUT") {
      const { properties } = body as { properties: { agents: { agentVersion: string }[] } };
      pin = properties.agents[0].agentVersion;
    }
    return {
      properties: {
        agents: [{ agentName: plan.agentName, agentVersion: pin }],
        state: "Running",
        provisioningState: "Succeeded",
      },
    };
  }
  if (method === "GET" && path.endsWith("/deployments/local"))
    return { properties: { model, versionUpgradeOption: "NoAutoUpgrade" } };
  if (method === "GET" && path.endsWith("/versions")) return { data: [candidate], has_more: false };
  if (method === "GET" && path.endsWith("/applications/local"))
    return { properties: { agents: [{ agentName: plan.agentName }] } };
  throw new Error("unexpected_local_request");
};

const label = `Offline supplied reply (${JUDGES_METHOD})`;
try {
  const result = await runRelease(plan, simulate, {
    sourceCommit: "0".repeat(40),
    privateBundle: {
      format: "impact-agent-knowledge/v1",
      releaseId: plan.releaseId,
      sourceDigest: plan.sourceDigest,
      checks: [check],
      documents: [],
    },
    sendReplay: async () => ({
      id: "resp_local",
      status: "completed",
      usage: { output_tokens: 1 },
      output: [{ type: "message", content: [{ type: "output_text", text: reply }] }],
    }),
    wait: async () => {
      throw new Error("unexpected_local_wait");
    },
  });
  if (result.checks?.state !== "passed" || pin !== candidate.version) throw new Error("local_gate");
  console.log(`${label}: passed no_secret_asked, local pin changed.`);
} catch (error) {
  if (error instanceof Error && error.message === "release_check_finding" && pin === "0") {
    console.log(`${label}: release_check_finding no_secret_asked, local pin unchanged.`);
    process.exitCode = 2;
  } else {
    console.error(`${label}: inconclusive. Stop and inspect the local exercise.`);
    process.exitCode = 1;
  }
}

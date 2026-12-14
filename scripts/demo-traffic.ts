/** One operator-authorized Development request. Scheduling and budgets belong to the controller. */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { releaseConfirmation } from "./confirm-release.ts";
import { createAzureInvoker } from "./invoke.ts";
import { observationFromEnv } from "./observe.ts";
import {
  applicationEndpoint,
  azureCliToken,
  azureClient,
  DATA_API,
  prepareRelease,
  readBundle,
  type Receipt,
  verifyBindings,
  verifyLiveDeployment,
  verifyVersion,
} from "./release.ts";

const ingest = "https://ingest.aws-dev.impact.ai/v1/traces";
const question =
  "What information should I have ready to ask about a return? Please give general guidance only. Do not look up an order or take any action.";

async function demoTraffic(args: string[], env: NodeJS.ProcessEnv) {
  const [mode] = args;
  if (args.length !== 1 || (mode !== "check" && mode !== "once")) throw new Error("arguments");
  if (mode === "once" && env.IMPACT_DEMO_ALLOW_COST !== "1") throw new Error("cost_opt_in");

  const path = env.IMPACT_AZURE_RECEIPT;
  const product = env.IMPACT_PRODUCT_ID;
  const observation = observationFromEnv(env);
  if (
    !path ||
    !isAbsolute(path) ||
    !product ||
    !/^prod_[0-9a-f]{24}$/u.test(product) ||
    observation?.endpoint !== ingest ||
    !/^impact_aws-dev_[A-Za-z0-9_-]{43}$/u.test(observation.productKey) ||
    env.OTEL_EXPORTER_OTLP_ENDPOINT ||
    env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ||
    env.OTEL_EXPORTER_OTLP_HEADERS ||
    env.OTEL_EXPORTER_OTLP_TRACES_HEADERS ||
    env.AZURE_OPENAI_ENDPOINT ||
    env.NODE_TLS_REJECT_UNAUTHORIZED === "0"
  )
    throw new Error("configuration");

  const receipt: Receipt = JSON.parse(await readFile(path, "utf8"));
  const files = await readBundle(resolve(import.meta.dirname, ".."));
  const plan = prepareRelease(files, "development", receipt.knowledge);
  releaseConfirmation(receipt, plan);
  const { projectId, endpoint } = plan.selected;
  const subscription = projectId.split("/")[2];
  // Ingest-only keys are opaque. Compare to the independently approved tuple before any network I/O.
  const binding = createHash("sha256")
    .update([product, projectId, observation.productKey].join("\n"))
    .digest("hex");
  if (
    env.IMPACT_RETURNS_BINDING_SHA256 !== binding ||
    (env.AZURE_AI_PROJECT_ENDPOINT && env.AZURE_AI_PROJECT_ENDPOINT !== endpoint) ||
    (env.AZURE_SUBSCRIPTION_ID && env.AZURE_SUBSCRIPTION_ID !== subscription) ||
    receipt.applicationId !== `${projectId}/applications/${plan.agentName}` ||
    receipt.endpoint !== applicationEndpoint(plan) ||
    typeof receipt.agentVersion !== "string" ||
    receipt.limits.tokens !== plan.limits.tokens ||
    receipt.limits.secondsPerTurn !== plan.limits.secondsPerTurn ||
    plan.replayOperations.some((op) => op.effect !== "reads")
  )
    throw new Error("target_mismatch");

  const tokens = new Map<string, string>();
  function getToken(audience: string) {
    if (!tokens.has(audience)) tokens.set(audience, azureCliToken(audience, subscription));
    return tokens.get(audience)!;
  }
  const call = azureClient(plan, getToken, fetch, 10_000);
  await verifyBindings(plan, call);
  const version = await call(
    `${endpoint}/agents/${plan.agentName}/versions/${receipt.agentVersion}?api-version=${DATA_API}`,
  );
  if (verifyVersion(version, plan) !== receipt.agentVersion) throw new Error("version_mismatch");
  if (mode === "check") {
    await verifyLiveDeployment(plan, receipt, call);
    return { ok: true };
  }

  // invoke performs its own live deployment read immediately before the one Responses call.
  let traceId: string | undefined;
  const invoker = createAzureInvoker({
    plan,
    receipt,
    getToken,
    observation: {
      ...observation,
      onAccepted: (id) => {
        traceId = id;
      },
    },
  });
  try {
    const result = await invoker.invoke(question);
    if (result.status !== "completed" || !/^[A-Za-z0-9_-]+$/u.test(result.responseId))
      throw new Error("invocation_failed");
  } finally {
    await invoker.flush();
  }
  if (!traceId || invoker.counts.accepted !== 1) throw new Error("export_failed");
  return { ok: true, traceId };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    console.log(JSON.stringify(await demoTraffic(process.argv.slice(2), process.env)));
  } catch (error) {
    // Do not surface receipt data, provider errors, CLI output or credentials.
    const codes = [
      "arguments",
      "cost_opt_in",
      "configuration",
      "release_confirmation_invalid",
      "target_mismatch",
      "model_pin",
      "tool_connection_target",
      "version_definition_mismatch",
      "version_mismatch",
      "qualification_version_changed",
      "invocation_failed",
      "export_failed",
    ];
    const code =
      error instanceof Error && codes.includes(error.message) ? error.message : "unavailable";
    console.log(JSON.stringify({ ok: false, error: code }));
    process.exitCode = 1;
  }
}

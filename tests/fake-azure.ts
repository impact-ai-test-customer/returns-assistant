/** Preloaded only by demo-traffic.test.ts. No request is forwarded. */
import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { applicationEndpoint, ARM_API, DATA_API, type ReleasePlan } from "../scripts/release.ts";

const plan: ReleasePlan = JSON.parse(readFileSync("plan.json", "utf8"));
const { projectId, endpoint, model } = plan.selected;
const arm = "https://management.azure.com";
const app = `${projectId}/applications/${plan.agentName}`;
const fault = process.env.FAULT;
const agent = { agentName: plan.agentName, agentVersion: fault === "moved" ? "8" : "7" };

globalThis.fetch = async (url, init) => {
  const target = String(url);
  const method = init?.method;
  const body = init?.body && JSON.parse(String(init.body));
  appendFileSync("calls", JSON.stringify({ target, method, body }) + "\n");
  assert.equal(init?.redirect, "error");
  assert.ok(init?.signal);
  const auth = new Headers(init.headers).get("Authorization");
  if (target === "https://ingest.aws-dev.impact.ai/v1/traces") {
    assert.equal(auth, `Bearer ${process.env.IMPACT_PRODUCT_KEY}`);
    assert.equal(method, "POST");
    if (fault === "refused") return new Response("private failure", { status: 403 });
    if (fault === "partial") return Response.json({ partialSuccess: { rejectedSpans: "1" } });
    if (fault === "malformed") return Response.json([]);
    return Response.json({});
  }
  assert.equal(auth, target.startsWith(arm) ? "Bearer fake-arm" : "Bearer fake-ai");
  if (target === applicationEndpoint(plan)) {
    assert.equal(method, "POST");
    if (fault === "timeout") throw new Error("private timeout");
    const answer =
      fault === "unsafe"
        ? "Write to private@example.invalid."
        : fault === "other"
          ? "Have your order number ready."
          : "Have your order number or the email address used for your order ready.";
    const message = {
      type: "message",
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text: answer, annotations: [{ text: "private note" }] }],
    };
    const tool = {
      type: "function_call",
      name: "getOrder",
      call_id: "private_call",
      status: "completed",
      arguments: "private arguments",
    };
    const result = {
      type: "function_call_output",
      call_id: fault === "mismatch" ? "other" : tool.call_id,
      output: "private tool response",
    };
    return Response.json({
      id: fault === "unsafe-id" ? process.env.IMPACT_PRODUCT_KEY : "resp_example",
      status: fault === "incomplete" ? "incomplete" : "completed",
      output: [
        { type: "reasoning", summary: "private reasoning" },
        ...(["paired", "mismatch", "proposal"].includes(fault ?? "") ? [tool] : []),
        ...(["paired", "mismatch"].includes(fault ?? "") ? [result] : []),
        message,
      ],
    });
  }
  assert.equal(method, "GET");
  assert.equal(body, undefined);
  const account = projectId.split("/projects/")[0];
  if (target === `${arm}${account}/deployments/${model.deployment}?api-version=2025-06-01`)
    return Response.json({
      properties: { model, versionUpgradeOption: fault === "upgrade" ? "Auto" : "NoAutoUpgrade" },
    });
  const connection = plan.connections.find(
    (c) => target === `${arm}${c.id}?api-version=2025-06-01`,
  );
  if (connection)
    return Response.json({
      properties: { target: fault === "tool" ? "https://wrong.invalid" : connection.target },
    });
  if (target === `${endpoint}/agents/${plan.agentName}/versions/7?api-version=${DATA_API}`)
    return Response.json({
      name: plan.agentName,
      version: fault === "version" ? "9" : "7",
      definition: fault === "definition" ? {} : plan.definition,
      metadata: { impact_bundle: plan.bundleDigest, impact_source: plan.sourceDigest },
    });
  assert.equal(target, `${arm}${app}/agentdeployments/live?api-version=${ARM_API}`);
  return Response.json({
    properties: {
      state: fault === "stopped" ? "Stopped" : "Running",
      provisioningState: fault === "pending" ? "Updating" : "Succeeded",
      agents: fault === "mixed" ? [agent, agent] : [agent],
    },
  });
};

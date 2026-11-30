import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { foundry, foundryConfig, foundryUrl, DEFAULT_DEPLOYMENT } from "../src/providers/systemone.js";
import { decisionProvider, parseArgs } from "../src/providers/index.js";
import { choice, score, yesno } from "../src/questions.js";

const Q = { team: choice("Which team?", { billing: "Charges", engineering: "Bugs" }) };
const ok = (body = { model: "microsoft-decision-1.1", answers: { team: { type: "choice", choice: "engineering", probabilities: { billing: 0.1, engineering: 0.9 } } } }) =>
  async (url, init) => { ok.calls.push({ url, init }); return new Response(JSON.stringify(body), { status: 200 }); };
ok.calls = [];

const FULL = "https://proj-middagskos-resource.services.ai.azure.com/providers/microsoft/v1/systemone";

test("endpoint works as resource URL or as full decision URL (no doubled path)", () => {
  assert.equal(foundryUrl("https://res.services.ai.azure.com"), "https://res.services.ai.azure.com/providers/microsoft/v1/systemone");
  assert.equal(foundryUrl("https://res.services.ai.azure.com/"), "https://res.services.ai.azure.com/providers/microsoft/v1/systemone");
  assert.equal(foundryUrl(FULL), FULL);
  assert.equal(foundryUrl(FULL + "/"), FULL);
});

test("AZURE_DECISION_* names and legacy aliases preserve explicit deployment overrides", () => {
  const a = foundryConfig({ AZURE_DECISION_ENDPOINT: FULL, AZURE_DECISION_KEY: "k" });
  assert.equal(a.url, FULL); assert.equal(a.deployment, DEFAULT_DEPLOYMENT); assert.equal(a.ready, true);
  const b = foundryConfig({ AZURE_ENDPOINT: "https://r.services.ai.azure.com", AZURE_API_KEY: "k", AZURE_DEPLOYMENT: "d1" });
  assert.equal(b.deployment, "d1"); assert.equal(b.ready, true);
  assert.equal(foundryConfig({ AZURE_DECISION_DEPLOYMENT: " dep-decision-1-1 ", AZURE_DEPLOYMENT: "dep-decision-1" }).deployment, "dep-decision-1-1");
  assert.equal(foundryConfig({ AZURE_DECISION_DEPLOYMENT: " ", AZURE_DEPLOYMENT: "dep-decision-1" }).deployment, "dep-decision-1");
  assert.equal(foundryConfig({ AZURE_DECISION_ENDPOINT: FULL }).ready, false);
});

test("api-key header by default, Bearer when only an Entra token is set", async () => {
  ok.calls = [];
  const f = ok();
  await foundry({ AZURE_DECISION_ENDPOINT: FULL, AZURE_DECISION_KEY: "secret-key", AZURE_DECISION_DEPLOYMENT: "dm1" }, f).decide("s", Q);
  await foundry({ AZURE_DECISION_ENDPOINT: FULL, AZURE_DECISION_TOKEN: "tok" }, f).decide("s", Q);
  assert.equal(ok.calls[0].url, FULL);
  assert.equal(ok.calls[0].init.headers["api-key"], "secret-key");
  assert.equal(ok.calls[0].init.headers.Authorization, undefined);
  assert.equal(JSON.parse(ok.calls[0].init.body).model, "dm1");
  assert.equal(ok.calls[1].init.headers.Authorization, "Bearer tok");
  assert.equal(JSON.parse(ok.calls[1].init.body).model, "Microsoft-Decision-1.1");
});

test("Decision-1.1 keeps the three typed questions and normalized answers in one request", async () => {
  const state = { message: "Checkout is down again.", contacts: 3 };
  const questions = { ...Q, severity: score("How severe?", ["Minor", "Major", "Critical"]), repeat: yesno("Repeat contact?") };
  let sent;
  const f = async (url, init) => {
    sent = JSON.parse(init.body);
    return new Response(JSON.stringify({
      model: "microsoft-decision-1.1",
      answers: {
        team: { type: "choice", choice: "engineering", probabilities: { billing: 0.1, engineering: 0.9 }, confidence: 0.8 },
        severity: { type: "score", score: 1.75, probabilities: { 0: 0, 1: 0.25, 2: 0.75 }, confidence: 0.5 },
        repeat: { type: "noul", noul: 0.99 },
      },
      usage: { prompt_tokens: 120, completion_tokens: 0, total_tokens: 120 },
    }));
  };
  const r = await foundry({ AZURE_DECISION_ENDPOINT: FULL, AZURE_DECISION_KEY: "k" }, f).decide(state, questions);
  assert.equal(sent.model, "Microsoft-Decision-1.1");
  assert.deepEqual(sent.state, state);
  assert.deepEqual(sent.questions, {
    team: { type: "choice", instructions: "Which team?", criteria: { billing: "Charges", engineering: "Bugs" } },
    severity: { type: "score", instructions: "How severe?", criteria: ["Minor", "Major", "Critical"] },
    repeat: { type: "noul", instructions: "Repeat contact?" },
  });
  assert.equal(r.model, "microsoft-decision-1.1");
  assert.equal(r.answers.team.choice, "engineering");
  assert.equal(r.answers.team.confidence, 0.8);
  assert.deepEqual(r.answers.team.probabilities, { billing: 0.1, engineering: 0.9 });
  assert.equal(r.answers.severity.score, 1.75);
  assert.deepEqual(r.answers.repeat, { type: "yesno", probability: 0.99 });
  assert.deepEqual(r.usage, { input: 120, output: 0 });
});

test("401 gives a hint and never leaks the key", async () => {
  const f = async () => new Response('{"error":{"code":"401","message":"Access denied"}}', { status: 401 });
  await assert.rejects(
    foundry({ AZURE_DECISION_ENDPOINT: FULL, AZURE_DECISION_KEY: "super-secret-123" }, f).decide("s", Q),
    (e) => /HTTP 401/.test(e.message) && /AZURE_DECISION_KEY/.test(e.message) && !e.message.includes("super-secret-123"),
  );
});

test("429 is retried, then succeeds", async () => {
  let n = 0;
  const f = async () => (++n === 1 ? new Response("{}", { status: 429, headers: { "retry-after": "0" } }) : new Response(JSON.stringify({ answers: {} }), { status: 200 }));
  const r = await foundry({ AZURE_DECISION_ENDPOINT: FULL, AZURE_DECISION_KEY: "k" }, f).decide("s", Q);
  assert.equal(n, 2); assert.equal(r.retries, 1);
});

test("--provider azure without a key falls back to mock and says why; strict fails", () => {
  const p = decisionProvider({}, { provider: "azure" });
  assert.equal(p.mock, true);
  assert.match(p.fallbackReason, /AZURE_DECISION_ENDPOINT and AZURE_DECISION_KEY/);
  assert.throws(() => decisionProvider({}, { provider: "azure", strict: true }), /AZURE_DECISION_KEY/);
  const live = decisionProvider({ AZURE_DECISION_ENDPOINT: FULL, AZURE_DECISION_KEY: "k" }, { provider: "azure" });
  assert.equal(live.mock, undefined);
  assert.equal(live.url, FULL);
});

test("argument parsing", () => {
  assert.deepEqual(parseArgs(["--provider", "azure", "gate"]), { provider: "azure", strict: false, rest: ["gate"] });
  assert.deepEqual(parseArgs(["rank", "--provider=jev", "--strict"]), { provider: "jev", strict: true, rest: ["rank"] });
});

test("DeploymentNotFound (404) points at the deployment name, not the endpoint", async () => {
  const f = async () => new Response('{"error":{"code":"DeploymentNotFound","message":"The API deployment Microsoft-Decision-1.1 does not exist."}}', { status: 404 });
  await assert.rejects(
    foundry({ AZURE_DECISION_ENDPOINT: FULL, AZURE_DECISION_KEY: "k" }, f).decide("s", Q),
    (e) => /AZURE_DECISION_DEPLOYMENT/.test(e.message),
  );
});

test("deployment listing reads names and models", async () => {
  const { listFoundryDeployments } = await import("../src/providers/systemone.js");
  let seen;
  const f = async (url, init) => { seen = { url, init }; return new Response(JSON.stringify({ data: [{ id: "dep-decision-1-1", model: "Microsoft-Decision-1.1", status: "succeeded" }] }), { status: 200 }); };
  const ds = await listFoundryDeployments({ AZURE_DECISION_ENDPOINT: FULL, AZURE_DECISION_KEY: "k" }, f);
  assert.equal(seen.url, "https://proj-middagskos-resource.services.ai.azure.com/openai/deployments?api-version=2022-12-01");
  assert.equal(seen.init.headers["api-key"], "k");
  assert.deepEqual(ds, [{ name: "dep-decision-1-1", model: "Microsoft-Decision-1.1", status: "succeeded" }]);
});

test("the preflight CLI reports the actual model and warns when an override still serves Decision-1", async () => {
  for (const model of ["microsoft-decision-1.1", "microsoft-decision-1"]) {
    const calls = [];
    const server = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      calls.push({ url: req.url, body: JSON.parse(raw) });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        model,
        answers: { team: { type: "choice", choice: "engineering", probabilities: { billing: 0, engineering: 1, support: 0 } } },
        usage: { prompt_tokens: 100, completion_tokens: 0 },
      }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const { stdout, stderr } = await promisify(execFile)(process.execPath, [fileURLToPath(new URL("../bin/check.js", import.meta.url))], {
        timeout: 15000,
        env: {
          ...process.env,
          AZURE_DECISION_ENDPOINT: `http://127.0.0.1:${server.address().port}`,
          AZURE_DECISION_KEY: "test-only-preflight-key",
          AZURE_DECISION_DEPLOYMENT: "custom-decision",
        },
      });
      assert.equal(stderr, "");
      assert.ok(stdout.includes(`model reported by the API: ${model}`));
      assert.equal(stdout.includes("still serves the legacy Microsoft-Decision-1"), model === "microsoft-decision-1");
      assert.ok(!stdout.includes("test-only-preflight-key"));
      assert.equal(calls.length, 3);
      assert.ok(calls.every((c) => c.url === "/providers/microsoft/v1/systemone" && c.body.model === "custom-decision"));
      assert.match(stdout, /Ready\. Run: npm run demo:azure/);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }
});

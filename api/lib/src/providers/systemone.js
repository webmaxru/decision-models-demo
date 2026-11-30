// "System One" wire format: POST {base}/v1/systemone with { state, questions }.
// TypeSafe introduced it for Jev; Microsoft Foundry serves Microsoft-Decision-1.1 on the
// same request shape at {resource}/providers/microsoft/v1/systemone.
// Docs: https://docs.typesafe.ai/introduction/quickstart
//       https://learn.microsoft.com/azure/foundry/foundry-models/how-to/use-foundry-models-microsoft-decision

const WIRE_TYPE = { choice: "choice", score: "score", yesno: "noul" };

export function toSystemOneRequest(model, state, questions) {
  const qs = {};
  for (const [id, q] of Object.entries(questions)) {
    const w = { type: WIRE_TYPE[q.type], instructions: q.instructions };
    if (q.type === "choice") w.criteria = q.options;
    if (q.type === "score") w.criteria = q.levels;
    if (q.type === "yesno" && q.criteria) w.criteria = { true: q.criteria.true, false: q.criteria.false };
    qs[id] = w;
  }
  return { model, state, questions: qs };
}

// Score as the expected level index (0 = first level) computed from the per-level
// probabilities, so policies like "risk < 0.6" mean the same with every vendor.
// Matches TypeSafe's documented example (probabilities 0.33/0.67/0 -> score 0.67).
function expectedLevel(a) {
  const ps = Object.entries(a.probabilities ?? {}).filter(([k]) => /^\d+$/.test(k));
  if (!ps.length) return a.score;
  const total = ps.reduce((t, [, p]) => t + p, 0) || 1;
  return ps.reduce((t, [k, p]) => t + Number(k) * p, 0) / total;
}

// Token counts in one shape for both models: { input, output } (null when not reported).
export function normalizeUsage(u) {
  if (!u || typeof u !== "object") return { input: null, output: null };
  const num = (...v) => { for (const x of v) if (Number.isFinite(x)) return x; return null; };
  return { input: num(u.input_tokens, u.prompt_tokens, u.total_tokens), output: num(u.output_tokens, u.completion_tokens) ?? (u.total_tokens != null && u.input_tokens == null && u.prompt_tokens == null ? 0 : null) };
}

export function fromSystemOneResponse(json) {
  const out = {};
  for (const [id, a] of Object.entries(json.answers ?? {})) {
    if (a.type === "choice") out[id] = { type: "choice", choice: a.choice, probabilities: a.probabilities ?? {}, confidence: a.confidence };
    else if (a.type === "score") out[id] = { type: "score", score: expectedLevel(a), rawScore: a.score, probabilities: a.probabilities ?? {}, confidence: a.confidence, legend: a.legend };
    else if (a.type === "noul") out[id] = { type: "yesno", probability: a.noul };
    else out[id] = { type: a.type ?? "unknown", raw: a };
  }
  return { model: json.model, answers: out, usage: json.usage };
}

// Hints for the errors you are most likely to hit. Taken from the
// troubleshooting table in the Microsoft Decision docs (learn.microsoft.com).
const HINTS = {
  400: "the request shape was rejected: check state, questions, type and criteria",
  401: "the key is missing, wrong or expired: check AZURE_DECISION_KEY (Keys and Endpoint in the Azure portal)",
  403: "this identity has no access to the deployment",
  404: "wrong endpoint or path: check AZURE_DECISION_ENDPOINT against the deployment details page",
  422: "the deployment name or a question isn't supported: AZURE_DECISION_DEPLOYMENT must be your DEPLOYMENT name",
  DeploymentNotFound: "key and endpoint are fine, but no deployment has this name: set AZURE_DECISION_DEPLOYMENT to the deployment name shown in the Foundry portal (`npm run azure:check` lists the deployments it can see)",
  429: "rate limit hit: wait a few seconds, or raise the deployment's quota",
};

export function systemOneProvider({ name, url, headers, model, fetchImpl = globalThis.fetch, timeoutMs = 30000, retries = 2, hints = {} }) {
  return {
    name,
    url,
    model,
    async decide(state, questions) {
      const request = toSystemOneRequest(model, state, questions);
      const body = JSON.stringify(request);
      for (let attempt = 0; ; attempt++) {
        const res = await fetchImpl(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json", ...headers },
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
        const text = await res.text();
        if (res.status === 429 && attempt < retries) {
          const wait = Math.min(8000, 1000 * Number(res.headers?.get?.("retry-after") || 2 ** attempt));
          await new Promise((r) => setTimeout(r, wait));
          continue;
        }
        if (!res.ok) {
          // Never print request headers: they carry the key.
          const code = /DeploymentNotFound/.test(text) ? "DeploymentNotFound" : res.status;
          const hint = hints[code] ? `\n  hint: ${hints[code]}` : "";
          throw new Error(`${name}: HTTP ${res.status} ${text.slice(0, 300)}${hint}`);
        }
        const json = JSON.parse(text);
        return { ...fromSystemOneResponse(json), usage: normalizeUsage(json.usage), retries: attempt, io: { request, response: json } };
      }
    },
  };
}

export function typesafe(env = process.env, fetchImpl) {
  if (!env.TYPESAFE_API_KEY) throw new Error("Set TYPESAFE_API_KEY to use DECISION_PROVIDER=typesafe");
  return systemOneProvider({
    name: "TypeSafe Jev",
    url: "https://api.typesafe.ai/v1/systemone",
    headers: { Authorization: `Bearer ${env.TYPESAFE_API_KEY}` },
    model: env.TYPESAFE_MODEL || "jev-latest",
    fetchImpl,
  });
}

// ---- Microsoft-Decision-1.1 in Microsoft Foundry -----------------------------------
// Env names (the older ones from v1 of this repo still work):
//   AZURE_DECISION_ENDPOINT    (AZURE_ENDPOINT)    resource endpoint, with or without /providers/microsoft/v1/systemone
//   AZURE_DECISION_KEY         (AZURE_API_KEY)     API key, sent as the "api-key" header
//   AZURE_DECISION_TOKEN       (AZURE_ENTRA_TOKEN) or a Microsoft Entra ID access token, sent as "Authorization: Bearer"
//   AZURE_DECISION_DEPLOYMENT  (AZURE_DEPLOYMENT)  deployment name; default Microsoft-Decision-1.1
export const SYSTEMONE_PATH = "/providers/microsoft/v1/systemone";
export const DEFAULT_DEPLOYMENT = "Microsoft-Decision-1.1";

const first = (env, ...names) => {
  for (const n of names) if (env[n] && String(env[n]).trim()) return String(env[n]).trim();
  return undefined;
};

export function foundryConfig(env = process.env) {
  const endpoint = first(env, "AZURE_DECISION_ENDPOINT", "AZURE_ENDPOINT");
  const key = first(env, "AZURE_DECISION_KEY", "AZURE_API_KEY");
  const token = first(env, "AZURE_DECISION_TOKEN", "AZURE_ENTRA_TOKEN");
  const deployment = first(env, "AZURE_DECISION_DEPLOYMENT", "AZURE_DEPLOYMENT") || DEFAULT_DEPLOYMENT;
  return { endpoint, key, token, deployment, url: endpoint ? foundryUrl(endpoint) : undefined, ready: !!(endpoint && (key || token)) };
}

// Accepts the resource endpoint ("https://x.services.ai.azure.com") or the full decision
// URL ("https://x.services.ai.azure.com/providers/microsoft/v1/systemone").
export function foundryUrl(endpoint) {
  const base = String(endpoint).trim().replace(/\/+$/, "");
  return /\/v1\/systemone$/i.test(base) ? base : `${base}${SYSTEMONE_PATH}`;
}

// Best effort: list the deployments on the resource with the same key (data-plane
// "list deployments", api-version 2022-12-01). Names only; used by azure:check when
// the deployment name is wrong. Returns [] if the resource doesn't offer it.
export async function listFoundryDeployments(env = process.env, fetchImpl = globalThis.fetch) {
  const c = foundryConfig(env);
  if (!c.ready) return [];
  const origin = new URL(c.url).origin;
  const headers = c.key ? { "api-key": c.key } : { Authorization: `Bearer ${c.token}` };
  try {
    const res = await fetchImpl(`${origin}/openai/deployments?api-version=2022-12-01`, { headers, signal: AbortSignal.timeout(15000) });
    if (!res.ok) return [];
    const j = await res.json();
    return (j.data ?? j.value ?? []).map((d) => ({ name: d.id ?? d.name, model: d.model ?? d.properties?.model?.name, status: d.status ?? d.properties?.provisioningState }));
  } catch { return []; }
}

export function foundry(env = process.env, fetchImpl) {
  const c = foundryConfig(env);
  if (!c.ready) {
    const missing = [!c.endpoint && "AZURE_DECISION_ENDPOINT", !(c.key || c.token) && "AZURE_DECISION_KEY"].filter(Boolean).join(" and ");
    throw new Error(`Set ${missing} to use ${DEFAULT_DEPLOYMENT} (see .env.example)`);
  }
  return systemOneProvider({
    name: `Microsoft Decision (${c.deployment})`,
    url: c.url,
    headers: c.key ? { "api-key": c.key } : { Authorization: `Bearer ${c.token}` },
    model: c.deployment, // the deployment name, not the model name
    fetchImpl,
    hints: HINTS,
  });
}

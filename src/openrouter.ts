import { need } from "./adapters/types";
import { recordUsage, checkBudget } from "./usage";

// OpenRouter, free tier only: every call goes to a model that is ":free" AND priced at $0 in
// OpenRouter's own list. When a model hits its limit the next free one takes over; when every
// free model is resting, sorting stops until the earliest one is back. Nothing paid is ever called.

const API = "https://openrouter.ai/api/v1";
const REST_MS = 10 * 60_000; // a model that failed or is rate-limited sits out this long

type Model = { id: string; context_length?: number; pricing?: Record<string, string> };

// strict: a model counts as free only when every price OpenRouter lists for it is zero
export const isFree = (m: Model) =>
  m.id.endsWith(":free") && Object.values(m.pricing ?? { x: "1" }).every((p) => Number(p) === 0);

// preferred models first (the ones named in OPENROUTER_MODELS, still only if free), then the rest by context size
export function orderModels(all: Model[], preferred: string[]) {
  const free = all.filter(isFree).sort((a, b) => (b.context_length ?? 0) - (a.context_length ?? 0));
  const ids = free.map((m) => m.id);
  return [...preferred.filter((p) => ids.includes(p)), ...ids.filter((id) => !preferred.includes(id))];
}

// shortcut: rest times live in memory per process (API and worker each keep their own), fine for one server
const restUntil = new Map<string, number>();
export const nextModel = (models: string[], now = Date.now()) => models.find((id) => (restUntil.get(id) ?? 0) <= now);
export const rest = (id: string, until: number) => restUntil.set(id, until);

let cache: { at: number; models: string[] } | null = null;
export async function freeModels() {
  if (cache && Date.now() - cache.at < 6 * 3600_000) return cache.models;
  const res = await fetch(`${API}/models`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`openrouter models ${res.status}: ${await res.text()}`);
  const preferred = (process.env.OPENROUTER_MODELS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const models = orderModels(((await res.json()) as { data: Model[] }).data ?? [], preferred);
  if (!models.length) throw new Error("OpenRouter lists no free models right now.");
  cache = { at: Date.now(), models };
  return models;
}

// models reply in free text, sometimes inside ```json fences or with a sentence around the JSON
export function parseJsonReply(text: string): unknown {
  const s = text.replace(/```(?:json)?/gi, "").trim();
  const start = s.search(/[[{]/);
  const end = Math.max(s.lastIndexOf("]"), s.lastIndexOf("}"));
  if (start < 0 || end < start) throw new Error("no JSON in reply");
  const value = JSON.parse(s.slice(start, end + 1));
  // {"items":[...]} or similar wrapper around the array we asked for
  if (value && !Array.isArray(value) && typeof value === "object") {
    const arrays = Object.values(value).filter(Array.isArray);
    if (arrays.length === 1) return arrays[0];
  }
  return value;
}

// the reset time OpenRouter sends with a 429 (ms since epoch), else the fallback
const resetAt = (res: Response, fallback: number) => {
  const v = Number(res.headers.get("x-ratelimit-reset"));
  return v > Date.now() ? v : fallback;
};
const nextUtcMidnight = () => { const d = new Date(); d.setUTCHours(24, 0, 0, 0); return +d; };

export async function askOpenRouter(prompt: string, schema: unknown): Promise<unknown> {
  const models = await freeModels();
  const text = `${prompt}\n\nReply with only JSON matching this schema, no other text:\n${JSON.stringify(schema)}`;
  const tried: string[] = [];
  for (let model = nextModel(models); model; model = nextModel(models)) {
    await checkBudget("openrouter");
    const res = await fetch(`${API}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${need("OPENROUTER_API_KEY")}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: text }], temperature: 0 }),
      signal: AbortSignal.timeout(120_000),
    }).catch((e) => e as Error);
    tried.push(model);

    if (res instanceof Error) { rest(model, Date.now() + REST_MS); continue; }
    if (res.status === 401) throw new Error(`openrouter 401: the API key is wrong or revoked.`);
    const body: any = await res.json().catch(() => ({}));
    await recordUsage("openrouter", { tokens: body.usage?.total_tokens ?? 0, meta: { model, status: res.status } });

    if (res.status === 429 && /per-day/i.test(JSON.stringify(body))) {
      // the daily free allowance is per account, so every free model is out until it resets
      const until = resetAt(res, nextUtcMidnight());
      for (const m of models) rest(m, until);
      break;
    }
    if (!res.ok || body.error) { rest(model, res.status === 429 ? resetAt(res, Date.now() + REST_MS) : Date.now() + REST_MS); continue; }

    try {
      return parseJsonReply(body.choices?.[0]?.message?.content ?? "");
    } catch {
      rest(model, Date.now() + REST_MS); // this model can't follow the format; try the next
    }
  }
  const back = Math.min(...models.map((m) => restUntil.get(m) ?? 0));
  throw new Error(`OpenRouter: every free model is at its limit (tried ${tried.join(", ") || "none"}). Sorting resumes after ${new Date(back).toLocaleString()}.`);
}

// confirms the key and shows the free-tier status, without using a request
export async function checkOpenRouter() {
  const [res, models] = await Promise.all([
    fetch(`${API}/key`, { headers: { Authorization: `Bearer ${need("OPENROUTER_API_KEY")}` } }),
    freeModels(),
  ]);
  if (!res.ok) throw new Error(`openrouter ${res.status}: ${await res.text()}`);
  const d = ((await res.json()) as any).data ?? {};
  return { model: models[0], name: `${models.length} free models, rotating${d.is_free_tier ? " (account on free tier)" : ""}`, models };
}

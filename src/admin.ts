import type { FastifyInstance } from "fastify";
import type { Prisma } from "@prisma/client";
import { readFile, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { createHash, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { prisma, ingest, isExcluded, matchTargets } from "./ingest";
import { youtube } from "./adapters/youtube";
import { search } from "./adapters/search";
import { reddit } from "./adapters/reddit";
import { apify, apifyActor, social, toMention, toTag } from "./adapters/apify";
import { meta } from "./adapters/meta";
import { scanComments, scanOwnProfiles, parseOwnProfile } from "./comments";
import { INTENTS } from "./classify";
import type { Adapter } from "./adapters/types";
import { dayKey, minutesToMidnight, tzOf, ensureLimits, DEFAULT_LIMITS, metricOf, UNIT_LABEL } from "./usage";
import { OFF_TOPIC, OTHER, aiModel, aiReady, checkGemini, classifyWorkspace, geminiModel, suggestTags, suggestVariants, type Category } from "./classify";

const ENV_FILE = fileURLToPath(new URL("../.env", import.meta.url));
const PAGE = fileURLToPath(new URL("./admin.html", import.meta.url));

const KEYS = [
  { name: "YOUTUBE_API_KEY", source: "youtube", secret: true },
  { name: "SERPAPI_KEY", source: "search", secret: true },
  { name: "REDDIT_CLIENT_ID", source: "reddit", secret: true },
  { name: "REDDIT_CLIENT_SECRET", source: "reddit", secret: true },
  { name: "REDDIT_USER_AGENT", source: "reddit", secret: false },
  { name: "GEMINI_API_KEY", source: "gemini", secret: true },
  { name: "GEMINI_MODEL", source: "gemini", secret: false },
  { name: "OPENROUTER_API_KEY", source: "openrouter", secret: true },
  { name: "OPENROUTER_MODELS", source: "openrouter", secret: false },
  { name: "META_ACCESS_TOKEN", source: "meta", secret: true },
  { name: "META_IG_ID", source: "meta", secret: false },
  { name: "META_PAGE_ID", source: "meta", secret: false },
  { name: "APIFY_API_TOKEN", source: "apify", secret: true },
  { name: "APIFY_ACTOR", source: "apify", secret: false },
  { name: "APIFY_INPUT", source: "apify", secret: false },
];

const SOURCES = new Map<string, { adapter: Adapter; needs: string[] }>([
  ["youtube", { adapter: youtube, needs: ["YOUTUBE_API_KEY"] }],
  ["search", { adapter: search, needs: ["SERPAPI_KEY"] }],
  ["reddit", { adapter: reddit, needs: ["REDDIT_CLIENT_ID", "REDDIT_CLIENT_SECRET"] }],
  ["meta", { adapter: meta, needs: ["META_ACCESS_TOKEN"] }],
  ["apify", { adapter: apify, needs: ["APIFY_API_TOKEN"] }],
  ["social", { adapter: social, needs: ["APIFY_API_TOKEN"] }],
]);

async function liveJson(url: string, headers: Record<string, string> = {}) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(6000) });
  if (!res.ok) throw new Error(`${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json() as Promise<any>;
}

// per provider: what the app counted (today in the provider's reset timezone, this month),
// the published limits, when they reset, and live account numbers where the provider offers them
async function usageReport() {
  const rows = await prisma.usage.findMany({ where: { updatedAt: { gte: new Date(Date.now() - 40 * 864e5) } } });
  const counted = (provider: string) => {
    const today = dayKey(provider);
    const mine = rows.filter((r) => r.provider === provider);
    const sum = (list: typeof rows) =>
      list.reduce((a, r) => ({ units: a.units + r.units, requests: a.requests + r.requests, tokens: a.tokens + r.tokens }),
        { units: 0, requests: 0, tokens: 0 });
    return {
      today: sum(mine.filter((r) => r.day === today)),
      month: sum(mine.filter((r) => r.day.startsWith(today.slice(0, 7)))),
      last: mine.find((r) => r.day === today)?.meta ?? mine.sort((a, b) => +b.updatedAt - +a.updatedAt)[0]?.meta ?? null,
      resetsInMinutes: minutesToMidnight(tzOf(provider)),
    };
  };
  const live = async (key: string, get: () => Promise<any>) => {
    if (!process.env[key]) return { live: null };
    try { return { live: await get() }; } catch (e) { return { liveError: errorText(e) }; }
  };

  const yt = counted("youtube");
  const serp = counted("search");
  const gem = counted("gemini");
  const opr = counted("openrouter");
  const red = counted("reddit");
  const apf = counted("apify");

  const [serpLive, apifyLive] = await Promise.all([
    live("SERPAPI_KEY", async () => {
      // account.json is free: it does not use up a search
      const a = await liveJson(`https://serpapi.com/account.json?api_key=${encodeURIComponent(process.env.SERPAPI_KEY!)}`);
      return {
        plan: a.plan_name, perMonth: a.searches_per_month, left: a.total_searches_left ?? a.plan_searches_left,
        usedThisMonth: a.this_month_usage, perHour: a.account_rate_limit_per_hour, lastHour: a.last_hour_searches,
      };
    }),
    live("APIFY_API_TOKEN", async () => {
      const d = (await liveJson("https://api.apify.com/v2/users/me/limits", { Authorization: `Bearer ${process.env.APIFY_API_TOKEN}` })).data ?? {};
      return {
        usedUsd: d.current?.monthlyUsageUsd, limitUsd: d.limits?.maxMonthlyUsageUsd,
        cycleStart: d.monthlyUsageCycle?.startAt, cycleEnd: d.monthlyUsageCycle?.endAt,
      };
    }),
  ]);

  return [
    {
      id: "youtube", name: "YouTube Data API", keySet: Boolean(process.env.YOUTUBE_API_KEY), counted: yt,
      unit: "quota units", limit: 10_000, left: Math.max(0, 10_000 - yt.today.units), period: "day",
      resets: "Daily at midnight Pacific Time.",
      notes: "Each search costs 100 units, so 10,000 units is about 100 searches a day. Google has no API to read your real usage, so this counts only calls made by this app. Check the Google Cloud console quota page for the exact number.",
      live: null,
    },
    {
      id: "search", name: "SerpAPI (Google search)", keySet: Boolean(process.env.SERPAPI_KEY), counted: serp,
      unit: "searches", period: "month", ...serpLive,
      resets: "Monthly, on your SerpAPI plan's renewal date.",
      notes: "The live numbers come from your SerpAPI account and include searches made anywhere with this key. Free plan: 100 searches a month.",
    },
    {
      id: "reddit", name: "Reddit API", keySet: Boolean(process.env.REDDIT_CLIENT_ID), counted: red,
      unit: "requests", period: "minute",
      resets: "Rolling window. Reddit reports the seconds until the window resets on each response.",
      notes: "Free tier: about 100 requests a minute per app, for non-commercial use. 'Last seen' is what Reddit reported on this app's most recent call.",
      live: null,
    },
    {
      id: "gemini", name: "Gemini API", keySet: Boolean(process.env.GEMINI_API_KEY), counted: gem,
      unit: "tokens", period: "day", model: geminiModel(),
      resets: "Requests per day reset at midnight Pacific Time; per-minute limits roll every minute.",
      notes: "Limits depend on the model and your tier (free or paid). See the rate-limit page in Google AI Studio. Tokens and requests here are counted from this app's calls.",
      live: null,
    },
    {
      id: "openrouter", name: "OpenRouter (free models only)", keySet: Boolean(process.env.OPENROUTER_API_KEY), counted: opr,
      unit: "requests", period: "day", model: (opr.last as any)?.model ?? "rotates through free models",
      resets: "Free daily allowance resets at midnight UTC; per-minute limits roll every minute.",
      notes: "Only models ending in :free and priced $0 are ever called. When one hits its limit the next free model takes over. Free tier: about 50 requests a day, or about 1,000 after a one-time $10 credit purchase. When set, this key is used for sorting instead of Gemini.",
      live: null,
    },
    {
      id: "apify", name: "Apify", keySet: Boolean(process.env.APIFY_API_TOKEN), counted: apf,
      unit: "actor runs", period: "month", actor: apifyActor(), ...apifyLive,
      resets: "Monthly, at the end of your Apify billing cycle (shown below when the key is set).",
      notes: "Apify bills in US dollars for compute and results, not tokens. The live spend comes from your Apify account and includes runs made outside this app.",
    },
  ];
}

// LAN=on also lets devices on your private network (192.168.x, 10.x, 172.16-31.x) open the console
const LAN = process.env.LAN === "on";
const LOCAL_HOST = LAN
  ? /^(127\.0\.0\.1|localhost|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?$/
  : /^(127\.0\.0\.1|localhost)(:\d+)?$/;
const LOCAL_ORIGIN = LAN
  ? /^http:\/\/(127\.0\.0\.1|localhost|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?$/
  : /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;
// PUBLIC_HOST = your server's domain(s), comma list; on those the console asks for the admin or viewer sign-in
const hostOf = (h: string) => h.replace(/:\d+$/, "").toLowerCase();
const sha = (v: string) => createHash("sha256").update(v).digest();

// ADMIN_USER/VIEWER_USER are their own settings, never taken from PUBLIC_HOST; blank user = any username
function signedIn(auth: string | undefined, userVar: string, passVar: string) {
  const want = process.env[passVar] || "";
  if (!want || !auth?.startsWith("Basic ")) return false;
  const [user, ...rest] = Buffer.from(auth.slice(6), "base64").toString("utf8").split(":");
  const userOk = timingSafeEqual(sha(user), sha(process.env[userVar] || user));
  return timingSafeEqual(sha(rest.join(":")), sha(want)) && userOk;
}

type Headers = { host?: string; origin?: string; authorization?: string };

// The page at /admin calls /admin/api/*, so the server can tell it from the view-only page at /, which calls /api/admin/*
export const rewriteUrl = (req: { url?: string }) => (req.url ?? "/").replace(/^\/admin\/api\//, "/api/admin/");

// 0 = let through, otherwise the status code to refuse with.
// admin = the request came through /admin: admin sign-in only. Otherwise admin or viewer may sign in.
export function gate(headers: Headers, admin: boolean): 0 | 401 | 403 {
  const publicHosts = (process.env.PUBLIC_HOST || "").split(",").map((h) => hostOf(h.trim())).filter(Boolean);
  const { host = "", origin } = headers;
  if (publicHosts.includes(hostOf(host))) {
    if (origin && !publicHosts.includes(URL.canParse(origin) ? new URL(origin).hostname : "")) return 403;
    if (signedIn(headers.authorization, "ADMIN_USER", "ADMIN_PASSWORD")) return 0;
    return !admin && signedIn(headers.authorization, "VIEWER_USER", "VIEWER_PASSWORD") ? 0 : 401;
  }
  return LOCAL_HOST.test(host) && (!origin || LOCAL_ORIGIN.test(origin)) ? 0 : 403;
}

const INTERNAL: Prisma.MentionWhereInput = { entity: { workspace: { slug: "internal" } } };

const hint = (value: string, secret: boolean) =>
  !value ? "" : !secret ? value : value.length > 8 ? `••••${value.slice(-4)}` : "••••";

async function saveEnv(updates: Record<string, string>) {
  let text = await readFile(ENV_FILE, "utf8").catch(() => "");
  for (const [name, value] of Object.entries(updates)) {
    const line = `${name}=${value}`;
    const existing = new RegExp(`^${name}=.*$`, "m");
    text = existing.test(text) ? text.replace(existing, () => line) : `${text.replace(/\s*$/, "")}\n${line}\n`;
    process.env[name] = value;
  }
  await writeFile(ENV_FILE, text);
}

function redisUp(): Promise<boolean> {
  const url = new URL(process.env.REDIS_URL || "redis://127.0.0.1:6379");
  return new Promise((resolve) => {
    const socket = connect(Number(url.port || 6379), url.hostname);
    const done = (ok: boolean) => { resolve(ok); socket.destroy(); };
    socket.setTimeout(1000, () => done(false));
    socket.once("error", () => done(false));
    socket.once("connect", () => socket.write("PING\r\n"));
    socket.once("data", (d) => done(d.toString().startsWith("+PONG")));
  });
}

// adapters throw "youtube 400: {json body}"; keep the source and the provider's own message
function errorText(e: unknown) {
  const msg = String((e as Error)?.message ?? e);
  const reason = msg.match(/"message"\s*:\s*"([^"]+)"/)?.[1] ?? msg.match(/"error"\s*:\s*"([^"]+)"/)?.[1];
  return (reason ? `${msg.slice(0, msg.indexOf(":"))}: ${reason}` : msg).slice(0, 500);
}

function parseRules(body: any): { context: string; categories: Category[] } | string {
  const context = typeof body?.context === "string" ? body.context.trim() : "";
  if (context.length > 1000) return "Keep the brand description under 1,000 characters.";
  if (!Array.isArray(body?.categories)) return "Categories must be a list.";
  if (body.categories.length > 20) return "Use at most 20 categories.";
  const seen = new Set<string>();
  const categories: Category[] = [];
  for (const c of body.categories) {
    const name = typeof c?.name === "string" ? c.name.trim() : "";
    const description = typeof c?.description === "string" ? c.description.trim() : "";
    if (!name) continue;
    const key = name.toLowerCase();
    if (name.length > 40) return `Keep category names under 40 characters ("${name.slice(0, 40)}…").`;
    if (description.length > 300) return `The description for "${name}" is over 300 characters.`;
    if (key === OTHER.toLowerCase() || key === OFF_TOPIC.toLowerCase()) return `"${name}" is added automatically. Use a different name.`;
    if (seen.has(key)) return `"${name}" is listed twice.`;
    seen.add(key);
    categories.push({ name, description });
  }
  return { context, categories };
}

// It writes secrets and spends API quota: localhost/LAN only, or PUBLIC_HOST behind ADMIN_PASSWORD.
export function registerAdmin(app: FastifyInstance) {
  app.addHook("onRequest", async (req, reply) => {
    // the matched route, not the typed URL: /%61dmin also reaches /admin
    const route = req.routeOptions.url ?? "";
    if (route !== "/" && !route.startsWith("/admin") && !route.startsWith("/api/admin")) return;
    const admin = route.startsWith("/admin") || req.originalUrl.startsWith("/admin/api/");
    const refused = gate(req.headers, admin);
    if (refused === 401) {
      // separate realms, so the browser keeps the two sign-ins apart
      const realm = admin ? "Social Listener admin" : "Social Listener";
      return reply.code(401).header("WWW-Authenticate", `Basic realm="${realm}"`).send({ error: `Sign in with the ${admin ? "admin" : "viewer"} password.` });
    }
    if (refused) return reply.code(403).send({ error: "This address isn't allowed. Add it to PUBLIC_HOST." });
    // every POST fetches, spends quota or changes settings
    if (!admin && req.method !== "GET" && req.method !== "HEAD") {
      return reply.code(403).send({ error: "Not allowed: this page is view-only. Admins can do this at /admin." });
    }
    // JSON forces a CORS preflight, so another website can't trigger these with a plain form post
    if (req.method === "POST" && !req.headers["content-type"]?.startsWith("application/json")) {
      return reply.code(415).send({ error: "Send JSON." });
    }
  });

  for (const path of ["/", "/admin", "/admin/"]) {
    app.get(path, async (_req, reply) => reply.type("text/html; charset=utf-8").send(await readFile(PAGE, "utf8")));
  }

  app.get("/api/admin/status", async () => {
    const [db, redis] = await Promise.all([prisma.$queryRaw`SELECT 1`.then(() => true, () => false), redisUp()]);
    const ws = db
      ? await prisma.workspace.findUnique({
          where: { slug: "internal" },
          select: { aiContext: true, categories: true, excludes: true, targets: true, fetchFrom: true, fetchTo: true, skipDupUrls: true, fetchDays: true,
            smartTags: true, smartTagsAt: true, smartTagLimit: true, smartOn: true, commentPosts: true, deepPosts: true, ownProfiles: true, ownPosts: true,
            entities: { select: { id: true, name: true, terms: true, variants: true }, take: 1 } },
        })
      : null;
    return {
      db,
      redis,
      entity: ws?.entities[0] ?? null,
      rules: ws ? { context: ws.aiContext, categories: ws.categories } : null,
      excludes: ws?.excludes ?? [],
      targets: ws?.targets ?? [],
      fetch: {
        from: ws?.fetchFrom?.toISOString().slice(0, 10) ?? "",
        to: ws?.fetchTo?.toISOString().slice(0, 10) ?? "",
        skipDupUrls: ws?.skipDupUrls ?? true,
        days: ws?.fetchDays ?? null,
      },
      smart: {
        on: ws?.smartOn ?? true,
        tags: ws?.smartTags ?? [],
        at: ws?.smartTagsAt ?? null,
        limit: ws?.smartTagLimit ?? 5,
      },
      commentPosts: ws?.commentPosts ?? 10,
      ownProfiles: ws?.ownProfiles ?? [],
      ownPosts: ws?.ownPosts ?? 5,
      intents: INTENTS,
      deepPosts: ws?.deepPosts ?? 5,
      gemini: { ready: aiReady(), model: aiModel() },
      keys: KEYS.map((k) => {
        const value = process.env[k.name] ?? "";
        return { ...k, set: Boolean(value), hint: hint(value, k.secret) };
      }),
      sources: [...SOURCES].map(([name, s]) => ({ name, ready: s.needs.every((n) => process.env[n]) })),
    };
  });

  // body: { KEY: "new value" } to set, { KEY: "" } to clear; keys not in the list are ignored
  app.post<{ Body: Record<string, unknown> }>("/api/admin/keys", async (req, reply) => {
    const updates: Record<string, string> = {};
    for (const { name } of KEYS) {
      const raw = req.body?.[name];
      if (typeof raw !== "string") continue;
      const value = raw.trim();
      if (/[\r\n#]/.test(value)) return reply.code(400).send({ error: `${name} cannot contain line breaks or #.` });
      updates[name] = value;
    }
    await saveEnv(updates);
    return { saved: Object.keys(updates) };
  });

  app.post<{ Params: { source: string }; Body: { term?: string } }>("/api/admin/test/:source", async (req, reply) => {
    const s = SOURCES.get(req.params.source);
    if (!s) return reply.code(404).send({ error: "Unknown source." });
    const term = req.body?.term?.trim() || "Zypp Electric";
    const started = Date.now();
    try {
      const items = await s.adapter.fetch([term]);
      return { term, count: items.length, ms: Date.now() - started, items: items.slice(0, 5).map(({ raw, ...m }) => m) };
    } catch (e) {
      return reply.code(502).send({ error: errorText(e) });
    }
  });

  app.post<{ Params: { source: string } }>("/api/admin/ingest/:source", async (req, reply) => {
    const s = SOURCES.get(req.params.source);
    if (!s) return reply.code(404).send({ error: "Unknown source." });
    const started = Date.now();
    try {
      return { ...(await ingest(s.adapter)), ms: Date.now() - started };
    } catch (e) {
      return reply.code(502).send({ error: errorText(e) });
    }
  });

  // one click: every source with keys, then own accounts' and posts' comments, then AI sorting.
  // each step fails on its own (a blocked or broken API is reported and skipped, the rest still run)
  // body: { days?: 1 | 7 | 30 ... | null, terms?: string[], paid?: boolean }
  //   days: null = any time, missing = the saved Fetch settings
  //   terms: what to look for; replaces the brand's search terms (kept for later fetches)
  //   paid: false skips the Apify sources and comment reading, which cost money
  app.post<{ Body: { days?: unknown; terms?: unknown; paid?: unknown } }>("/api/admin/fetch-all", async (req, reply) => {
    const days = req.body?.days;
    if (days !== undefined && days !== null && !(Number.isInteger(days) && (days as number) >= 1 && (days as number) <= 3650)) {
      return reply.code(400).send({ error: "days must be a whole number from 1 to 3650, or null for any time." });
    }
    const raw = req.body?.terms;
    if (raw !== undefined) {
      const terms = Array.isArray(raw) ? [...new Set(raw.map((t) => String(t).trim()).filter(Boolean))] : [];
      if (!terms.length || terms.length > 20 || terms.some((t) => t.length < 2 || t.length > 60)) {
        return reply.code(400).send({ error: "Enter 1 to 20 words or names, each 2 to 60 characters." });
      }
      const entity = await prisma.entity.findFirst({ where: { workspace: { slug: "internal" } }, orderBy: { id: "asc" } });
      if (!entity) return reply.code(404).send({ error: "No brand found. Run pnpm seed." });
      await prisma.entity.update({ where: { id: entity.id }, data: { terms } });
    }
    const paid = req.body?.paid !== false;
    const win = days === undefined ? undefined : { days: days as number | null };
    const started = Date.now();
    const step = async (name: string, work: () => Promise<unknown>) => {
      try { return { name, ok: true, result: await work() }; } catch (e) { return { name, ok: false, error: errorText(e) }; }
    };
    const steps = [];
    for (const [name, s] of SOURCES) {
      if (!paid && s.needs.includes("APIFY_API_TOKEN")) continue;
      if (s.needs.every((n) => process.env[n])) steps.push(await step(name, () => ingest(s.adapter, undefined, win)));
    }
    if (paid && (process.env.APIFY_API_TOKEN || process.env.YOUTUBE_API_KEY)) {
      steps.push(await step("your accounts", () => scanOwnProfiles(win)));
      steps.push(await step("comments", () => scanComments(undefined, win)));
    }
    const ws = await prisma.workspace.findUnique({ where: { slug: "internal" } });
    if (ws && aiReady()) {
      steps.push(await step("ai sorting", async () => {
        const r = await classifyWorkspace(ws.id);
        if (r.error) throw new Error(r.error);
        return r;
      }));
    }
    return { steps, ms: Date.now() - started };
  });

  app.post("/api/admin/rules", async (req, reply) => {
    const rules = parseRules(req.body);
    if (typeof rules === "string") return reply.code(400).send({ error: rules });
    await prisma.workspace.update({
      where: { slug: "internal" },
      data: { aiContext: rules.context, categories: rules.categories },
    });
    return rules;
  });

  // body: { excludes: ["kaashseakash.com", "instagram.com/kaashseakash", ...] }
  // also deletes already-stored mentions that come from these pages
  app.post<{ Body: { excludes?: unknown } }>("/api/admin/exclusions", async (req, reply) => {
    const list = req.body?.excludes;
    if (!Array.isArray(list)) return reply.code(400).send({ error: "Exclusions must be a list." });
    const excludes = [...new Set(list.map((x) => String(x).trim()).filter(Boolean))];
    if (excludes.length > 200) return reply.code(400).send({ error: "Use at most 200 exclusions." });
    const bad = excludes.find((x) => x.length > 300 || /\s/.test(x));
    if (bad) return reply.code(400).send({ error: `"${bad.slice(0, 60)}" is not a valid page or domain (no spaces, under 300 characters).` });

    const ws = await prisma.workspace.update({ where: { slug: "internal" }, data: { excludes } });
    const stored = await prisma.mention.findMany({
      where: { entity: { workspaceId: ws.id } },
      select: { id: true, url: true, author: true, raw: true, source: { select: { name: true } } },
    });
    const ownIds = stored
      .filter((m) => {
        const raw = m.raw as any;
        const authorUrl =
          m.source.name === "youtube" && raw?.snippet?.channelId ? `https://www.youtube.com/channel/${raw.snippet.channelId}`
          : m.source.name === "reddit" && m.author ? `https://www.reddit.com/user/${m.author}`
          : undefined;
        return isExcluded([m.url, authorUrl], excludes);
      })
      .map((m) => m.id);
    const { count } = await prisma.mention.deleteMany({ where: { id: { in: ownIds } } });
    return { excludes, removed: count };
  });

  app.get("/api/admin/usage", async () => ({ providers: await usageReport(), at: new Date().toISOString() }));

  app.post("/api/admin/gemini/check", async (_req, reply) => {
    try {
      return await checkGemini();
    } catch (e) {
      return reply.code(502).send({ error: errorText(e) });
    }
  });

  // redo: mark every mention unsorted first, then sort the newest 100; later clicks continue
  app.post<{ Body: { redo?: boolean } }>("/api/admin/classify", async (req, reply) => {
    const ws = await prisma.workspace.findUnique({ where: { slug: "internal" } });
    if (!ws) return reply.code(404).send({ error: "No internal workspace. Run pnpm seed." });
    const started = Date.now();
    try {
      if (req.body?.redo) {
        await prisma.mention.updateMany({ where: { entity: { workspaceId: ws.id } }, data: { classifiedAt: null } });
      }
      const result = await classifyWorkspace(ws.id);
      return { ...result, error: result.error && errorText(result.error), ms: Date.now() - started };
    } catch (e) {
      return reply.code(400).send({ error: errorText(e) });
    }
  });

  // days: 1 (today), 7, 30... a rolling window that wins over from/to; null = use the fixed dates
  app.post<{ Body: { from?: string; to?: string; skipDupUrls?: boolean; days?: number | null } }>("/api/admin/fetch-settings", async (req, reply) => {
    const from = parseDay(req.body?.from), to = parseDay(req.body?.to, true);
    if (from === "bad" || to === "bad") return reply.code(400).send({ error: "Dates must look like 2026-10-01." });
    if (from && to && from > to) return reply.code(400).send({ error: "The start date is after the end date." });
    const days = req.body?.days ?? null;
    if (days !== null && (!Number.isInteger(days) || days < 1 || days > 365)) {
      return reply.code(400).send({ error: "The window must be between 1 and 365 days." });
    }
    const ws = await prisma.workspace.update({
      where: { slug: "internal" },
      data: { fetchFrom: from, fetchTo: to, fetchDays: days, skipDupUrls: req.body?.skipDupUrls !== false },
      select: { fetchFrom: true, fetchTo: true, fetchDays: true, skipDupUrls: true },
    });
    return ws;
  });

  // reads comment sections of the newest posts not scanned yet; body: { posts?: number } (saved as the default)
  app.post<{ Body: { posts?: unknown } }>("/api/admin/comments/scan", async (req, reply) => {
    const posts = req.body?.posts === undefined ? undefined : Number(req.body.posts);
    if (posts !== undefined && (!Number.isInteger(posts) || posts < 1 || posts > 50)) {
      return reply.code(400).send({ error: "Scan between 1 and 50 posts at a time." });
    }
    if (posts !== undefined) await prisma.workspace.update({ where: { slug: "internal" }, data: { commentPosts: posts } });
    if (!process.env.APIFY_API_TOKEN && !process.env.YOUTUBE_API_KEY) {
      return reply.code(400).send({ error: "Add an Apify token (Instagram, Facebook) or a YouTube key first." });
    }
    const started = Date.now();
    return { ...(await scanComments(posts)), ms: Date.now() - started };
  });

  // how many busy unrelated posts get their full comments read per daily Instagram run (0 = off)
  app.post<{ Body: { posts?: unknown } }>("/api/admin/deep-posts", async (req, reply) => {
    const posts = Number(req.body?.posts);
    if (!Number.isInteger(posts) || posts < 0 || posts > 30) return reply.code(400).send({ error: "Use between 0 and 30 posts." });
    return prisma.workspace.update({ where: { slug: "internal" }, data: { deepPosts: posts }, select: { deepPosts: true } });
  });

  // spending blocker: current caps with what has been used against them
  app.get("/api/admin/limits", async () => {
    await ensureLimits();
    const limits = await prisma.limit.findMany();
    const rows = await prisma.usage.findMany({ where: { updatedAt: { gte: new Date(Date.now() - 40 * 864e5) } } });
    return limits
      .sort((a, b) => DEFAULT_LIMITS.findIndex((d) => d.provider === a.provider) - DEFAULT_LIMITS.findIndex((d) => d.provider === b.provider))
      .map((l) => {
        const today = dayKey(l.provider);
        const m = metricOf(l.provider);
        const mine = rows.filter((r) => r.provider === l.provider);
        return {
          ...l,
          unit: UNIT_LABEL[l.provider],
          usedToday: mine.filter((r) => r.day === today).reduce((a, r) => a + r[m], 0),
          usedMonth: mine.filter((r) => r.day.startsWith(today.slice(0, 7))).reduce((a, r) => a + r[m], 0),
        };
      });
  });

  // block: pause now whatever the caps say; unblock: resume, and if a cap stopped it, ignore caps until the next daily reset
  app.post<{ Params: { provider: string }; Body: { action?: string } }>("/api/admin/limits/:provider/toggle", async (req, reply) => {
    const provider = req.params.provider;
    if (!DEFAULT_LIMITS.some((d) => d.provider === provider)) return reply.code(404).send({ error: "Unknown provider." });
    const action = req.body?.action;
    if (action !== "block" && action !== "unblock") return reply.code(400).send({ error: 'Action must be "block" or "unblock".' });
    await ensureLimits();
    const current = await prisma.limit.findUniqueOrThrow({ where: { provider } });
    const resetAt = new Date(Date.now() + minutesToMidnight(tzOf(provider)) * 60_000);
    // unblocking your own pause just lifts the pause; caps are only waived when a cap was what blocked it
    const data = action === "block"
      ? { paused: true, overrideUntil: null }
      : current.paused ? { paused: false, overrideUntil: null } : { paused: false, overrideUntil: resetAt };
    return prisma.limit.update({
      where: { provider },
      data,
      select: { provider: true, paused: true, overrideUntil: true },
    });
  });

  // body: { limits: [{ provider, enabled, daily, monthly, usdMonthly }] }; empty number = no cap
  app.post<{ Body: { limits?: unknown } }>("/api/admin/limits", async (req, reply) => {
    const list = req.body?.limits;
    if (!Array.isArray(list)) return reply.code(400).send({ error: "Limits must be a list." });
    const known = new Set(DEFAULT_LIMITS.map((d) => d.provider));
    const cap = (v: unknown, max: number, float = false) => {
      if (v === null || v === undefined || v === "") return null;
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0 || n > max || (!float && !Number.isInteger(n))) throw new Error("bad");
      return n;
    };
    try {
      for (const l of list as any[]) {
        if (!known.has(l?.provider)) return reply.code(400).send({ error: `Unknown provider "${String(l?.provider).slice(0, 20)}".` });
        await prisma.limit.update({
          where: { provider: l.provider },
          data: {
            enabled: l.enabled !== false,
            daily: cap(l.daily, 1_000_000),
            monthly: cap(l.monthly, 10_000_000),
            usdMonthly: l.provider === "apify" ? cap(l.usdMonthly, 100_000, true) : null,
          },
        });
      }
    } catch {
      return reply.code(400).send({ error: "Limits must be whole numbers of 0 or more (dollars can have decimals), or empty for no cap." });
    }
    return { saved: list.length };
  });

  // your own accounts, whose comment sections are rider feedback: { profiles: [...], posts: 5 }
  app.post<{ Body: { profiles?: unknown; posts?: unknown } }>("/api/admin/own-profiles", async (req, reply) => {
    const raw = req.body?.profiles;
    if (!Array.isArray(raw)) return reply.code(400).send({ error: "Accounts must be a list." });
    const profiles = [...new Set(raw.map((x) => String(x).trim()).filter(Boolean))];
    const bad = profiles.find((p) => !parseOwnProfile(p));
    if (bad) {
      return reply.code(400).send({
        error: `"${bad.slice(0, 60)}" isn't an account link. Use instagram.com/handle, facebook.com/page or youtube.com/@handle (or youtube.com/channel/UC…).`,
      });
    }
    if (profiles.length > 20) return reply.code(400).send({ error: "Use at most 20 accounts." });
    const posts = Number(req.body?.posts ?? 5);
    if (!Number.isInteger(posts) || posts < 1 || posts > 30) return reply.code(400).send({ error: "Read between 1 and 30 posts per account." });
    return prisma.workspace.update({
      where: { slug: "internal" }, data: { ownProfiles: profiles, ownPosts: posts },
      select: { ownProfiles: true, ownPosts: true },
    });
  });

  app.post("/api/admin/own-profiles/scan", async (_req, reply) => {
    if (!process.env.APIFY_API_TOKEN && !process.env.YOUTUBE_API_KEY) {
      return reply.code(400).send({ error: "Add an Apify token (Instagram, Facebook) or a YouTube key first." });
    }
    const started = Date.now();
    return { ...(await scanOwnProfiles()), ms: Date.now() - started };
  });

  // Gemini suggests other spellings of the brand terms (a few hundred tokens)
  app.post("/api/admin/variants/suggest", async (_req, reply) => {
    const e = await prisma.entity.findFirst({ where: { workspace: { slug: "internal" } } });
    if (!e) return reply.code(404).send({ error: "No brand found. Run pnpm seed." });
    try {
      return await suggestVariants(e.id);
    } catch (err) {
      return reply.code(502).send({ error: errorText(err) });
    }
  });

  // body: { variants: ["Aakash Gupta", ...] } typed or edited by hand
  app.post<{ Body: { variants?: unknown } }>("/api/admin/variants", async (req, reply) => {
    const raw = req.body?.variants;
    if (!Array.isArray(raw)) return reply.code(400).send({ error: "Variants must be a list." });
    const variants = [...new Set(raw.map((v) => String(v).trim()).filter(Boolean))];
    const bad = variants.find((v) => v.length < 4 || v.length > 60);
    if (bad) return reply.code(400).send({ error: `"${bad.slice(0, 40)}" must be 4 to 60 characters, so it doesn't match random words.` });
    if (variants.length > 30) return reply.code(400).send({ error: "Use at most 30 variants." });
    const e = await prisma.entity.findFirst({ where: { workspace: { slug: "internal" } } });
    if (!e) return reply.code(404).send({ error: "No brand found. Run pnpm seed." });
    await prisma.entity.update({ where: { id: e.id }, data: { variants } });
    return { variants };
  });

  // smart fetch: Gemini picks the deeper hashtags now (costs a few hundred tokens, no Apify run)
  app.post("/api/admin/smart-tags/suggest", async (_req, reply) => {
    const ws = await prisma.workspace.findUnique({ where: { slug: "internal" } });
    if (!ws) return reply.code(404).send({ error: "No internal workspace. Run pnpm seed." });
    try {
      return await suggestTags(ws.id);
    } catch (e) {
      return reply.code(502).send({ error: errorText(e) });
    }
  });

  // manual edits: { tags: ["evindia", ...], limit: 5, on: true }
  app.post<{ Body: { tags?: unknown; limit?: unknown; on?: unknown } }>("/api/admin/smart-tags", async (req, reply) => {
    const raw = req.body?.tags;
    if (!Array.isArray(raw)) return reply.code(400).send({ error: "Tags must be a list." });
    const limit = Number(req.body?.limit ?? 5);
    if (!Number.isInteger(limit) || limit < 0 || limit > 20) return reply.code(400).send({ error: "Use between 0 and 20 smart tags." });
    const tags = [...new Set(raw.map((t) => toTag(String(t))).filter((t) => t && t.length <= 50))].slice(0, 20);
    const ws = await prisma.workspace.update({
      where: { slug: "internal" },
      data: { smartTags: tags, smartTagLimit: limit, smartOn: req.body?.on !== false },
      select: { smartTags: true, smartTagLimit: true, smartOn: true },
    });
    return ws;
  });

  // body: { targets: ["#evindia", "instagram.com/someprofile", "yourstory.com", "battery swapping"] }
  // re-marks stored mentions so the priority flag matches the new list
  app.post<{ Body: { targets?: unknown } }>("/api/admin/targets", async (req, reply) => {
    const list = req.body?.targets;
    if (!Array.isArray(list)) return reply.code(400).send({ error: "Targets must be a list." });
    const targets = [...new Set(list.map((x) => String(x).trim()).filter(Boolean))];
    if (targets.length > 200) return reply.code(400).send({ error: "Use at most 200 targets." });
    const bad = targets.find((x) => x.length > 300 || (x.startsWith("#") && /\s/.test(x)) || (x.includes("/") && /\s/.test(x)));
    if (bad) return reply.code(400).send({ error: `"${bad.slice(0, 60)}" is not valid: hashtags and links cannot contain spaces.` });

    const ws = await prisma.workspace.update({ where: { slug: "internal" }, data: { targets } });
    const stored = await prisma.mention.findMany({
      where: { entity: { workspaceId: ws.id } },
      select: { id: true, url: true, author: true, title: true, snippet: true, raw: true, source: { select: { name: true } } },
    });
    const hit = stored
      .filter((m) => matchTargets({ ...m, authorUrl: authorUrlOf(m) }, targets).length > 0)
      .map((m) => m.id);
    await prisma.mention.updateMany({ where: { entity: { workspaceId: ws.id }, id: { notIn: hit } }, data: { priority: false } });
    await prisma.mention.updateMany({ where: { id: { in: hit } }, data: { priority: true } });
    return { targets, prioritized: hit.length };
  });

  // ?category=Name | __unsorted | __priority, &from=YYYY-MM-DD&to=YYYY-MM-DD (by publish date, else found date)
  // dashboard numbers for the last `days` days (0 = all time). Leaves out "Not about us" mentions, and in a
  // time window leaves out undated ones, whose real age is unknown (old pages found today would look new)
  app.get<{ Querystring: { days?: string } }>("/api/admin/overview", async (req) => {
    const days = Math.min(Math.max(Number(req.query.days ?? 30) || 0, 0), 3650);
    const now = Date.now();
    const since = days ? now - days * 864e5 : 0;
    // shortcut: buckets in memory over every stored mention, fine for tens of thousands; move to SQL beyond that
    const rows = await prisma.mention.findMany({
      where: INTERNAL,
      select: { id: true, title: true, snippet: true, matched: true, author: true, category: true, publishedAt: true, discoveredAt: true, sentiment: true, kind: true, isRider: true, topic: true, url: true, intent: true },
    });
    const at = (r: (typeof rows)[number]) => +(r.publishedAt ?? r.discoveredAt);
    const about = rows.filter((r) => r.category !== OFF_TOPIC);
    const dated = days ? about.filter((r) => r.publishedAt) : about;
    const inWin = dated.filter((r) => at(r) >= since && at(r) <= now);
    const prev = days ? dated.filter((r) => at(r) >= since - days * 864e5 && at(r) < since).length : null;
    const count = (f: (r: (typeof rows)[number]) => boolean) => inWin.filter(f).length;
    const top = (key: (r: (typeof rows)[number]) => string | null, n = 6) =>
      [...inWin.reduce((m, r) => { const k = key(r); if (k) m.set(k, (m.get(k) ?? 0) + 1); return m; }, new Map<string, number>())]
        .sort((a, b) => b[1] - a[1]).slice(0, n).map(([name, value]) => ({ name, value }));

    // one bucket per day for windows up to 90 days, else per week
    const span = days || Math.max(1, Math.ceil((now - Math.min(now, ...inWin.map(at))) / 864e5));
    const step = (span > 90 ? 7 : 1) * 864e5;
    const start = Math.floor((now - span * 864e5) / step) * step;
    const series = Array.from({ length: Math.floor((now - start) / step) + 1 }, (_, i) => ({ t: start + i * step, positive: 0, neutral: 0, negative: 0 }));
    for (const r of inWin) {
      const b = series[Math.floor((at(r) - start) / step)];
      if (b && (r.sentiment === "positive" || r.sentiment === "neutral" || r.sentiment === "negative")) b[r.sentiment]++;
    }

    return {
      days,
      kpis: {
        mentions: inWin.length, previous: prev, comments: count((r) => r.kind === "comment"),
        riders: count((r) => r.isRider === true), sorted: count((r) => r.sentiment != null),
        negative: count((r) => r.sentiment === "negative"), positive: count((r) => r.sentiment === "positive"),
        offTopic: rows.length - about.length, undated: about.length - dated.length,
      },
      series, bucket: step === 864e5 ? "day" : "week",
      issues: top((r) => (r.sentiment === "negative" ? r.topic : null)),
      intents: top((r) => (r.intent && r.intent !== "no feedback" ? r.intent : null)),
      platforms: top((r) => platformName(r.url), 8),
      // channel cards: counts plus the newest five posts or comments on each channel
      channels: ["instagram", "facebook", "youtube", "linkedin", "x", "reddit", "threads", "web"].map((name) => {
        const list = inWin.filter((r) => platformName(r.url) === name).sort((a, b) => at(b) - at(a));
        return {
          name, count: list.length,
          positive: list.filter((r) => r.sentiment === "positive").length,
          negative: list.filter((r) => r.sentiment === "negative").length,
          items: list.slice(0, 5).map((r) => ({
            id: r.id, title: (r.title ?? "").slice(0, 220), snippet: (r.snippet ?? "").slice(0, 400), matched: r.matched,
            author: r.author, url: r.url, kind: r.kind,
            sentiment: r.sentiment, at: new Date(at(r)).toISOString(),
          })),
        };
      }).filter((c) => c.count),
    };
  });

  app.get<{ Querystring: ListQuery }>("/api/admin/mentions", async (req) => {
    const where = listWhere(req.query);
    // chip counts follow every filter except the category chip itself, so they match the table
    const base = listWhere({ ...req.query, category: undefined });
    const [inView, viewUnsorted, viewPriority] = await Promise.all([
      prisma.mention.count({ where: base }),
      prisma.mention.count({ where: { AND: [base, { classifiedAt: null }] } }),
      prisma.mention.count({ where: { AND: [base, { priority: true }] } }),
    ]);
    const [total, unsorted, priority, groups, items, shown, feelings, intents, comments] = await Promise.all([
      prisma.mention.count({ where: INTERNAL }),
      prisma.mention.count({ where: { ...INTERNAL, classifiedAt: null } }),
      prisma.mention.count({ where: { ...INTERNAL, priority: true } }),
      prisma.mention.groupBy({ by: ["category"], where: { AND: [base, { classifiedAt: { not: null } }] }, _count: { _all: true } }),
      prisma.mention.findMany({
        where,
        orderBy: orderOf(req.query),
        take: 50,
        omit: { raw: true },
        include: { source: { select: { name: true } } },
      }),
      prisma.mention.count({ where }),
      // breakdowns of the comments: the feedback summary chips
      prisma.mention.groupBy({ by: ["sentiment"], where: { ...INTERNAL, kind: "comment", classifiedAt: { not: null } }, _count: { _all: true } }),
      prisma.mention.groupBy({ by: ["intent"], where: { ...INTERNAL, kind: "comment", classifiedAt: { not: null } }, _count: { _all: true } }),
      prisma.mention.count({ where: { ...INTERNAL, kind: "comment" } }),
    ]);
    return {
      total,
      unsorted,
      priority,
      shown,
      comments,
      view: { all: inView, unsorted: viewUnsorted, priority: viewPriority },
      sentiments: feelings.map((g) => ({ value: g.sentiment, count: g._count._all })),
      intents: intents.map((g) => ({ value: g.intent, count: g._count._all })).sort((a, b) => b.count - a.count),
      counts: groups.map((g) => ({ category: g.category, count: g._count._all })).sort((a, b) => b.count - a.count),
      items,
    };
  });

  app.get<{ Querystring: ListQuery }>("/api/admin/export.csv", async (req, reply) => {
    const rows = await prisma.mention.findMany({
      where: listWhere(req.query),
      orderBy: orderOf(req.query),
      take: 10_000, // shortcut: one request holds the whole file, page it if exports grow past this
      omit: { raw: true },
      include: { source: { select: { name: true } } },
    });
    const head = ["type", "platform", "text", "author", "sentiment", "intent", "topic", "rider", "feedback summary",
      "category", "link", "on post", "published", "found", "priority", "matched"];
    const body = rows.map((m) => [
      m.kind, platformName(m.url), m.title, m.author, m.sentiment, m.intent, m.topic,
      m.isRider == null ? "" : m.isRider ? "yes" : "no", m.reason, m.category, m.url, m.parentUrl,
      m.publishedAt?.toISOString(), m.discoveredAt.toISOString(), m.priority ? "yes" : "", m.matched.join("; "),
    ].map(csvCell).join(","));
    const name = `mentions-${new Date().toISOString().slice(0, 10)}.csv`;
    return reply
      .type("text/csv; charset=utf-8")
      .header("Content-Disposition", `attachment; filename="${name}"`)
      .send("﻿" + [head.join(","), ...body].join("\r\n")); // BOM so Excel reads UTF-8
  });
}

// show: comments (default, individual feedback) | posts | all; sentiment, intent, platform narrow it further
type ListQuery = {
  category?: string; from?: string; to?: string; sort?: string;
  show?: string; sentiment?: string; intent?: string; platform?: string;
};

const PLATFORM_HOSTS: Record<string, string> = {
  instagram: "instagram.com", facebook: "facebook.com", youtube: "youtu", reddit: "reddit.com",
  x: "x.com", linkedin: "linkedin.com", threads: "threads.net",
};
export const platformName = (url: string) =>
  Object.entries(PLATFORM_HOSTS).find(([, h]) => url.includes(h))?.[0] ?? "web";

// posted = newest post first (undated last); found = newest fetch first; default = ★ targets first, then newest found
function orderOf(q: ListQuery): Prisma.MentionOrderByWithRelationInput[] {
  // default: newest posted first, so the current issues are on top (undated items go last)
  if (q.sort === "found") return [{ discoveredAt: "desc" }];
  if (q.sort === "targets") return [{ priority: "desc" }, { publishedAt: { sort: "desc", nulls: "last" } }, { discoveredAt: "desc" }];
  return [{ publishedAt: { sort: "desc", nulls: "last" } }, { discoveredAt: "desc" }];
}

export function listWhere(q: ListQuery): Prisma.MentionWhereInput {
  const c = q.category;
  const cat: Prisma.MentionWhereInput = !c ? {} : c === "__unsorted" ? { classifiedAt: null }
    : c === "__priority" ? { priority: true } : { category: c, classifiedAt: { not: null } };
  const from = parseDay(q.from), to = parseDay(q.to, true);
  const range = { ...(from instanceof Date ? { gte: from } : {}), ...(to instanceof Date ? { lte: to } : {}) };
  // a date range only counts posts with a real publish date; "Not about us" is hidden unless picked
  const dated: Prisma.MentionWhereInput = Object.keys(range).length ? { publishedAt: range } : {};
  // SQL's NOT (category = x) also drops rows with no category, i.e. every mention the AI hasn't sorted yet
  const relevant: Prisma.MentionWhereInput = c === OFF_TOPIC ? {} : { OR: [{ category: null }, { NOT: { category: OFF_TOPIC } }] };
  const shown: Prisma.MentionWhereInput = q.show === "posts" ? { kind: "post" } : q.show === "all" ? {} : { kind: "comment" };
  const feel: Prisma.MentionWhereInput = q.sentiment ? { sentiment: q.sentiment } : {};
  const want: Prisma.MentionWhereInput = q.intent ? { intent: q.intent } : {};
  const host = q.platform && PLATFORM_HOSTS[q.platform];
  const where: Prisma.MentionWhereInput = host ? { url: { contains: host } } : {};
  return { AND: [INTERNAL, cat, relevant, dated, shown, feel, want, where] };
}

// "2026-10-01" -> start of that day UTC (or end of day for a range end); "" -> null
function parseDay(s: unknown, endOfDay = false): Date | null | "bad" {
  if (s === undefined || s === null || s === "") return null;
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return "bad";
  const d = new Date(`${s}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}Z`);
  return Number.isNaN(d.getTime()) ? "bad" : d;
}

// quote every cell; a leading = + - @ would run as a formula in Excel, so neutralise it
function csvCell(v: unknown) {
  let s = v == null ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

function authorUrlOf(m: { author: string | null; raw: unknown; source: { name: string } }) {
  const raw = m.raw as any;
  if (m.source.name === "youtube" && raw?.snippet?.channelId) return `https://www.youtube.com/channel/${raw.snippet.channelId}`;
  if (m.source.name === "reddit" && m.author) return `https://www.reddit.com/user/${m.author}`;
  if (m.source.name === "apify") return toMention(raw)?.authorUrl;
  return undefined;
}

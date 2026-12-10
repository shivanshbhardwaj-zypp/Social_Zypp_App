import type { Prisma } from "@prisma/client";
import { prisma } from "./ingest";

// YouTube and Gemini quotas reset at midnight Pacific, so they are counted by the Pacific day
const TZ: Record<string, string> = { youtube: "America/Los_Angeles", gemini: "America/Los_Angeles" };
export const tzOf = (provider: string) => TZ[provider] ?? "UTC";
export const dayKey = (provider: string, d = new Date()) => d.toLocaleDateString("en-CA", { timeZone: tzOf(provider) });

export function minutesToMidnight(tz: string, d = new Date()) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(d).map((x) => [x.type, x.value]),
  );
  return 24 * 60 - (Number(p.hour) * 60 + Number(p.minute));
}

// which counter a provider's caps apply to
export const metricOf = (provider: string) => (provider === "youtube" || provider === "search" ? "units" : "requests");
export const UNIT_LABEL: Record<string, string> = {
  youtube: "quota units", search: "searches", reddit: "requests", gemini: "requests", openrouter: "requests", meta: "requests", apify: "runs",
};

// pure decision: would `add` more go past a cap? returns the reason, or null when allowed
export function overBudget(
  lim: { enabled: boolean; daily: number | null; monthly: number | null },
  usedToday: number, usedMonth: number, add: number,
) {
  if (!lim.enabled) return null;
  if (lim.daily != null && usedToday + add > lim.daily) return `daily limit of ${lim.daily}`;
  if (lim.monthly != null && usedMonth + add > lim.monthly) return `monthly limit of ${lim.monthly}`;
  return null;
}

export class BudgetError extends Error {}

// starting caps, sized to the cheap setup: free quotas stay free, Apify can't run away
export const DEFAULT_LIMITS = [
  { provider: "youtube", daily: 9000, monthly: null, usdMonthly: null },
  { provider: "search", daily: null, monthly: 95, usdMonthly: null },
  { provider: "reddit", daily: 3000, monthly: null, usdMonthly: null },
  { provider: "gemini", daily: 500, monthly: null, usdMonthly: null },
  { provider: "meta", daily: 1000, monthly: null, usdMonthly: null }, // free; Graph API allows ~200 calls/hour
  { provider: "openrouter", daily: 45, monthly: null, usdMonthly: null }, // free tier: about 50 requests/day without credits
  { provider: "apify", daily: 25, monthly: 500, usdMonthly: 20 }, // one scheduled day (~10 runs) plus one manual "Fetch all" (~10); the $ cap is the hard ceiling
];

// creates missing caps only; never overwrites ones you changed
export async function ensureLimits() {
  await prisma.limit.createMany({ data: DEFAULT_LIMITS, skipDuplicates: true });
}

let apifySpend: { at: number; usd: number | null } | null = null;
async function apifyUsdThisMonth() {
  // shortcut: cached 10 minutes, so a burst of runs can overshoot the $ cap slightly; runs/day caps are exact
  if (apifySpend && Date.now() - apifySpend.at < 600_000) return apifySpend.usd;
  try {
    const res = await fetch("https://api.apify.com/v2/users/me/limits", {
      headers: { Authorization: `Bearer ${process.env.APIFY_API_TOKEN}` }, signal: AbortSignal.timeout(6000),
    });
    const usd = res.ok ? ((await res.json()) as any).data?.current?.monthlyUsageUsd ?? null : null;
    apifySpend = { at: Date.now(), usd };
  } catch {
    apifySpend = { at: Date.now(), usd: null }; // unknown spend never blocks; the counted caps still apply
  }
  return apifySpend.usd;
}

// Spending blocker: call before every paid provider call. Throws BudgetError when a cap is reached.
export async function checkBudget(provider: string, add = 1) {
  if (process.env.NODE_ENV === "test") return;
  const lim = await prisma.limit.findUnique({ where: { provider } });
  if (lim?.paused) throw new BudgetError(`Blocked: you paused ${provider} in the Spending blocker panel. Click Unblock there to resume.`);
  if (!lim?.enabled) return;
  if (lim.overrideUntil && lim.overrideUntil > new Date()) return; // unblocked by hand for today
  const today = dayKey(provider);
  const rows = await prisma.usage.findMany({ where: { provider, day: { startsWith: today.slice(0, 7) } } });
  const m = metricOf(provider);
  const usedToday = rows.filter((r) => r.day === today).reduce((a, r) => a + r[m], 0);
  const usedMonth = rows.reduce((a, r) => a + r[m], 0);
  const why = overBudget(lim, usedToday, usedMonth, add);
  if (why) {
    throw new BudgetError(`Blocked by spending limit: ${provider} reached its ${why} ${UNIT_LABEL[provider] ?? ""}. Change it in the Spending blocker panel.`);
  }
  if (provider === "apify" && lim.usdMonthly != null) {
    const usd = await apifyUsdThisMonth();
    if (usd != null && usd >= lim.usdMonthly) {
      throw new BudgetError(`Blocked by spending limit: Apify spent $${usd.toFixed(2)} this month, cap is $${lim.usdMonthly}. Change it in the Spending blocker panel.`);
    }
  }
}

// counting must never break a fetch, so failures are only logged
export async function recordUsage(
  provider: string,
  add: { units?: number; requests?: number; tokens?: number; meta?: Prisma.InputJsonValue } = {},
) {
  if (process.env.NODE_ENV === "test") return; // tests fake provider calls; keep them out of the real ledger
  const day = dayKey(provider);
  const units = add.units ?? 0, requests = add.requests ?? 1, tokens = add.tokens ?? 0;
  await prisma.usage
    .upsert({
      where: { provider_day: { provider, day } },
      create: { provider, day, units, requests, tokens, meta: add.meta },
      update: {
        units: { increment: units }, requests: { increment: requests }, tokens: { increment: tokens },
        ...(add.meta ? { meta: add.meta } : {}),
      },
    })
    .catch((e) => console.warn(`usage not recorded for ${provider}:`, (e as Error).message));
}

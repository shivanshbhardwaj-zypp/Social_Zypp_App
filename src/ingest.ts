import { PrismaClient, type Prisma } from "@prisma/client";
import type { Adapter, RawMention } from "./adapters/types";

export const prisma = new PrismaClient();

// also matches hashtag form: "Zypp Electric" matches "#zyppelectric"
const squash = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
// the text a mention is judged on. For search results only the post's own title counts, plus any
// #tag or @handle in the description: the rest of a description can quote comments or other posts
export const matchText = (m: { title?: string | null; snippet?: string | null; fromSearch?: boolean }) =>
  m.fromSearch
    ? `${m.title ?? ""} ${(m.snippet ?? "").match(/[#@][\p{L}\p{N}_.]+/gu)?.join(" ") ?? ""}`
    : `${m.title ?? ""} ${m.snippet ?? ""}`;

export const matchTerms = (text: string, terms: string[]) =>
  terms.filter((t) => text.toLowerCase().includes(t.toLowerCase()) || squash(text).includes(squash(t)));

// "https://www.Instagram.com/kaashseakash/?x=1" -> "instagram.com/kaashseakash"
const normalize = (u: string) =>
  u.trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/^www\./, "").replace(/[?#].*$/, "").replace(/\/+$/, "");

// Rules: a domain ("kaashseakash.com", also covers subdomains), a page and everything under it
// ("instagram.com/kaashseakash"), or a raw prefix ending in * ("linkedin.com/posts/akashg_*").
export function isExcluded(urls: (string | undefined)[], rules: string[]) {
  return urls.some((raw) => {
    if (!raw) return false;
    const url = normalize(raw);
    const host = url.split("/")[0];
    return rules.some((r) => {
      if (r.trim().endsWith("*")) return url.startsWith(normalize(r.trim().slice(0, -1)));
      const rule = normalize(r);
      if (!rule) return false;
      if (!rule.includes("/")) return host === rule || host.endsWith(`.${rule}`);
      return url === rule || url.startsWith(`${rule}/`);
    });
  });
}

// Targets: "#hashtag" matches the tag in the text, a link/profile/domain uses the exclusion rules
// on the post and author links, anything else is a word matched in the text.
export function matchTargets(m: { url?: string; authorUrl?: string; title?: string | null; snippet?: string | null }, targets: string[]) {
  const text = `${m.title ?? ""} ${m.snippet ?? ""}`.toLowerCase();
  return targets.filter((t) => {
    const x = t.trim().toLowerCase();
    if (!x) return false;
    if (x.startsWith("#")) return text.includes(x);
    if (x.includes("/") || x.includes(".") || x.endsWith("*")) return isExcluded([m.url, m.authorUrl], [t]);
    return text.includes(x);
  });
}

export function windowOf(ws: { fetchDays: number | null; fetchFrom: Date | null; fetchTo: Date | null }, now = new Date()) {
  if (!ws.fetchDays) return { fetchFrom: ws.fetchFrom, fetchTo: ws.fetchTo };
  // rolling: 1 = the last 24 hours, 2 = the last 48 hours, and so on
  const from = new Date(+now - ws.fetchDays * 864e5);
  return { fetchFrom: from, fetchTo: null };
}

// with a date window set, items without a date are skipped: "latest only" must not let years-old pages through
export const inRange = (d: Date | undefined | null, from?: Date | null, to?: Date | null) =>
  !d ? !from && !to : (!from || d >= from) && (!to || d <= to);

// Google result dates: "3 days ago", "Jan 5, 2023", or the same at the start of a snippet ("Jan 5, 2023 — ...")
export function parseWhen(s: unknown, now = new Date()): Date | undefined {
  if (typeof s !== "string" || !s.trim()) return undefined;
  const t = s.trim().split(/\s+[—–-]\s+/)[0].replace(/\.$/, "");
  const ago = t.match(/^(\d+)\s*(minute|min|hour|hr|day|week|month|year)s?\s+ago$/i);
  if (ago) {
    const n = Number(ago[1]), unit = ago[2].toLowerCase(), d = new Date(now);
    if (unit.startsWith("min")) d.setMinutes(d.getMinutes() - n);
    else if (unit.startsWith("h")) d.setHours(d.getHours() - n);
    else if (unit === "day") d.setDate(d.getDate() - n);
    else if (unit === "week") d.setDate(d.getDate() - 7 * n);
    else if (unit === "month") d.setMonth(d.getMonth() - n);
    else d.setFullYear(d.getFullYear() - n);
    return d;
  }
  if (/^yesterday$/i.test(t)) return new Date(+now - 864e5);
  if (t.length > 30 || !/\b(19|20)\d{2}\b/.test(t)) return undefined; // only short absolute dates with a year
  const d = new Date(t);
  return Number.isNaN(d.getTime()) || d > now ? undefined : d;
}

// a one-off window for a single fetch: days = 1, 7, 30... or null for any time; overrides the saved settings
export type FetchWindow = { days: number | null };

export async function loadEntities(override?: FetchWindow) {
  const entities = await prisma.entity.findMany({
    where: { active: true },
    include: {
      workspace: {
        select: {
          id: true, excludes: true, targets: true, fetchFrom: true, fetchTo: true, skipDupUrls: true,
          fetchDays: true, smartOn: true, smartTags: true, ownProfiles: true,
        },
      },
    },
  });
  // a rolling "last N days" window wins over fixed dates
  for (const e of entities) {
    Object.assign(e.workspace, windowOf(override ? { fetchDays: override.days, fetchFrom: null, fetchTo: null } : e.workspace));
  }
  return entities;
}
type Entities = Awaited<ReturnType<typeof loadEntities>>;

// onLeftovers receives the posts that mentioned nothing, so their comment sections can be read deeper
export async function ingest(adapter: Adapter, onLeftovers?: (posts: RawMention[]) => void, override?: FetchWindow) {
  const entities = await loadEntities(override);
  if (!entities.length) return { fetched: 0, matched: 0, skipped: 0 };

  // one provider call per unique term, shared by every workspace that tracks it;
  // Instagram (Apify) also actively reads the posts under every target hashtag
  // plus the deeper hashtags Gemini picked (smart fetch); posts from them still need a term or target match
  const tagTargets = adapter.name === "apify"
    ? entities.flatMap((e) => [
        ...e.workspace.targets.filter((t) => t.trim().startsWith("#")).map((t) => t.trim().slice(1)),
        ...(e.workspace.smartOn ? e.workspace.smartTags : []),
      ])
    : [];
  // the social-site search also searches every spelling variant (one Apify run covers all of them)
  const variants = adapter.name === "social" ? entities.flatMap((e) => e.variants) : [];
  const terms = [...new Set([...entities.flatMap((e) => e.terms), ...variants, ...tagTargets])];
  // ask providers only for the widest range every workspace agrees on; each workspace filters again below
  const all = entities.map((e) => e.workspace);
  const range = {
    from: all.every((w) => w.fetchFrom) ? new Date(Math.min(...all.map((w) => +w.fetchFrom!))) : undefined,
    to: all.every((w) => w.fetchTo) ? new Date(Math.max(...all.map((w) => +w.fetchTo!))) : undefined,
  };
  const items = await adapter.fetch(terms, range);
  const { matched, skipped, leftovers } = await saveItems(adapter.name, entities, items);
  onLeftovers?.(leftovers);
  return { fetched: items.length, matched, skipped };
}

// Comments are judged by who wrote them: one on your own post is kept (someone talking to you),
// your own reply is skipped. Posts are judged by their link and author as before.
export function excludedItem(m: RawMention, excludes: string[]) {
  return m.kind === "comment" ? isExcluded([m.authorUrl], excludes) : isExcluded([m.url, m.authorUrl], excludes);
}

// "🔥🔥", "@friend @friend2", "nice", "first" carry no feedback: drop them before they reach the table
export function isNoise(text: string) {
  const words = text
    .replace(/@[\w.]+/g, " ")
    .replace(/#[\p{L}\p{N}_]+/gu, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .match(/[\p{L}\p{N}]{2,}/gu) ?? [];
  const trivial = new Set(["nice", "wow", "super", "great", "good", "first", "awesome", "amazing", "op", "lit", "cool", "love", "best", "bro", "hi", "hello"]);
  return words.length < 2 && words.every((w) => trivial.has(w.toLowerCase()) || w.length < 4);
}

// which saved comments count: one that names you anywhere, or any real comment under a post about you
export function keepComment(m: RawMention, hits: string[]) {
  if (hits.length) return true;
  return Boolean(m.onBrandPost) && !isNoise(m.title ?? "");
}

// shared by every fetch and the comment scanner: exclusions, date window, term/target match, dedupe, save
export async function saveItems(sourceName: string, entities: Entities, items: RawMention[]) {
  const source = await prisma.source.upsert({
    where: { name: sourceName }, update: {}, create: { name: sourceName },
  });
  let matched = 0, skipped = 0;
  const relevant = new Set<RawMention>();
  for (const e of entities) {
    const ws = e.workspace;
    for (const m of items) {
      const hits = matchTerms(matchText(m), [...e.terms, ...e.variants]);
      const targetHits = matchTargets(m, ws.targets);
      if (hits.length || targetHits.length) relevant.add(m);
      // your own accounts' replies are not rider feedback
      const blocked = m.kind === "comment" ? [...ws.excludes, ...ws.ownProfiles] : ws.excludes;
      if (excludedItem(m, blocked) || !inRange(m.publishedAt, ws.fetchFrom, ws.fetchTo)) { skipped++; continue; }
      const keep = m.kind === "comment" ? keepComment(m, [...hits, ...targetHits]) : hits.length + targetHits.length > 0;
      if (!keep) continue;
      if (m.kind === "comment" && !hits.length && !targetHits.length) hits.push("on a post about you");
      // comments share their post's link, so the same-link check only applies to posts
      if (ws.skipDupUrls && m.kind !== "comment") {
        const twin = await prisma.mention.findFirst({
          where: { url: m.url, entity: { workspaceId: ws.id }, NOT: { sourceId: source.id, externalId: m.externalId } },
          select: { id: true },
        });
        if (twin) { skipped++; continue; }
      }
      await prisma.mention.upsert({
        where: { entityId_sourceId_externalId: { entityId: e.id, sourceId: source.id, externalId: m.externalId } },
        update: {},
        create: {
          entityId: e.id, sourceId: source.id, externalId: m.externalId,
          url: m.url, author: m.author, title: m.title, snippet: m.snippet,
          publishedAt: m.publishedAt, matched: [...hits, ...targetHits], priority: targetHits.length > 0,
          kind: m.kind ?? "post", parentUrl: m.parentUrl,
          // the post's text rides along in raw so Gemini can read the comment in context
          raw: (m.parentCaption ? { ...(m.raw as object), parentCaption: m.parentCaption.slice(0, 600) } : m.raw) as Prisma.InputJsonValue,
        },
      });
      matched++;
    }
  }
  const leftovers = items.filter((m) => m.kind !== "comment" && !relevant.has(m));
  return { matched, skipped, leftovers };
}

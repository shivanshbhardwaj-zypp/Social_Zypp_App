import { need, type Adapter, type RawMention } from "./types";
import { recordUsage, checkBudget } from "../usage";
import { parseWhen } from "../ingest";

// Any Apify actor works; set APIFY_ACTOR and APIFY_INPUT. In the input, {term} is the brand term as typed
// and {tag} is its hashtag form ("Zypp Electric" -> "zyppelectric").
// Instagram has no keyword post search, so the default reads the posts under each term's hashtag.
export const apifyActor = () => process.env.APIFY_ACTOR || "apify/instagram-hashtag-scraper";
const DEFAULT_INPUT = '{"hashtags":["{tag}"],"resultsLimit":30}';
export const toTag = (term: string) => term.toLowerCase().replace(/[^\p{L}\p{N}_]/gu, "");

function inputFor(term: string) {
  const template = process.env.APIFY_INPUT || DEFAULT_INPUT;
  try {
    return JSON.parse(template.replaceAll("{term}", JSON.stringify(term).slice(1, -1)).replaceAll("{tag}", toTag(term)));
  } catch {
    throw new Error("APIFY_INPUT is not valid JSON");
  }
}

// actors name fields differently; pick the common ones and skip items without a link
export function toMention(it: any): RawMention | null {
  const url = it?.url ?? it?.webVideoUrl ?? it?.postUrl ?? it?.link;
  if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return null;
  const when = it.createTimeISO ?? it.timestamp ?? it.createdAt ?? it.date;
  const date = when ? new Date(when) : undefined;
  const text = it.text ?? it.caption ?? it.title ?? it.fullText;
  return {
    externalId: String(it.id ?? url),
    url,
    author: it.authorMeta?.name ?? it.ownerUsername ?? it.author?.userName ?? it.username ?? undefined,
    // Instagram posts only carry the username; the profile link lets exclusions skip your own posts
    authorUrl: it.authorMeta?.profileUrl ?? it.author?.url
      ?? (it.ownerUsername && /instagram\.com/i.test(url) ? `https://www.instagram.com/${it.ownerUsername}` : undefined),
    title: typeof text === "string" && text ? text.slice(0, 500) : undefined,
    snippet: typeof it.description === "string" ? it.description.slice(0, 500) : undefined,
    publishedAt: date && !Number.isNaN(date.getTime()) ? date : undefined,
    raw: it,
  };
}

export const when = (v: unknown) => {
  const d = v ? new Date(typeof v === "number" && v < 1e12 ? v * 1000 : (v as string)) : undefined;
  return d && !Number.isNaN(d.getTime()) ? d : undefined;
};

export function igComment(it: any, postUrl: string): RawMention | null {
  if (typeof it?.text !== "string" || !it.text) return null;
  const user = it.ownerUsername ?? it.owner?.username;
  return {
    kind: "comment",
    parentUrl: postUrl,
    externalId: `ig-comment-${it.id ?? `${postUrl}-${it.text.slice(0, 40)}`}`,
    url: postUrl,
    author: user,
    authorUrl: user ? `https://www.instagram.com/${user}` : undefined,
    title: it.text.slice(0, 500),
    publishedAt: when(it.timestamp),
    raw: it,
  };
}

// Instagram posts arrive with their latest comments (and replies) attached: read them all for free,
// so an untagged "zypp" under someone else's post is still found
export function embeddedComments(it: any, postUrl: string): RawMention[] {
  const list = [...(Array.isArray(it?.latestComments) ? it.latestComments : [])];
  for (const c of [...list]) if (Array.isArray(c?.replies)) list.push(...c.replies);
  if (typeof it?.firstComment === "string" && it.firstComment && !list.some((c) => c?.text === it.firstComment)) {
    list.push({ id: `${it.id ?? postUrl}-first`, text: it.firstComment });
  }
  return list.map((c) => igComment(c, postUrl)).filter(Boolean) as RawMention[];
}

// runs any Apify actor and returns its dataset items; each call is one billed run
export async function runActor(actor: string, input: unknown): Promise<any[]> {
  await checkBudget("apify");
  const res = await fetch(`https://api.apify.com/v2/acts/${actor.replace("/", "~")}/run-sync-get-dataset-items`, {
    method: "POST",
    headers: { Authorization: `Bearer ${need("APIFY_API_TOKEN")}`, "Content-Type": "application/json" },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(320_000), // sync runs may take up to 5 minutes
  });
  await recordUsage("apify");
  if (!res.ok) throw new Error(`apify ${res.status}: ${await res.text()}`);
  const items = await res.json();
  return Array.isArray(items) ? items : [];
}

export const apify: Adapter = {
  name: "apify",
  async fetch(terms) {
    need("APIFY_API_TOKEN");
    const out: RawMention[] = [];
    for (const term of terms) {
      for (const it of await runActor(apifyActor(), inputFor(term))) {
        const m = toMention(it);
        if (m) out.push(m, ...embeddedComments(it, m.url));
      }
    }
    return out;
  },
};

// Instagram and Facebook have no public full-text search, so exact spellings without a hashtag are
// found through Google limited to those sites, scraped by Apify (keeps SerpAPI's free quota free).
export const SOCIAL_SITES = [
  "instagram.com", "facebook.com", "x.com", "threads.net", "linkedin.com", "quora.com", "youtube.com",
];
export const socialQuery = (term: string) => `"${term}" (${SOCIAL_SITES.map((s) => `site:${s}`).join(" OR ")})`;

export const social: Adapter = {
  name: "social",
  async fetch(terms, range) {
    need("APIFY_API_TOKEN");
    // Google's after:/before: operators keep old pages out of the search itself
    const ymd = (d: Date) => d.toISOString().slice(0, 10);
    const dates = [range?.from && ` after:${ymd(range.from)}`, range?.to && ` before:${ymd(range.to)}`].filter(Boolean).join("");
    // one run for all terms: the actor takes one query per line
    const pages = await runActor("apify/google-search-scraper", {
      queries: terms.map((t) => socialQuery(t) + dates).join("\n"),
      maxPagesPerQuery: 2, // page 2 holds the less obvious results
      resultsPerPage: 20,
    });
    const out: RawMention[] = [];
    for (const page of pages) {
      for (const r of page?.organicResults ?? []) {
        if (typeof r?.url !== "string" || !/^https?:\/\//i.test(r.url)) continue;
        out.push({ externalId: r.url, url: r.url, title: r.title, snippet: r.description, fromSearch: true, publishedAt: parseWhen(r.date) ?? parseWhen(r.description), raw: r });
      }
    }
    return out;
  },
};

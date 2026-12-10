import { need, type Adapter, type RawMention } from "./types";
import { recordUsage, checkBudget } from "../usage";
import { toTag } from "./apify";

// Meta Graph API: free, official, but only for accounts you own. With a Page access token it reads
//  - Instagram business account: comments on your posts, posts you're tagged in, recent posts under your hashtags
//  - Facebook page: comments on your posts, posts that tag your page
// Public posts by strangers that don't tag you are not available here; Apify covers those.
const GRAPH = "https://graph.facebook.com/v21.0";
const POSTS = 10; // your newest posts whose comments are read each run
const HASHTAGS = 3; // Instagram allows 30 unique hashtag searches per 7 days per account

export const metaReady = () => Boolean(process.env.META_ACCESS_TOKEN && (process.env.META_IG_ID || process.env.META_PAGE_ID));

async function graph(path: string, params: Record<string, string> = {}): Promise<any> {
  await checkBudget("meta");
  const url = new URL(`${GRAPH}/${path}`);
  url.search = new URLSearchParams({ ...params, access_token: need("META_ACCESS_TOKEN") }).toString();
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  await recordUsage("meta");
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok || body.error) throw new Error(`meta ${res.status}: ${body.error?.message ?? "request failed"}`);
  return body;
}

const date = (s?: string) => (s ? new Date(s) : undefined);

export function igPost(m: any): RawMention {
  return {
    externalId: `ig:${m.id}`, url: m.permalink, title: m.caption ?? "", author: m.username,
    authorUrl: m.username ? `https://www.instagram.com/${m.username}` : undefined, publishedAt: date(m.timestamp), raw: m,
  };
}

// comments on your own posts are feedback even when they don't name you; your own replies are skipped
export function ownComments(post: { url: string; caption?: string }, list: any[], isMe: (c: any) => boolean, ig: boolean): RawMention[] {
  return list.filter((c) => !isMe(c) && (c.text ?? c.message)).map((c) => ({
    externalId: `${ig ? "igc" : "fbc"}:${c.id}`, url: post.url, kind: "comment" as const, parentUrl: post.url,
    title: c.text ?? c.message, author: ig ? c.username : c.from?.name,
    authorUrl: ig && c.username ? `https://www.instagram.com/${c.username}` : undefined,
    publishedAt: date(c.timestamp ?? c.created_time), onBrandPost: true, parentCaption: post.caption, raw: c,
  }));
}

async function instagram(igId: string, terms: string[]) {
  const out: RawMention[] = [];
  const me = (await graph(igId, { fields: "username" })).username as string;
  const media = await graph(`${igId}/media`, {
    fields: "id,caption,permalink,timestamp,comments.limit(50){id,text,username,timestamp}", limit: String(POSTS),
  });
  for (const m of media.data ?? []) {
    out.push(...ownComments({ url: m.permalink, caption: m.caption }, m.comments?.data ?? [], (c) => c.username === me, true));
  }
  const tagged = await graph(`${igId}/tags`, { fields: "id,caption,permalink,timestamp,username", limit: "25" });
  out.push(...(tagged.data ?? []).map((m: any) => ({ ...igPost(m), onBrandPost: true })));
  for (const tag of [...new Set(terms.map(toTag))].slice(0, HASHTAGS)) {
    const id = (await graph("ig_hashtag_search", { user_id: igId, q: tag })).data?.[0]?.id;
    if (!id) continue;
    const recent = await graph(`${id}/recent_media`, { user_id: igId, fields: "id,caption,permalink,timestamp", limit: "50" });
    out.push(...(recent.data ?? []).map((m: any) => igPost(m)));
  }
  return out;
}

async function facebook(pageId: string) {
  const out: RawMention[] = [];
  const posts = await graph(`${pageId}/posts`, {
    fields: "id,message,permalink_url,created_time,comments.limit(50){id,message,from,created_time}", limit: String(POSTS),
  });
  for (const p of posts.data ?? []) {
    out.push(...ownComments({ url: p.permalink_url, caption: p.message }, p.comments?.data ?? [], (c) => c.from?.id === pageId, false));
  }
  const tagged = await graph(`${pageId}/tagged`, { fields: "id,message,permalink_url,created_time,from", limit: "25" });
  out.push(...(tagged.data ?? []).filter((p: any) => p.permalink_url).map((p: any) => ({
    externalId: `fb:${p.id}`, url: p.permalink_url, title: p.message ?? "", author: p.from?.name,
    publishedAt: date(p.created_time), onBrandPost: true, raw: p,
  })));
  return out;
}

export const meta: Adapter = {
  name: "meta",
  async fetch(terms) {
    const out: RawMention[] = [];
    const errors: string[] = [];
    // one account failing (expired permission, wrong id) must not hide the other's results
    if (process.env.META_IG_ID) await instagram(process.env.META_IG_ID, terms).then((r) => out.push(...r), (e) => errors.push(e.message));
    if (process.env.META_PAGE_ID) await facebook(process.env.META_PAGE_ID).then((r) => out.push(...r), (e) => errors.push(e.message));
    if (!out.length && errors.length) throw new Error(errors.join("; "));
    return out;
  },
};

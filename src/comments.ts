import { prisma, loadEntities, saveItems, type FetchWindow } from "./ingest";
import { metaReady } from "./adapters/meta";
import { runActor, igComment, when } from "./adapters/apify";
import type { RawMention } from "./adapters/types";
import { recordUsage, checkBudget, BudgetError } from "./usage";

export { igComment };
const PER_POST = 50; // comments read per post; Apify bills per comment, so this is the main cost knob
const OWN_REREAD_DAYS = 3; // re-read your own recent posts this often: each re-read is billed again

export function fbComment(it: any, postUrl: string): RawMention | null {
  if (typeof it?.text !== "string" || !it.text) return null;
  return {
    kind: "comment",
    parentUrl: postUrl,
    externalId: `fb-comment-${it.id ?? it.commentUrl ?? `${postUrl}-${it.text.slice(0, 40)}`}`,
    url: typeof it.commentUrl === "string" && /^https?:\/\//i.test(it.commentUrl) ? it.commentUrl : postUrl,
    author: it.profileName ?? it.author?.name,
    authorUrl: it.profileUrl ?? it.author?.url,
    title: it.text.slice(0, 500),
    publishedAt: when(it.date ?? it.timestamp),
    raw: it,
  };
}

export function ytComment(it: any, postUrl: string): RawMention | null {
  const s = it?.snippet?.topLevelComment?.snippet;
  if (!s?.textOriginal && !s?.textDisplay) return null;
  return {
    kind: "comment",
    parentUrl: postUrl,
    externalId: `yt-comment-${it.id}`,
    url: `${postUrl}${postUrl.includes("?") ? "&" : "?"}lc=${it.id}`,
    author: s.authorDisplayName,
    authorUrl: s.authorChannelUrl,
    title: String(s.textOriginal ?? s.textDisplay).slice(0, 500),
    publishedAt: when(s.publishedAt),
    raw: it,
  };
}

async function youtubeComments(videoId: string, postUrl: string) {
  const url = new URL("https://www.googleapis.com/youtube/v3/commentThreads");
  url.search = new URLSearchParams({
    part: "snippet", videoId, maxResults: String(PER_POST), order: "time", textFormat: "plainText",
    key: process.env.YOUTUBE_API_KEY!,
  }).toString();
  await checkBudget("youtube");
  const res = await fetch(url);
  await recordUsage("youtube", { units: 1 });
  // comments turned off on a video is a normal answer, not a failure
  if (res.status === 403 && (await res.clone().text()).includes("commentsDisabled")) return [];
  if (!res.ok) throw new Error(`youtube comments ${res.status}: ${await res.text()}`);
  const body: any = await res.json();
  return (body.items ?? []).map((it: any) => ytComment(it, postUrl)).filter(Boolean) as RawMention[];
}

// Of the fetched posts that mention nothing themselves, the ones with the busiest comment sections,
// skipping any whose comments were already read and any whose attached comments already cover them all
export function pickDeep(posts: RawMention[], already: Set<string>, n: number) {
  const seen = new Set<string>();
  return posts
    .filter((p) => {
      const count = Number((p.raw as any)?.commentsCount ?? 0);
      const attached = Array.isArray((p.raw as any)?.latestComments) ? (p.raw as any).latestComments.length : 0;
      const ok = platformOf(p.url) === "instagram" && count > attached && !already.has(p.url) && !seen.has(p.url);
      seen.add(p.url);
      return ok;
    })
    .sort((a, b) => Number((b.raw as any).commentsCount) - Number((a.raw as any).commentsCount))
    .slice(0, n);
}

// Deep scan: read the full comment sections of busy niche posts that don't mention you, because
// people often name a brand in comments under unrelated posts. Each post is read once.
export async function deepScan(posts: RawMention[]) {
  if (!process.env.APIFY_API_TOKEN) return { posts: 0, comments: 0, matched: 0, errors: [] as string[] };
  const ws = await prisma.workspace.findUnique({ where: { slug: "internal" }, select: { deepPosts: true } });
  const urls = posts.map((p) => p.url);
  const done = new Set((await prisma.scannedPost.findMany({ where: { url: { in: urls } } })).map((s) => s.url));
  const pick = pickDeep(posts, done, ws?.deepPosts ?? 5);
  const entities = await loadEntities();
  let comments = 0, matched = 0;
  const errors: string[] = [];
  for (const p of pick) {
    try {
      // unrelated post: only comments that name you are kept (onBrandPost false)
      const items = await commentsFor(p.url, { onBrandPost: false, caption: p.title });
      comments += items.length;
      matched += (await saveItems("comments", entities, items)).matched;
      await prisma.scannedPost.upsert({ where: { url: p.url }, update: { at: new Date() }, create: { url: p.url } });
    } catch (e) {
      errors.push((e as Error).message.slice(0, 200));
      if (errors.length >= 2 || e instanceof BudgetError) break;
    }
  }
  return { posts: pick.length, comments, matched, errors };
}

export const platformOf = (url: string) =>
  /instagram\.com\/(p|reel|reels|tv)\//i.test(url) ? "instagram"
  : /facebook\.com\//i.test(url) ? "facebook"
  : /youtu\.be\/|youtube\.com\/(watch|shorts)/i.test(url) ? "youtube"
  : null;

const ytId = (url: string) => url.match(/(?:youtu\.be\/|v=|shorts\/)([\w-]{6,})/)?.[1] ?? "";

// one post's comment section, any platform; context marks them as feedback on a post about you
async function commentsFor(postUrl: string, ctx: { onBrandPost: boolean; caption?: string | null; videoId?: string }) {
  const kind = platformOf(postUrl);
  const items =
    kind === "instagram"
      ? (await runActor("apify/instagram-comment-scraper", { directUrls: [postUrl], resultsLimit: PER_POST }))
          .map((it) => igComment(it, postUrl))
      : kind === "facebook"
        ? (await runActor("apify/facebook-comments-scraper", { startUrls: [{ url: postUrl }], resultsLimit: PER_POST }))
            .map((it) => fbComment(it, postUrl))
        : kind === "youtube"
          ? await youtubeComments(ctx.videoId || ytId(postUrl), postUrl)
          : [];
  return (items.filter(Boolean) as RawMention[]).map((c) => ({
    ...c, onBrandPost: ctx.onBrandPost, parentCaption: ctx.caption ?? undefined,
  }));
}

// "instagram.com/zypp_electric" / "facebook.com/zyppelectric" / "youtube.com/@zypp" or "/channel/UC..."
export function parseOwnProfile(raw: string) {
  const u = raw.trim().replace(/^https?:\/\//i, "").replace(/^(www\.|m\.)/i, "").replace(/[?#].*$/, "").replace(/\/+$/, "");
  const [host, ...path] = u.split("/");
  if (/^instagram\.com$/i.test(host) && path.length === 1 && path[0]) return { platform: "instagram" as const, handle: path[0] };
  if (/^facebook\.com$/i.test(host) && path[0]) return { platform: "facebook" as const, url: `https://www.facebook.com/${path.join("/")}` };
  if (/^youtube\.com$/i.test(host) && path[0]?.startsWith("@")) return { platform: "youtube" as const, handle: path[0] };
  if (/^youtube\.com$/i.test(host) && path[0] === "channel" && path[1]) return { platform: "youtube" as const, channelId: path[1] };
  return null;
}

// newest posts of one of your own accounts: { url, caption, videoId?, publishedAt? }
async function ownPostsOf(p: NonNullable<ReturnType<typeof parseOwnProfile>>, n: number) {
  if (p.platform === "instagram") {
    return (await runActor("apify/instagram-post-scraper", { username: [p.handle], resultsLimit: n }))
      .filter((it) => typeof it?.url === "string")
      .map((it) => ({ url: it.url as string, caption: it.caption as string | undefined, publishedAt: when(it.timestamp) }));
  }
  if (p.platform === "facebook") {
    return (await runActor("apify/facebook-posts-scraper", { startUrls: [{ url: p.url }], resultsLimit: n }))
      .map((it) => ({ url: (it.url ?? it.postUrl ?? it.topLevelUrl) as string, caption: it.text as string | undefined, publishedAt: when(it.time ?? it.timestamp) }))
      .filter((x) => typeof x.url === "string" && /^https?:\/\//.test(x.url));
  }
  // YouTube: the channel's uploads playlist, 1 quota unit per call
  const key = process.env.YOUTUBE_API_KEY!;
  const ch = new URL("https://www.googleapis.com/youtube/v3/channels");
  ch.search = new URLSearchParams({ part: "contentDetails", key, ...("channelId" in p && p.channelId ? { id: p.channelId } : { forHandle: (p as { handle: string }).handle }) }).toString();
  await checkBudget("youtube", 2); // channel lookup + uploads list
  const chRes = await fetch(ch);
  await recordUsage("youtube", { units: 1 });
  if (!chRes.ok) throw new Error(`youtube channel ${chRes.status}: ${await chRes.text()}`);
  const uploads = ((await chRes.json()) as any).items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
  if (!uploads) throw new Error(`youtube channel not found: ${"handle" in p ? p.handle : p.channelId}`);
  const pl = new URL("https://www.googleapis.com/youtube/v3/playlistItems");
  pl.search = new URLSearchParams({ part: "snippet", playlistId: uploads, maxResults: String(n), key }).toString();
  const plRes = await fetch(pl);
  await recordUsage("youtube", { units: 1 });
  if (!plRes.ok) throw new Error(`youtube uploads ${plRes.status}: ${await plRes.text()}`);
  return (((await plRes.json()) as any).items ?? []).map((it: any) => ({
    url: `https://youtu.be/${it.snippet.resourceId.videoId}`,
    caption: it.snippet.title as string,
    videoId: it.snippet.resourceId.videoId as string,
    publishedAt: when(it.snippet.publishedAt),
  }));
}

// Rider feedback on your own accounts: reads the comments on each account's newest posts.
// Posts from the last 14 days are re-read every OWN_REREAD_DAYS so new comments keep arriving.
export async function scanOwnProfiles(override?: FetchWindow) {
  const ws = await prisma.workspace.findUnique({ where: { slug: "internal" }, select: { ownProfiles: true, ownPosts: true } });
  const entities = await loadEntities(override);
  let posts = 0, comments = 0, matched = 0;
  const errors: string[] = [];
  for (const raw of ws?.ownProfiles ?? []) {
    const p = parseOwnProfile(raw);
    if (!p) { errors.push(`${raw}: not an Instagram profile, Facebook page or YouTube channel link`); continue; }
    if (p.platform === "youtube" ? !process.env.YOUTUBE_API_KEY : !process.env.APIFY_API_TOKEN) continue;
    if (p.platform !== "youtube" && metaReady()) continue; // the free Meta source already reads these comments
    try {
      const list = await ownPostsOf(p, ws?.ownPosts ?? 5);
      const prior = new Map((await prisma.scannedPost.findMany({ where: { url: { in: list.map((x: { url: string }) => x.url) } } })).map((s) => [s.url, s.at]));
      for (const post of list as { url: string; caption?: string; videoId?: string; publishedAt?: Date }[]) {
        const last = prior.get(post.url);
        const fresh = !post.publishedAt || Date.now() - +post.publishedAt < 14 * 864e5;
        if (last && (!fresh || Date.now() - +last < OWN_REREAD_DAYS * 864e5)) continue;
        const items = await commentsFor(post.url, { onBrandPost: true, caption: post.caption, videoId: post.videoId });
        posts++;
        comments += items.length;
        matched += (await saveItems("comments", entities, items)).matched;
        await prisma.scannedPost.upsert({ where: { url: post.url }, update: { at: new Date() }, create: { url: post.url } });
      }
    } catch (e) {
      errors.push(`${raw}: ${(e as Error).message.slice(0, 200)}`);
      if (e instanceof BudgetError) break; // the cap applies to every account
    }
  }
  return { posts, comments, matched, errors };
}

// Reads the comment sections of the newest posts already found (once each). Those posts are about
// you, so every real comment under them is kept as feedback. Instagram/Facebook via Apify, YouTube via its API.
export async function scanComments(limit?: number, override?: FetchWindow) {
  const ws = await prisma.workspace.findUnique({ where: { slug: "internal" }, select: { commentPosts: true } });
  const take = limit ?? ws?.commentPosts ?? 10;
  const can = {
    instagram: Boolean(process.env.APIFY_API_TOKEN),
    facebook: Boolean(process.env.APIFY_API_TOKEN),
    youtube: Boolean(process.env.YOUTUBE_API_KEY),
  };
  const candidates = await prisma.mention.findMany({
    where: { kind: "post", commentsScannedAt: null },
    orderBy: { discoveredAt: "desc" },
    take: take * 5,
    select: { id: true, url: true, externalId: true, title: true, snippet: true, source: { select: { name: true } } },
  });
  const posts = candidates.filter((p) => { const k = platformOf(p.url); return k && can[k]; }).slice(0, take);
  const entities = await loadEntities(override);

  let comments = 0, matched = 0;
  const errors: string[] = [];
  for (const p of posts) {
    const kind = platformOf(p.url)!;
    try {
      const items = await commentsFor(p.url, {
        onBrandPost: true,
        caption: [p.title, p.snippet].filter(Boolean).join(" — "),
        videoId: p.source.name === "youtube" ? p.externalId : undefined,
      });
      comments += items.length;
      matched += (await saveItems("comments", entities, items)).matched;
      await prisma.mention.update({ where: { id: p.id }, data: { commentsScannedAt: new Date() } });
    } catch (e) {
      errors.push(`${kind}: ${(e as Error).message.slice(0, 200)}`);
      if (errors.length >= 3 || e instanceof BudgetError) break; // a bad key, quota or spending cap repeats for every post
    }
  }
  return { posts: posts.length, comments, matched, errors };
}

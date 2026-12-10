import { test } from "node:test";
import assert from "node:assert/strict";
import { matchTerms, isExcluded, matchTargets, inRange, windowOf, parseWhen, matchText } from "./ingest";
import { topHashtags, promptItem } from "./classify";
import { isNoise, keepComment } from "./ingest";
import { parseOwnProfile } from "./comments";

test("rider feedback: real comments under brand posts are kept, noise is not", () => {
  for (const t of ["🔥🔥🔥", "@rahul_09 @priya", "nice", "First!", "wow 😍", "#zypp"]) assert.equal(isNoise(t), true, t);
  for (const t of ["battery 20 km mein khatam ho gayi", "service bahut slow hai", "how do I rent one in Noida?", "worst app ever"]) {
    assert.equal(isNoise(t), false, t);
  }
  const c = (title: string, onBrandPost: boolean) => ({ externalId: "x", url: "https://www.instagram.com/p/A/", kind: "comment" as const, title, onBrandPost, raw: {} });
  assert.equal(keepComment(c("payment refund nahi mila abhi tak", true), []), true); // on a Zypp post, no brand word
  assert.equal(keepComment(c("payment refund nahi mila abhi tak", false), []), false); // unrelated post, no brand word
  assert.equal(keepComment(c("zypp ka refund nahi mila", false), ["Zypp"]), true); // names us anywhere
  assert.equal(keepComment(c("🔥🔥", true), []), false);
});

test("own account links parse into platform and handle", () => {
  assert.deepEqual(parseOwnProfile("https://www.instagram.com/zypp_electric/"), { platform: "instagram", handle: "zypp_electric" });
  assert.deepEqual(parseOwnProfile("facebook.com/zyppelectric"), { platform: "facebook", url: "https://www.facebook.com/zyppelectric" });
  assert.deepEqual(parseOwnProfile("youtube.com/@zyppelectric"), { platform: "youtube", handle: "@zyppelectric" });
  assert.deepEqual(parseOwnProfile("https://youtube.com/channel/UCabc123"), { platform: "youtube", channelId: "UCabc123" });
  assert.equal(parseOwnProfile("instagram.com/p/ABC/"), null); // a post, not an account
  assert.equal(parseOwnProfile("zypp electric"), null);
});

test("Gemini sees a comment with the post it was written under", () => {
  const row = promptItem({ id: 7, title: "scooter ki battery weak hai", snippet: null, author: "rider1", url: "https://x", kind: "comment", raw: { parentCaption: "Zypp's new fleet is here" } } as any);
  assert.deepEqual(row, { id: 7, type: "comment", comment: "scooter ki battery weak hai", by: "rider1", under_post: "Zypp's new fleet is here" });
});
import { igComment, ytComment, platformOf, pickDeep } from "./comments";
import { embeddedComments } from "./adapters/apify";
import { excludedItem } from "./ingest";
import { socialQuery } from "./adapters/apify";

test("comments map to mentions tied to their post; own replies are excluded, others' are kept", () => {
  const post = "https://www.instagram.com/kaashseakash/p/ABC/";
  const c = igComment({ id: "9", text: "Akash Gupta inspired me", ownerUsername: "fan1", timestamp: "2026-10-28T10:00:00Z" }, post)!;
  assert.equal(c.kind, "comment");
  assert.equal(c.parentUrl, post);
  assert.equal(c.externalId, "ig-comment-9");
  assert.equal(c.authorUrl, "https://www.instagram.com/fan1");
  assert.equal(igComment({ id: "1" }, post), null);
  const own = igComment({ id: "10", text: "thanks!", ownerUsername: "kaashseakash" }, post)!;
  assert.equal(excludedItem(c, ["instagram.com/kaashseakash"]), false); // comment on our post by someone else: kept
  assert.equal(excludedItem(own, ["instagram.com/kaashseakash"]), true); // our own reply: skipped
  assert.equal(excludedItem({ ...c, kind: "post", authorUrl: undefined }, ["instagram.com/kaashseakash"]), true); // our post itself

  const y = ytComment({ id: "Ug1", snippet: { topLevelComment: { snippet: { textOriginal: "Zypp rocks", authorDisplayName: "a", publishedAt: "2026-10-01T00:00:00Z" } } } }, "https://youtu.be/v1")!;
  assert.equal(y.url, "https://youtu.be/v1?lc=Ug1");
  assert.equal(platformOf("https://www.instagram.com/reel/X/"), "instagram");
  assert.equal(platformOf("https://www.facebook.com/zypp/posts/1"), "facebook");
  assert.equal(platformOf("https://youtu.be/abc"), "youtube");
  assert.equal(platformOf("https://www.instagram.com/someprofile/"), null); // a profile, not a post
});

test("spelling variants match word for word, and social search limits Google to social sites", () => {
  assert.deepEqual(matchTerms("Met Zipp Electric riders", ["Zypp Electric", "Zipp Electric"]), ["Zipp Electric"]);
  assert.deepEqual(matchTerms("आकाश गुप्ता का इंटरव्यू", ["आकाश गुप्ता"]), ["आकाश गुप्ता"]);
  assert.ok(socialQuery("Akash Gupta").startsWith('"Akash Gupta" (site:instagram.com OR site:facebook.com OR site:x.com'));
});

test("comments attached to any post are read; deep scan picks the busiest unread unrelated posts", () => {
  const post = { id: "1", url: "https://www.instagram.com/p/P1/", caption: "Sunday ride #evindia", commentsCount: 40,
    latestComments: [{ id: "a", text: "zypp ka scooter best hai", ownerUsername: "u1", replies: [{ id: "b", text: "haan zypp", ownerUsername: "u2" }] }],
    firstComment: "nice" };
  const cs = embeddedComments(post, post.url);
  assert.deepEqual(cs.map((c) => c.externalId), ["ig-comment-a", "ig-comment-b", "ig-comment-1-first"]);
  assert.deepEqual(matchTerms(cs[0].title!, ["Zypp Electric", "Zypp"]), ["Zypp"]); // untagged, unrelated post
  assert.deepEqual(embeddedComments({}, "https://x"), []);

  const mk = (u: string, n: number, attached = 0) => ({ externalId: u, url: `https://www.instagram.com/p/${u}/`, raw: { commentsCount: n, latestComments: Array(attached).fill({}) } });
  const picked = pickDeep([mk("A", 5), mk("B", 300), mk("C", 80), mk("D", 3, 3), mk("E", 900)], new Set(["https://www.instagram.com/p/E/"]), 2);
  assert.deepEqual(picked.map((p) => p.externalId), ["B", "C"]); // E already read, D fully attached
});

test("smart fetch counts co-occurring hashtags, skipping ones already searched", () => {
  const posts = ["Day 1 #ZyppElectric #EVIndia #delhi", "#evindia rides #zyppelectric", "#EVIndia #batteryswap"];
  assert.deepEqual(topHashtags(posts, ["zyppelectric"]), [
    { tag: "evindia", count: 3 }, { tag: "delhi", count: 1 }, { tag: "batteryswap", count: 1 },
  ]);
  assert.deepEqual(topHashtags(posts, [], 1), [{ tag: "evindia", count: 3 }]);
});

test("rolling fetch window: today, last 7 days, or the fixed dates", () => {
  const now = new Date("2026-10-29T15:00:00Z");
  const fixed = { fetchFrom: new Date("2026-01-01"), fetchTo: new Date("2026-02-01") };
  assert.deepEqual(windowOf({ fetchDays: 1, ...fixed }, now), { fetchFrom: new Date("2026-10-28T15:00:00Z"), fetchTo: null });
  assert.deepEqual(windowOf({ fetchDays: 2, ...fixed }, now), { fetchFrom: new Date("2026-10-27T15:00:00Z"), fetchTo: null });
  assert.deepEqual(windowOf({ fetchDays: null, ...fixed }, now), fixed);
});

test("targets: hashtags, profiles via author link, sites, prefixes and plain words", () => {
  const targets = ["#EVIndia", "instagram.com/influencer", "yourstory.com", "linkedin.com/posts/ceo_*", "battery swapping"];
  const t = (m: Parameters<typeof matchTargets>[0]) => matchTargets(m, targets);
  assert.deepEqual(t({ url: "https://www.instagram.com/p/1/", title: "Ride day #evindia" }), ["#EVIndia"]);
  assert.deepEqual(t({ url: "https://www.instagram.com/p/2/", authorUrl: "https://www.instagram.com/influencer" }), ["instagram.com/influencer"]);
  assert.deepEqual(t({ url: "https://yourstory.com/2026/10/zypp" }), ["yourstory.com"]);
  assert.deepEqual(t({ url: "https://www.linkedin.com/posts/ceo_launch-1" }), ["linkedin.com/posts/ceo_*"]);
  assert.deepEqual(t({ url: "https://x.com/a", snippet: "Battery Swapping is the future" }), ["battery swapping"]);
  assert.deepEqual(t({ url: "https://www.instagram.com/p/3/", title: "#evindian" }), ["#EVIndia"]); // shortcut: substring match, a stricter tag boundary if it over-matches
  assert.deepEqual(t({ url: "https://example.com", title: "nothing here" }), []);
});

test("date range keeps undated items and bounds the rest", () => {
  const from = new Date("2026-10-01T00:00:00Z"), to = new Date("2026-10-31T23:59:59Z");
  assert.equal(inRange(undefined, from, to), false); // undated is skipped once a window is set
  assert.equal(inRange(undefined, null, null), true);
  assert.equal(inRange(new Date("2026-10-15"), from, to), true);
  assert.equal(inRange(new Date("2026-09-30"), from, to), false);
  assert.equal(inRange(new Date("2026-11-01"), from, to), false);
  assert.equal(inRange(new Date("2020-01-01"), null, null), true);
});
import { toMention, toTag } from "./adapters/apify";
import { minutesToMidnight, overBudget } from "./usage";

test("spending blocker: stops a call that would pass a daily or monthly cap", () => {
  const lim = { enabled: true, daily: 10, monthly: 200 };
  assert.equal(overBudget(lim, 9, 50, 1), null); // the 10th run is allowed
  assert.equal(overBudget(lim, 10, 50, 1), "daily limit of 10");
  assert.equal(overBudget(lim, 0, 200, 1), "monthly limit of 200");
  assert.equal(overBudget({ ...lim, daily: 9000 }, 8950, 0, 100), "daily limit of 9000"); // a YouTube search costs 100
  assert.equal(overBudget({ ...lim, enabled: false }, 999, 9999, 1), null); // switched off
  assert.equal(overBudget({ enabled: true, daily: null, monthly: null }, 999, 9999, 1), null); // no caps
});

test("apify items from different actors map to mentions; items without a link are dropped", () => {
  const tiktok = toMention({ id: "7", webVideoUrl: "https://www.tiktok.com/@a/video/7", text: "Zypp Electric ride",
    authorMeta: { name: "a", profileUrl: "https://www.tiktok.com/@a" }, createTimeISO: "2026-10-01T10:00:00.000Z" });
  assert.equal(tiktok?.externalId, "7");
  assert.equal(tiktok?.authorUrl, "https://www.tiktok.com/@a");
  assert.equal(tiktok?.publishedAt?.toISOString(), "2026-10-01T10:00:00.000Z");
  const insta = toMention({ url: "https://www.instagram.com/p/x/", caption: "Akash Gupta", ownerUsername: "b", timestamp: "bad date" });
  assert.equal(insta?.externalId, "https://www.instagram.com/p/x/");
  assert.equal(insta?.author, "b");
  assert.equal(insta?.publishedAt, undefined);
  assert.equal(insta?.authorUrl, "https://www.instagram.com/b");
  assert.equal(isExcluded([insta?.url, "https://www.instagram.com/kaashseakash"], ["instagram.com/kaashseakash"]), true);
  assert.equal(toTag("Zypp Electric"), "zyppelectric");
  assert.deepEqual(matchTerms("Loving my ride #ZyppElectric", ["Zypp Electric", "Akash Gupta"]), ["Zypp Electric"]);
  assert.equal(toMention({ text: "no link" }), null);
  assert.equal(toMention({ url: "javascript:alert(1)" }), null);
});

test("minutes to midnight in a timezone", () => {
  assert.equal(minutesToMidnight("UTC", new Date("2026-10-28T23:30:00Z")), 30);
  assert.equal(minutesToMidnight("America/Los_Angeles", new Date("2026-10-28T06:00:00Z")), 60); // 23:00 PDT
});

test("exclusions: domains, pages with everything under them, and * prefixes", () => {
  const rules = ["kaashseakash.com", "instagram.com/kaashseakash", "linkedin.com/posts/akashg_*",
    "https://www.youtube.com/channel/UCIn_XzWVxOsQAyx5rNaLWbg/"];
  const ex = (...urls: string[]) => isExcluded(urls, rules);
  assert.equal(ex("https://kaashseakash.com/about"), true);
  assert.equal(ex("https://blog.kaashseakash.com/post"), true);
  assert.equal(ex("https://notkaashseakash.com/"), false);
  assert.equal(ex("https://www.Instagram.com/kaashseakash/reel/DDe1/?igsh=x"), true);
  assert.equal(ex("https://www.instagram.com/kaashseakashfan/"), false);
  assert.equal(ex("https://www.linkedin.com/posts/akashg_dear-piyush-sir-activity-1"), true);
  assert.equal(ex("https://www.linkedin.com/posts/someone_else-1"), false);
  assert.equal(ex("https://youtu.be/abc", "https://www.youtube.com/channel/UCIn_XzWVxOsQAyx5rNaLWbg"), true);
  assert.equal(ex("https://youtu.be/abc", "https://www.youtube.com/channel/UCother"), false);
  assert.equal(isExcluded(["https://kaashseakash.com"], []), false);
});

test("matches case-insensitively and returns only the hits", () => {
  const terms = ["Akash Gupta", "Kaash Se Akash"];
  assert.deepEqual(matchTerms("Podcast with AKASH GUPTA today", terms), ["Akash Gupta"]);
  assert.deepEqual(matchTerms("kaash se akash x akash gupta", terms), terms);
  assert.deepEqual(matchTerms("nothing relevant here", terms), []);
});

test("reads Google result dates", () => {
  const now = new Date("2026-11-10T12:00:00Z");
  assert.equal(parseWhen("3 days ago", now)?.toISOString().slice(0, 10), "2026-11-07");
  assert.equal(parseWhen("3 years ago", now)?.getUTCFullYear(), 2023);
  assert.equal(parseWhen("Jan 5, 2023 — Akash Gupta talks about Zypp", now)?.getFullYear(), 2023);
  assert.equal(parseWhen("Akash Gupta talks about Zypp in 2023 and more things here", now), undefined);
  assert.equal(parseWhen(undefined, now), undefined);
});

test("search results only match on the post's own title or a #tag/@handle in the description", () => {
  const terms = ["Zypp", "Zypp Electric"];
  const rapido = { title: "No uniform required. Support is one call away.", snippet: "downloading the 'Zypp Pilot' app, completing KYC", fromSearch: true };
  assert.deepEqual(matchTerms(matchText(rapido), terms), []);
  const tagged = { title: "Morning ride", snippet: "best scooter #zyppelectric #ev", fromSearch: true };
  assert.deepEqual(matchTerms(matchText(tagged), terms), ["Zypp", "Zypp Electric"]);
  const titled = { title: "Zypp Electric rider review", snippet: "nothing here", fromSearch: true };
  assert.deepEqual(matchTerms(matchText(titled), terms), ["Zypp", "Zypp Electric"]);
  // other sources (a real caption, a comment) still match anywhere in their text
  assert.deepEqual(matchTerms(matchText({ title: "ride", snippet: "love my zypp" }), terms), ["Zypp"]);
});

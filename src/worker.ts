import { Queue, Worker } from "bullmq";
import { ingest } from "./ingest";
import { aiReady, classifyAll, suggestTags } from "./classify";
import { prisma } from "./ingest";

// smart fetch: let Gemini re-pick the deeper hashtags once a week, before Apify scrapes
async function refreshSmartTags() {
  if (!aiReady()) return;
  const weekAgo = new Date(Date.now() - 7 * 864e5);
  const due = await prisma.workspace.findMany({
    where: { smartOn: true, OR: [{ smartTagsAt: null }, { smartTagsAt: { lt: weekAgo } }] },
    select: { id: true, slug: true },
  });
  for (const ws of due) {
    await suggestTags(ws.id).then(
      (r) => console.log(new Date().toISOString(), "smart tags", ws.slug, r.tags.map((t) => t.tag)),
      (e) => console.warn("smart tags skipped:", (e as Error).message), // keep scraping with the old list
    );
  }
}
import { youtube } from "./adapters/youtube";
import { search } from "./adapters/search";
import { reddit } from "./adapters/reddit";
import { apify, social } from "./adapters/apify";
import { meta } from "./adapters/meta";
import { scanComments, deepScan, scanOwnProfiles } from "./comments";
import type { RawMention } from "./adapters/types";
import { ensureLimits } from "./usage";

const HOUR = 3_600_000;
// intervals sized to the free quotas (playbook part 2); keys: any one of them enables the job
const schedule: { name: string; keys: string[]; every: number; run: () => Promise<unknown> }[] = [
  { name: "youtube", keys: ["YOUTUBE_API_KEY"], every: 6 * HOUR, run: () => ingest(youtube) },
  { name: "search", keys: ["SERPAPI_KEY"], every: 24 * HOUR, run: () => ingest(search) },
  { name: "reddit", keys: ["REDDIT_CLIENT_ID"], every: 3 * HOUR, run: () => ingest(reddit) },
  // free: your Instagram business account and Facebook page through the official Graph API
  { name: "meta", keys: ["META_ACCESS_TOKEN"], every: 6 * HOUR, run: () => ingest(meta) },
  // each Apify run costs money, so these run once a day
  {
    name: "apify", keys: ["APIFY_API_TOKEN"], every: 24 * HOUR,
    run: async () => {
      await refreshSmartTags();
      let leftovers: RawMention[] = [];
      const result = await ingest(apify, (posts) => { leftovers = posts; });
      return { ...result, deep: await deepScan(leftovers) };
    },
  },
  { name: "social", keys: ["APIFY_API_TOKEN"], every: 24 * HOUR, run: () => ingest(social) },
  {
    name: "comments", keys: ["APIFY_API_TOKEN", "YOUTUBE_API_KEY"], every: 24 * HOUR,
    run: async () => ({ ownAccounts: await scanOwnProfiles(), foundPosts: await scanComments() }),
  },
];

await ensureLimits(); // spending blocker is on from the first run
const redis = new URL(process.env.REDIS_URL || "redis://127.0.0.1:6379");
const connection = { host: redis.hostname, port: Number(redis.port || 6379) };
const queue = new Queue("sync", { connection });

for (const { name, keys, every } of schedule) {
  if (keys.some((k) => process.env[k])) {
    await queue.upsertJobScheduler(name, { every }, { name });
    console.log(`${name}: every ${every / HOUR}h`);
  } else {
    await queue.removeJobScheduler(name);
    console.warn(`${name}: not scheduled, ${keys.join(" or ")} is empty in .env`);
  }
}

const byName = new Map(schedule.map((s) => [s.name, s]));
new Worker(
  "sync",
  async (job) => {
    const s = byName.get(job.name);
    if (!s) throw new Error(`unknown job ${job.name}`);
    const result = await s.run();
    console.log(new Date().toISOString(), job.name, result);
    // sorting is a bonus: a Gemini failure must not fail the ingest job
    await classifyAll().then(
      (sorted) => sorted.length && console.log(new Date().toISOString(), "gemini", sorted),
      (e) => console.warn("gemini sorting skipped:", (e as Error).message),
    );
    return result;
  },
  { connection, concurrency: 1 },
);
console.log("worker running");

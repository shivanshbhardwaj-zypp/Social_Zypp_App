import { need, type Adapter, type RawMention } from "./types";
import { recordUsage, checkBudget } from "../usage";

// Reddit rejects requests without a descriptive User-Agent
const userAgent = () => process.env.REDDIT_USER_AGENT || "server:ksa-listener:0.1";

async function token() {
  const basic = Buffer.from(`${need("REDDIT_CLIENT_ID")}:${need("REDDIT_CLIENT_SECRET")}`).toString("base64");
  const res = await fetch("https://www.reddit.com/api/v1/access_token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "User-Agent": userAgent(),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  if (!res.ok) throw new Error(`reddit auth ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { access_token: string }).access_token;
}

export const reddit: Adapter = {
  name: "reddit",
  async fetch(terms) {
    const bearer = await token();
    const out: RawMention[] = [];
    for (const q of terms) {
      await checkBudget("reddit");
      const res = await fetch(
        `https://oauth.reddit.com/search?q=${encodeURIComponent(`"${q}"`)}&sort=new&limit=25`,
        { headers: { Authorization: `Bearer ${bearer}`, "User-Agent": userAgent() } },
      );
      // Reddit reports what is left in the current rate-limit window on every response
      await recordUsage("reddit", {
        meta: {
          remaining: Number(res.headers.get("x-ratelimit-remaining") ?? NaN) || null,
          resetSeconds: Number(res.headers.get("x-ratelimit-reset") ?? NaN) || null,
          at: new Date().toISOString(),
        },
      });
      if (!res.ok) throw new Error(`reddit ${res.status}: ${await res.text()}`);
      const body: any = await res.json();
      for (const { data: d } of body.data.children) {
        out.push({
          externalId: d.name,
          url: `https://www.reddit.com${d.permalink}`,
          author: d.author,
          authorUrl: `https://www.reddit.com/user/${d.author}`,
          title: d.title,
          snippet: d.selftext?.slice(0, 300),
          publishedAt: new Date(d.created_utc * 1000),
          raw: d,
        });
      }
    }
    return out;
  },
};

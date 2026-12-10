import { need, type Adapter, type RawMention } from "./types";
import { recordUsage, checkBudget } from "../usage";

// each search.list call costs 100 of the 10,000 daily quota units
export const youtube: Adapter = {
  name: "youtube",
  async fetch(terms, range) {
    const key = need("YOUTUBE_API_KEY");
    const out: RawMention[] = [];
    for (const q of terms) {
      const url = new URL("https://www.googleapis.com/youtube/v3/search");
      url.search = new URLSearchParams({
        part: "snippet", type: "video", order: "date", maxResults: "25", q, key,
        ...(range?.from ? { publishedAfter: range.from.toISOString() } : {}),
        ...(range?.to ? { publishedBefore: range.to.toISOString() } : {}),
      }).toString();
      await checkBudget("youtube", 100);
      const res = await fetch(url);
      await recordUsage("youtube", { units: 100 }); // Google charges the quota even for failed calls
      if (!res.ok) throw new Error(`youtube ${res.status}: ${await res.text()}`);
      const body: any = await res.json();
      for (const item of body.items ?? []) {
        out.push({
          externalId: item.id.videoId,
          url: `https://youtu.be/${item.id.videoId}`,
          author: item.snippet.channelTitle,
          authorUrl: `https://www.youtube.com/channel/${item.snippet.channelId}`,
          title: item.snippet.title,
          snippet: item.snippet.description,
          publishedAt: new Date(item.snippet.publishedAt),
          raw: item,
        });
      }
    }
    return out;
  },
};

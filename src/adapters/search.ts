import { need, type Adapter, type RawMention } from "./types";
import { recordUsage, checkBudget } from "../usage";
import { parseWhen } from "../ingest";

// Google results via SerpAPI: the only way to find Instagram, LinkedIn, blog and news mentions
export const search: Adapter = {
  name: "search",
  async fetch(terms, range) {
    // Google's custom date range: tbs=cdr:1,cd_min:M/D/YYYY,cd_max:M/D/YYYY
    const day = (d: Date) => `${d.getUTCMonth() + 1}/${d.getUTCDate()}/${d.getUTCFullYear()}`;
    const tbs = range?.from || range?.to
      ? ["cdr:1", range.from && `cd_min:${day(range.from)}`, range.to && `cd_max:${day(range.to)}`].filter(Boolean).join(",")
      : undefined;
    const key = need("SERPAPI_KEY");
    const out: RawMention[] = [];
    for (const term of terms) {
      const url = new URL("https://serpapi.com/search.json");
      url.search = new URLSearchParams({
        engine: "google", q: `"${term}"`, num: "20", api_key: key, ...(tbs ? { tbs } : {}),
      }).toString();
      await checkBudget("search");
      const res = await fetch(url);
      await recordUsage("search", { units: 1 });
      if (!res.ok) throw new Error(`serpapi ${res.status}: ${await res.text()}`);
      const body: any = await res.json();
      for (const r of body.organic_results ?? []) {
        out.push({ externalId: r.link, url: r.link, title: r.title, snippet: r.snippet, fromSearch: true, publishedAt: parseWhen(r.date) ?? parseWhen(r.snippet), raw: r });
      }
    }
    return out;
  },
};

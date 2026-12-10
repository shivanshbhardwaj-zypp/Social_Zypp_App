// usage: pnpm smoke youtube "Zypp Electric"
import { youtube } from "../src/adapters/youtube";
import { search } from "../src/adapters/search";
import { reddit } from "../src/adapters/reddit";

const adapters = { youtube, search, reddit };
const name = process.argv[2] as keyof typeof adapters;
if (!adapters[name]) {
  console.error(`usage: pnpm smoke <${Object.keys(adapters).join("|")}> [term]`);
  process.exit(1);
}

const items = await adapters[name].fetch([process.argv[3] || "Zypp Electric"]);
console.log(`${name} returned ${items.length} items`);
console.log(items[0] ? { ...items[0], raw: "[omitted]" } : "no results");

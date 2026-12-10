// usage: pnpm dedupe-check [youtube|search|reddit]  (runs the same ingest twice; row count must not grow)
import { ingest, prisma } from "../src/ingest";
import { youtube } from "../src/adapters/youtube";
import { search } from "../src/adapters/search";
import { reddit } from "../src/adapters/reddit";

const adapter = { youtube, search, reddit }[process.argv[2] || "youtube"];
if (!adapter) throw new Error("adapter must be youtube, search or reddit");

await ingest(adapter);
const first = await prisma.mention.count();
await ingest(adapter);
const second = await prisma.mention.count();
console.log({ first, second, ok: first === second });
await prisma.$disconnect();
process.exit(first === second ? 0 : 1);

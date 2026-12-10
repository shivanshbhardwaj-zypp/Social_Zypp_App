import { prisma } from "../src/ingest";

const ws = await prisma.workspace.upsert({
  where: { slug: "internal" }, update: {},
  create: { name: "Our organization", slug: "internal" },
});
await prisma.entity.upsert({
  where: { workspaceId_name: { workspaceId: ws.id, name: "Akash Gupta" } },
  update: {},
  create: {
    workspaceId: ws.id, name: "Akash Gupta",
    terms: ["Akash Gupta", "Kaash Se Akash", "kaashseakash", "Zypp Electric"],
  },
});
console.log("seeded workspace 'internal' with entity 'Akash Gupta'");
await prisma.$disconnect();

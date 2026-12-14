import Fastify from "fastify";
import type { Prisma } from "@prisma/client";
import { prisma } from "./ingest";
import { registerAdmin, rewriteUrl } from "./admin";
import { OFF_TOPIC } from "./classify";

const app = Fastify({ logger: true, rewriteUrl });
if (process.env.ADMIN_PAGE === "on") registerAdmin(app);

app.get("/api/mentions/summary", async () => {
  const [total, bySource, latest] = await Promise.all([
    prisma.mention.count(),
    prisma.source.findMany({ select: { name: true, _count: { select: { mentions: true } } } }),
    prisma.mention.findMany({
      orderBy: { discoveredAt: "desc" }, take: 20, omit: { raw: true }, include: { source: true },
    }),
  ]);
  return { total, bySource, latest };
});

// same shape KaashSeAkash/index.php already reads: youtube.videos, instagram.posts, linkedin.posts
app.get("/api/site-feed", async () => {
  const latest = (where: Prisma.MentionWhereInput) =>
    prisma.mention.findMany({
      // mentions Gemini marked as someone else with the same name never reach the website
      where: {
        ...where,
        entity: { workspace: { slug: "internal" } },
        OR: [{ category: null }, { category: { not: OFF_TOPIC } }],
      },
      orderBy: { discoveredAt: "desc" },
      take: 5,
    });
  const [yt, ig, li] = await Promise.all([
    latest({ source: { name: "youtube" } }),
    latest({ source: { name: "search" }, url: { contains: "instagram.com" } }),
    latest({ source: { name: "search" }, url: { contains: "linkedin.com" } }),
  ]);
  return {
    youtube: {
      videos: yt.map((m) => ({
        title: m.title ?? "", url: m.url,
        thumbnail: `https://img.youtube.com/vi/${m.externalId}/mqdefault.jpg`,
      })),
    },
    instagram: { posts: ig.map((m) => ({ caption: m.title ?? "", url: m.url, thumbnail: "" })) },
    linkedin: { posts: li.map((m) => ({ title: m.title ?? "", url: m.url, thumbnail: "" })) },
  };
});

await app.listen({ port: Number(process.env.PORT || 3001), host: process.env.LAN === "on" || process.env.PUBLIC_HOST ? "0.0.0.0" : "127.0.0.1" });

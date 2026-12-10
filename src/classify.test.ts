// needs the local database (pnpm db:up); Gemini itself is faked, so no key or tokens are used
import { test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "./ingest";
import { classifyWorkspace, OFF_TOPIC, OTHER } from "./classify";

test("saves Gemini's labels, coerces unknown ones, ignores foreign ids", async () => {
  process.env.GEMINI_API_KEY = "test-key";
  delete process.env.OPENROUTER_API_KEY; // this test fakes the Gemini reply shape
  process.env.NODE_ENV = "test"; // keeps the faked Gemini call out of the usage ledger
  const ws = await prisma.workspace.create({
    data: {
      name: "classify test",
      slug: `test-${Date.now()}`,
      categories: [{ name: "Press", description: "news coverage" }],
      entities: { create: { name: "Brand", terms: ["Brand"] } },
    },
    include: { entities: true },
  });
  const source = await prisma.source.upsert({ where: { name: "search" }, update: {}, create: { name: "search" } });
  const make = (x: string) =>
    prisma.mention.create({
      data: { entityId: ws.entities[0].id, sourceId: source.id, externalId: `test-${ws.id}-${x}`, url: `https://example.com/${x}`, title: `Brand ${x}`, raw: {} },
    });
  const a = await make("a");
  const b = await make("b");
  const c = await make("c");

  const realFetch = globalThis.fetch;
  let sent: any;
  globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
    sent = JSON.parse(String(init.body));
    const rows = [
      { id: a.id, category: "Press", sentiment: "positive", reason: "news story" },
      { id: b.id, category: "Made up", sentiment: "furious", reason: "off-list labels" },
      { id: 999_999_999, category: "Press", sentiment: "positive", reason: "not in this batch" },
    ]; // c is missing on purpose: it must stay unsorted
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(rows) }] } }] }));
  }) as typeof fetch;

  try {
    const result = await classifyWorkspace(ws.id);
    assert.deepEqual(result, { classified: 2, left: 1, error: undefined });
    assert.deepEqual(sent.generationConfig.responseSchema.items.properties.category.enum, ["Press", OTHER, OFF_TOPIC]);

    const byId = new Map((await prisma.mention.findMany({ where: { id: { in: [a.id, b.id, c.id] } } })).map((m) => [m.id, m]));
    assert.equal(byId.get(a.id)?.category, "Press");
    assert.equal(byId.get(a.id)?.sentiment, "positive");
    assert.equal(byId.get(b.id)?.category, OTHER);
    assert.equal(byId.get(b.id)?.sentiment, "neutral");
    assert.equal(byId.get(c.id)?.classifiedAt, null);
  } finally {
    globalThis.fetch = realFetch;
    await prisma.mention.deleteMany({ where: { entity: { workspaceId: ws.id } } });
    await prisma.entity.deleteMany({ where: { workspaceId: ws.id } });
    await prisma.workspace.delete({ where: { id: ws.id } });
    await prisma.$disconnect();
  }
});

test("feedback list keeps unsorted mentions and hides 'Not about us' unless it is picked", async () => {
  process.env.NODE_ENV = "test";
  const { listWhere } = await import("./admin");
  const entity = await prisma.entity.findFirstOrThrow({ where: { workspace: { slug: "internal" } } });
  const source = await prisma.source.upsert({ where: { name: "search" }, update: {}, create: { name: "search" } });
  const make = (x: string, category: string | null) =>
    prisma.mention.create({
      data: { entityId: entity.id, sourceId: source.id, externalId: `test-list-${Date.now()}-${x}`, url: `https://example.com/${x}`, title: "Zypp", kind: "post", category, raw: {} },
    });
  const unsorted = await make("u", null);
  const offTopic = await make("o", OFF_TOPIC);
  const ids = [unsorted.id, offTopic.id];
  const shown = async (q: Record<string, string>) =>
    (await prisma.mention.findMany({ where: { AND: [listWhere(q as any), { id: { in: ids } }] }, select: { id: true } })).map((m) => m.id);
  try {
    assert.deepEqual(await shown({ show: "all" }), [unsorted.id]);
    assert.deepEqual(await shown({ show: "all", category: "__unsorted" }), [unsorted.id]);
    assert.deepEqual(await shown({ show: "all", category: OFF_TOPIC }), []); // picked, but only sorted ones count
  } finally {
    await prisma.mention.deleteMany({ where: { id: { in: ids } } });
  }
});

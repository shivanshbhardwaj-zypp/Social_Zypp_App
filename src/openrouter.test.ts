// no network: fetch is faked, so no key or requests are used
import { test } from "node:test";
import assert from "node:assert/strict";
import { askOpenRouter, isFree, orderModels, parseJsonReply } from "./openrouter";

test("only :free models priced $0 are kept, preferred first", () => {
  const all = [
    { id: "big:free", context_length: 100, pricing: { prompt: "0", completion: "0" } },
    { id: "small:free", context_length: 10, pricing: { prompt: "0", completion: "0" } },
    { id: "paid", pricing: { prompt: "0.000001", completion: "0" } },
    { id: "sneaky:free", pricing: { prompt: "0", completion: "0.002" } },
    { id: "noprice:free" },
  ];
  assert.equal(isFree(all[3]), false);
  assert.equal(isFree(all[4]), false);
  assert.deepEqual(orderModels(all, ["small:free", "paid"]), ["small:free", "big:free"]);
});

test("reads JSON out of fences and wrappers", () => {
  assert.deepEqual(parseJsonReply('Sure!\n```json\n[{"id":1}]\n```'), [{ id: 1 }]);
  assert.deepEqual(parseJsonReply('{"items":[1,2]}'), [1, 2]);
});

test("rate-limited model hands over to the next free one; paid never called", async () => {
  process.env.NODE_ENV = "test";
  process.env.OPENROUTER_API_KEY = "test-key";
  const realFetch = globalThis.fetch;
  const called: string[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (String(url).endsWith("/models")) {
      return Response.json({ data: [
        { id: "a:free", context_length: 9, pricing: { prompt: "0", completion: "0" } },
        { id: "b:free", context_length: 1, pricing: { prompt: "0", completion: "0" } },
        { id: "paid-model", context_length: 99, pricing: { prompt: "1", completion: "1" } },
      ] });
    }
    const model = JSON.parse(String(init!.body)).model;
    called.push(model);
    return model === "a:free"
      ? Response.json({ error: { message: "Rate limit exceeded: per-minute" } }, { status: 429 })
      : Response.json({ choices: [{ message: { content: '[{"ok":true}]' } }] });
  }) as typeof fetch;
  try {
    assert.deepEqual(await askOpenRouter("hi", {}), [{ ok: true }]);
    assert.deepEqual(called, ["a:free", "b:free"]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

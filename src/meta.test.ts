// no network: checks how Graph API replies become mentions
import { test } from "node:test";
import assert from "node:assert/strict";
import { ownComments, igPost } from "./adapters/meta";

test("own-post comments keep riders, drop your replies and empty ones", () => {
  const post = { url: "https://www.instagram.com/p/abc/", caption: "New scooters in Delhi" };
  const list = [
    { id: "1", text: "battery dies in 20 km", username: "rider1", timestamp: "2026-11-20T10:00:00+0000" },
    { id: "2", text: "Thanks, we'll DM you", username: "zypp_electric" },
    { id: "3", text: "", username: "rider2" },
  ];
  const out = ownComments(post, list, (c) => c.username === "zypp_electric", true);
  assert.equal(out.length, 1);
  assert.equal(out[0].kind, "comment");
  assert.equal(out[0].onBrandPost, true);
  assert.equal(out[0].parentCaption, post.caption);
  assert.equal(out[0].externalId, "igc:1");
  assert.equal(out[0].publishedAt?.toISOString(), "2026-11-20T10:00:00.000Z");
});

test("facebook comments use the commenter's name", () => {
  const out = ownComments({ url: "https://facebook.com/x/posts/1" }, [{ id: "9", message: "late refund", from: { id: "u1", name: "Asha" } }], (c) => c.from?.id === "page", false);
  assert.equal(out[0].author, "Asha");
  assert.equal(out[0].externalId, "fbc:9");
});

test("instagram posts map to links with authors", () => {
  const m = igPost({ id: "5", caption: "Riding my Zypp", permalink: "https://www.instagram.com/p/xyz/", username: "fan", timestamp: "2026-11-01T00:00:00+0000" });
  assert.equal(m.url, "https://www.instagram.com/p/xyz/");
  assert.equal(m.authorUrl, "https://www.instagram.com/fan");
});

test("console gate: localhost open, public host needs the password, unknown hosts refused", async () => {
  const { gate } = await import("./admin");
  Object.assign(process.env, { PUBLIC_HOST: "listener.example.com", ADMIN_PASSWORD: "s3cret" });
  const basic = (p: string) => "Basic " + Buffer.from("admin:" + p).toString("base64");
  assert.equal(gate({ host: "127.0.0.1:3001" }), 0);
  assert.equal(gate({ host: "listener.example.com" }), 401);
  assert.equal(gate({ host: "listener.example.com", authorization: basic("nope") }), 401);
  assert.equal(gate({ host: "listener.example.com", authorization: basic("s3cret") }), 0);
  assert.equal(gate({ host: "listener.example.com", origin: "https://evil.com", authorization: basic("s3cret") }), 403);
  assert.equal(gate({ host: "evil.com" }), 403);
  process.env.ADMIN_USER = "zypp";
  assert.equal(gate({ host: "listener.example.com", authorization: basic("s3cret") }), 401);
  const as = (u: string) => "Basic " + Buffer.from(u + ":s3cret").toString("base64");
  assert.equal(gate({ host: "listener.example.com", authorization: as("listener.example.com") }), 401);
  assert.equal(gate({ host: "listener.example.com", authorization: as("zypp") }), 0);
  Object.assign(process.env, { VIEWER_USER: "team", VIEWER_PASSWORD: "look" });
  const viewer = "Basic " + Buffer.from("team:look").toString("base64");
  const h = { host: "listener.example.com", authorization: viewer };
  assert.equal(gate(h, "GET"), 0);
  assert.equal(gate(h, "POST"), 403);
  assert.equal(gate({ ...h, authorization: as("zypp") }, "POST"), 0);
  Object.assign(process.env, { VIEWER_USER: "", VIEWER_PASSWORD: "" });
  process.env.ADMIN_USER = "";
  process.env.ADMIN_PASSWORD = "";
  assert.equal(gate({ host: "listener.example.com", authorization: basic("") }), 401);
});

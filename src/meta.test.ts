// no network: checks how Graph API replies become mentions
import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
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

test("/ is view-only, /admin needs the admin sign-in, unknown hosts refused", async () => {
  const { registerAdmin, rewriteUrl } = await import("./admin");
  Object.assign(process.env, {
    PUBLIC_HOST: "listener.example.com", ADMIN_USER: "zypp", ADMIN_PASSWORD: "s3cret", VIEWER_USER: "team", VIEWER_PASSWORD: "look",
  });
  const app = Fastify({ rewriteUrl });
  registerAdmin(app);
  const basic = (v: string) => "Basic " + Buffer.from(v).toString("base64");
  const admin = basic("zypp:s3cret"), viewer = basic("team:look");
  // bad rules get a 400 from the handler itself, so 400 = the request got past the gate, without touching the database
  const call = async (url: string, authorization = "", method: "GET" | "POST" = "GET", more = {}) =>
    (await app.inject({
      url, method, headers: { host: "listener.example.com", authorization, ...more },
      ...(method === "POST" ? { payload: { categories: "bad" } } : {}),
    })).statusCode;

  assert.equal(await call("/"), 401);
  assert.equal(await call("/", viewer), 200);
  assert.equal(await call("/", admin), 200);
  assert.equal(await call("/api/admin/rules", viewer, "POST"), 403);

  for (const url of ["/admin", "/admin/", "/%61dmin"]) {
    assert.equal(await call(url), 401, url);
    assert.equal(await call(url, viewer), 401, url);
    assert.equal(await call(url, admin), 200, url);
  }
  assert.equal(await call("/admin/api/rules", viewer, "POST"), 401);
  assert.equal(await call("/admin/api/rules", admin, "POST"), 400);
  assert.equal(await call("/api/%61dmin/status"), 401);
  assert.equal(await call("/admin", basic("listener.example.com:s3cret")), 401);

  assert.equal(await call("/admin", admin, "GET", { origin: "https://evil.com" }), 403);
  assert.equal(await call("/admin", admin, "GET", { host: "evil.com" }), 403);
  assert.equal(await call("/admin/api/rules", "", "POST", { host: "127.0.0.1:3001" }), 400);
  Object.assign(process.env, { ADMIN_USER: "", ADMIN_PASSWORD: "", VIEWER_USER: "", VIEWER_PASSWORD: "" });
  assert.equal(await call("/admin", basic(":")), 401);
  assert.equal(await call("/", basic(":")), 401);
  await app.close();
});

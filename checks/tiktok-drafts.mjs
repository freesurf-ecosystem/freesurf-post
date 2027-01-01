// Checks that a TikTok draft is never published by mistake. Runs the real worker with fake network calls, so nothing is posted.
//   npm install && node checks/tiktok-drafts.mjs
import { build } from "esbuild";
import os from "os";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";

const out = path.join(os.tmpdir(), `freesurf-post-drafts-${process.pid}.mjs`);
await build({ entryPoints: [fileURLToPath(new URL("../src/index.ts", import.meta.url))], bundle: true, format: "esm", outfile: out, external: ["cloudflare:*", "node:*"], loader: { ".html": "text" }, logLevel: "error" });
const worker = (await import(pathToFileURL(out).href)).default;
const J = (b, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });
let bad = 0;
// A pretend signed-in person, for routes that don't take API keys.
const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const jwk = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "a" }, b64 = (b) => Buffer.from(b).toString("base64url");
const head = b64(JSON.stringify({ alg: "ES256", kid: "a" })) + "." + b64(JSON.stringify({ sub: "user-b", email: "b@example.org", exp: Date.now() / 1000 + 600 }));
const login = head + "." + b64(new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, new TextEncoder().encode(head))));
async function run(name, want, { route = "/api/post", body = {}, cron = null, fails = false, signedIn = false, code }) {
  const sent = []; let saved, patched;
  globalThis.fetch = async (u, o = {}) => {
    u = String(u?.url || u); const m = o.method || "GET", b = typeof o.body === "string" ? o.body : "";
    if (u.includes("jwks.json")) return J({ keys: [jwk] });
    if (u.includes("/post_api_keys")) return J(m === "GET" ? [{ id: "k", user_id: "user-b" }] : []);
    if (u.includes("/post_bundle_teams")) return J([{ bundle_team_id: "TEAM_B", id: "1" }]);
    if (u.includes("/post_posts") && m === "POST") { saved = JSON.parse(b); return J([{ id: "s1", ...saved }], 201); }
    if (u.includes("/post_posts") && m === "GET") return J(cron ? [{ id: "q", user_id: "user-b", status: "scheduled", text: "hi", bundle_team_id: "TEAM_B", ...cron }] : []);
    if (u.includes("/post_posts") && m === "PATCH") { patched = JSON.parse(b); return J([]); }
    if (u.startsWith("https://api.bundle.social") && m === "POST" && /\/v1\/post\/?$/.test(u)) { const p = JSON.parse(b), k = p.socialAccountTypes[0]; sent.push(`${k}:${p.data[k].uploadToDraft === true ? "draft" : p.data[k].uploadToDraft === undefined ? "PUBLISH" : "ODD " + JSON.stringify(p.data[k].uploadToDraft)}${p.firstComment ? "+comment" : ""}`); return fails ? J({ message: "nope" }, 500) : J({ id: "b1", status: "POSTED", externalData: {} }); }
    return J(u.includes("supabase.co") ? [] : { id: "b1", items: [] });
  };
  const env = { SOCIAL_API_PROVIDER_KEY: "k", SUPABASE_SECRET_KEY: "s", SUPABASE_URL: "https://t.supabase.co", TIKTOK_ACCESS_TOKEN: "owner" };
  const waits = [], ctx = { waitUntil: (p) => waits.push(p), passThroughOnException() {} }, log = [console.log, console.error]; let status = "cron", res;
  console.log = console.error = () => {};
  try {
    if (cron) { await worker.scheduled({}, env, ctx); await Promise.all(waits); res = patched?.results; }
    else { const r = await worker.fetch(new Request("https://post.freesurf.tools" + route, { method: "POST", headers: { ...(signedIn ? { Authorization: "Bearer " + login } : { "FSP-API-KEY": "fsp_test" }), "Content-Type": "application/json" }, body: JSON.stringify({ text: "hi", team: "mine", ...body }) }), env, ctx); status = r.status; res = await r.json(); }
  } finally { [console.log, console.error] = log; }
  const got = sent.sort().join(",") || "nothing sent", ok = got === want && (!code || code === status); if (!ok) bad++;
  console.log(ok ? "ok  " : "WRONG", name, "|", status, got, ok ? "" : `(wanted ${want})`, "|", JSON.stringify(res?.results ?? res)?.slice(0, 120), saved ? "| saved " + JSON.stringify(saved.platform_targets?.__platformOptions) : "");
  return saved;
}
const V = { mediaUrls: ["v1"] }, D = (v) => ({ platformOptions: { tiktok: { uploadToDraft: v } } }), TT = { platforms: ["tiktok"] }, IMG = { media: [{ uploadId: "p1", kind: "image", mime: "image/jpeg" }] };
const later = { scheduledAt: new Date(Date.now() + 9e6).toISOString() };
await run("draft route", "TIKTOK:draft", { route: "/api/drafts/tiktok", body: V });
await run("draft route, asked for other platforms too", "TIKTOK:draft", { route: "/api/drafts/tiktok", body: { ...V, platforms: ["x", "tiktok"] } });
await run("draft route, tries to switch it off", "TIKTOK:draft", { route: "/api/drafts/tiktok", body: { ...V, ...D(false) } });
await run("draft route, no video", "nothing sent", { route: "/api/drafts/tiktok" });
await run("draft route, photo", "nothing sent", { route: "/api/drafts/tiktok", body: IMG });
await run("draft route, provider fails", "TIKTOK:draft", { route: "/api/drafts/tiktok", body: V, fails: true });
await run("post, draft on", "TIKTOK:draft", { body: { ...TT, ...V, ...D(true) } });
await run('post, draft "true" in quotes', "TIKTOK:draft", { body: { ...TT, ...V, ...D("true") } });
await run("post, key written TikTok", "TIKTOK:draft", { body: { ...TT, ...V, platformOptions: { TikTok: { uploadToDraft: true } } } });
await run("post, draft off", "TIKTOK:PUBLISH", { body: { ...TT, ...V, ...D(false) } });
await run("post, no draft setting", "TIKTOK:PUBLISH", { body: { ...TT, ...V } });
await run("post, draft with a photo", "nothing sent", { body: { ...TT, ...IMG, ...D(true) } });
await run("post, draft skips the first comment", "TIKTOK:draft", { body: { ...TT, ...V, ...D(true), firstComment: "first" } });
await run("post, TikTok draft + LinkedIn live", "LINKEDIN:PUBLISH,TIKTOK:draft", { body: { platforms: ["tiktok", "linkedin"], ...V, ...D(true) } });
const saved = await run("schedule, draft is saved", "nothing sent", { route: "/api/schedule", body: { ...TT, ...V, ...D(true), ...later } });
await run("schedule, draft with a photo is refused", "nothing sent", { route: "/api/schedule", body: { ...TT, ...IMG, ...D(true), ...later } });
await run("schedule goes out as a draft", "TIKTOK:draft", { cron: { ...TT, media_urls: saved?.media_urls, platform_targets: saved?.platform_targets } });
await run("schedule goes out, no draft setting", "TIKTOK:PUBLISH", { cron: { ...TT, media_urls: ["v1"], platform_targets: {} } });
await run("queue refuses drafts", "nothing sent", { route: "/api/queue", signedIn: true, code: 400, body: { ...TT, ...V, ...D(true) } });
await run("queue still takes normal posts", "nothing sent", { route: "/api/queue", signedIn: true, code: 201, body: { ...TT, ...V } });
console.log(bad ? `${bad} WRONG` : "all good"); process.exit(bad ? 1 : 0);

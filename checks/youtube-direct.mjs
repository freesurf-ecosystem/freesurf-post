// Checks direct YouTube uploads, disconnects and the daily clean-up. Runs the real worker with fake network calls, so nothing is uploaded.
//   npm install && node checks/youtube-direct.mjs
import { build } from "esbuild";
import os from "os";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";

// Cloudflare has this built in and Node doesn't: a pipe that must carry exactly `size` bytes.
globalThis.FixedLengthStream ??= class extends TransformStream { constructor(size) { let n = 0; super({ transform(c, q) { n += c.byteLength; q.enqueue(c); }, flush() { if (n !== size) throw new Error(`sent ${n} of ${size}`); } }); } };
const out = path.join(os.tmpdir(), `freesurf-post-youtube-${process.pid}.mjs`);
await build({ entryPoints: [fileURLToPath(new URL("../src/index.ts", import.meta.url))], bundle: true, format: "esm", outfile: out, external: ["cloudflare:*", "node:*"], loader: { ".html": "text" }, logLevel: "error" });
const worker = (await import(pathToFileURL(out).href)).default;
const J = (b, s = 200, h = {}) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json", ...h } });
const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const jwk = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "a" }, b64 = (b) => Buffer.from(b).toString("base64url");
const head = b64(JSON.stringify({ alg: "ES256", kid: "a" })) + "." + b64(JSON.stringify({ sub: "user-b", email: "b@example.org", exp: Date.now() / 1000 + 600 }));
const login = head + "." + b64(new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, new TextEncoder().encode(head))));
const VIDEO = "https://media.example/v.mp4", bytes = new Uint8Array(70000).fill(7);
let bad = 0;
async function run(name, check, { method = "POST", route = "/api/post", body = {}, google = "ok", cron = null, vars = {} } = {}) {
  const log = []; let meta, sent = 0, queued = 0, reply;
  globalThis.fetch = async (u, o = {}) => {
    u = String(u?.url || u); const m = o.method || "GET";
    if (u.includes("jwks.json")) return J({ keys: [jwk] });
    if (u.includes("/post_accounts")) { if (m !== "GET") log.push(m); return J(m === "GET" ? [{ id: "acc1", user_id: "user-b", platform: "youtube", access_token: "old", refresh_token: "r1", platform_user_id: "UC1", platform_handle: "Chan", metadata: { connection: "direct" } }] : []); }
    if (u === "https://oauth2.googleapis.com/token") return google === "ok" || google === "noscope" ? J({ access_token: "fresh" }) : google === "removed" ? J({ error: "invalid_grant" }, 400) : J({ error: "internal" }, 503);
    if (u === "https://oauth2.googleapis.com/revoke") { log.push("revoke"); return J({}); }
    if (u.includes("/post_bundle_teams")) return J([{ bundle_team_id: "TEAM_B", id: "1" }]);
    if (u.includes("/post_posts") && m === "POST") { const p = JSON.parse(o.body); if (p.status === "scheduled") queued++; return J([{ id: "s1", ...p }], 201); }
    if (u.includes("/youtube/v3/commentThreads")) return J({ items: [{ snippet: { videoId: "v", canReply: true, topLevelComment: { id: "c1", snippet: { authorDisplayName: "Ann", textDisplay: "Hi" } } } }] });
    if (u.includes("/youtube/v3/comments")) { if (google === "noscope") return J({ error: { message: "no", errors: [{ reason: "insufficientPermissions" }] } }, 403); reply = JSON.parse(o.body).snippet; return J({ id: "r9" }); }
    if (u.includes("/youtube/v3/channels")) return J({ items: [{ id: "UC1", snippet: { title: "New name" } }] });
    if (u === VIDEO) return new Response(bytes, { headers: { "content-type": "video/mp4", "content-length": String(bytes.length) } });
    if (u.includes("/upload/youtube/v3/videos")) { if (o.headers.Authorization !== "Bearer fresh") throw new Error("old token used"); meta = JSON.parse(o.body); return J({}, 200, { location: "https://upload.example/1" }); }
    if (u === "https://upload.example/1") { sent = (await new Response(o.body).arrayBuffer()).byteLength; return J({ id: "vid1" }); }
    return J([]);
  };
  const env = { SUPABASE_SECRET_KEY: "s", SUPABASE_URL: "https://t.supabase.co", YOUTUBE_CLIENT_ID: "c", YOUTUBE_CLIENT_SECRET: "x", REVIEWER_EMAILS: "b@example.org", DIRECT_CONNECT_PLATFORMS: "youtube", ...vars };
  const waits = [], ctx = { waitUntil: (p) => waits.push(p), passThroughOnException() {} }; let res, err = console.error; console.error = () => {};
  if (cron) { await worker.scheduled({ scheduledTime: Date.parse(cron) }, env, ctx); await Promise.all(waits); }
  else res = await (await worker.fetch(new Request("https://post.freesurf.tools" + route, { method, headers: { Authorization: "Bearer " + login, "Content-Type": "application/json" }, ...(method === "POST" ? { body: JSON.stringify({ text: "A caption", team: "mine", platforms: ["youtube"], media: [{ url: VIDEO, uploadId: VIDEO, kind: "video", type: "video", mime: "video/mp4" }], mediaUrls: [VIDEO], ...body }) } : {}) }), env, ctx)).json();
  console.error = err;
  const r = res?.results?.[0], ok = check({ r, res, meta, sent, log, queued, reply }); if (!ok) bad++;
  console.log(ok ? "ok   " : "WRONG", name, ok ? "" : JSON.stringify({ res, meta, sent, log }).slice(0, 500));
}
const yt = (o, title) => ({ platformOptions: { youtube: o }, ...(title ? { titles: { youtube: title } } : {}) });
await run("title, description, visibility and labels reach YouTube, whole video sent", ({ r, meta, sent }) => r?.success && r.postUrl === "https://youtu.be/vid1" && sent === bytes.length && meta.snippet.title === "My title" && meta.snippet.description === "A caption" && meta.status.privacyStatus === "unlisted" && meta.status.selfDeclaredMadeForKids === false && meta.status.containsSyntheticMedia === true, { body: yt({ privacy: "UNLISTED", madeForKids: false, containsSyntheticMedia: true }, "My title") });
await run("no choices made: public, and no label answers invented", ({ r, meta }) => r?.success && meta.status.privacyStatus === "public" && Object.keys(meta.status).length === 1);
await run("private stays private", ({ r, meta }) => r?.success && meta?.status.privacyStatus === "private", { body: yt({ privacy: "PRIVATE" }) });
await run("unknown visibility is refused, not made public", ({ r, meta }) => !meta && /visibility/.test(r?.error), { body: yt({ privacy: "FRIENDS" }) });
await run("long title is refused, not cut", ({ r, meta }) => !meta && /100/.test(r?.error), { body: { text: "x".repeat(101) } });
await run("angle brackets are refused", ({ r, meta }) => !meta && /allow </.test(r?.error), { body: { text: "a <b>" } });
await run("access removed at Google: asks to reconnect", ({ r, meta }) => !meta && /Reconnect/.test(r?.error), { google: "removed" });
await run("Google outage: says try again", ({ r, meta }) => !meta && /Try again/.test(r?.error), { google: "down" });
await run("disconnect cancels access at Google, then deletes", ({ log }) => log.join() === "revoke,DELETE", { method: "DELETE", route: "/api/profiles/token/acc1" });
await run("daily check deletes removed connections", ({ log }) => log.join() === "DELETE", { cron: "2027-01-02T09:00:00Z", google: "removed" });
await run("daily check keeps connections during an outage", ({ log }) => log.length === 0, { cron: "2027-01-02T09:00:00Z", google: "down" });
await run("daily check refreshes the channel name", ({ log }) => log.join() === "PATCH", { cron: "2027-01-02T09:00:00Z" });
await run("other cron runs leave connections alone", ({ log }) => log.length === 0, { cron: "2027-01-02T09:05:00Z", google: "removed" });
const at = new Date(Date.now() + 864e5).toISOString(), S = { route: "/api/schedule" }, C = { route: "/api/direct/youtube/comments" }, other = { REVIEWER_EMAILS: "someone@else.org" };
await run("schedule: sent private with the publish time, not queued twice", ({ res, meta, queued }) => res.postUrl && queued === 0 && meta.status.privacyStatus === "private" && meta.status.publishAt === at, { ...S, body: { scheduledAt: at } });
await run("schedule as unlisted is refused", ({ res, meta }) => !meta && /Choose Public/.test(res.error), { ...S, body: { scheduledAt: at, ...yt({ privacy: "UNLISTED" }) } });
await run("schedule with another platform is refused", ({ res, meta, queued }) => !meta && !queued && /on its own/.test(res.error), { ...S, body: { scheduledAt: at, platforms: ["youtube", "facebook"] } });
await run("comments are listed", ({ res }) => res.items?.[0]?.text === "Hi" && res.items[0].id === "c1", { ...C, method: "GET" });
await run("reply goes to the right comment, as written", ({ res, reply }) => res.id === "r9" && reply.parentId === "c1" && reply.textOriginal === "Thanks!", { ...C, body: { commentId: "c1", text: "Thanks!" } });
await run("empty reply is refused", ({ res, reply }) => !reply && res.error, { ...C, body: { commentId: "c1", text: " " } });
await run("permission not granted: asks to reconnect", ({ res }) => /Reconnect/.test(res.error), { ...C, google: "noscope", body: { commentId: "c1", text: "Hi" } });
await run("QUARANTINE: everyone else's schedule stays in the normal queue", ({ meta, queued }) => !meta && queued === 1, { ...S, body: { scheduledAt: at }, vars: other });
await run("QUARANTINE: everyone else can't reply", ({ res, reply }) => !reply && res.error, { ...C, body: { commentId: "c1", text: "Hi" }, vars: other });
await run("QUARANTINE: everyone else can't list comments", ({ res }) => !res.items && res.error, { ...C, method: "GET", vars: other });
const closed = ({ meta, sent }) => !meta && !sent;
await run("QUARANTINE: everyone else is kept out", closed, { vars: { REVIEWER_EMAILS: "someone@else.org" } });
await run("QUARANTINE: everyone else, with Bundle set up", closed, { vars: { REVIEWER_EMAILS: "someone@else.org", SOCIAL_API_PROVIDER_KEY: "k" } });
await run("QUARANTINE: switch off, even for the test account", closed, { vars: { DIRECT_CONNECT_PLATFORMS: "" } });
console.log(bad ? `${bad} WRONG` : "all good"); process.exit(bad ? 1 : 0);

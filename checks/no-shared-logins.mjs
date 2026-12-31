// Checks that no user's post can go out through a server-wide login. Runs the real worker with fake
// network calls and pretend owner logins, so nothing is posted. Run it before opening canPostDirect for a platform.
//   npm install && node checks/no-shared-logins.mjs
import { build } from "esbuild";
import os from "os";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";

const out = path.join(os.tmpdir(), `freesurf-post-test-${process.pid}.mjs`);
let leaks = 0;
await build({ entryPoints: [fileURLToPath(new URL("../src/index.ts", import.meta.url))], bundle: true, format: "esm", outfile: out, external: ["cloudflare:*", "node:*"], loader: { ".html": "text" }, logLevel: "error" });
const worker = (await import(pathToFileURL(out).href)).default;
const J = (b, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });
async function run(name, { platform = "x", team = "mine", teamRows = [{ bundle_team_id: "TEAM_B", id: "1" }], bundleFails = false, cron = null }) {
  const calls = []; let patched;
  globalThis.fetch = async (u, o = {}) => {
    u = String(u?.url || u); const m = o.method || "GET", body = typeof o.body === "string" ? o.body : "";
    if (u.includes("/post_api_keys")) return J(m === "GET" ? [{ id: "k", user_id: "user-b" }] : []);
    if (u.includes("/post_bundle_teams")) return J(teamRows);
    if (u.includes("/post_posts") && m === "GET") return J(cron ? [cron] : []);
    if (u.includes("/post_posts") && m === "PATCH") { patched = JSON.parse(body); return J([]); }
    if (u.includes("/post_credits") ) return J([{ amount_micros: 9e6, balance_micros: 9e6 }]);
    if (u.includes("supabase.co")) return J([]);
    if (u.startsWith("https://api.bundle.social")) {
      if (m === "POST" && /\/v1\/post\/?$/.test(u)) { calls.push("BUNDLE " + JSON.parse(body).teamId); return bundleFails ? J({ message: "nope" }, 500) : J({ id: "b1", status: "POSTED", externalData: { TWITTER: { id: "9", permalink: "x" } } }); }
      return J({ id: "b1", status: "POSTED", items: [] });
    }
    calls.push("DIRECT " + u.slice(0, 45)); return J({ data: { id: "1" } }, 201);
  };
  const env = { SOCIAL_API_PROVIDER_KEY: "k", SUPABASE_SECRET_KEY: "s", SUPABASE_URL: "https://t.supabase.co", X_CONSUMER_KEY: "owner", X_CONSUMER_KEY_SECRET: "owner", X_ACCESS_TOKEN: "owner", X_ACCESS_TOKEN_SECRET: "owner", REVIEWER_EMAILS: "reviewer@freesurf.tools", BLUESKY_HANDLE: "owner", BLUESKY_PASSWORD: "owner", LINKEDIN_ACCESS_TOKEN: "owner", LINKEDIN_AUTHOR: "owner", FACEBOOK_ACCESS_TOKEN: "owner", FACEBOOK_PAGE_ID: "owner", THREADS_ACCESS_TOKEN: "owner", THREADS_USER_ID: "owner", INSTAGRAM_ACCESS_TOKEN: "owner", INSTAGRAM_USER_ID: "owner", TIKTOK_ACCESS_TOKEN: "owner", TIKTOK_OPEN_ID: "owner" };
  const waits = [], ctx = { waitUntil: (p) => waits.push(p), passThroughOnException() {} }; let res;
  const log = [console.log, console.error]; console.log = console.error = () => {};
  try {
    if (cron) { await worker.scheduled({}, env, ctx); await Promise.all(waits); res = patched?.results; }
    else { const r = await worker.fetch(new Request("https://post.freesurf.tools/api/post", { method: "POST", headers: { "FSP-API-KEY": "fsp_test", "Content-Type": "application/json" }, body: JSON.stringify({ platforms: [platform], text: "hello", team }) }), env, ctx); res = await r.json(); res = res.results || res; }
  } finally { [console.log, console.error] = log; }
  const bad = calls.some((c) => c.startsWith("DIRECT"));
  if (bad) leaks++;
  console.log(bad ? "LEAK" : "ok  ", name, "|", calls.join(", ") || "no post sent", "|", JSON.stringify(res)?.slice(0, 130));
}
await run("X text post", {});
await run("X post, Bundle fails", { bundleFails: true });
await run("X post, unknown team", { teamRows: [] });
await run("LinkedIn text post", { platform: "linkedin" });
await run("Facebook text post", { platform: "facebook" });
await run("Threads text post", { platform: "threads" });
await run("Bluesky text post", { platform: "bluesky" });
const q = { id: "p", user_id: "user-b", text: "hello", platforms: ["x"], media_urls: [], platform_targets: {} };
await run("scheduled X, Bundle ok", { cron: { ...q, bundle_team_id: "TEAM_B" } });
await run("scheduled X, Bundle fails", { cron: { ...q, bundle_team_id: "TEAM_B" }, bundleFails: true });
await run("scheduled X, no team", { cron: q });
process.exit(leaks ? 1 : 0);

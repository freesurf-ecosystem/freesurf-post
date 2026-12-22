// One-off: tell FreeSurf Post users about the move to post.free.surf.
//
// Recipients: every account with a row in post_bundle_teams (Post creates one the
// first time a user connects an account, posts or opens analytics), oldest first.
// Emails come from auth.users via the admin API.
//
// Keys stay in Supabase: SUPABASE_URL and the secret key are built in;
// RESEND_API_KEY must be set under Edge Functions → Secrets.
//
// Deploy with "Verify JWT" off. Auth: set a DOMAIN_MOVE_TOKEN secret (any long random string) and send
// it in the header x-send-token. (Or the project's secret key in the
// header apikey or Authorization: Bearer ...) Request bodies:
//   {"mode":"count"}
//   {"mode":"test","to":"you@example.com","date":"Friday, December 19"}
//   {"mode":"send","date":"Friday, December 19","from":0,"count":100}
//   then next day {"mode":"send","date":"...","from":100,"count":100}
// Order is by team creation time, so new sign-ups land at the end and don't shift
// anyone already emailed.

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;

// The project's legacy keys (anon, service_role) are disabled, so this uses the
// new secret key (sb_secret_...). Supabase provides it to functions as
// SUPABASE_SECRET_KEYS (JSON, {"default": "sb_secret_..."}); a DOMAIN_MOVE_SECRET_KEY
// secret, if set, takes precedence.
function secretKey(): string {
  const own = Deno.env.get("DOMAIN_MOVE_SECRET_KEY");
  if (own) return own;
  try {
    const keys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}");
    if (keys.default) return keys.default;
    const first = Object.values(keys)[0];
    if (typeof first === "string") return first;
  } catch { /* fall through */ }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
}
const SERVICE_KEY = secretKey();
const RESEND_KEY = Deno.env.get("RESEND_API_KEY");
const FROM = Deno.env.get("DOMAIN_MOVE_FROM") || "FreeSurf Post <support@freesurf.tools>";
const REPLY_TO = "support@freesurf.tools";
const SUBJECT = "FreeSurf Post has a new address: post.free.surf";
// The day post.freesurf.tools starts redirecting (after the last batch). Used when a request gives no "date".
const DEFAULT_DATE = "Wednesday, December 23";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body, null, 2), { status, headers: { "Content-Type": "application/json" } });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function rest(path: string) {
  const res = await fetch(`${SUPABASE_URL}${path}`, {
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
  });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return res.json();
}

// Resend rejects a whole batch if one address is a reserved test domain (example.com etc.) or malformed,
// so those are left out of the list. Deterministic, so "from" offsets stay the same between days.
const RESERVED = /(^|\.)(example\.(com|org|net)|test|invalid|localhost|local)$/;
// Plain ASCII address: dot-separated local part, letters/digits/hyphens domain labels, 2+ letter TLD.
const EMAIL = /^[A-Za-z0-9!#$%&'*+\/=?^_`{|}~-]+(\.[A-Za-z0-9!#$%&'*+\/=?^_`{|}~-]+)*@([A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,}$/;
function deliverable(e: string): boolean {
  if (!EMAIL.test(e)) return false;
  return !RESERVED.test(e.split("@")[1]);
}
const skippedAddrs: string[] = [];

async function recipients(): Promise<string[]> {
  skippedAddrs.length = 0; // module state survives between warm invocations
  // user ids in team-creation order (a user with several teams counts once, at their first)
  const order: string[] = [];
  const seen = new Set<string>();
  for (let from = 0; ; from += 1000) {
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/post_bundle_teams?select=user_id,created_at&order=created_at.asc,id.asc`,
      { headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, Range: `${from}-${from + 999}` } },
    );
    if (!res.ok) throw new Error(`post_bundle_teams: ${res.status} ${await res.text()}`);
    const rows: { user_id: string }[] = await res.json();
    for (const r of rows) if (r.user_id && !seen.has(r.user_id)) { seen.add(r.user_id); order.push(r.user_id); }
    if (rows.length < 1000) break;
  }

  const emails = new Map<string, string>();
  for (let page = 1; ; page++) {
    const data = await rest(`/auth/v1/admin/users?page=${page}&per_page=1000`);
    const users = data.users || [];
    for (const u of users) {
      const banned = u.banned_until && new Date(u.banned_until) > new Date();
      if (u.email && !banned && !u.deleted_at) emails.set(u.id, u.email.trim().toLowerCase());
    }
    if (users.length < 1000) break;
  }

  const out: string[] = [];
  const dup = new Set<string>();
  for (const id of order) {
    const e = emails.get(id);
    if (!e || dup.has(e)) continue;
    if (!deliverable(e)) { skippedAddrs.push(e); continue; }
    dup.add(e); out.push(e);
  }
  return out;
}

function message(to: string, date: string) {
  const text = [
    `FreeSurf Post is moving to a shorter address: post.free.surf. From ${date}, post.freesurf.tools will take you to our new site.`,
    "",
    "What you need to do: sign in once at https://post.free.surf with the same email and password you use now. If you sign in with Google, just choose Google again; there's no password to retype. Your scheduled posts, connected social accounts and credits are all still there, and you won't need to reconnect anything. The mobile app isn't affected.",
    "",
    "Questions? Just reply to this email.",
    "",
    "FreeSurf",
    "",
    "--",
    "You're getting this because you have a FreeSurf Post account. It's a one-time notice about the address change.",
  ].join("\n");
  const html = `<!DOCTYPE html><html><body style="margin:0;padding:24px;background:#f6f6f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1a1a1f;">
<div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:12px;padding:32px;line-height:1.6;font-size:16px;">
<p style="margin:0 0 16px;">FreeSurf Post is moving to a shorter address: <strong>post.free.surf</strong>. From ${date}, post.freesurf.tools will take you to our new site.</p>
<p style="margin:0 0 24px;"><strong>What you need to do:</strong> sign in once at post.free.surf with the same email and password you use now. If you sign in with Google, just choose Google again; there's no password to retype.</p>
<p style="margin:0 0 24px;">Your scheduled posts, connected social accounts and credits are all still there, and you won't need to reconnect anything. The mobile app isn't affected.</p>
<p style="margin:0 0 24px;"><a href="https://post.free.surf" style="display:inline-block;background:#1a1a1f;color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:600;">Sign in at post.free.surf</a></p>
<p style="margin:0 0 8px;">Questions? Just reply to this email.</p>
<p style="margin:0;">FreeSurf</p>
</div>
<p style="max-width:560px;margin:16px auto 0;font-size:12px;color:#777;text-align:center;">You're getting this because you have a FreeSurf Post account. It's a one-time notice about the address change.</p>
</body></html>`;
  return { from: FROM, to: [to], reply_to: REPLY_TO, subject: SUBJECT, text, html };
}

async function resend(path: string, body: unknown) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`https://api.resend.com${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.ok) return res.json();
    if (res.status === 429 && attempt < 5) { await sleep(2000 * attempt); continue; }
    throw new Error(`Resend ${path}: ${res.status} ${await res.text()}`);
  }
}

Deno.serve(async (req) => {
  // Caller must present the project's secret key (Authorization: Bearer <key>, or apikey: <key>).
  // Deploy with JWT verification off: a secret key isn't a JWT, so the gateway would reject it.
  // Either header may carry it: the dashboard's Test panel adds its own Authorization header,
  // and the gateway wants sb_ keys in apikey.
  const bearer = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
  const apikey = (req.headers.get("apikey") || "").trim();
  // Simplest: a password of your own in a custom header (secret DOMAIN_MOVE_TOKEN, header x-send-token).
  // Nothing in Supabase's gateway or Test panel touches a custom header.
  const ownToken = Deno.env.get("DOMAIN_MOVE_TOKEN");
  const sent = (req.headers.get("x-send-token") || "").trim();
  const ok = (ownToken && sent === ownToken) || (!!SERVICE_KEY && (bearer === SERVICE_KEY || apikey === SERVICE_KEY));
  if (!ok) {
    // Say what kind of key arrived, never the key itself.
    const kind = (k: string) => !k ? "none" : k.startsWith("sb_secret_") ? "secret key" : k.startsWith("sb_publishable_") ? "publishable key" : k.startsWith("eyJ") ? "JWT" : "other";
    return json({
      error: "Not authorised",
      fix: ownToken ? "Send header x-send-token with the DOMAIN_MOVE_TOKEN value" : "Add a DOMAIN_MOVE_TOKEN secret, then send it in header x-send-token",
      received: { "x-send-token": sent ? "present" : "none", apikey: kind(apikey), authorization: kind(bearer) },
    }, 401);
  }
  if (req.method !== "POST") return json({ error: "POST a JSON body; see the top of the function" }, 405);

  let body: { mode?: string; to?: string; date?: string; from?: number; count?: number };
  try { body = await req.json(); } catch { return json({ error: "Body must be JSON" }, 400); }

  try {
    if (body.mode === "count") {
      const list = await recipients();
      return json({ recipients: list.length, skipped: skippedAddrs });
    }

    if (!RESEND_KEY) return json({ error: "Set RESEND_API_KEY under Edge Functions → Secrets" }, 500);
    if (!body.date) body.date = DEFAULT_DATE;

    if (body.mode === "test") {
      if (!body.to) return json({ error: 'Give "to"' }, 400);
      const r = await resend("/emails", message(body.to, body.date));
      return json({ sent: body.to, id: r.id });
    }

    if (body.mode === "send") {
      const list = await recipients();
      const from = Math.max(0, Number(body.from ?? 0));
      const count = Math.max(0, Math.min(Number(body.count ?? 100), 500));
      const slice = list.slice(from, from + count);
      let sent = 0, done = 0;
      const rejected: { to: string; reason: string }[] = [];
      for (let i = 0; i < slice.length; i += 100) {
        const chunk = slice.slice(i, i + 100);
        try {
          await resend("/emails/batch", chunk.map((to) => message(to, body.date!)));
          sent += chunk.length; done += chunk.length;
        } catch (e) {
          // One bad address fails the whole batch (422). Fall back to one email at a time,
          // skipping only the addresses Resend refuses. Anything else stops the run.
          if (!String(e).includes(": 422 ")) {
            return json({ error: String(e), sent, rejected, next_from: from + done, total: list.length }, 502);
          }
          for (const to of chunk) {
            try {
              await resend("/emails", message(to, body.date!));
              sent++;
            } catch (e2) {
              if (!String(e2).includes(": 422 ")) {
                return json({ error: String(e2), sent, rejected, next_from: from + done, total: list.length }, 502);
              }
              rejected.push({ to, reason: String(e2).slice(0, 200) });
            }
            done++;
            await sleep(550); // Resend allows about 2 requests a second
          }
        }
        await sleep(600);
      }
      return json({ sent, rejected, next_from: from + done, total: list.length, remaining: Math.max(0, list.length - from - done) });
    }

    return json({ error: 'mode must be "count", "test" or "send"' }, 400);
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});

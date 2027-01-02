// ── FreeSurf Post — Dashboard ──
import { getSharedSession, clearSharedSession, getSupabase } from "./freesurf-auth.js";
import config from "./freesurf.config.js";

const API_BASE = location.port === "8080" ? config.URLS.post : "";
const CHAR_HARD_LIMIT = 5000;
const BLUESKY_CHAR_LIMIT = 300;
const SUPABASE_URL = config.AUTH.SUPABASE_URL;
const SUPABASE_ANON_KEY = config.AUTH.SUPABASE_ANON_KEY;

// ── Platform config ──
const PLATFORMS = [
  { key: "bluesky",   name: "Bluesky",   oauth: false },
  { key: "x",         name: "X",          oauth: true },
  { key: "linkedin",  name: "LinkedIn",   oauth: true },
  { key: "facebook",  name: "Facebook",   oauth: true },
  { key: "instagram", name: "Instagram",  oauth: true, requiresMedia: "media" },
  { key: "threads",   name: "Threads",    oauth: true },
  { key: "tiktok",    name: "TikTok",     oauth: true, requiresMedia: "media" },
  { key: "youtube",   name: "YouTube",    oauth: true, requiresMedia: "video" },
  { key: "reddit",    name: "Reddit",     oauth: true },
  { key: "pinterest", name: "Pinterest",  oauth: true },
  { key: "slack",     name: "Slack",      oauth: true },
  { key: "discord",   name: "Discord",    oauth: true },
  { key: "google_business", name: "Google Business", oauth: true },
];

// Platforms that need a selected Page/Channel/Organization after OAuth
const CHANNEL_PLATFORMS = new Set(["linkedin", "facebook", "youtube"]);

// Reviewer-only direct OAuth platforms for the web app. Mobile never sends
// direct=1, so it stays on the Bundle flow until we migrate it deliberately.
const DIRECT_REVIEWER_PLATFORMS = new Set([
  "linkedin",
  "facebook",
  "instagram",
  "threads",
  "tiktok",
  "pinterest",
  "youtube",
  "x",
]);

// Direct media (R2 URLs) is supported by these platforms in the reviewer demo.
const DIRECT_MEDIA_PLATFORMS = new Set([
  "linkedin",
  "facebook",
  "instagram",
  "threads",
  "tiktok",
  "pinterest",
  "youtube",
]);

// Platforms that need a per-post target (channel/board/subreddit) entered in compose.
const PLATFORM_TARGETS = {
  discord: { label: "Discord channel ID", placeholder: "e.g. 123456789012345678" },
  slack: { label: "Slack channel ID", placeholder: "e.g. C0123ABCDEF" },
  pinterest: { label: "Pinterest board", placeholder: "e.g. My Board" },
  reddit: { label: "Subreddit", placeholder: "e.g. r/example" },
};

// ── State ──
let session = null;
let reviewerMode = false;
let connectedRedirectHandled = false;
let directMediaMode = false;
let connectedProfiles = []; // { platform, label, handle, id }[]
let composeAccounts = [];   // accounts for the team selected in the compose dropdown
let scheduledPosts = [];
let currentView = "compose";
// Onboarding (post-sign-in): terms/privacy acceptance + the two marketing
// opt-ins. Anyone missing any of the three is asked again on their next login.
const TERMS_VERSION = "2027.01.02";

// ── Signup source (first-touch, aggregated) ──
// On the first visit, remember the referring site's hostname and any ?ref= / utm_source,
// so the signup can be counted by source. Hostnames only; no paths, no cross-site tracking.
const FIRST_TOUCH_KEY = "fs_first_touch";
(function captureFirstTouch() {
  try {
    if (localStorage.getItem(FIRST_TOUCH_KEY)) return;
    const params = new URLSearchParams(location.search);
    let referrer = "";
    try { referrer = document.referrer ? new URL(document.referrer).hostname : ""; } catch {}
    if (referrer === location.hostname) referrer = "";
    // Returning from a sign-in page isn't where someone found us: don't record it.
    const SIGN_IN_HOSTS = ["accounts.google.com", "appleid.apple.com", "auth.freesurf.tools"];
    if (SIGN_IN_HOSTS.includes(referrer) || referrer.endsWith(".supabase.co")) return;
    localStorage.setItem(FIRST_TOUCH_KEY, JSON.stringify({
      referrer,
      ref: (params.get("ref") || params.get("utm_source") || "").slice(0, 64),
      landing: location.pathname.slice(0, 200),
    }));
  } catch {}
})();

async function recordSignupSource() {
  const answer = $("#onboarding-source")?.value || "";
  let touch = {};
  try { touch = JSON.parse(localStorage.getItem(FIRST_TOUCH_KEY) || "{}"); } catch {}
  try {
    const supabase = await initSupabase();
    // Adds to monthly counts only; the server keeps no per-account answer.
    const { error } = await supabase.rpc("record_post_signup_source", {
      p_answer: answer || null,
      p_referrer: touch.referrer || null,
      p_ref: touch.ref || null,
      p_landing: touch.landing || null,
    });
    if (error) console.warn("[post] signup source not saved:", error.message);
    try { localStorage.removeItem(FIRST_TOUCH_KEY); } catch {}
  } catch (e) {
    console.warn("[post] signup source threw:", e?.message || e);
  }
}
let onboarding = { terms: false, digest: false };
let onboardingDismissed = false; // "Remind me later" — lets them in for this session
let onboardingSourceDone = false; // "How did you find us?" answered this session
let onboardingDigestStepDone = false; // digest page passed this session (new accounts)
let pendingEcosystem = false; // new accounts: ecosystem updates choice, saved at terms
let pendingDigest = null; // new accounts: true/false = choice to save at terms, null = "remind me later"
let digestNudge = null; // "next" (email goes out at the terms) | "sent" while the "confirm your email" page is showing
let digestReminder = null; // Compose side panel: "pending" | "failed" | "confirmed"
let calYear = new Date().getFullYear();
let calMonth = new Date().getMonth();
let calSelected = null;

const $ = (s) => document.querySelector(s);

// ── API helper: prepends API_BASE, attaches the session token, and retries
// once with a freshly-refreshed session if the server says the token is stale.
// If the session is truly dead, asks the user to sign in again. ──
async function apiFetch(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (session?.access_token && !headers.Authorization) headers.Authorization = `Bearer ${session.access_token}`;
  let res = await fetch(`${API_BASE}${path}`, { ...options, headers });
  if (res.status === 401) {
    // Token may be expired while Supabase's auto-refresh is still in flight. Force
    // a refresh (via the refresh token) and retry once before giving up.
    let token = null;
    try {
      const supabase = await initSupabase();
      const { data } = await supabase.auth.refreshSession();
      token = data?.session?.access_token || null;
      if (token) session = { ...session, access_token: token, user: data.session.user || session?.user };
    } catch { token = null; }
    if (!token) {
      const fresh = await getSharedSession();
      if (fresh?.accessToken) {
        token = fresh.accessToken;
        session = { ...session, ...fresh, access_token: fresh.accessToken, user: fresh.user || session?.user };
      }
    }
    if (token) {
      headers.Authorization = `Bearer ${token}`;
      res = await fetch(`${API_BASE}${path}`, { ...options, headers });
    }
    if (res.status === 401) handleExpiredSession();
  }
  return res;
}

async function readJson(res) {
  const text = await res.text();
  if (!text) return null;
  try { return JSON.parse(text); } catch { return { __raw: text.slice(0, 300) }; }
}

function handleExpiredSession() {
  if (!session) return;
  session = null;
  connectedProfiles = [];
  renderAuthUI();
  renderPlatformChips();
  showView("welcome");
  showFeedback("Your session expired. Please sign in again.", "warning");
}

// ── Custom confirmation modal (replaces window.confirm so browsers can't
// auto-block prompts / show "don't prompt again"). ──
function confirmModal(message, title = "Are you sure?") {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.innerHTML = `
      <div class="modal" role="dialog" aria-modal="true">
        <div class="modal-header"><div class="modal-title">${esc(title)}</div></div>
        <div class="modal-body"><p style="margin:0;color:var(--text);font-size:0.9375rem;">${esc(message)}</p></div>
        <div class="modal-footer">
          <button class="btn btn-ghost" data-m="no">Cancel</button>
          <button class="btn btn-primary" data-m="yes">Confirm</button>
        </div>
      </div>`;
    const done = (val) => { overlay.remove(); resolve(val); };
    overlay.querySelector('[data-m="no"]').addEventListener("click", () => done(false));
    overlay.querySelector('[data-m="yes"]').addEventListener("click", () => done(true));
    overlay.addEventListener("click", (e) => { if (e.target === overlay) done(false); });
    overlay.querySelector(".modal-close")?.addEventListener("click", () => done(false));
    document.body.appendChild(overlay);
    overlay.querySelector('[data-m="yes"]')?.focus();
  });
}
// ── Generic choice modal (2–3 buttons) used for video preflight warnings. ──
function choiceModal({ title, message, options }) {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.innerHTML = `
      <div class="modal" role="dialog" aria-modal="true">
        <div class="modal-header"><div class="modal-title">${esc(title)}</div></div>
        <div class="modal-body"><p style="margin:0;color:var(--text);font-size:0.9375rem;white-space:pre-line;">${esc(message)}</p></div>
        <div class="modal-footer">
          ${options.map((o, i) => `<button class="btn ${o.variant === "primary" ? "btn-primary" : "btn-ghost"}" data-i="${i}">${esc(o.label)}</button>`).join("")}
        </div>
      </div>`;
    const done = (val) => { overlay.remove(); resolve(val); };
    overlay.querySelectorAll("button[data-i]").forEach((b) =>
      b.addEventListener("click", () => done(options[Number(b.dataset.i)].value))
    );
    overlay.addEventListener("click", (e) => { if (e.target === overlay) done(options[options.length - 1]?.value); });
    document.body.appendChild(overlay);
    overlay.querySelector("button[data-i]")?.focus();
  });
}

// ── Video preflight helpers ──
// Files up to ~90 MB use Bundle's simple upload. Anything larger (up to 5 GB)
// is sliced into 64 MiB parts and sent through Bundle's multipart API, so the
// Cloudflare 100 MB request-body cap no longer limits video size.
const VIDEO_MAX_UPLOAD_MB = 5120;
const SIMPLE_UPLOAD_MAX_MB = 90;
const VIDEO_LIMIT_MB = 100;

function fmtMb(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fmtDuration(sec) {
  const s = Math.round(Number(sec) || 0);
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, "0")}`;
}

function getVideoMetadata(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement("video");
    v.preload = "metadata";
    v.muted = true;
    const finish = (meta) => { URL.revokeObjectURL(url); resolve(meta); };
    v.onloadedmetadata = () => finish({ width: v.videoWidth, height: v.videoHeight, duration: v.duration });
    v.onerror = () => finish({});
    v.src = url;
  });
}

function videoHelpModal() {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.innerHTML = `
      <div class="modal" role="dialog" aria-modal="true">
        <div class="modal-header"><div class="modal-title">Video requirements &amp; free fixes</div></div>
        <div class="modal-body" style="max-height:65vh;overflow:auto;color:var(--text);font-size:0.9rem;line-height:1.55;">
          <div style="border:1px solid var(--border);background:var(--bg-alt);border-radius:10px;padding:12px;margin-bottom:14px;">
            <strong>Upload limit: 5 GB per video.</strong><br>
            Long videos now upload automatically in 64 MiB parts, so the old Cloudflare ${VIDEO_LIMIT_MB} MB request cap no longer applies. Files under ~${SIMPLE_UPLOAD_MAX_MB} MB still use the faster single-request path; larger ones switch to multipart. Uploads are cheaper and faster when compressed, and platform duration limits still apply (Reels &le;90s, Shorts &le;60s, TikTok &le;10 min). For very long videos, exporting 720p at a lower bitrate is still the quickest way to keep uploads fast.
          </div>

          <p style="margin:0 0 4px;"><strong>Quickest fix: CapCut</strong></p>
          <p style="margin:0 0 2px;color:var(--text-muted);">Desktop (best for crop + compress in one pass):</p>
          <ol style="margin:0 0 10px 18px;padding:0;">
            <li>New project &rarr; import your video.</li>
            <li><strong>Set the canvas/ratio:</strong>
              <ul style="margin:4px 0 0 18px;padding:0;">
                <li>TikTok / Instagram Reels: <strong>9:16</strong> (1080&times;1920).</li>
                <li>Instagram feed: <strong>4:5</strong> (1080&times;1350) using a custom canvas if your version doesn't list 4:5. <strong>1:1 (1080&times;1080) is also accepted</strong> and is a built-in preset.</li>
                <li>Facebook feed: 4:5 or 16:9. YouTube: 16:9.</li>
              </ul>
            </li>
            <li>Scale/position the clip (or use Auto reframe), then trim to the platform limit (Instagram/Facebook Reels &le;15/20 min, YouTube Shorts &le;3 min, TikTok &le;10 min).</li>
            <li><strong>Export</strong>: Format MP4, Codec H.264, Resolution 1080p (or 720p for smaller), Frame rate 30, <strong>Bitrate &rarr; Custom/Lower</strong>.</li>
            <li>Target &le;90 MB. Use a lower export bitrate and/or 720p for longer clips.</li>
          </ol>
          <p style="margin:0 0 2px;color:var(--text-muted);">Mobile:</p>
          <ol style="margin:0 0 10px 18px;padding:0;">
            <li>Import &rarr; trim and set Ratio to 9:16 or 1:1.</li>
            <li>Export at 1080p or 720p, 30 fps. Mobile has less bitrate control &mdash; use desktop CapCut, HandBrake, Clipchamp, or ffmpeg for 4:5 or strict size targets.</li>
          </ol>
          <p style="margin:0 0 14px;color:var(--text-muted);">Basic CapCut exports are watermark-free; some templates/effects are Pro-only. If 4:5 isn't available in your version, use custom 1080&times;1350, or 1:1 (Instagram accepts it); Canva and Clipchamp also have Instagram-portrait presets.</p>

          <p style="margin:0 0 4px;"><strong>Recommended order</strong></p>
          <ol style="margin:0 0 14px 18px;padding:0;">
            <li><strong>Compress</strong> to under ~90 MB (smaller uploads faster).</li>
            <li><strong>Crop or pad</strong> to the target aspect ratio (9:16 for TikTok/Reels; 4:5&ndash;1.91:1 for Instagram feed).</li>
            <li><strong>Trim</strong> if needed (Instagram Reels &le;15 min, YouTube Shorts &le;3 min, TikTok &le;10 min).</li>
            <li><strong>Re-add the edited file</strong> and post/schedule.</li>
          </ol>

          <p style="margin:0 0 4px;"><strong>Platform requirements</strong></p>
          <table style="width:100%;border-collapse:collapse;font-size:0.8rem;margin-bottom:14px;">
            <thead>
              <tr style="text-align:left;color:var(--text-muted);">
                <th style="padding:6px;border-bottom:1px solid var(--border);">Surface</th>
                <th style="padding:6px;border-bottom:1px solid var(--border);">Aspect</th>
                <th style="padding:6px;border-bottom:1px solid var(--border);">Notes</th>
              </tr>
            </thead>
            <tbody>
              <tr><td style="padding:6px;border-bottom:1px solid var(--border);">Instagram feed</td><td style="padding:6px;border-bottom:1px solid var(--border);">4:5 &ndash; 1.91:1</td><td style="padding:6px;border-bottom:1px solid var(--border);">Image, video, or carousel (&le;10). Not a Reel.</td></tr>
              <tr><td style="padding:6px;border-bottom:1px solid var(--border);">Instagram Reels</td><td style="padding:6px;border-bottom:1px solid var(--border);">9:16</td><td style="padding:6px;border-bottom:1px solid var(--border);">Single vertical video, 3s&ndash;15 min (per Bundle docs).</td></tr>
              <tr><td style="padding:6px;border-bottom:1px solid var(--border);">Instagram Stories</td><td style="padding:6px;border-bottom:1px solid var(--border);">9:16</td><td style="padding:6px;border-bottom:1px solid var(--border);">24h, image or video.</td></tr>
              <tr><td style="padding:6px;border-bottom:1px solid var(--border);">Facebook feed</td><td style="padding:6px;border-bottom:1px solid var(--border);">4:5 &ndash; 16:9</td><td style="padding:6px;border-bottom:1px solid var(--border);">One video or up to 10 images; don't mix.</td></tr>
              <tr><td style="padding:6px;border-bottom:1px solid var(--border);">Facebook Reels</td><td style="padding:6px;border-bottom:1px solid var(--border);">9:16</td><td style="padding:6px;border-bottom:1px solid var(--border);">Vertical short-form; separate from Instagram Reels.</td></tr>
              <tr><td style="padding:6px;border-bottom:1px solid var(--border);">TikTok</td><td style="padding:6px;border-bottom:1px solid var(--border);">9:16</td><td style="padding:6px;border-bottom:1px solid var(--border);">Video &le;10 min; photo mode: 2&ndash;10 JPG/JPEG/WebP.</td></tr>
              <tr><td style="padding:6px;border-bottom:1px solid var(--border);">YouTube</td><td style="padding:6px;border-bottom:1px solid var(--border);">16:9 / 9:16</td><td style="padding:6px;border-bottom:1px solid var(--border);">Title required; Shorts are vertical/square (1:3&ndash;1:1) and &le;3 min. Longer or landscape videos post as regular videos.</td></tr>
              <tr><td style="padding:6px;border-bottom:1px solid var(--border);">X</td><td style="padding:6px;border-bottom:1px solid var(--border);">1:1 &ndash; 16:9</td><td style="padding:6px;border-bottom:1px solid var(--border);">One video or up to 4 images.</td></tr>
              <tr><td style="padding:6px;border-bottom:1px solid var(--border);">LinkedIn</td><td style="padding:6px;border-bottom:1px solid var(--border);">16:9 (recommended)</td><td style="padding:6px;border-bottom:1px solid var(--border);">Text required; video up to ~10 min.</td></tr>
              <tr><td style="padding:6px;border-bottom:1px solid var(--border);">Threads</td><td style="padding:6px;border-bottom:1px solid var(--border);">9:16 (recommended)</td><td style="padding:6px;border-bottom:1px solid var(--border);">One video or up to 10 images; don't mix.</td></tr>
              <tr><td style="padding:6px;border-bottom:1px solid var(--border);">Pinterest</td><td style="padding:6px;border-bottom:1px solid var(--border);">9:16 (recommended)</td><td style="padding:6px;border-bottom:1px solid var(--border);">One image/video per pin; board required.</td></tr>
            </tbody>
          </table>

          <p style="margin:0 0 4px;"><strong>Free tools</strong></p>
          <ul style="margin:0 0 14px 18px;padding:0;">
            <li><a href="https://handbrake.fr/" target="_blank" rel="noopener">HandBrake</a> &mdash; desktop compressor/resizer (free).</li>
            <li><a href="https://clipchamp.com/" target="_blank" rel="noopener">Clipchamp</a> &mdash; browser editor: trim, crop, resize, export 1080p (free).</li>
            <li><a href="https://www.capcut.com/" target="_blank" rel="noopener">CapCut</a> &mdash; trim, crop/resize to 9:16, and export at a lower bitrate (free).</li>
            <li><a href="https://www.canva.com/video-editor/" target="_blank" rel="noopener">Canva Video Editor</a> &mdash; resize presets for TikTok/Reels (free tier).</li>
            <li><a href="https://cloudconvert.com/mp4-converter" target="_blank" rel="noopener">CloudConvert</a> &mdash; convert/compress online (free daily quota).</li>
            <li><a href="https://www.freeconvert.com/video-compressor" target="_blank" rel="noopener">FreeConvert</a> &mdash; video compressor (free limit).</li>
            <li><a href="https://8mb.video/" target="_blank" rel="noopener">8mb.video</a> &mdash; target a specific file size.</li>
          </ul>

          <p style="margin:12px 0 4px;"><strong>Quality tips</strong></p>
          <ul style="margin:0 0 8px 18px;padding:0;">
            <li>Prefer MP4 (H.264 + AAC) &mdash; most compatible.</li>
            <li>1080p is plenty; 4K just makes files larger.</li>
            <li>CRF 22&ndash;24 balances quality/size; lower = better quality and bigger files.</li>
            <li>Keep audio at 128 kbps.</li>
            <li>If a platform crops heads, scale the clip down and pad with a background instead of hard cropping (CapCut/Clipchamp can do this).</li>
            <li>For very long videos, some editors limit export length or features; HandBrake/ffmpeg handle longer clips, but the 100 MB upload cap still applies (use 720p / lower bitrate for 4+ minutes).</li>
          </ul>

          <p style="margin-bottom:0;color:var(--text-muted);">Automatic compression/cropping is planned. For now, these manual steps are the reliable path.</p>
        </div>
        <div class="modal-footer">
          <button class="btn btn-primary" data-close>Got it</button>
        </div>
      </div>`;
    const done = () => { overlay.remove(); resolve(); };
    overlay.querySelector("[data-close]").addEventListener("click", done);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) done(); });
    document.body.appendChild(overlay);
    overlay.querySelector("[data-close]")?.focus();
  });
}

async function showCompressionTips() {
  await videoHelpModal();
}

function videoSpecIssues(platforms) {
  const issues = [];
  const format = selectedVideoFormat();
  for (const m of uploadedMedia) {
    if (m.type !== "video") continue;
    const ratio = m.width && m.height ? m.width / m.height : null;
    const duration = Number(m.duration) || 0;
    const mb = (m.file?.size || 0) / (1024 * 1024);
    const label = m.file?.name || "Video";
    const dims = m.width && m.height ? `${m.width}×${m.height} (${ratio.toFixed(2)}:1)` : "an unknown size";

    if (platforms.includes("instagram")) {
      if (duration > 180) {
        issues.push(
          `Videos longer than 3 minutes on Instagram aren't pushed to people outside your followers, according to Meta. ${label} is ${fmtDuration(duration)}; it will still post, but reach may be limited to people who already follow you. Trim to ≤3 min if you want it distributed to non-followers.`
        );
      }
      if (duration > 900) {
        issues.push(`Instagram: ${label} is ${fmtDuration(duration)} — over Instagram's 15-minute video maximum. Trim it before posting.`);
      }
      if (format === "reel") {
        if (ratio && ratio > 1.0) {
          issues.push(`Instagram Reel: ${label} is ${dims}. Reels are designed for 9:16 vertical; a landscape video will be cropped or letterboxed.`);
        }
        if (mb > 300) {
          issues.push(`Instagram Reel: ${label} is ${fmtMb(m.file.size)} — over Instagram's 300 MB Reel limit.`);
        }
      } else if (format === "feed") {
        if (ratio && (ratio < 0.8 || ratio > 1.91)) {
          issues.push(`Instagram feed: ${label} is ${dims}. Feed video must be 4:5 to 1.91:1; use Reel for 9:16 video, or re-export at 4:5 (1080×1350) / 1:1 (1080×1080).`);
        }
      } else if (format === "story") {
        if (duration > 60) issues.push(`Instagram Story: ${label} is ${fmtDuration(duration)} — Stories max out at 60 seconds.`);
        if (mb > 100) issues.push(`Instagram Story: ${label} is ${fmtMb(m.file.size)} — Stories max out at 100 MB.`);
        if (ratio && ratio > 1.0) {
          issues.push(`Instagram Story: ${label} is ${dims}. Stories are full-screen 9:16; a landscape video will be cropped.`);
        }
      }
    }
    if (platforms.includes("tiktok")) {
      if (ratio && ratio > 0.85) {
        issues.push(`TikTok: ${label} is ${dims}. TikTok recommends 9:16 vertical (1080×1920); it may crop or letterbox this video. Edit to 9:16 for best results. CapCut fix: set Ratio to 9:16 (1080×1920) and export 1080p at a lower bitrate.`);
      }
      if (duration > 600) {
        issues.push(`TikTok: ${label} is ${fmtDuration(duration)} long — over TikTok's 10-minute limit. Trim it in CapCut or another editor before posting.`);
      }
    }
    if (platforms.includes("facebook")) {
      if (format === "reel") {
        if (ratio && ratio > 1.0) {
          issues.push(`Facebook Reel: ${label} is ${dims}. Reels are vertical; a landscape video will be cropped or letterboxed.`);
        }
      } else if (format === "story") {
        if (duration > 60) issues.push(`Facebook Story: ${label} is ${fmtDuration(duration)} — Stories max out at 60 seconds.`);
      } else if (ratio && (ratio < 0.8 || ratio > 1.78)) {
        issues.push(`Facebook feed: ${label} is ${ratio.toFixed(2)}:1. Feed video works best between 4:5 and 16:9; other ratios may be cropped.`);
      }
    }
  }
  const singleVideo = uploadedMedia.length === 1 && uploadedMedia[0].type === "video";
  if ((platforms.includes("instagram") || platforms.includes("facebook")) && singleVideo && !format) {
    issues.push("This video doesn't fit any Instagram/Facebook format at its current size, length, or aspect ratio. Re-export it as 9:16 (Reel/Story), or 4:5–1.91:1 (Feed video), then re-add it.");
  }
  return issues;
}

async function confirmVideoSpecs(platforms) {
  const issues = videoSpecIssues(platforms);
  if (!issues.length) return true;
  const choice = await choiceModal({
    title: "Video may not fit the selected platforms",
    message:
      `${issues.join("\n\n")}\n\nAutomatic adjustment isn't available yet. Open the free tools for crop/pad/trim recipes, or continue without adjustment (the platform may crop or trim it).`,
    options: [
      { label: "Free tools & tips", value: "help" },
      { label: "Cancel & edit", value: "edit", variant: "primary" },
      { label: "Post without adjustment", value: "post" },
    ],
  });
  if (choice === "help") { await videoHelpModal(); return false; }
  return choice === "post";
}

const $$ = (s) => document.querySelectorAll(s);

// ── Auth ──

// Reuse the single shared Supabase client from freesurf-auth.js. Creating a new
// client per call spawns multiple GoTrueClient instances on the same storage key,
// which causes token-refresh races and intermittent 401s.
async function initSupabase() {
  return getSupabase();
}

let authStateListenerAttached = false;

async function refreshAuth() {
  try {
    await getSharedSession();
    const supabase = await initSupabase();
    const { data } = await supabase.auth.getSession();
    session = data.session;
    // Keep the local `session` in sync with Supabase's background token refresh.
    // Without this, `session.access_token` goes stale and the next request 401s,
    // which bounces the user back to the compose view on the first analytics load.
    if (!authStateListenerAttached) {
      authStateListenerAttached = true;
      supabase.auth.onAuthStateChange((event, newSession) => {
        if (event === "TOKEN_REFRESHED" || event === "SIGNED_IN") {
          if (newSession?.access_token) session = { ...session, access_token: newSession.access_token, user: newSession.user };
        } else if (event === "SIGNED_OUT") {
          session = null;
        }
      });
    }
  } catch { session = null; }
  await loadOnboardingState();
  await fetchProfiles();
  await fetchTeams();
  await fetchReviewerStatus();
  renderAuthUI();
  fetchDigestStatus(); // fills the cat's speech bubble; never holds up sign-in
  if (!connectedRedirectHandled) {
    connectedRedirectHandled = true;
    handleConnectedRedirect();
  }
}

function handleConnectedRedirect() {
  const params = new URLSearchParams(location.search);
  const connected = params.get("connected");
  if (!connected) return;
  const error = params.get("error");
  history.replaceState({}, "", location.pathname);
  if (error) {
    alert(`Connection failed: ${error.replace(/_/g, " ")}`);
    return;
  }
  showView("accounts");
  setTimeout(() => showView("accounts"), 250);
}

async function fetchReviewerStatus() {
  if (!session?.access_token) { reviewerMode = false; return; }
  try {
    const res = await apiFetch(`/api/reviewer`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    const data = await res.json();
    reviewerMode = Boolean(data?.reviewer);
  } catch {
    reviewerMode = false;
  }
}

async function fetchProfiles() {
  if (!session?.access_token) { connectedProfiles = []; return; }
  try {
    // Fetch our platform tokens
    const res = await apiFetch(`/api/profiles`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    const data = await res.json();
    // Bluesky now connects via Bundle too; ignore any legacy local app-password token.
    connectedProfiles = (data.profiles || []).filter((p) => p.platform !== "bluesky");

    // Also fetch Bundle-connected accounts (for the selected team)
    const teamQ = accountsTeamId ? `?teamId=${encodeURIComponent(accountsTeamId)}` : "";
    const bundleRes = await apiFetch(`/api/bundle-accounts${teamQ}`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    const bundleData = await bundleRes.json();
    console.log("bundle-accounts", { teamId: accountsTeamId || "(active)", status: bundleRes.status, data: bundleData });
    for (const acc of bundleData || []) {
      if (!connectedProfiles.some((p) => p.platform === acc.platform && p.handle === acc.handle)) {
        connectedProfiles.push({
          platform: acc.platform,
          label: acc.handle || acc.platform,
          handle: acc.handle,
          id: `bundle-${acc.platform}`,
          channels: acc.channels || [],
          selectedChannelId: acc.selectedChannelId || "",
        });
      }
    }
  } catch {
    // keep existing profiles
  }
}

function renderAuthUI() {
  const signedIn = Boolean(session?.user);
  $("#user-email").textContent = signedIn ? session.user.email : "";
  document.documentElement.dataset.reviewer = reviewerMode ? "true" : "false";
  $("#reviewer-badge")?.classList.toggle("hidden", !reviewerMode);
  $("#youtube-direct")?.classList.toggle("hidden", !reviewerMode);
  $("#youtube-comments-card")?.classList.toggle("hidden", !reviewerMode);
  const directMediaToggle = $("#direct-media-toggle");
  if (directMediaToggle) {
    directMediaToggle.checked = reviewerMode;
    directMediaMode = reviewerMode && directMediaToggle.checked;
  }
  $("#btn-sign-in").classList.toggle("hidden", signedIn);
  $("#btn-sign-out").classList.toggle("hidden", !signedIn);

  // Hide sidebar/menu on the landing page AND during (blocking) onboarding
  const inOnboarding = signedIn && needsOnboarding();
  const sidebar = $("#sidebar");
  if (sidebar) sidebar.classList.toggle("hidden", !signedIn || inOnboarding);

  // Hide the hamburger menu on the landing page (it only makes sense when signed in)
  const menuBtn = $("#mobile-menu-btn");
  if (menuBtn) menuBtn.classList.toggle("hidden", !signedIn || inOnboarding);

  // Show/hide nav items based on auth
  const topbarNav = $("#topbar-nav");
  if (topbarNav) {
    topbarNav.querySelectorAll(".nav-link").forEach((l) => {
      if (l.dataset.view === "compose" || l.dataset.view === "accounts") {
        l.style.display = signedIn ? "" : "none";
      }
    });
  }

  renderDigestPanel();

  // Switch between welcome, onboarding and the signed-in app
  if (!signedIn) {
    showView("welcome");
  } else if (needsOnboarding()) {
    showView("onboarding");
  } else if (currentView === "welcome" || currentView === "auth" || currentView === "onboarding") {
    showView("compose");
  } else {
    showView(currentView);
  }
}

$("#btn-sign-out").addEventListener("click", async () => {
  const supabase = await initSupabase();
  await supabase.auth.signOut();
  await clearSharedSession();
  session = null;
  onboarding = { terms: false, digest: false };
  onboardingDismissed = false;
  onboardingSourceDone = false;
  onboardingDigestStepDone = false;
  pendingDigest = null;
  connectedProfiles = [];
  renderAuthUI();
  renderPlatformChips();
});

// ── Local Auth (sign in / sign up) ──

let authMode = "signin";

function showAuth() {
  setAuthMode("signin");
  $("#auth-email").value = "";
  $("#auth-password").value = "";
  $("#auth-confirm").value = "";
  const errEl = $("#auth-error");
  errEl.className = "feedback";
  errEl.textContent = "";
  $("#auth-form").classList.remove("hidden");
  $("#auth-verify").classList.add("hidden");
  showView("auth");
}

function showAuthVerify() {
  $("#auth-form").classList.add("hidden");
  $("#auth-verify").classList.remove("hidden");
}

function setAuthMode(mode) {
  authMode = mode;
  $("#auth-title").textContent = mode === "signin" ? "Sign in" : "Create account";
  $("#auth-subtitle").textContent =
    mode === "signin" ? "Sign in to start cross-posting." : "Create a free account to get started.";
  $("#auth-confirm-group").classList.toggle("hidden", mode === "signin");
  $("#btn-auth-submit").textContent = mode === "signin" ? "Sign in" : "Create account";
  $("#btn-auth-toggle").textContent =
    mode === "signin" ? "Don't have an account? Sign up" : "Already have an account? Sign in";
  const errEl = $("#auth-error");
  errEl.className = "feedback";
  errEl.textContent = "";
}

$("#btn-sign-in").addEventListener("click", showAuth);
$("#btn-auth-toggle").addEventListener("click", () =>
  setAuthMode(authMode === "signin" ? "signup" : "signin")
);
$("#btn-auth-back").addEventListener("click", showAuth);

async function oauthSignIn(provider) {
  const errEl = $("#auth-error");
  errEl.className = "feedback";
  try {
    const supabase = await initSupabase();
    const { error } = await supabase.auth.signInWithOAuth({
      provider,
      options: { redirectTo: window.location.origin },
    });
    if (error) throw error;
    // Supabase redirects to the provider; the page reloads with a session on return.
  } catch (e) {
    errEl.className = "feedback error visible";
    errEl.textContent = e?.message || `Could not start ${provider} sign-in. Is ${provider} auth enabled in Supabase?`;
  }
}

$("#btn-google").addEventListener("click", () => oauthSignIn("google"));
$("#btn-apple").addEventListener("click", () => oauthSignIn("apple"));

$("#btn-auth-submit").addEventListener("click", async () => {
  const email = $("#auth-email").value.trim();
  const password = $("#auth-password").value;
  const confirm = $("#auth-confirm").value;
  const errEl = $("#auth-error");
  errEl.className = "feedback";

  if (!email || !password) {
    errEl.className = "feedback error visible";
    errEl.textContent = "Please enter your email and password.";
    return;
  }
  if (authMode === "signup") {
    if (password.length < 6) {
      errEl.className = "feedback error visible";
      errEl.textContent = "Password must be at least 6 characters.";
      return;
    }
    if (password !== confirm) {
      errEl.className = "feedback error visible";
      errEl.textContent = "Passwords don't match.";
      return;
    }
  }

  const btn = $("#btn-auth-submit");
  btn.disabled = true;
  btn.textContent = "Please wait…";

  try {
    const supabase = await initSupabase();
    if (authMode === "signin") {
      const { error } = await supabase.auth.signInWithPassword({ email, password });
      if (error) throw error;
      await refreshAuth();
    } else {
      const { data: signUpData, error } = await supabase.auth.signUp({
        email,
        password,
        options: { emailRedirectTo: window.location.origin },
      });
      if (error) throw error;

      // Terms consent and the marketing opt-in (FeedFree Digest) are NOT
      // collected here anymore. They are asked in the post-sign-in onboarding
      // flow, so they are also shown to social-login users. See
      // renderOnboarding() / loadOnboardingState() below.
      if (signUpData?.session) {
        // Email confirmation is disabled — sign the user straight in.
        await refreshAuth();
      } else {
        // Email confirmation still enabled — show the verify state as a fallback.
        $("#auth-verify-text").textContent = "Check your email to verify your address and get started.";
        showAuthVerify();
      }
      return;
    }
  } catch (e) {
    errEl.className = "feedback error visible";
    errEl.textContent = e?.message || "Authentication failed.";
  } finally {
    btn.disabled = false;
    btn.textContent = authMode === "signin" ? "Sign in" : "Create account";
  }
});

// ── Onboarding (post-sign-in: Terms & Privacy + the FeedFree Digest opt-in) ──

function onboardingComplete() {
  return onboarding.terms && onboarding.digest;
}

function needsOnboarding() {
  if (!session?.user) return false;
  if (!onboarding.terms) return true;        // Terms are blocking
  if (digestNudge) return true;              // just subscribed: show "confirm your email" once
  if (onboardingDismissed) return false;     // opt-in deferred for this session
  return !onboarding.digest;
}

async function loadOnboardingState() {
  onboarding = { terms: false, digest: false };
  onboardingDismissed = false;
  onboardingSourceDone = false;
  onboardingDigestStepDone = false;
  pendingDigest = null;
  digestNudge = null;
  digestReminder = null;
  if (!session?.user) return;
  try {
    const supabase = await initSupabase();
    const { data, error } = await supabase
      .from("consents")
      .select("type")
      .eq("user_id", session.user.id);
    if (error) { console.error("[post] onboarding state load failed:", error.message); return; }
    for (const row of data || []) {
      if (row.type === "terms") onboarding.terms = true;
      else if (row.type === "onboarding_digest") onboarding.digest = true;
    }
  } catch (e) {
    console.error("[post] onboarding state load threw:", e?.message || e);
  }
}

function renderOnboarding() {
  const termsDone = onboarding.terms;
  const errEl = $("#onboarding-error");
  if (errEl) { errEl.className = "feedback"; errEl.textContent = ""; }
  // New accounts: 1) how did you find us, 2) FeedFree Digest, 3) terms.
  // Nothing is saved until the terms are accepted; the digest choice is held until then.
  // Accounts that accepted terms earlier but never answered the digest see only the digest page.
  let page;
  if (digestNudge) page = "confirm";
  else if (termsDone) page = "digest";
  else if (!onboardingSourceDone) page = "source";
  else if (!onboardingDigestStepDone) page = "digest";
  else page = "terms";
  const stepNo = termsDone ? 0 : { source: 1, digest: 2, confirm: 2, terms: 3 }[page];
  $("#onboarding-title").textContent = page === "confirm" ? "One small thing" : page === "terms" ? "Almost there" : "Welcome to FreeSurf Post";
  $("#onboarding-subtitle").textContent = stepNo ? `Step ${stepNo} of 3` : page === "confirm" ? "" : "One more thing";
  $("#onboarding-step-source").classList.toggle("hidden", page !== "source");
  $("#onboarding-step-2").classList.toggle("hidden", page !== "digest");
  $("#onboarding-step-1").classList.toggle("hidden", page !== "terms");
  $("#onboarding-step-confirm").classList.toggle("hidden", page !== "confirm");
  if (page === "confirm") renderDigestNudge();
  const finishBtn = $("#btn-onboarding-finish");
  if (finishBtn) {
    finishBtn.disabled = !anyOnboardingOptIn();
    finishBtn.textContent = "Subscribe and continue";
  }
  const termsBox = $("#onboarding-terms");
  if (termsBox) termsBox.checked = false;
  const btn = $("#btn-onboarding-terms");
  if (btn) { btn.disabled = true; btn.textContent = "Accept & continue"; }
}

async function recordConsent(type, version) {
  const supabase = await initSupabase();
  const { error } = await supabase.from("consents").insert({
    user_id: session.user.id,
    type,
    version,
  });
  if (error) throw error;
}

async function acceptTerms() {
  const btn = $("#btn-onboarding-terms");
  const errEl = $("#onboarding-error");
  btn.disabled = true;
  btn.textContent = "Please wait…";
  try {
    await recordConsent("terms", TERMS_VERSION);
    recordSignupSource(); // best-effort, never blocks onboarding
    onboarding.terms = true;
    if (pendingDigest === null) {
      onboardingDismissed = true; // "remind me later": ask again next session
    } else {
      try {
        await saveDigestChoice(pendingDigest, pendingEcosystem);
      } catch (e) {
        console.warn("[post] digest choice not saved:", e?.message || e);
        onboardingDismissed = true;
      }
    }
    renderAuthUI();
  } catch (e) {
    errEl.className = "feedback error visible";
    errEl.textContent = e?.message || "Could not save your agreement. Please try again.";
  } finally {
    btn.textContent = "Accept & continue";
    btn.disabled = !$("#onboarding-terms").checked;
  }
}

// Either opt-in on the newsletter step enables "Subscribe and continue".
function anyOnboardingOptIn() {
  return Boolean($("#onboarding-digest")?.checked || $("#onboarding-ecosystem")?.checked);
}

// FreeSurf ecosystem updates: the shared single-opt-in list kept by the main
// site (same list the contractor signup uses). Best-effort.
async function subscribeEcosystemUpdates(email) {
  try {
    const res = await fetch("https://free.surf/api/subscribe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, lists: ["ecosystem_updates"], source: "post_onboarding" }),
    });
    if (!res.ok) console.warn("[post] ecosystem updates signup failed:", res.status);
  } catch (e) {
    console.warn("[post] ecosystem updates signup threw:", e?.message || e);
  }
}

// Record the digest decision (accept or decline) so we don't ask again, and subscribe if yes.
async function saveDigestChoice(wantsDigest, wantsEcosystem = false) {
  const email = (session.user.email || "").trim().toLowerCase();
  await recordConsent("onboarding_digest", wantsDigest ? "accepted" : "declined");
  if (wantsEcosystem && email) await subscribeEcosystemUpdates(email);
  if (wantsDigest && email) {
    const result = await requestDigestSignup(email);
    digestReminder = result === "sent" ? "pending" : result === "failed" ? "failed" : null;
  }
  onboarding.digest = true;
}

// Signs up and sends the confirmation email. "sent" = they still need to confirm,
// "confirmed" = already on the list, "failed" = no email went out.
async function requestDigestSignup(email) {
  try {
    const supabase = await initSupabase();
    const { data, error } = await supabase.functions.invoke("feedfree-create-signup", {
      body: { email, topics: [] },
    });
    if (error || !data?.ok) { console.warn("[post] FeedFree Digest signup failed"); return "failed"; }
    return data.status === "confirmed_existing" ? "confirmed" : "sent";
  } catch (e) {
    console.warn("[post] FeedFree Digest signup threw:", e?.message || e);
    return "failed";
  }
}

// Adds "before <strong>email</strong> after" as text, never as HTML.
function setEmailText(el, before, after) {
  const who = document.createElement("strong");
  who.textContent = (session?.user?.email || "").trim().toLowerCase();
  el.replaceChildren(before, who, after);
}

function renderDigestNudge() {
  const text = $("#onboarding-confirm-text");
  if (digestNudge === "sent") setEmailText(text, "We sent an email to ", ". Open it and tap \"Confirm email\" to start getting the newsletter.");
  else setEmailText(text, "Once you've finished signing up, we'll send an email to ", ". Open it and tap \"Confirm email\" to start getting the newsletter.");
}

// ── Digest reminder: the cat's speech bubble on every signed-in tab (only while the sign-up is unconfirmed) ──

const DIGEST_SNOOZE_MS = 7 * 86400000; // "Not now" hides the bubble for a week
const DIGEST_MAX_LATERS = 5; // after this many "Not now"s, stop asking
const digestLatersKey = () => `fsp_digest_laters_${session?.user?.id || ""}`;
const digestSnoozeKey = () => `fsp_digest_snooze_${session?.user?.id || ""}`;

function digestSnoozed() {
  try {
    return Number(localStorage.getItem(digestLatersKey()) || 0) >= DIGEST_MAX_LATERS
      || Date.now() < Number(localStorage.getItem(digestSnoozeKey()) || 0);
  } catch { return false; }
}

async function fetchDigestStatus() {
  if (!session?.access_token) return;
  try {
    const res = await apiFetch(`/api/digest-status`, { headers: { Authorization: `Bearer ${session.access_token}` } });
    if (!res.ok) return;
    const { status } = await res.json();
    if (status === "pending") digestReminder = digestReminder === "failed" ? "failed" : "pending";
    else if (digestReminder === "pending") digestReminder = status === "confirmed" ? "confirmed" : null;
  } catch { /* the panel is optional */ }
  renderDigestPanel();
}

function renderDigestPanel() {
  const panel = $("#digest-panel");
  if (!panel) return;
  const show = Boolean(session?.user && digestReminder && !digestSnoozed());
  panel.classList.toggle("hidden", !show);
  if (!show) return;
  const done = digestReminder === "confirmed";
  const text = $("#digest-panel-text");
  $("#digest-panel-ask").classList.toggle("hidden", done);
  $("#digest-panel-thanks").classList.toggle("hidden", !done);
  $("#digest-panel-value").classList.toggle("hidden", done);
  $("#digest-panel-resend").classList.toggle("hidden", done);
  $("#digest-panel-later").textContent = done ? "Close" : "Not now";
  if (done) $("#digest-panel-note").textContent = "";
  if (done) text.textContent = "The next FeedFree Digest will land in your inbox.";
  else if (digestReminder === "failed") text.textContent = "We couldn't send your confirmation email. Tap \"Send it again\" to retry.";
  else setEmailText(text, "The newsletter helps keep FreeSurf Post free, so we'd really appreciate it. Look for our email to ", " and tap \"Confirm email\". It may be in spam or promotions.");
}

$("#digest-panel-later")?.addEventListener("click", () => {
  if (digestReminder !== "confirmed") {
    try {
      localStorage.setItem(digestSnoozeKey(), String(Date.now() + DIGEST_SNOOZE_MS));
      localStorage.setItem(digestLatersKey(), String(Number(localStorage.getItem(digestLatersKey()) || 0) + 1));
    } catch {}
  }
  digestReminder = null;
  renderDigestPanel();
});
$("#digest-panel-resend")?.addEventListener("click", async () => {
  const btn = $("#digest-panel-resend");
  const note = $("#digest-panel-note");
  btn.disabled = true;
  btn.textContent = "Sending…";
  const result = await requestDigestSignup((session?.user?.email || "").trim().toLowerCase());
  digestReminder = result === "sent" ? "pending" : result;
  note.textContent = result === "sent" ? "Sent. Use the newest email, older links stop working." : "";
  btn.textContent = "Send it again";
  renderDigestPanel();
  setTimeout(() => { btn.disabled = false; }, result === "sent" ? 30000 : 3000); // don't flood the inbox
});
// Coming back from the inbox: clear the reminder as soon as they've confirmed.
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && digestReminder === "pending") fetchDigestStatus();
});

async function finishOnboarding() {
  const btn = $("#btn-onboarding-finish");
  const errEl = $("#onboarding-error");
  const wantsDigest = $("#onboarding-digest").checked;
  const wantsEcosystem = Boolean($("#onboarding-ecosystem")?.checked);
  if (!onboarding.terms) {
    // New account: hold the choice until the terms are accepted.
    pendingDigest = wantsDigest;
    pendingEcosystem = wantsEcosystem;
    onboardingDigestStepDone = true;
    if (wantsDigest) digestNudge = "next";
    renderOnboarding();
    return;
  }
  btn.disabled = true;
  btn.textContent = "Please wait…";
  try {
    await saveDigestChoice(wantsDigest, wantsEcosystem);
    if (digestReminder === "pending") digestNudge = "sent";
    renderAuthUI();
  } catch (e) {
    errEl.className = "feedback error visible";
    errEl.textContent = e?.message || "Could not save your preferences. Please try again.";
    btn.disabled = !anyOnboardingOptIn();
    btn.textContent = "Subscribe and continue";
  }
}

["#onboarding-digest", "#onboarding-ecosystem"].forEach((sel) => {
  $(sel)?.addEventListener("change", () => {
    const btn = $("#btn-onboarding-finish");
    if (btn) btn.disabled = !anyOnboardingOptIn();
  });
});
$("#onboarding-terms")?.addEventListener("change", (e) => {
  const btn = $("#btn-onboarding-terms");
  if (btn) btn.disabled = !e.target.checked;
});
// Tapping an answer records it and moves on; it's saved alongside the terms acceptance.
document.querySelectorAll("#onboarding-step-source [data-source]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const sel = $("#onboarding-source");
    if (sel) sel.value = btn.dataset.source || "";
    onboardingSourceDone = true;
    renderOnboarding();
  });
});
$("#btn-onboarding-terms")?.addEventListener("click", acceptTerms);
$("#btn-onboarding-finish")?.addEventListener("click", finishOnboarding);
$("#btn-onboarding-confirm-done")?.addEventListener("click", () => {
  digestNudge = null;
  renderAuthUI();
});
$("#btn-onboarding-later")?.addEventListener("click", () => {
  if (!onboarding.terms) {
    // New account: skip the digest for now and move on to the terms.
    pendingDigest = null;
    pendingEcosystem = false;
    onboardingDigestStepDone = true;
    renderOnboarding();
    return;
  }
  onboardingDismissed = true;
  renderAuthUI();
});

// ── Mobile Menu & Sidebar ──

const mobileMenuBtn = $("#mobile-menu-btn");
const sidebar = $("#sidebar");
const sidebarClose = $("#sidebar-close");
const sidebarOverlay = $("#sidebar-overlay");

function toggleSidebar() {
  sidebar.classList.toggle("sidebar-open");
  sidebarOverlay.classList.toggle("active");
  document.body.style.overflow = sidebar.classList.contains("sidebar-open") ? "hidden" : "";
}

if (mobileMenuBtn) {
  mobileMenuBtn.addEventListener("click", toggleSidebar);
}

if (sidebarClose) {
  sidebarClose.addEventListener("click", toggleSidebar);
}

if (sidebarOverlay) {
  sidebarOverlay.addEventListener("click", toggleSidebar);
}

// Close sidebar when clicking nav items on mobile
$$(".sidebar-nav-item").forEach((link) => {
  link.addEventListener("click", () => {
    if (window.innerWidth <= 768) {
      toggleSidebar();
    }
  });
});

// ── Navigation ──

function showView(name) {
  // Onboarding is blocking until Terms are accepted, and keeps re-appearing on
  // login until the opt-in is answered or deferred. Redirect any normal view
  // here while it is still required.
  if (session && needsOnboarding() && name !== "onboarding") name = "onboarding";
  // The app has no homepage of its own (that's free.surf/post); "welcome" means
  // the signed-out start, which is the sign-in view.
  if (name === "welcome") name = session ? "compose" : "auth";
  // Already signed in (e.g. arriving from free.surf/post's "Sign in" link, post.free.surf/#auth):
  // skip the sign-in card and drop #auth from the address.
  if (name === "auth" && session) {
    name = needsOnboarding() ? "onboarding" : "compose";
    if (location.hash === "#auth") history.replaceState(null, "", location.pathname + location.search);
  }
  currentView = name;
  $$(".view").forEach((v) => v.classList.add("hidden"));
  const target = $(`#view-${name}`);
  if (target) target.classList.remove("hidden");

  if (name === "onboarding") renderOnboarding();

  // Update top nav
  $$(".nav-link").forEach((l) => l.classList.toggle("nav-link-active", l.dataset.view === name));
  
  // Update sidebar nav
  $$(".sidebar-nav-item").forEach((l) => l.classList.toggle("sidebar-nav-item-active", l.dataset.view === name));

  // Reflect the view in the URL hash for deep linking (#accounts, #analytics, …)
  try { history.replaceState(null, "", `#${name}`); } catch {}
}

const PROTECTED_VIEWS = new Set(["compose", "accounts"]);

// ── Old topbar navigation (for reference) ──
$$(".nav-link").forEach((link) => {
  link.addEventListener("click", () => {
    if (!session && (link.dataset.view === "compose" || link.dataset.view === "accounts")) {
      showView("welcome");
      return;
    }
    showView(link.dataset.view);
  });
});

// ── Platform Chips ──

// Platforms that are on the roadmap but not ready — shown as "In progress".
const IN_PROGRESS_PLATFORMS = new Set(["reddit", "google_business"]);

// For page-based platforms (Facebook/LinkedIn/YouTube), show the human page
// name chosen in Accounts instead of the raw account id/handle.
function composeAccountLabel(platform, acc) {
  if (!acc) return "";
  if (CHANNEL_PLATFORMS.has(platform)) {
    const channels = acc.channels || [];
    const channel = channels.find(
      (c) => c.id === acc.selectedChannelId || c.externalId === acc.selectedChannelId
    );
    if (channel?.name) return channel.name;
    if (channels.length && !acc.selectedChannelId) return "Select page";
  }
  return acc.handle ? `@${acc.handle}` : (acc.label || "");
}

function renderPlatformChips() {
  const container = $("#platform-toggles");
  container.innerHTML = PLATFORMS.map((p) => {
    const acc = composeAccounts.find((a) => a.platform === p.key);
    const label = composeAccountLabel(p.key, acc);
    const inProgress = IN_PROGRESS_PLATFORMS.has(p.key);
    const connected = Boolean(acc);
    const disabled = inProgress || !connected;
    const title = inProgress ? "In progress" : (!connected ? "Connect this account first" : "");
    return `<label class="platform-chip${connected ? " connected" : ""}${disabled ? " disabled" : ""}" data-platform="${p.key}" title="${title}">
      ${connected ? '<span class="chip-connected-dot"></span>' : ""}${p.name}${inProgress ? " · soon" : ""}${label ? ` ${label}` : ""}
      <input type="checkbox" />
    </label>`;
  }).join("");

  container.querySelectorAll(".platform-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      if (chip.classList.contains("disabled")) return;
      const cb = chip.querySelector("input");
      cb.checked = !cb.checked;
      chip.classList.toggle("selected", cb.checked);
      updatePlatformPreviews();
    });
  });
}

function updatePlatformPreviews() {
  const selected = Array.from($$(".platform-chip.selected")).map((c) => c.dataset.platform);
  const count = $("#preview-count");
  if (count) count.textContent = `${selected.length} platform${selected.length === 1 ? "" : "s"}`;

  // "Posting to:" line beneath the platform chips for clarity.
  const postingTo = $("#posting-to-line");
  if (postingTo) {
    postingTo.textContent = selected.length
      ? `Posting to: ${selected.map((p) => PLATFORMS.find((x) => x.key === p)?.name || p).join(", ")}`
      : "No platforms selected";
  }

  updateDisclosures(selected);
  updateYouTubeTitlePanel(selected);
  updateComposeWarnings();

  // Per-post target input (Discord/Slack channel, Pinterest board, Reddit subreddit).
  const targetRow = $("#platform-target-row");
  const targetInput = $("#platform-target-input");
  const targetPlatform = selected.find((p) => PLATFORM_TARGETS[p]);
  if (targetRow && targetInput) {
    if (targetPlatform) {
      targetRow.classList.remove("hidden");
      $("#platform-target-label").textContent = PLATFORM_TARGETS[targetPlatform].label;
      targetInput.placeholder = PLATFORM_TARGETS[targetPlatform].placeholder;
      targetInput.dataset.platform = targetPlatform;
    } else {
      targetRow.classList.add("hidden");
      delete targetInput.dataset.platform;
    }
  }

  // Remind users to select a Page/Channel for Facebook, LinkedIn, YouTube.
  const reminder = $("#channel-reminder");
  if (reminder) {
    const needsChannel = selected.some((p) => {
      if (!CHANNEL_PLATFORMS.has(p)) return false;
      const acc = composeAccounts.find((a) => a.platform === p);
      return !acc || !acc.selectedChannelId;
    });
    reminder.classList.toggle("hidden", !needsChannel);
  }
}

// Platforms where we surface compliance toggles (AI disclosure, branded content).
const AI_DISCLOSURE_PLATFORMS = new Set(["x", "tiktok", "instagram", "pinterest", "youtube", "facebook"]);
// Bundle's per-platform flag for the AI disclosure. YouTube uses
// `containsSyntheticMedia` (its altered/synthetic-content disclosure); the
// rest accept `isAiGenerated`. Facebook's `isAiGenerated` only applies to
// Reels, so it's handled (and gated) separately in collectPlatformOptions.
const AI_DISCLOSURE_FIELD = {
  x: "isAiGenerated",
  tiktok: "isAiGenerated",
  instagram: "isAiGenerated",
  pinterest: "isAiGenerated",
  youtube: "containsSyntheticMedia",
};

function updateDisclosures(platforms) {
  const panel = $("#disclosures-panel");
  if (!panel) return;
  const aiPlatforms = platforms.filter((p) => AI_DISCLOSURE_PLATFORMS.has(p));
  const tiktok = platforms.includes("tiktok");
  panel.classList.toggle("hidden", !aiPlatforms.length);
  $("#opt-tiktok-brand-wrap")?.classList.toggle("hidden", !tiktok);
  $("#opt-tiktok-draft-wrap")?.classList.toggle("hidden", !tiktok);
  $("#opt-made-for-kids-wrap")?.classList.toggle("hidden", !platforms.includes("youtube"));
  updateMusicPanel(platforms);
}

function updateYouTubeTitlePanel(platforms) {
  const panel = $("#youtube-title-panel");
  if (!panel) return;
  panel.classList.toggle("hidden", !platforms.includes("youtube"));
}

const VIDEO_FORMAT_LABELS = { reel: "Reel", feed: "Feed video", story: "Story" };
const VIDEO_FORMAT_TYPES = { reel: "REEL", feed: "POST", story: "STORY" };

function selectedVideoFormat() {
  const el = document.querySelector('input[name="video-format"]:checked');
  return el ? el.value : null;
}

function videoFormatContext() {
  const platforms = Array.from($$(".platform-chip.selected")).map((c) => c.dataset.platform);
  // Reel/Story/feed-video is a single-video choice. Photos and carousels
  // (including carousels that contain a video) stay as normal POSTs.
  if (uploadedMedia.length !== 1 || uploadedMedia[0].type !== "video") return null;
  const video = uploadedMedia[0];
  const ig = platforms.includes("instagram");
  const fb = platforms.includes("facebook");
  if (!ig && !fb) return null;
  return {
    video,
    ig,
    fb,
    ratio: video.width && video.height ? video.width / video.height : null,
    duration: Number(video.duration) || 0,
    mb: (video.file?.size || 0) / (1024 * 1024),
  };
}

function videoFormatFeasibility(ctx) {
  const { ratio: r, duration: d, mb } = ctx;
  return {
    reel: {
      ok: (!d || d <= 900) && mb <= 300 && (!r || r <= 1.0),
      why: d > 900 ? "Reels max 15 min" : mb > 300 ? "Reels max 300 MB" : (r && r > 1.0) ? "Reels need vertical or square video" : "",
    },
    feed: {
      ok: (!r || (r >= 0.8 && r <= 1.91)) && (!d || d <= 900),
      why: d > 900 ? "Feed video max 15 min" : (r && (r < 0.8 || r > 1.91)) ? "Feed video must be 4:5 to 1.91:1" : "",
    },
    story: {
      ok: (!d || d <= 60) && mb <= 100 && (!r || r <= 1.0),
      why: d > 60 ? "Stories max 60s" : mb > 100 ? "Stories max 100 MB" : (r && r > 1.0) ? "Stories need vertical video" : "",
    },
  };
}

function renderVideoFormatPanel() {
  const panel = $("#video-format-panel");
  if (!panel) return;
  const ctx = videoFormatContext();
  if (!ctx) { panel.classList.add("hidden"); return; }
  panel.classList.remove("hidden");

  const f = videoFormatFeasibility(ctx);
  for (const key of ["reel", "feed", "story"]) {
    const wrap = $("#vf-" + key + "-wrap");
    const input = wrap?.querySelector("input");
    if (!wrap || !input) continue;
    input.disabled = !f[key].ok;
    wrap.style.opacity = f[key].ok ? "" : "0.45";
    wrap.style.cursor = f[key].ok ? "pointer" : "not-allowed";
    wrap.title = f[key].ok ? "" : f[key].why;
    wrap.dataset.why = f[key].ok ? "" : f[key].why;
    let why = wrap.querySelector(".vf-why");
    if (!f[key].ok) {
      if (!why) {
        why = document.createElement("span");
        why.className = "vf-why";
        why.style.cssText = "font-weight:400;color:var(--text-muted);font-size:0.72rem;";
        wrap.appendChild(why);
      }
      why.textContent = " — " + f[key].why;
    } else if (why) {
      why.remove();
    }
  }

  // Pick a sensible default when nothing valid is selected.
  let chosen = selectedVideoFormat();
  if (!chosen || !f[chosen]?.ok) {
    let next = null;
    if (f.reel.ok && ctx.ratio && ctx.ratio < 0.75) next = "reel";
    else if (f.feed.ok) next = "feed";
    else if (f.reel.ok) next = "reel";
    else if (f.story.ok) next = "story";
    const radio = next ? document.querySelector(`input[name="video-format"][value="${next}"]`) : null;
    if (radio) radio.checked = true;
    else document.querySelectorAll('input[name="video-format"]').forEach((el) => { el.checked = false; });
    chosen = next;
  }

  // Share-to-feed applies to Instagram Reels only.
  const shareWrap = $("#opt-share-feed-wrap");
  const shareBox = $("#opt-share-to-feed");
  const showShare = chosen === "reel" && ctx.ig;
  shareWrap?.classList.toggle("hidden", !showShare);
  if (shareBox && !showShare) shareBox.checked = false;
  else if (shareBox && showShare && !shareBox.dataset.userTouched) shareBox.checked = true;

  // Trial reel: Instagram Reels only. Mutually exclusive with share-to-feed
  // (a trial reel is shown to non-followers first, not in the main Feed).
  const trialWrap = $("#opt-trial-reel-wrap");
  const trialBox = $("#opt-trial-reel");
  const gradWrap = $("#opt-trial-grad-wrap");
  const showTrial = chosen === "reel" && ctx.ig;
  trialWrap?.classList.toggle("hidden", !showTrial);
  gradWrap?.classList.toggle("hidden", !(showTrial && trialBox?.checked));
  if (trialBox && !showTrial) trialBox.checked = false;
  if (trialBox && trialBox.checked && shareBox) shareBox.checked = false;

  const note = $("#vf-note");
  if (note) {
    let msg = "";
    if (chosen === "story") msg = "Stories are a separate 24-hour post; captions aren't used.";
    else if (chosen === "reel" && ctx.fb && !ctx.ig) msg = "Facebook decides feed placement automatically — there's no share-to-feed toggle.";
    note.textContent = msg;
    note.classList.toggle("hidden", !msg);
  }
}

document.querySelectorAll('input[name="video-format"]').forEach((el) => {
  el.addEventListener("change", () => { renderVideoFormatPanel(); updateComposeWarnings(); });
});
$("#opt-share-to-feed")?.addEventListener("change", (e) => { e.target.dataset.userTouched = "1"; });
$("#opt-trial-reel")?.addEventListener("change", (e) => {
  if (e.target.checked) {
    const share = $("#opt-share-to-feed");
    if (share) { share.checked = false; share.dataset.userTouched = "1"; }
  }
  $("#opt-trial-grad-wrap")?.classList.toggle("hidden", !e.target.checked);
});

// Clicking a greyed-out format should explain why, not silently do nothing.
for (const key of ["reel", "feed", "story"]) {
  const wrap = $("#vf-" + key + "-wrap");
  wrap?.addEventListener("click", () => {
    const input = wrap.querySelector("input");
    if (!input?.disabled || !wrap.dataset.why) return;
    const note = $("#vf-note");
    if (note) {
      note.textContent = `${VIDEO_FORMAT_LABELS[key]} unavailable: ${wrap.dataset.why}.`;
      note.classList.remove("hidden");
    }
  });
}

// ── Music (TikTok + Instagram Reels) ──
let musicSelection = { instagram: null, tiktok: null }; // { musicSoundId, title } | null
let instagramMusicLoaded = false; // whether we've auto-suggested Instagram audio once

function updateMusicPanel(platforms) {
  const panel = $("#music-panel");
  if (!panel) return;
  const hasTikTok = platforms.includes("tiktok");
  const hasInstagramReel = platforms.includes("instagram") && selectedVideoFormat() === "reel";
  panel.classList.toggle("hidden", !hasTikTok && !hasInstagramReel);
  $("#music-tiktok-section")?.classList.toggle("hidden", !hasTikTok);
  $("#music-instagram-section")?.classList.toggle("hidden", !hasInstagramReel);

  // Populate the Instagram list with trending suggestions the first time the
  // Reel music section becomes visible, so users see options instead of an
  // empty search box.
  if (hasInstagramReel && !instagramMusicLoaded) {
    instagramMusicLoaded = true;
    loadInstagramMusicSuggestions();
  }
}

function renderMusicSelection() {
  const wrap = $("#music-selection");
  const label = $("#music-selection-label");
  if (!wrap || !label) return;
  const parts = [];
  if (musicSelection.tiktok) parts.push(`TikTok: ${musicSelection.tiktok.title}`);
  if (musicSelection.instagram) parts.push(`Instagram: ${musicSelection.instagram.title}`);
  wrap.classList.toggle("hidden", !parts.length);
  label.textContent = parts.join(" · ");
}

function selectMusic(platform, musicSoundId, title) {
  musicSelection[platform] = { musicSoundId, title };
  renderMusicSelection();
}

function clearMusic() {
  musicSelection = { instagram: null, tiktok: null };
  if ($("#opt-tiktok-auto-music")) $("#opt-tiktok-auto-music").checked = false;
  renderMusicSelection();
}

async function searchInstagramMusic() {
  const list = $("#instagram-music-list");
  if (!list) return;
  const q = ($("#instagram-music-query")?.value || "").trim();
  const teamId = $("#post-team")?.value || "";
  const params = new URLSearchParams({ audioType: "music" });
  if (q) params.set("searchQuery", q);
  if (teamId) params.set("teamId", teamId);
  list.innerHTML = `<span style="font-size:0.78rem;color:var(--text-muted);">Searching…</span>`;
  try {
    const res = await apiFetch(`/api/music/instagram?${params.toString()}`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    const data = await res.json().catch(() => ({}));
    const items = data.audio || [];
    if (!items.length) {
      list.innerHTML = `<span style="font-size:0.78rem;color:var(--text-muted);">No results.</span>`;
      return;
    }
    list.innerHTML = items.map((a) => {
      const title = a.title || a.display_artist || "Untitled";
      const artist = a.display_artist && a.display_artist !== title ? ` · ${a.display_artist}` : "";
      return `<button type="button" class="btn btn-ghost btn-xs" data-music-pick="instagram" data-music-id="${escapeHtml(a.audio_id)}" data-music-title="${escapeHtml(title)}" style="justify-content:flex-start;text-align:left;">${escapeHtml(title)}${escapeHtml(artist)}</button>`;
    }).join("");
  } catch {
    list.innerHTML = `<span style="font-size:0.78rem;color:var(--text-muted);">Search failed.</span>`;
  }
}

// Loads trending Instagram music + original sounds (no searchQuery) and renders
// them as suggestions. Called automatically when the Reel music section first
// shows, and again via the "Suggestions" button.
async function loadInstagramMusicSuggestions() {
  const list = $("#instagram-music-list");
  if (!list) return;
  const teamId = $("#post-team")?.value || "";
  list.innerHTML = `<span style="font-size:0.78rem;color:var(--text-muted);">Loading suggestions…</span>`;
  const qs = (audioType) => {
    const p = new URLSearchParams({ audioType });
    if (teamId) p.set("teamId", teamId);
    return p.toString();
  };
  const fetchAudio = (audioType) =>
    apiFetch(`/api/music/instagram?${qs(audioType)}`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    }).then((r) => r.json().catch(() => ({})));

  try {
    const [music, sounds] = await Promise.all([fetchAudio("music"), fetchAudio("original_sound")]);
    const rows = [
      ...(music.audio || []).slice(0, 8).map((a) => [a, "Music"]),
      ...(sounds.audio || []).slice(0, 8).map((a) => [a, "Sound"]),
    ];
    if (!rows.length) {
      list.innerHTML = `<span style="font-size:0.78rem;color:var(--text-muted);">No suggestions available — try a search, or confirm a Facebook account is connected.</span>`;
      return;
    }
    list.innerHTML = rows.map(([a, tag]) => {
      const title = a.title || a.display_artist || "Untitled";
      const artist = a.display_artist && a.display_artist !== title ? ` · ${a.display_artist}` : "";
      return `<button type="button" class="btn btn-ghost btn-xs" data-music-pick="instagram" data-music-id="${escapeHtml(a.audio_id)}" data-music-title="${escapeHtml(title)}" style="justify-content:flex-start;text-align:left;">${escapeHtml(title)}${escapeHtml(artist)}<span style="margin-left:auto;font-size:0.68rem;color:var(--text-muted);">${tag}</span></button>`;
    }).join("");
  } catch {
    list.innerHTML = `<span style="font-size:0.78rem;color:var(--text-muted);">Couldn't load suggestions.</span>`;
  }
}

async function loadTiktokMusic() {
  const list = $("#tiktok-music-list");
  if (!list) return;
  const genre = $("#tiktok-music-genre")?.value || "POP";
  const teamId = $("#post-team")?.value || "";
  const params = new URLSearchParams({ genre, dateRange: "7DAY" });
  if (teamId) params.set("teamId", teamId);
  list.innerHTML = `<span style="font-size:0.78rem;color:var(--text-muted);">Loading…</span>`;
  try {
    const res = await apiFetch(`/api/music/tiktok?${params.toString()}`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    const items = (await res.json().catch(() => [])) || [];
    if (!items.length) {
      list.innerHTML = `<span style="font-size:0.78rem;color:var(--text-muted);">No tracks.</span>`;
      return;
    }
    list.innerHTML = items.map((t) => {
      const clip = t.full_duration_song_clip || t.trending_song_clip || {};
      const id = clip.song_clip_id;
      if (!id) return "";
      const name = t.commercial_music_name || "Untitled";
      const artist = t.artist ? ` · ${t.artist}` : "";
      return `<button type="button" class="btn btn-ghost btn-xs" data-music-pick="tiktok" data-music-id="${escapeHtml(id)}" data-music-title="${escapeHtml(name)}" style="justify-content:flex-start;text-align:left;">${escapeHtml(name)}${escapeHtml(artist)}</button>`;
    }).join("");
  } catch {
    list.innerHTML = `<span style="font-size:0.78rem;color:var(--text-muted);">Failed to load.</span>`;
  }
}

$("#btn-instagram-music")?.addEventListener("click", searchInstagramMusic);
$("#btn-instagram-music-suggest")?.addEventListener("click", loadInstagramMusicSuggestions);
$("#instagram-music-query")?.addEventListener("keydown", (e) => { if (e.key === "Enter") searchInstagramMusic(); });
$("#btn-tiktok-music")?.addEventListener("click", loadTiktokMusic);
$("#btn-clear-music")?.addEventListener("click", clearMusic);
["#instagram-music-list", "#tiktok-music-list"].forEach((sel) => {
  $(sel)?.addEventListener("click", (e) => {
    const btn = e.target && e.target.closest ? e.target.closest("[data-music-pick]") : null;
    if (!btn) return;
    selectMusic(btn.dataset.musicPick, btn.dataset.musicId, btn.dataset.musicTitle);
  });
});

function collectPlatformOptions() {
  const platforms = Array.from($$(".platform-chip.selected")).map((c) => c.dataset.platform);
  const opts = {};
  if ($("#opt-tiktok-brand")?.checked && platforms.includes("tiktok")) {
    opts.tiktok = { ...(opts.tiktok || {}), isOrganicBrandContent: true };
  }
  if ($("#opt-tiktok-draft")?.checked && platforms.includes("tiktok")) {
    opts.tiktok = { ...(opts.tiktok || {}), uploadToDraft: true };
  }

  // YouTube thumbnail (long-form video cover). The URL is resolved during the
  // upload phase and stored in youtubeThumbnailUrl.
  if (platforms.includes("youtube") && youtubeThumbnailUrl) {
    opts.youtube = { ...(opts.youtube || {}), thumbnail: youtubeThumbnailUrl };
  }

  // YouTube "made for kids" declaration — always sent so YouTube gets an
  // explicit answer (unchecked = false = not made for kids, the default).
  if (platforms.includes("youtube")) {
    opts.youtube = { ...(opts.youtube || {}), madeForKids: Boolean($("#opt-made-for-kids")?.checked) };
    // Visibility is part of the direct-connection test, so only the test account sends it.
    if (reviewerMode) opts.youtube.privacy = $("#youtube-privacy")?.value || "PUBLIC";
  }

  // Instagram / Facebook video format. The radio is mutually exclusive; the
  // Reel-only "share to feed" checkbox is a modifier, not a second format.
  const format = selectedVideoFormat();
  const singleVideo = uploadedMedia.length === 1 && uploadedMedia[0].type === "video";
  if (singleVideo && format && VIDEO_FORMAT_TYPES[format]) {
    const type = VIDEO_FORMAT_TYPES[format];
    if (platforms.includes("instagram")) {
      opts.instagram = { ...(opts.instagram || {}), type };
      if (type === "REEL") {
        opts.instagram.shareToFeed = Boolean($("#opt-share-to-feed")?.checked);
        if ($("#opt-trial-reel")?.checked) {
          opts.instagram.trialParams = { graduationStrategy: $("#opt-trial-grad")?.value || "SS_PERFORMANCE" };
        }
      }
    }
    if (platforms.includes("facebook")) {
      opts.facebook = { ...(opts.facebook || {}), type };
    }
  }

  // AI disclosure — one checkbox that fans out to every eligible selected
  // platform with the field that platform understands. Facebook's label is
  // Reel-only, so it's applied only when the post is going out as a Reel.
  if ($("#opt-ai-generated")?.checked) {
    for (const p of platforms) {
      if (p === "facebook") {
        if (opts.facebook?.type === "REEL") {
          opts.facebook = { ...opts.facebook, isAiGenerated: true };
        }
        continue;
      }
      if (AI_DISCLOSURE_PLATFORMS.has(p)) {
        const field = AI_DISCLOSURE_FIELD[p] || "isAiGenerated";
        opts[p] = { ...(opts[p] || {}), [field]: true };
      }
    }
  }

  // Music: TikTok + Instagram Reels (via Bundle musicSoundInfo / autoAddMusic).
  if (platforms.includes("tiktok")) {
    if (musicSelection.tiktok?.musicSoundId) {
      opts.tiktok = { ...(opts.tiktok || {}), musicSoundInfo: { musicSoundId: musicSelection.tiktok.musicSoundId } };
    }
    if ($("#opt-tiktok-auto-music")?.checked) {
      opts.tiktok = { ...(opts.tiktok || {}), autoAddMusic: true };
    }
  }
  if (platforms.includes("instagram") && musicSelection.instagram?.musicSoundId) {
    opts.instagram = { ...(opts.instagram || {}), musicSoundInfo: { musicSoundId: musicSelection.instagram.musicSoundId } };
  }

  return opts;
}

/** True when the TikTok copy should go to the account's drafts instead of being published. */
function wantsTikTokDraft(platforms) {
  return platforms.includes("tiktok") && Boolean($("#opt-tiktok-draft")?.checked);
}

/** TikTok drafts take one video. Checked before uploading so nobody waits for an error. */
function tiktokDraftProblem(platforms) {
  if (!wantsTikTokDraft(platforms) || (uploadedMedia.length === 1 && uploadedMedia[0].type === "video")) return "";
  return "TikTok drafts need exactly one video. Attach one video, or untick \"send to drafts\".";
}

function resetDisclosures() {
  const ai = $("#opt-ai-generated"); if (ai) ai.checked = false;
  const br = $("#opt-tiktok-brand"); if (br) br.checked = false;
  const draft = $("#opt-tiktok-draft"); if (draft) draft.checked = false;
  document.querySelectorAll('input[name="video-format"]').forEach((el) => { el.checked = false; });
  const share = $("#opt-share-to-feed");
  if (share) { share.checked = true; delete share.dataset.userTouched; }
  const trial = $("#opt-trial-reel"); if (trial) trial.checked = false;
  const gradWrap = $("#opt-trial-grad-wrap"); if (gradWrap) gradWrap.classList.add("hidden");
  const yt = $("#youtube-title"); if (yt) yt.value = "";
  const ytPrivacy = $("#youtube-privacy"); if (ytPrivacy) ytPrivacy.value = "PUBLIC";
  const mk = $("#opt-made-for-kids"); if (mk) mk.checked = false;
  clearYoutubeThumbnail();
  clearMusic();
}

function collectPlatformTargets() {
  const input = $("#platform-target-input");
  if (!input || !input.dataset.platform || !input.value.trim()) return {};
  return { [input.dataset.platform]: input.value.trim() };
}

function collectTitles() {
  const input = $("#youtube-title");
  const platforms = Array.from($$(".platform-chip.selected")).map((c) => c.dataset.platform);
  if (!input || !platforms.includes("youtube")) return undefined;
  const value = input.value.trim();
  return value ? { youtube: value } : undefined;
}

function collectFirstComment() {
  const input = $("#first-comment");
  return input && input.value.trim() ? input.value.trim() : undefined;
}

function resetFirstComment() {
  const input = $("#first-comment");
  if (input) input.value = "";
}

function hasLink(text) {
  if (!text) return false;
  // Mirrors the backend detectHasLink exactly so the UI warning always matches
  // what the X post will actually be charged.
  return /(https?:\/\/\S+|www\.\S+|\w+\.\w+)/i.test(text);
}

function updateLinkWarning(text) {
  const el = $("#link-warning");
  if (el) el.classList.toggle("hidden", !hasLink(text));
}

// ── Compose ──

const textarea = $("#post-text");
const btnPost = $("#btn-post");
const feedback = $("#post-feedback");

textarea.addEventListener("input", () => {
  updatePostButtonState();
  updatePlatformPreviews();
  updateLinkWarning(textarea.value);
});

btnPost.addEventListener("click", async () => {
  const text = textarea.value.trim();
  if (!text && uploadedMedia.length === 0) return;
  const platforms = Array.from($$(".platform-chip.selected")).map((c) => c.dataset.platform);
  if (!platforms.length) { showFeedback("Select at least one platform.", "error"); return; }
  if (!session?.access_token) { showFeedback("Please sign in.", "error"); return; }
  if (platforms.includes("bluesky") && textarea.value.length > BLUESKY_CHAR_LIMIT) {
    showFeedback(`Bluesky only allows ${BLUESKY_CHAR_LIMIT} characters — shorten your post to syndicate there.`, "error");
    return;
  }
  if (directMediaMode) {
    const unsupported = platforms.filter((p) => !DIRECT_MEDIA_PLATFORMS.has(p));
    if (unsupported.length) {
      showFeedback(
        `Direct media mode doesn't support: ${unsupported.join(", ")}. Turn it off or deselect those platforms.`,
        "error"
      );
      return;
    }
  }

  for (const p of PLATFORMS) {
    if (!p.requiresMedia || !platforms.includes(p.key)) continue;
    const ok = p.requiresMedia === "video"
      ? uploadedMedia.some((m) => m.type === "video")
      : uploadedMedia.length > 0;
    if (!ok) {
      const req = p.requiresMedia === "video" ? "a video" : "an image or video";
      showFeedback(`${p.name} requires ${req}.`, "error");
      return;
    }
  }

  const draftProblem = tiktokDraftProblem(platforms);
  if (draftProblem) { showFeedback(draftProblem, "error"); return; }

  btnPost.disabled = true;
  btnPost.textContent = "Posting…";
  clearFeedback();

  try {
    const teamId = $("#post-team")?.value || undefined;

    // Upload any attached media to Bundle first (scoped to the selected team)
    const uploadIds = [];
    for (const m of uploadedMedia) {
      if (m.uploadId) { uploadIds.push(m.uploadId); continue; }
      try {
        uploadIds.push(await uploadMediaFile(m, teamId));
      } catch (e) {
        showFeedback(e?.message || "Media upload failed.", "error");
        btnPost.disabled = false;
        btnPost.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg> Post`;
        return;
      }
    }

    const mediaRefs = uploadedMedia.map((m) => ({ uploadId: m.uploadId, kind: m.type, mime: m.file?.type || undefined, width: m.width || undefined, height: m.height || undefined, duration: m.duration || undefined }));
    try {
      await uploadYoutubeThumbnailIfNeeded(teamId);
    } catch (e) {
      showFeedback(e?.message || "Thumbnail upload failed.", "error");
      btnPost.disabled = false;
      btnPost.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg> Post`;
      return;
    }
    const res = await apiFetch(`/api/post`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify({ platforms, text, teamId, mediaUrls: uploadIds.length ? uploadIds : undefined, media: mediaRefs.length ? mediaRefs : undefined, platformTargets: collectPlatformTargets(), platformOptions: collectPlatformOptions(), titles: collectTitles(), firstComment: collectFirstComment() }),
    });
    const data = await readJson(res);
    const results = Array.isArray(data?.results) ? data.results : [];

    if (res.ok && results.length) {
      let html = "";
      for (const r of results) {
        html += `<div class="feedback-result-item">
          <span class="feedback-icon ${r.success ? "feedback-icon-success" : "feedback-icon-error"}">
            ${r.success 
              ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg>'
              : '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>'
            }
          </span>
          <span><strong>${r.platform}</strong>: ${r.success ? (r.postUrl ? `<a href="${r.postUrl}" target="_blank">View →</a>` : r.draft ? "Sent to drafts. Look for it in the TikTok app; it can take minutes to hours." : "Posted") : r.error}</span>
        </div>`;
      }
      const drafts = results.filter((r) => r.success && r.draft).length;
      const ok = results.filter((r) => r.success).length;
      const fail = results.filter((r) => !r.success).length;
      showFeedback(fail === 0 ? (drafts === ok ? "Sent to TikTok drafts. Nothing was published." : drafts ? `Posted to ${ok - drafts} platform(s), and sent to TikTok drafts.` : `Posted to ${ok} platform(s)!`) : `${ok} OK, ${fail} failed.`, fail === 0 ? "success" : "warning");
      feedback.insertAdjacentHTML("beforeend", `<div class="feedback-results">${html}</div>`);
      textarea.value = "";
      uploadedMedia = [];
      renderMediaPreview();
      resetDisclosures();
      resetFirstComment();
    } else {
      showFeedback(formatApiError(data, `Post failed (HTTP ${res.status}).`), "error");
    }
  } catch (err) {
    console.error("[post] failed", err);
    const msg = err?.message && err.message !== "Failed to fetch" ? err.message : "Network error — the request was blocked or the server is unreachable. If you're testing locally, make sure this page's origin is allowed by the API (CORS).";
    showFeedback(msg, "error");
  }
  btnPost.disabled = false;
  btnPost.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg> Post`;
});

$("#direct-media-toggle")?.addEventListener("change", (e) => {
  directMediaMode = Boolean(e.target.checked);
});

$("#btn-schedule-compose")?.addEventListener("click", async () => {
  const text = textarea.value.trim();
  if (!text && uploadedMedia.length === 0) { showFeedback("Write something or attach media first.", "error"); return; }
  const platforms = Array.from($$(".platform-chip.selected")).map((c) => c.dataset.platform);
  if (!platforms.length) { showFeedback("Select at least one platform.", "error"); return; }
  if (!session?.access_token) { showFeedback("Please sign in.", "error"); return; }
  if (platforms.includes("bluesky") && textarea.value.length > BLUESKY_CHAR_LIMIT) {
    showFeedback(`Bluesky only allows ${BLUESKY_CHAR_LIMIT} characters — shorten your post to syndicate there.`, "error");
    return;
  }
  if (directMediaMode) {
    const unsupported = platforms.filter((p) => !DIRECT_MEDIA_PLATFORMS.has(p));
    if (unsupported.length) {
      showFeedback(
        `Direct media mode doesn't support: ${unsupported.join(", ")}. Turn it off or deselect those platforms.`,
        "error"
      );
      return;
    }
  }

  const draftProblem = tiktokDraftProblem(platforms);
  if (draftProblem) { showFeedback(draftProblem, "error"); return; }

  const timeEl = $("#compose-sched-time");
  let scheduledAt = timeEl?.value;
  if (!scheduledAt) {
    const d = new Date(Date.now() + 3600 * 1000);
    d.setMinutes(0, 0, 0);
    scheduledAt = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}T${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }
  const dt = wallClockToUTC(scheduledAt, selectedTz());
  const iso = dt.toISOString();
  if (isNaN(dt.getTime())) { showFeedback("Pick a valid schedule time.", "error"); return; }

  clearFeedback();
  const scheduleBtn = $("#btn-schedule-compose");
  const scheduleLabel = scheduleBtn?.textContent || "Schedule";
  const setScheduling = (on, label) => {
    if (!scheduleBtn) return;
    scheduleBtn.disabled = on;
    scheduleBtn.textContent = on ? label || "Scheduling…" : scheduleLabel;
  };
  setScheduling(true, uploadedMedia.length ? "Uploading…" : "Scheduling…");
  try {
    // Upload any attached media first (R2 for reviewer direct mode, otherwise Bundle).
    const uploadIds = [];
    const teamId = $("#post-team")?.value;
    for (const m of uploadedMedia) {
      if (m.uploadId) { uploadIds.push(m.uploadId); continue; }
      try {
        uploadIds.push(await uploadMediaFile(m, teamId));
      } catch (e) {
        showFeedback(e?.message || "Media upload failed.", "error");
        return;
      }
    }

    const mediaRefs = uploadedMedia.map((m) => ({ uploadId: m.uploadId, kind: m.type, mime: m.file?.type || undefined, width: m.width || undefined, height: m.height || undefined, duration: m.duration || undefined }));
    try {
      await uploadYoutubeThumbnailIfNeeded(teamId);
    } catch (e) {
      showFeedback(e?.message || "Thumbnail upload failed.", "error");
      return;
    }
    const res = await apiFetch(`/api/schedule`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify({ platforms, text, scheduledAt: iso, teamId: $("#post-team")?.value || undefined, mediaUrls: uploadIds.length ? uploadIds : undefined, media: mediaRefs.length ? mediaRefs : undefined, platformTargets: collectPlatformTargets(), platformOptions: collectPlatformOptions(), titles: collectTitles(), firstComment: collectFirstComment() }),
    });
    if (res.ok) {
      showFeedback(`Scheduled for ${new Date(iso).toLocaleString()}${wantsTikTokDraft(platforms) ? ". TikTok will go to your drafts, not be published." : ""}`, "success");
      textarea.value = "";
      if (timeEl) timeEl.value = "";
      uploadedMedia = [];
      renderMediaPreview();
      resetDisclosures();
      resetFirstComment();
    } else {
      const err = await readJson(res);
      showFeedback(formatApiError(err, `Failed to schedule (HTTP ${res.status}).`), "error");
    }
  } catch (err) {
    console.error("[schedule] failed", err);
    const msg = err?.message && err.message !== "Failed to fetch" ? err.message : "Network error — the request was blocked or the server is unreachable. If you're testing locally, make sure this page's origin is allowed by the API (CORS).";
    showFeedback(msg, "error");
  } finally {
    setScheduling(false);
  }
});

function showFeedback(msg, type) { feedback.className = `feedback ${type} visible`; feedback.textContent = msg; }

async function uploadMediaFile(m, teamId) {
  // Large videos go through Bundle's multipart API: the browser sends 64 MiB
  // parts to our Worker, which proxies each part to Bundle. This keeps every
  // request under Cloudflare's 100 MB body cap.
  if (!directMediaMode && m.type === "video" && m.file.size > SIMPLE_UPLOAD_MAX_MB * 1024 * 1024) {
    return uploadMediaMultipart(m, teamId);
  }

  const fd = new FormData();
  fd.append("file", m.file);

  if (directMediaMode) {
    const res = await apiFetch(`/api/media/direct/upload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${session.access_token}` },
      body: fd,
    });
    const data = await readJson(res);
    if (!res.ok || !data?.url) {
      throw new Error(data?.error || `Direct media upload failed (${res.status}).`);
    }
    m.uploadId = data.url;
    return data.url;
  }

  if (teamId) fd.append("teamId", teamId);
  const res = await apiFetch(`/api/media/upload`, {
    method: "POST",
    headers: { Authorization: `Bearer ${session.access_token}` },
    body: fd,
  });
  const data = await readJson(res);
  if (!res.ok || !data?.uploadId) {
    throw new Error(data?.error || `Media upload failed (${res.status}).`);
  }
  m.uploadId = data.uploadId;
  return data.uploadId;
}

async function uploadMediaMultipart(m, teamId) {
  const initRes = await apiFetch(`/api/media/multipart/init`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
    body: JSON.stringify({
      fileName: m.file.name || "video.mp4",
      mimeType: m.file.type || "video/mp4",
      fileSize: m.file.size,
      teamId: teamId || undefined,
    }),
  });
  const init = await readJson(initRes);
  if (!initRes.ok || !init?.uploadId || !init?.path || !init?.partSize) {
    throw new Error(init?.error || `Could not start video upload (${initRes.status}).`);
  }

  const { uploadId, path, partSize, partCount, teamId: bundleTeamId } = init;
  const total = partCount || Math.ceil(m.file.size / partSize);
  const uploaded = [];

  for (let partNumber = 1; partNumber <= total; partNumber++) {
    const start = (partNumber - 1) * partSize;
    const end = Math.min(start + partSize, m.file.size);
    const chunk = m.file.slice(start, end);
    const qs = new URLSearchParams({ uploadId, path, partNumber: String(partNumber) });
    if (bundleTeamId) qs.set("teamId", bundleTeamId);

    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await apiFetch(`/api/media/multipart/part?${qs.toString()}`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${session.access_token}`,
            "Content-Type": "application/octet-stream",
          },
          body: chunk,
        });
        const data = await readJson(res);
        if (!res.ok || !data?.etag) {
          throw new Error(data?.error || `Upload part ${partNumber} failed (${res.status}).`);
        }
        uploaded.push({ partNumber, etag: data.etag });
        lastError = null;
        break;
      } catch (e) {
        lastError = e;
        if (attempt < 3) await new Promise((r) => setTimeout(r, 500 * attempt));
      }
    }
    if (lastError) throw lastError;
  }

  const doneRes = await apiFetch(`/api/media/multipart/complete`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
    body: JSON.stringify({ uploadId, path, parts: uploaded, teamId: bundleTeamId }),
  });
  const done = await readJson(doneRes);
  if (!doneRes.ok || !done?.id) {
    throw new Error(done?.error || `Could not finish video upload (${doneRes.status}).`);
  }
  m.uploadId = done.id;
  return done.id;
}

function formatApiError(data, fallback) {
  if (!data) return fallback;
  if (data.code === "rate_limit_exceeded" && data.limit) {
    const reset = data.limit.resetAt
      ? new Date(data.limit.resetAt).toLocaleString()
      : "";
    return `${data.error || "Posting limit reached."}${reset ? ` Resets ${reset}.` : ""}`;
  }
  return data.error || data.__raw || fallback;
}
function clearFeedback() { feedback.className = "feedback"; feedback.innerHTML = ""; }

// Analytics view has its own feedback element (the global #post-feedback lives in
// the compose view), so refresh results show where the user is looking.
const analyticsFeedback = $("#analytics-feedback");
function showAnalyticsFeedback(msg, type) {
  if (analyticsFeedback) { analyticsFeedback.className = `feedback ${type} visible`; analyticsFeedback.textContent = msg; }
}

const TIMEZONES = [
  "UTC", "America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles",
  "America/Anchorage", "America/Phoenix", "Pacific/Honolulu", "Europe/London", "Europe/Paris",
  "Europe/Berlin", "Europe/Madrid", "Europe/Rome", "Europe/Amsterdam", "Europe/Stockholm",
  "Europe/Warsaw", "Europe/Istanbul", "Europe/Moscow", "Asia/Dubai", "Asia/Karachi",
  "Asia/Kolkata", "Asia/Bangkok", "Asia/Singapore", "Asia/Hong_Kong", "Asia/Shanghai",
  "Asia/Tokyo", "Asia/Seoul", "Australia/Sydney", "Australia/Melbourne", "Pacific/Auckland",
  "Africa/Cairo", "Africa/Johannesburg", "America/Sao_Paulo", "America/Mexico_City",
  "America/Toronto", "America/Vancouver",
];
function selectedTz() { return $("#compose-tz")?.value || "UTC"; }
function initTzSelect() {
  const sel = $("#compose-tz");
  if (!sel) return;
  let defaultTz = "UTC";
  try { defaultTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch {}
  const saved = localStorage.getItem("freesurf-post-tz");
  const tz = TIMEZONES.includes(saved) ? saved : (TIMEZONES.includes(defaultTz) ? defaultTz : "UTC");
  sel.innerHTML = TIMEZONES.map((t) => `<option value="${t}" ${t === tz ? "selected" : ""}>${t.replace(/_/g, " ")}</option>`).join("");
  sel.addEventListener("change", () => localStorage.setItem("freesurf-post-tz", sel.value));
}
function tzOffsetMs(date, tz) {
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).formatToParts(date).map((x) => [x.type, x.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - date.getTime();
  } catch { return 0; }
}
function wallClockToUTC(wallStr, tz) {
  const target = new Date(`${wallStr}:00Z`);
  let d = target;
  for (let i = 0; i < 3; i++) d = new Date(target.getTime() - tzOffsetMs(d, tz));
  return d;
}
function localDateStr(date, tz) {
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date).map((x) => [x.type, x.value]));
    return `${p.year}-${p.month}-${p.day}`;
  } catch { return date.toISOString().slice(0, 10); }
}
initTzSelect();

function esc(s) { const d = document.createElement("div"); d.textContent = s; return d.innerHTML; }
function fmtDate(iso) {
  const d = new Date(iso), n = new Date(), m = Math.floor((n - d) / 60000);
  if (m < 1) return "Now"; if (m < 60) return `${m}m ago`; if (m < 1440) return `${Math.floor(m / 60)}h ago`;
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

// ── Accounts & OAuth ──

function renderAccounts() {
  const platformMap = new Map();
  for (const p of connectedProfiles) {
    if (!platformMap.has(p.platform)) platformMap.set(p.platform, []);
    platformMap.get(p.platform).push(p);
  }

  $("#account-list").innerHTML = PLATFORMS.map((p) => {
    const profiles = platformMap.get(p.key) || [];
    const count = profiles.length;
    const prof = profiles[0] || {};
    const channels = prof.channels || [];
    const selectedChannel = channels.find((c) => c.id === prof.selectedChannelId);
    const handle = profiles.map((pp) => pp.handle || pp.label).filter(Boolean).join(", ");
    const status = count
      ? (selectedChannel?.name || handle || "Connected")
      : (p.note || "Not connected");

    // Platforms still on the roadmap — greyed out, no connect action yet.
    if (IN_PROGRESS_PLATFORMS.has(p.key)) {
      return `<div class="account-item" style="opacity:0.45;">
        <div class="account-item-info">
          <div class="account-item-name">${p.name}${count ? ` @${handle}` : ""}</div>
          <div class="account-item-status">In progress</div>
        </div>
      </div>`;
    }

    const channelUi = count && CHANNEL_PLATFORMS.has(p.key)
      ? (channels.length
          ? `<select class="form-select channel-select" data-channel-select="${p.key}" style="max-width:200px;">
              <option value="">No page selected</option>
              ${channels.map((c) => `<option value="${escapeHtml(c.id)}" ${c.id === prof.selectedChannelId ? "selected" : ""}>${escapeHtml(c.name || c.id)}</option>`).join("")}
            </select>
            <button class="btn btn-sm btn-ghost" data-refresh-channels="${p.key}" title="Refresh pages">↻</button>`
          : `<button class="btn btn-sm btn-ghost" data-refresh-channels="${p.key}" title="Refresh pages">Refresh pages</button>`)
      : "";

    return `<div class="account-item">
      <div class="account-item-info">
        <div class="account-item-name">${p.name}</div>
        <div class="account-item-status${count ? " connected" : ""}">${status}</div>
      </div>
      ${channelUi}
      ${count
        ? `<button class="btn btn-sm btn-ghost" data-disconnect="${p.key}">Disconnect</button>`
        : `<button class="btn btn-sm btn-secondary" data-connect="${p.key}">Connect</button>`}
    </div>`;
  }).join("");

  $$("[data-connect]").forEach((btn) => {
    btn.addEventListener("click", () => connectPlatform(btn.dataset.connect));
  });
  $$("[data-disconnect]").forEach((btn) => {
    btn.addEventListener("click", () => disconnectPlatform(btn.dataset.disconnect));
  });
  $$("[data-channel-select]").forEach((sel) => {
    sel.addEventListener("change", () => setChannel(sel.dataset.channelSelect, sel.value));
  });
  $$("[data-refresh-channels]").forEach((btn) => {
    btn.addEventListener("click", () => refreshChannels(btn.dataset.refreshChannels));
  });
}

async function setChannel(platform, channelId) {
  if (!session?.access_token) return;
  try {
    const res = await apiFetch(`/api/channel/${platform}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify({
        action: channelId ? "set" : "unset",
        channelId: channelId || undefined,
        teamId: accountsTeamId || undefined,
      }),
    });
    if (res.ok) {
      await fetchProfiles();
      renderAccounts();
      renderPlatformChips();
    } else {
      const err = await res.json();
      alert(err.error || "Failed to set page");
    }
  } catch { alert("Network error."); }
}

async function refreshChannels(platform) {
  if (!session?.access_token) return;
  try {
    const res = await apiFetch(`/api/channel/${platform}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify({ action: "refresh", teamId: accountsTeamId || undefined }),
    });
    if (res.ok) {
      await fetchProfiles();
      renderAccounts();
      renderPlatformChips();
    } else {
      const err = await res.json();
      alert(err.error || "Failed to refresh pages");
    }
  } catch { alert("Network error."); }
}

async function disconnectPlatform(key) {
  if (!session?.access_token) return;
  if (!(await confirmModal(`Disconnect ${key}? This removes the account from the selected team.`))) return;
  try {
    const teamQ = accountsTeamId ? `?teamId=${encodeURIComponent(accountsTeamId)}` : "";
    const res = await apiFetch(`/api/disconnect/${key}${teamQ}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    if (res.ok) {
      await fetchProfiles();
      renderAccounts();
      renderPlatformChips();
    } else {
      const err = await res.json();
      alert(err.error || "Failed to disconnect");
    }
  } catch {
    alert("Network error.");
  }
}

// ── Teams ──

let teams = [];
let accountsTeamId = "";
let analyticsTeamId = "";
let recentPostsAll = [];
let recentPostsShown = 500;
let analyticsPlatformFilter = ""; // "" = all platforms
let analyticsTeamFilter = "";     // "" = all teams (matches bundle_team_id)

async function fetchTeams() {
  if (!session?.access_token) { teams = []; renderTeams(); return; }
  try {
    const res = await apiFetch(`/api/teams`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    const data = await res.json();
    teams = data.teams || [];
  } catch { teams = []; }
  renderTeams();
  populateAnalyticsFilters();
}

function renderTeams() {
  const container = $("#team-list");
  if (!teams.length) {
    container.innerHTML = `<div class="account-item"><div class="account-item-info"><div class="account-item-name">No teams yet</div><div class="account-item-status">Create a team to start organizing your accounts.</div></div></div>`;
    if ($("#post-team")) $("#post-team").innerHTML = `<option value="">No teams yet</option>`;
    if ($("#analytics-team")) $("#analytics-team").innerHTML = `<option value="">No teams yet</option>`;
    updateAccountsTeamLabel();
    updatePostTeamAccounts();
    return;
  }
  container.innerHTML = teams.map((t) => {
    const selected = accountsTeamId ? accountsTeamId === t.id : t.is_active;
    return `
    <div class="account-item${selected ? " team-selected" : ""}">
      <div class="account-item-info account-item-selectable" data-team-select="${t.id}">
        <div class="account-item-name">${escapeHtml(t.label)}${t.is_active ? ' <span class="history-platform-badge">Default</span>' : ""}</div>
        <div class="account-item-status">${t.is_active ? "Default team for posts and connects" : "Click to view accounts"} · <span style="color:var(--text-muted);font-family:ui-monospace,monospace;font-size:0.75rem;">${t.id}</span>
          <button class="copy-id-btn" data-copy-team-id="${t.id}" title="Copy team ID" style="margin-left:6px;"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg></button>
        </div>
      </div>
      <div style="display:flex;gap:8px;">
        <button class="btn btn-sm btn-ghost" data-edit-team="${t.id}" title="Rename"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg></button>
        ${t.is_active ? "" : `<button class="btn btn-sm btn-secondary" data-activate-team="${t.id}">Set default</button>`}
        <button class="btn btn-sm btn-ghost" data-delete-team="${t.id}">Delete</button>
      </div>
    </div>`;
  }).join("");

  $$("[data-team-select]").forEach((el) => el.addEventListener("click", () => selectTeamForView(el.dataset.teamSelect)));
  $$("[data-activate-team]").forEach((btn) => btn.addEventListener("click", () => activateTeam(btn.dataset.activateTeam)));
  $$("[data-edit-team]").forEach((btn) => btn.addEventListener("click", () => editTeam(btn.dataset.editTeam)));
  $$("[data-delete-team]").forEach((btn) => btn.addEventListener("click", () => deleteTeam(btn.dataset.deleteTeam)));
  $$("[data-copy-team-id]").forEach((btn) => btn.addEventListener("click", () => {
    navigator.clipboard?.writeText(btn.dataset.copyTeamId).then(() => alert("Team ID copied!"));
  }));

  // Populate the compose team selector (active team preselected)
  if ($("#post-team")) {
    $("#post-team").innerHTML = teams.map((t) =>
      `<option value="${t.id}" ${t.is_active ? "selected" : ""}>${escapeHtml(t.label)}</option>`
    ).join("");
  }

  // Populate the analytics team selector
  if ($("#analytics-team")) {
    $("#analytics-team").innerHTML =
      `<option value="" ${analyticsTeamId ? "" : "selected"}>All teams</option>` +
      teams.map((t) =>
        `<option value="${t.id}" ${analyticsTeamId === t.id ? "selected" : ""}>${escapeHtml(t.label)}</option>`
      ).join("");
  }
  updateAccountsTeamLabel();
  updatePostTeamAccounts();
}

function updateAccountsTeamLabel() {
  const el = $("#accounts-card-title");
  if (!el) return;
  const team = accountsTeamId
    ? teams.find((t) => t.id === accountsTeamId)
    : teams.find((t) => t.is_active);
  el.textContent = team ? `Connected accounts of ${team.label}` : "Connected accounts";
}

async function updatePostTeamAccounts() {
  if (!session?.access_token) { composeAccounts = []; renderPlatformChips(); return; }
  const teamId = $("#post-team")?.value || "";
  const teamQ = teamId ? `?teamId=${encodeURIComponent(teamId)}` : "";
  try {
    const res = await apiFetch(`/api/bundle-accounts${teamQ}`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    composeAccounts = (await res.json()) || [];
  } catch {
    composeAccounts = [];
  }
  renderPlatformChips();
}

async function createTeam() {
  const label = prompt("Team name (e.g. Personal, Business):");
  if (!label?.trim()) return;
  try {
    const res = await apiFetch(`/api/teams`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify({ label: label.trim() }),
    });
    if (res.ok) {
      await fetchTeams();
      await fetchProfiles();
      renderAccounts();
      renderPlatformChips();
    } else {
      const err = await res.json();
      alert(err.error || "Failed to create team");
    }
  } catch { alert("Network error."); }
}

async function activateTeam(id) {
  try {
    await apiFetch(`/api/teams/${id}/activate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    await fetchTeams();
    await fetchProfiles();
    renderAccounts();
    renderPlatformChips();
  } catch { alert("Network error."); }
}

async function editTeam(id) {
  const team = teams.find((t) => t.id === id);
  if (!team) return;
  const label = prompt("Team name:", team.label);
  if (!label?.trim() || label.trim() === team.label) return;
  try {
    const res = await apiFetch(`/api/teams/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify({ label: label.trim() }),
    });
    if (res.ok) {
      await fetchTeams();
      renderAccounts();
    } else {
      const err = await res.json();
      alert(err.error || "Failed to rename team");
    }
  } catch { alert("Network error."); }
}

async function selectTeamForView(id) {
  accountsTeamId = id;
  renderTeams();
  await fetchProfiles();
  renderAccounts();
}

async function deleteTeam(id) {
  if (!(await confirmModal("Delete this team? Its connected accounts will be removed too."))) return;
  try {
    await apiFetch(`/api/teams/${id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    await fetchTeams();
    await fetchProfiles();
    renderAccounts();
    renderPlatformChips();
  } catch { alert("Network error."); }
}

$("#btn-create-team").addEventListener("click", createTeam);
$("#post-team")?.addEventListener("change", updatePostTeamAccounts);

// ── API Keys ──

async function fetchKeys() {
  const container = $("#api-keys-list");
  if (!container || !session?.access_token) return;
  try {
    const res = await apiFetch(`/api/keys`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    const data = await res.json();
    const keys = data.keys || [];
    if (!keys.length) {
      container.innerHTML = `<div class="account-item"><div class="account-item-info"><div class="account-item-status">No API keys yet. Create one to post programmatically.</div></div></div>`;
      return;
    }
    container.innerHTML = keys.map((k) => `
      <div class="account-item">
        <div class="account-item-info">
          <div class="account-item-name">${escapeHtml(k.name)} <span style="color:var(--text-muted);font-weight:400;">· ${escapeHtml(k.hint || "")}</span></div>
          <div class="account-item-status">${k.revoked_at ? "Revoked" : "Active"} · created ${fmtDate(k.created_at)}${k.last_used_at ? ` · used ${fmtDate(k.last_used_at)}` : ""}</div>
        </div>
        ${k.revoked_at ? "" : `<button class="btn btn-sm btn-ghost" data-revoke-key="${k.id}">Revoke</button>`}
      </div>
    `).join("");
    $$("[data-revoke-key]").forEach((btn) => btn.addEventListener("click", () => revokeKey(btn.dataset.revokeKey)));
  } catch {
    container.innerHTML = `<div class="account-item"><div class="account-item-status">Could not load API keys.</div></div>`;
  }
}

// ── X fees / credits ──

function fmtMicros(micros) {
  return `$${(micros / 1_000_000).toFixed(2)}`;
}

let ledgerTx = [];       // latest fetched transactions (newest first)
let ledgerVisible = 5;   // how many to show before "Load more"

function renderLedger() {
  const listEl = $("#ledger-list");
  const moreBtn = $("#btn-load-more-ledger");
  if (!listEl) return;

  if (!ledgerTx.length) {
    listEl.innerHTML = `<div class="account-item"><div class="account-item-status">No transactions yet. Top up to start posting to X.</div></div>`;
    if (moreBtn) moreBtn.classList.add("hidden");
    return;
  }

  listEl.innerHTML = ledgerTx.slice(0, ledgerVisible).map((t) => {
    const kind = t.kind === "topup" ? "Top-up" : t.kind === "x_fee" ? "X fee" : t.kind === "stripe_fee" ? "Stripe fee" : t.kind === "tax" ? "Sales tax" : "Adjustment";
    const detail = t.kind === "x_fee"
      ? (t.note ? t.note : (t.has_link ? "with link" : "plain/media"))
      : (t.note || "");
    return `
      <div class="account-item">
        <div class="account-item-info">
          <div class="account-item-name">${kind} ${detail ? `<span style="color:var(--text-muted);font-weight:400;">· ${escapeHtml(detail)}</span>` : ""}</div>
          <div class="account-item-status">${fmtDate(t.created_at)}</div>
        </div>
        <div class="account-item-status" style="font-weight:600;${t.amount_micros < 0 ? "color:var(--error);" : "color:var(--success);"}">${t.amount_micros < 0 ? "-" : "+"}${fmtMicros(Math.abs(t.amount_micros))}</div>
      </div>`;
  }).join("");

  if (moreBtn) moreBtn.classList.toggle("hidden", ledgerTx.length <= ledgerVisible);
}

async function fetchCredits() {
  const balEl = $("#fees-balance-amount");
  if (!session?.access_token) return;
  try {
    const res = await apiFetch(`/api/credits`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    const data = await res.json();
    if (balEl) balEl.textContent = fmtMicros(data.balanceMicros || 0);
    ledgerTx = data.transactions || [];
    renderLedger();
  } catch {
    const listEl = $("#ledger-list");
    if (listEl) listEl.innerHTML = `<div class="account-item"><div class="account-item-status">Could not load credits.</div></div>`;
  }
}

$("#btn-load-more-ledger")?.addEventListener("click", () => {
  ledgerVisible += 5;
  renderLedger();
});

async function topUp() {
  const statusEl = $("#topup-status");
  const btn = $("#btn-topup");
  const amtInput = $("#topup-amount");
  const dollars = Number(amtInput?.value || 0);
  if (!Number.isFinite(dollars) || dollars <= 0) { if (statusEl) statusEl.textContent = "Enter a valid USD amount."; return; }
  if (!session?.access_token) return;
  if (statusEl) statusEl.textContent = "";
  const original = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span>Opening…';
  try {
    const res = await apiFetch(`/api/credits/topup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amountCents: Math.round(dollars * 100) }),
    });
    const data = await res.json();
    if (!res.ok || !data.url) {
      if (statusEl) statusEl.textContent = data.error || "Top-up failed.";
      return;
    }
    window.location.href = data.url;
  } catch {
    if (statusEl) statusEl.textContent = "Network error.";
  } finally {
    btn.disabled = false;
    btn.innerHTML = original;
  }
}

// Live Stripe-fee estimate as the user types a top-up amount.
$("#topup-amount")?.addEventListener("input", (e) => {
  const est = $("#topup-estimate");
  if (!est) return;
  const amt = Number(e.target.value);
  if (!Number.isFinite(amt) || amt <= 0) { est.textContent = ""; return; }
  const fee = amt * 0.065 + 0.35;
  const net = Math.max(0, amt - fee);
  est.textContent = `$${net.toFixed(2)} credit for X after the 6.5% + $0.35 fee (Stripe handles any sales tax at checkout; it isn't taken from your credits)`;
});

// Quick top-up amount chips.
$$("[data-amount]").forEach((btn) => btn.addEventListener("click", () => {
  const inp = $("#topup-amount");
  if (inp) { inp.value = btn.dataset.amount; inp.dispatchEvent(new Event("input")); }
}));

async function createKey() {
  if (!session?.access_token) return;
  try {
    const res = await apiFetch(`/api/keys`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify({ name: "Default key" }),
    });
    const data = await res.json();
    if (res.ok && data.key) {
      const result = $("#api-key-result");
      result.innerHTML = `
        <div class="feedback success visible" style="word-break:break-all;margin:0;">
          Copy your key now — it won't be shown again:<br>
          <code>${escapeHtml(data.key)}</code>
        </div>
        <button class="btn btn-sm btn-secondary" id="btn-copy-key" style="margin-top:8px;">Copy</button>`;
      $("#btn-copy-key").addEventListener("click", () => {
        navigator.clipboard?.writeText(data.key).then(() => alert("Copied!"));
      });
      fetchKeys();
    } else {
      alert(data.error || "Failed to create key");
    }
  } catch { alert("Network error."); }
}

async function revokeKey(id) {
  if (!(await confirmModal("Revoke this API key? Apps using it will stop working."))) return;
  try {
    await apiFetch(`/api/keys/${id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    fetchKeys();
  } catch { alert("Network error."); }
}

$("#btn-create-key")?.addEventListener("click", createKey);
$("#btn-copy-llms")?.addEventListener("click", () => {
  navigator.clipboard?.writeText("https://free.surf/post/llms.txt").then(() => alert("Copied llms.txt URL!"));
});

// API docs mini-tabs (cURL / JavaScript / Python)
$$(".api-tabs").forEach((tabs) => {
  tabs.querySelectorAll(".api-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      tabs.querySelectorAll(".api-tab").forEach((t) => t.classList.remove("active"));
      tab.classList.add("active");
      const panel = tab.dataset.tab;
      tabs.parentElement.querySelectorAll(".api-tab-panel").forEach((p) => {
        p.classList.toggle("hidden", p.dataset.panel !== panel);
      });
    });
  });
});

async function connectPlatform(key) {
  const platform = PLATFORMS.find((p) => p.key === key);
  if (!platform) return;

  // Reviewer-only direct Bluesky uses the existing app-password token store.
  if (key === "bluesky" && reviewerMode) {
    const handle = prompt("Bluesky handle (e.g. name.bsky.social):");
    if (!handle) return;
    const appPassword = prompt("Bluesky app password:");
    if (!appPassword) return;
    try {
      const res = await apiFetch(`/api/profiles/token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          platform: "bluesky",
          label: "Default",
          handle,
          accessToken: appPassword,
          metadata: { connection: "direct", app_password: true },
        }),
      });
      const data = await readJson(res);
      if (!res.ok) throw new Error(data?.error || "Could not connect Bluesky");
      await fetchProfiles();
      showView("accounts");
    } catch (e) {
      alert(e?.message || "Could not connect Bluesky");
    }
    return;
  }

  // Instagram Reels music / original sounds are only exposed by Meta through a
  // Facebook Login connection (not Instagram Login). If the team has no
  // Facebook account connected yet, surface that before starting Instagram.
  if (key === "instagram" && !connectedProfiles.some((p) => p.platform === "facebook")) {
    const choice = await choiceModal({
      title: "Instagram works best with Facebook",
      message: "Instagram Reels music and original sounds are only available through a Facebook Login connection, and your team has no Facebook account connected yet.\n\nConnect Facebook first, or continue with Instagram only (Reels music search will be unavailable).",
      options: [
        { label: "Connect Facebook first", variant: "primary", value: "facebook" },
        { label: "Continue with Instagram only", variant: "ghost", value: "instagram" },
        { label: "Cancel", variant: "ghost", value: "cancel" },
      ],
    });
    if (!choice || choice === "cancel") return;
    fetchConnectUrl(choice);
    return;
  }

  // All other platforms connect via Bundle unless the reviewer's direct switch
  // added direct=1 in fetchConnectUrl.
  fetchConnectUrl(key);
}

async function fetchConnectUrl(platform) {
  if (!session?.access_token) return;
  try {
    const params = new URLSearchParams();
    if (accountsTeamId) params.set("teamId", accountsTeamId);
    if (reviewerMode && DIRECT_REVIEWER_PLATFORMS.has(platform)) params.set("direct", "1");
    const qs = params.toString() ? `?${params.toString()}` : "";
    const res = await apiFetch(`/api/connect/${platform}${qs}`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    const data = await res.json();
    if (data.url) {
      // Same-tab redirect so the app reloads fresh (and accounts refresh) after OAuth.
      window.location.href = data.url;
    }
  } catch {
    alert("Unable to start the connect flow right now. Please try again in a moment.");
  }
}

// ── Calendar ──

const MONTHS = ["January","February","March","April","May","June","July","August","September","October","November","December"];
const DAYS = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];

function renderCalendar() {
  $("#calendar-month").textContent = `${MONTHS[calMonth]} ${calYear}`;
  const grid = $("#calendar-grid");
  let html = DAYS.map((d) => `<div class="calendar-header">${d}</div>`).join("");

  const firstDay = new Date(calYear, calMonth, 1).getDay();
  const daysInMonth = new Date(calYear, calMonth + 1, 0).getDate();
  const prevMonthDays = new Date(calYear, calMonth, 0).getDate();
  const today = new Date();
  const todayStr = localDateStr(today, selectedTz());

  // Days from previous month
  for (let i = firstDay - 1; i >= 0; i--) {
    const d = prevMonthDays - i;
    html += `<div class="calendar-day other-month">${d}</div>`;
  }

  // Current month days
  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${calYear}-${String(calMonth+1).padStart(2,"0")}-${String(d).padStart(2,"0")}`;
    const isToday = dateStr === todayStr;
    const isSelected = dateStr === calSelected;
    const hasPosts = scheduledPosts.some((p) => p.scheduledAt && localDateStr(new Date(p.scheduledAt), selectedTz()) === dateStr);
    html += `<div class="calendar-day${isToday ? " today" : ""}${isSelected ? " selected" : ""}${hasPosts ? " has-posts" : ""}" data-date="${dateStr}">${d}</div>`;
  }

  // Remaining cells
  const totalCells = firstDay + daysInMonth;
  const remaining = totalCells % 7 === 0 ? 0 : 7 - (totalCells % 7);
  for (let d = 1; d <= remaining; d++) {
    html += `<div class="calendar-day other-month">${d}</div>`;
  }

  grid.innerHTML = html;

  grid.querySelectorAll(".calendar-day:not(.other-month)").forEach((day) => {
    day.addEventListener("click", () => {
      calSelected = day.dataset.date;
      renderCalendar();
      renderDayPosts();
    });
  });

  renderDayPosts();
}

function renderDayPosts() {
  const container = $("#calendar-posts");
  if (!calSelected) { container.innerHTML = ""; return; }

  const dayPosts = scheduledPosts.filter((p) => p.scheduledAt && localDateStr(new Date(p.scheduledAt), selectedTz()) === calSelected);
  const dateLabel = new Date(calSelected + "T12:00:00").toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" });

  let html = `<h3 style="margin-bottom:12px;">${dateLabel}</h3>`;

  if (dayPosts.length) {
    html += dayPosts.map((p) => `
      <div class="scheduled-list-item">
        <div>
          <div class="sli-text">${esc(p.text.slice(0, 100))}${p.text.length > 100 ? "…" : ""} <button class="btn btn-xs btn-ghost" data-cancel="${p.id}" style="color:var(--error);padding:2px 8px;">Cancel</button></div>
          <div class="sli-meta">${p.platforms?.join(", ")} · ${new Date(p.scheduledAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", timeZone: selectedTz() })} ${selectedTz().replace(/_/g, " ")}</div>
        </div>
      </div>`).join("");
  } else {
    html += `<p style="color:var(--text-muted);font-size:0.875rem;">No posts scheduled for this day.</p>`;
  }

  container.innerHTML = html;

  // Cancel buttons
  container.querySelectorAll("[data-cancel]").forEach((btn) => {
    btn.addEventListener("click", async () => cancelScheduled(btn.dataset.cancel));
  });
}

const uploadsCache = new Map();
const uploadsInflight = new Map();
async function getUploads(idsStr) {
  if (uploadsCache.has(idsStr)) return uploadsCache.get(idsStr);
  if (uploadsInflight.has(idsStr)) return uploadsInflight.get(idsStr);
  const p = (async () => {
    try {
      const res = await apiFetch(`/api/uploads?ids=${encodeURIComponent(idsStr)}`, {
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      const items = (await res.json()) || [];
      uploadsCache.set(idsStr, items);
      return items;
    } finally {
      uploadsInflight.delete(idsStr);
    }
  })();
  uploadsInflight.set(idsStr, p);
  return p;
}

async function renderUpcoming() {
  const container = $("#upcoming-list");
  if (!container) return;
  if (!scheduledPosts.length) {
    container.innerHTML = `<div class="empty-state-text">No upcoming posts. Compose something and schedule it.</div>`;
    return;
  }
  container.innerHTML = scheduledPosts.map((p) => {
    const mediaBadge = p.mediaUrls?.length
      ? `<span class="draft-platform-tag">ðŸ“Ž ${p.mediaUrls.length} media</span>`
      : "";
    return `
      <div class="account-item" style="flex-direction:column;align-items:flex-start;gap:6px;">
        <div class="sli-meta">${p.platforms?.join(", ")} · ${new Date(p.scheduledAt).toLocaleString()} ${mediaBadge}</div>
        <div class="sli-text" style="font-size:0.9rem;">${esc(p.text.slice(0, 200))}${p.text.length > 200 ? "…" : ""}</div>
        <div class="upcoming-media" data-media-for="${p.id}" style="display:flex;gap:8px;flex-wrap:wrap;"></div>
        <button class="btn btn-xs btn-ghost" data-cancel="${p.id}" style="color:var(--error);padding:2px 8px;">Cancel</button>
      </div>`;
  }).join("");

  container.querySelectorAll("[data-cancel]").forEach((btn) => {
    btn.addEventListener("click", async () => cancelScheduled(btn.dataset.cancel));
  });

  // Fetch media previews for posts that carry uploads.
  const postsWithMedia = scheduledPosts.filter((p) => p.mediaUrls?.length);
  for (const p of postsWithMedia) {
    const slot = container.querySelector(`[data-media-for="${p.id}"]`);
    if (!slot) continue;
    try {
      const idsStr = p.mediaUrls.join(",");
      const items = await getUploads(idsStr);
      slot.innerHTML = items.map((u) => u.thumbnailUrl
        ? `<img src="${esc(u.thumbnailUrl)}" style="width:72px;height:72px;object-fit:cover;border-radius:8px;border:1px solid var(--border);" alt="media" />`
        : "").join("");
    } catch {}
  }
}

async function fetchScheduled() {
  if (!session?.access_token) return;
  try {
    const res = await apiFetch(`/api/scheduled`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    scheduledPosts = (await res.json()) || [];
  } catch { scheduledPosts = []; }
  renderCalendar();
  renderUpcoming();
}

async function schedulePost() {
  const text = $("#sched-text")?.value?.trim();
  const timeInput = $("#sched-time")?.value;
  if (!text) return;
  if (!timeInput) return;

  const platforms = Array.from($$("#sched-platforms .platform-chip.selected")).map((c) => c.dataset.schedPlatform);
  if (!platforms.length) { alert("Select at least one platform."); return; }

  try {
    const res = await apiFetch(`/api/schedule`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify({ text, platforms, scheduledAt: new Date(timeInput).toISOString() }),
    });
    if (res.ok) {
      await fetchScheduled();
      $("#sched-text").value = "";
    } else {
      const err = await res.json();
      alert(err.error || "Failed to schedule");
    }
  } catch { alert("Network error."); }
}

async function cancelScheduled(id) {
  if (!(await confirmModal("Cancel this scheduled post?"))) return;
  try {
    const res = await apiFetch(`/api/scheduled/${id}`, { method: "DELETE" });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      alert(err.error || "Failed to cancel.");
      return;
    }
    await fetchScheduled();
  } catch { alert("Failed to cancel."); }
}

$("#cal-prev").addEventListener("click", () => { calMonth--; if (calMonth < 0) { calMonth = 11; calYear--; } calSelected = null; renderCalendar(); });
$("#cal-next").addEventListener("click", () => { calMonth++; if (calMonth > 11) { calMonth = 0; calYear++; } calSelected = null; renderCalendar(); });

// ── Media Upload ──

const mediaDropzone = $("#media-dropzone");
const mediaInput = $("#media-input");
const mediaPreview = $("#media-preview");
const mediaMeta = $("#media-meta");

let uploadedMedia = [];
let composeVideoError = "";
let youtubeThumbnailFile = null;   // File chosen as the YouTube video thumbnail
let youtubeThumbnailObjectUrl = ""; // local object URL for the preview
let youtubeThumbnailUrl = "";       // public Bundle URL, set after upload

$("#video-help-btn")?.addEventListener("click", () => videoHelpModal());

if (mediaDropzone && mediaInput) {
  mediaInput.addEventListener("change", (e) => {
    const files = Array.from(e.target.files);
    // Reset so selecting the same file again still fires `change`.
    e.target.value = "";
    if (files.length > 0) handleMediaUpload(files);
  });

  // Accept drops anywhere in the media area (preview + dropzone), so users can
  // add one file at a time without the drop target disappearing.
  const dropTarget = $("#compose-media") || mediaDropzone;
  let dragDepth = 0;
  const setDragActive = (on) => mediaDropzone.classList.toggle("drag-active", on);

  dropTarget.addEventListener("dragenter", (e) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepth += 1;
    setDragActive(true);
  });
  dropTarget.addEventListener("dragover", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    setDragActive(true);
  });
  dropTarget.addEventListener("dragleave", (e) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) setDragActive(false);
  });
  dropTarget.addEventListener("drop", (e) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepth = 0;
    setDragActive(false);
    const files = Array.from(e.dataTransfer?.files || []).filter((f) =>
      f.type.startsWith("image/") || f.type.startsWith("video/")
    );
    if (files.length > 0) handleMediaUpload(files);
  });
}

// ── YouTube thumbnail (long-form video cover) ──
function setYoutubeThumbnail(file) {
  if (!file || !file.type.startsWith("image/")) return;
  youtubeThumbnailFile = file;
  youtubeThumbnailUrl = "";
  renderYoutubeThumbnail();
}

function clearYoutubeThumbnail() {
  youtubeThumbnailFile = null;
  youtubeThumbnailUrl = "";
  if (youtubeThumbnailObjectUrl) URL.revokeObjectURL(youtubeThumbnailObjectUrl);
  youtubeThumbnailObjectUrl = "";
  renderYoutubeThumbnail();
}

function renderYoutubeThumbnail() {
  const preview = $("#youtube-thumbnail-preview");
  const placeholder = $("#youtube-thumbnail-placeholder");
  const removeBtn = $("#youtube-thumbnail-remove");
  const has = Boolean(youtubeThumbnailFile);
  if (preview) {
    if (youtubeThumbnailObjectUrl) URL.revokeObjectURL(youtubeThumbnailObjectUrl);
    youtubeThumbnailObjectUrl = has ? URL.createObjectURL(youtubeThumbnailFile) : "";
    preview.src = youtubeThumbnailObjectUrl || "";
    preview.style.display = has ? "block" : "none";
  }
  if (placeholder) placeholder.style.display = has ? "none" : "flex";
  if (removeBtn) removeBtn.classList.toggle("hidden", !has);
}

// Mirror the backend's Short-vs-video rule: a thumbnail only applies to a
// long-form video (not a <=3min vertical/square Short).
function youtubeLongFormVideo() {
  const video = uploadedMedia.find((m) => m.type === "video");
  if (!video) return false;
  const duration = Number(video.duration) || 0;
  const ratio = video.width && video.height ? video.width / video.height : 0;
  const isShort = duration > 0 && duration <= 180 && ratio >= 1 / 3 && ratio <= 1;
  return !isShort;
}

function updateYoutubeThumbnailVisibility() {
  const wrap = $("#youtube-thumbnail-wrap");
  if (!wrap) return;
  const platforms = Array.from($$(".platform-chip.selected")).map((c) => c.dataset.platform);
  wrap.classList.toggle("hidden", !(platforms.includes("youtube") && youtubeLongFormVideo()));
}

// Upload the thumbnail (if any) and cache its public Bundle URL so
// collectPlatformOptions() can attach it to data.YOUTUBE.thumbnail.
async function uploadYoutubeThumbnailIfNeeded(teamId) {
  youtubeThumbnailUrl = "";
  if (!youtubeThumbnailFile) return;
  const platforms = Array.from($$(".platform-chip.selected")).map((c) => c.dataset.platform);
  if (!platforms.includes("youtube")) return;
  const m = { file: youtubeThumbnailFile, type: "image" };
  const uploadId = await uploadMediaFile(m, teamId);
  const items = await getUploads(uploadId);
  youtubeThumbnailUrl = items?.[0]?.url || "";
  if (!youtubeThumbnailUrl) throw new Error("Thumbnail upload returned no public URL.");
}

$("#youtube-thumbnail-input")?.addEventListener("change", (e) => {
  const f = e.target.files?.[0];
  e.target.value = "";
  if (f) setYoutubeThumbnail(f);
});
$("#youtube-thumbnail-remove")?.addEventListener("click", clearYoutubeThumbnail);

{
  const ytDrop = $("#youtube-thumbnail-dropzone");
  if (ytDrop) {
    let depth = 0;
    ytDrop.addEventListener("dragenter", (e) => { e.preventDefault(); e.stopPropagation(); depth++; ytDrop.classList.add("drag-active"); });
    ytDrop.addEventListener("dragover", (e) => { e.preventDefault(); e.stopPropagation(); if (e.dataTransfer) e.dataTransfer.dropEffect = "copy"; });
    ytDrop.addEventListener("dragleave", (e) => { e.preventDefault(); e.stopPropagation(); depth = Math.max(0, depth - 1); if (depth === 0) ytDrop.classList.remove("drag-active"); });
    ytDrop.addEventListener("drop", (e) => {
      e.preventDefault(); e.stopPropagation(); depth = 0; ytDrop.classList.remove("drag-active");
      const f = Array.from(e.dataTransfer?.files || []).find((x) => x.type.startsWith("image/"));
      if (f) setYoutubeThumbnail(f);
    });
  }
}

const TEXT_REQUIRED_PLATFORMS = {
  linkedin: "LinkedIn",
  youtube: "YouTube",
  reddit: "Reddit",
  google_business: "Google Business",
};

function computeMediaWarnings(platforms) {
  const warnings = [];
  const count = uploadedMedia.length;
  const videos = uploadedMedia.filter((m) => m.type === "video").length;
  const images = count - videos;
  const has = (key) => platforms.includes(key);

  if (count) {
    const imageOnlyName = has("x") && has("bluesky") ? "X and Bluesky" : has("x") ? "X" : has("bluesky") ? "Bluesky" : "";
    if (imageOnlyName && count > 4) warnings.push(`${imageOnlyName} support up to 4 images (or one video) — ${count} attached.`);
    else if (imageOnlyName && videos > 1) warnings.push(`${imageOnlyName} support one video (or up to 4 images) — ${videos} videos attached.`);

    if (has("instagram") && count > 10) warnings.push("Instagram supports up to 10 carousel items.");
    if (has("tiktok")) {
      if (count > 10) warnings.push("TikTok supports up to 10 photos.");
      if (videos > 1) warnings.push("TikTok supports one video or up to 10 photos.");
      if (images > 0 && videos > 0) warnings.push("TikTok photo posts can't mix images and video.");
      if (videos === 0) {
        const bad = uploadedMedia.find((m) => m.type === "image" && m.file?.type && !/^image\/(jpe?g|webp)$/i.test(m.file.type));
        if (bad) warnings.push("TikTok photo posts require JPG, JPEG, or WebP — convert PNG/HEIC images first.");
      }
    }
    if (has("facebook")) {
      if (count > 10) warnings.push("Facebook supports up to 10 images in a multi-photo post.");
      if (videos > 1) warnings.push("Facebook supports one video or up to 10 images.");
      if (images > 0 && videos > 0) warnings.push("Facebook can't mix images and video in one post.");
    }
    if (has("threads")) {
      if (count > 10) warnings.push("Threads supports up to 10 images (or one video).");
      if (videos > 1) warnings.push("Threads supports one video or up to 10 images.");
      if (images > 0 && videos > 0) warnings.push("Threads can't mix images and video in one post.");
    }
    if (has("pinterest") && count > 1) warnings.push("Pinterest supports one image or video per pin.");
    if (has("youtube") && count > 1) warnings.push("YouTube supports one video per upload.");
  }

  if (!textarea?.value.trim()) {
    const textRequired = platforms.map((p) => TEXT_REQUIRED_PLATFORMS[p]).filter(Boolean);
    if (textRequired.length) warnings.push(`${textRequired.join(", ")} require text — add a caption.`);
  }
  return warnings;
}

function updateComposeWarnings() {
  renderVideoFormatPanel();
  updateYoutubeThumbnailVisibility();
  const platforms = Array.from($$(".platform-chip.selected")).map((c) => c.dataset.platform);
  const textLen = textarea ? textarea.value.length : 0;
  const bsky = $("#bsky-warning");
  if (bsky) bsky.classList.toggle("hidden", !(platforms.includes("bluesky") && textLen > BLUESKY_CHAR_LIMIT));
  const videoWarning = $("#video-warning");
  if (videoWarning) {
    const issues = [];
    if (composeVideoError) issues.push(composeVideoError);
    const specs = videoSpecIssues(platforms);
    issues.push(...specs);
    if (issues.length) {
      const helpHtml = ` <a href="#" data-video-help style="color:var(--brand);text-decoration:underline;">See here</a> for free tools &amp; tips for posting lower MB files and trimming.`;
      let html = "";
      if (composeVideoError) html += `<div>${esc(composeVideoError)}${helpHtml}</div>`;
      specs.forEach((msg, i) => {
        const suffix = !composeVideoError && i === specs.length - 1 ? helpHtml : "";
        html += `<div>${esc(msg)}${suffix}</div>`;
      });
      videoWarning.innerHTML = html;
      videoWarning.querySelectorAll("[data-video-help]").forEach((a) =>
        a.addEventListener("click", (e) => { e.preventDefault(); videoHelpModal(); })
      );
    } else {
      videoWarning.innerHTML = "";
    }
    videoWarning.classList.toggle("hidden", issues.length === 0);
  }
  const mediaWarning = $("#media-warning");
  if (mediaWarning) {
    const warnings = computeMediaWarnings(platforms);
    mediaWarning.textContent = warnings.join(" ");
    mediaWarning.classList.toggle("hidden", warnings.length === 0);
  }
}

function readVideoDims(item) {
  try {
    const v = document.createElement("video");
    v.preload = "metadata";
    v.muted = true;
    v.src = item.url;
    v.onloadedmetadata = () => {
      item.width = v.videoWidth;
      item.height = v.videoHeight;
      updateComposeWarnings();
    };
    v.onerror = () => {};
  } catch {}
}

async function handleMediaUpload(files) {
  const rejected = [];
  for (const file of files) {
    const isImage = file.type.startsWith("image/");
    if (!isImage && file.size > VIDEO_MAX_UPLOAD_MB * 1024 * 1024) {
      rejected.push(`${file.name} (${fmtMb(file.size)})`);
      continue;
    }
    const item = { file, url: URL.createObjectURL(file), type: isImage ? "image" : "video" };
    if (!isImage) {
      const meta = await getVideoMetadata(file);
      if (meta.width) item.width = meta.width;
      if (meta.height) item.height = meta.height;
      if (meta.duration) item.duration = meta.duration;
    }
    uploadedMedia.push(item);
  }
  composeVideoError = rejected.length
    ? `${rejected.join(", ")} exceed${rejected.length === 1 ? "s" : ""} the 5 GB upload limit. Compress or trim ${rejected.length === 1 ? "it" : "them"} with CapCut (export at a lower bitrate), HandBrake, or another free tool, then re-add.`
    : "";
  renderMediaPreview();
  updateComposeWarnings();
  updatePostButtonState();
}

function moveMedia(index, dir) {
  const target = index + dir;
  if (target < 0 || target >= uploadedMedia.length) return;
  [uploadedMedia[index], uploadedMedia[target]] = [uploadedMedia[target], uploadedMedia[index]];
  renderMediaPreview();
}

function updatePostButtonState() {
  if (!btnPost) return;
  const len = textarea?.value.length || 0;
  btnPost.disabled = (len === 0 && uploadedMedia.length === 0) || len > CHAR_HARD_LIMIT;
}

function renderMediaPreview() {
  const hasMedia = uploadedMedia.length > 0;
  mediaPreview.style.display = hasMedia ? "flex" : "none";
  mediaDropzone.style.display = "flex";
  mediaDropzone.classList.toggle("compact", hasMedia);
  const dropText = mediaDropzone.querySelector(".media-dropzone-text");
  const dropSubtext = mediaDropzone.querySelector(".media-dropzone-subtext");
  if (dropText) dropText.textContent = hasMedia ? "Add more images or videos" : "Drop images or videos here";
  if (dropSubtext) dropSubtext.textContent = hasMedia ? "drag and drop or click to browse · videos up to 5 GB" : "or click to browse · videos up to 5 GB";
  updatePostButtonState();
  if (mediaMeta) {
    const lines = uploadedMedia
      .filter((m) => m.type === "video" && m.width)
      .map((m) => `<div>${esc(m.file?.name || "Video")} — ${m.width}×${m.height} · ${fmtDuration(m.duration)} · ${fmtMb(m.file.size || 0)}</div>`);
    mediaMeta.innerHTML = lines.join("");
    mediaMeta.style.display = lines.length ? "flex" : "none";
  }
  if (!hasMedia) return;

  mediaPreview.innerHTML = uploadedMedia.map((media, index) => `
    <div class="media-preview-item">
      ${media.type === "image" 
        ? `<img src="${media.url}" alt="Uploaded media" />`
        : `<video src="${media.url}" muted preload="metadata"></video>`}
      ${uploadedMedia.length > 1 ? `
        <div class="media-preview-moves">
          <button class="media-preview-move" data-move-index="${index}" data-move-dir="-1" title="Move left" ${index === 0 ? "disabled" : ""}>‹</button>
          <button class="media-preview-move" data-move-index="${index}" data-move-dir="1" title="Move right" ${index === uploadedMedia.length - 1 ? "disabled" : ""}>›</button>
        </div>` : ""}
      <button class="media-preview-remove" data-index="${index}" title="Remove">×</button>
    </div>
  `).join("");
  
  mediaPreview.querySelectorAll(".media-preview-remove").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      const index = parseInt(e.target.dataset.index);
      uploadedMedia.splice(index, 1);
      renderMediaPreview();
      updateComposeWarnings();
    });
  });

  mediaPreview.querySelectorAll(".media-preview-move").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      const el = e.currentTarget;
      moveMedia(parseInt(el.dataset.moveIndex), parseInt(el.dataset.moveDir));
    });
  });
}

// ── Drafts ──

const btnSaveDraft = $("#btn-save-draft");

if (btnSaveDraft) {
  btnSaveDraft.addEventListener("click", async () => {
    const text = textarea.value.trim();
    if (!text && uploadedMedia.length === 0) {
      showFeedback("Add content to save as draft.", "error");
      return;
    }
    
    if (!session?.access_token) {
      showFeedback("Please sign in to save drafts.", "error");
      return;
    }
    
    const platforms = Array.from($$(".platform-chip.selected")).map((c) => c.dataset.platform);
    
    btnSaveDraft.disabled = true;
    btnSaveDraft.textContent = "Saving…";
    
    try {
      const res = await apiFetch(`/api/drafts`, {
        method: "POST",
        headers: { 
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.access_token}`
        },
        body: JSON.stringify({
          text,
          platforms,
          media: uploadedMedia.map((m) => ({
            type: m.type,
            name: m.file.name
          }))
        }),
      });
      
      if (res.ok) {
        showFeedback(wantsTikTokDraft(platforms) ? "Saved in FreeSurf Post, not sent to TikTok. When you load it, attach the video and tick \"send to drafts\" again." : "Draft saved!", "success");
      } else {
        const data = await res.json();
        showFeedback(data.error || "Failed to save draft.", "error");
      }
    } catch {
      showFeedback("Network error.", "error");
    }
    
    btnSaveDraft.disabled = false;
    btnSaveDraft.innerHTML = `
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg>
      Save draft
    `;
  });
}

// ── Drafts Feature ──

async function fetchDrafts() {
  if (!session) return;
  
  try {
    const res = await apiFetch(`/api/drafts`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    
    if (res.ok) {
      const data = await res.json();
      renderDrafts(data.drafts || []);
    }
  } catch (error) {
    console.error("Failed to fetch drafts:", error);
  }
}

function renderDrafts(drafts) {
  const container = $("#drafts-list");
  
  if (!drafts || drafts.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">
          <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><polyline points="10 9 9 9 8 9"/></svg>
        </div>
        <p class="empty-state-text">No drafts yet. Save a post to get started.</p>
      </div>
    `;
    return;
  }
  
  container.innerHTML = drafts.map((draft) => {
    const platforms = Array.isArray(draft.platforms) ? draft.platforms : [];
    return `
    <div class="draft-card" data-draft-id="${draft.id}">
      <div class="draft-header">
        <div>
          <div class="draft-meta">Last updated ${new Date(draft.updated_at).toLocaleDateString()}</div>
          <div class="draft-platforms">
            ${platforms.map((p) => `<span class="draft-platform-tag">${p}</span>`).join("")}
          </div>
        </div>
      </div>
      <div class="draft-text">${escapeHtml(draft.text.substring(0, 200))}${draft.text.length > 200 ? "..." : ""}</div>
      <div class="draft-editor hidden">
        <textarea class="form-textarea draft-edit-text" rows="5" aria-label="Draft text">${escapeHtml(draft.text)}</textarea>
        <div class="draft-edit-platforms">
          ${PLATFORMS.filter((p) => !IN_PROGRESS_PLATFORMS.has(p.key)).map((p) => `
            <label class="draft-platform-check">
              <input type="checkbox" value="${p.key}" ${platforms.includes(p.key) ? "checked" : ""} />
              ${p.name}
            </label>
          `).join("")}
        </div>
        <div class="draft-edit-status"></div>
        <div class="draft-actions">
          <button class="btn btn-sm btn-primary" data-draft-save onclick="saveDraftEdit('${draft.id}')">Save</button>
          <button class="btn btn-sm btn-ghost" onclick="cancelDraftEdit('${draft.id}')">Cancel</button>
        </div>
      </div>
      <div class="draft-actions draft-view-actions">
        <button class="btn btn-sm btn-secondary" onclick="editDraft('${draft.id}')">Edit</button>
        <button class="btn btn-sm btn-secondary" onclick="loadDraftIntoCompose('${draft.id}')">Load</button>
        <button class="btn btn-sm btn-ghost" onclick="deleteDraft('${draft.id}')">Delete</button>
      </div>
    </div>
  `;
  }).join("");
}

function editDraft(draftId) {
  const card = document.querySelector(`.draft-card[data-draft-id="${draftId}"]`);
  if (!card) return;
  card.querySelector(".draft-text")?.classList.add("hidden");
  card.querySelector(".draft-view-actions")?.classList.add("hidden");
  card.querySelector(".draft-editor")?.classList.remove("hidden");
  card.querySelector(".draft-edit-text")?.focus();
}

function cancelDraftEdit(draftId) {
  const card = document.querySelector(`.draft-card[data-draft-id="${draftId}"]`);
  if (!card) return;
  card.querySelector(".draft-text")?.classList.remove("hidden");
  card.querySelector(".draft-view-actions")?.classList.remove("hidden");
  card.querySelector(".draft-editor")?.classList.add("hidden");
}

async function saveDraftEdit(draftId) {
  const card = document.querySelector(`.draft-card[data-draft-id="${draftId}"]`);
  if (!card) return;
  const text = card.querySelector(".draft-edit-text")?.value.trim() || "";
  const platforms = Array.from(card.querySelectorAll(".draft-edit-platforms input:checked"))
    .map((input) => input.value);
  const status = card.querySelector(".draft-edit-status");
  const saveBtn = card.querySelector("[data-draft-save]");

  if (!text) {
    status.textContent = "Add content to save the draft.";
    status.className = "draft-edit-status error";
    return;
  }

  if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = "Saving…"; }
  status.textContent = "";
  status.className = "draft-edit-status";

  try {
    const res = await apiFetch(`/api/drafts/${draftId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, platforms }),
    });
    if (res.ok) {
      fetchDrafts();
      return;
    }
    const data = await res.json().catch(() => ({}));
    status.textContent = data.error || "Failed to save draft.";
    status.className = "draft-edit-status error";
  } catch {
    status.textContent = "Network error.";
    status.className = "draft-edit-status error";
  }

  if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = "Save"; }
}

async function loadDraftIntoCompose(draftId) {
  if (!session) return;
  
  try {
    const res = await apiFetch(`/api/drafts`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    
    if (res.ok) {
      const data = await res.json();
      const draft = data.drafts.find((d) => d.id === draftId);
      if (draft) {
        const platforms = Array.isArray(draft.platforms) ? draft.platforms : [];
        document.querySelectorAll("#platform-toggles .platform-chip").forEach((chip) => {
          const on = platforms.includes(chip.dataset.platform) && !chip.classList.contains("disabled");
          chip.classList.toggle("selected", on);
          const input = chip.querySelector("input");
          if (input) input.checked = on;
        });
        $("#post-text").value = draft.text;
        updatePostButtonState();
        updatePlatformPreviews();
        switchView("compose");
      }
    }
  } catch (error) {
    console.error("Failed to load draft:", error);
  }
}

async function deleteDraft(draftId) {
  if (!(await confirmModal("Are you sure you want to delete this draft?"))) return;
  
  try {
    const res = await apiFetch(`/api/drafts/${draftId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    
    if (res.ok) {
      fetchDrafts();
    }
  } catch (error) {
    console.error("Failed to delete draft:", error);
  }
}

// ── Hashtag Groups Feature ──

async function fetchHashtagGroups() {
  if (!session) return;
  
  try {
    const res = await apiFetch(`/api/hashtags`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    
    if (res.ok) {
      const data = await res.json();
      renderHashtagGroups(data.groups || []);
    }
  } catch (error) {
    console.error("Failed to fetch hashtag groups:", error);
  }
}

function renderHashtagGroups(groups) {
  const container = $("#hashtag-groups");
  
  if (!groups || groups.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">
          <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><line x1="4" y1="9" x2="20" y2="9"/><line x1="4" y1="15" x2="20" y2="15"/><line x1="10" y1="3" x2="8" y2="21"/><line x1="16" y1="3" x2="14" y2="21"/></svg>
        </div>
        <p class="empty-state-text">No hashtag groups yet. Create one to get started.</p>
      </div>
    `;
    return;
  }
  
  container.innerHTML = groups.map((group) => `
    <div class="hashtag-group-card">
      <div class="hashtag-group-header">
        <span class="hashtag-group-name">${escapeHtml(group.name)}</span>
        <span class="hashtag-group-platform">${group.platform}</span>
      </div>
      <div class="hashtag-group-tags">
        ${group.hashtags.map((tag) => `<span class="hashtag-tag">${escapeHtml(tag)}</span>`).join(" ")}
      </div>
      <div class="draft-actions">
        <button class="btn btn-sm btn-secondary" onclick="addHashtagsToCompose('${group.id}')">Add to post</button>
        <button class="btn btn-sm btn-ghost" onclick="deleteHashtagGroup('${group.id}')">Delete</button>
      </div>
    </div>
  `).join("");
}

function showCreateHashtagGroupModal() {
  const modal = document.createElement("div");
  modal.className = "modal-overlay";
  modal.innerHTML = `
    <div class="modal">
      <div class="modal-header">
        <h3 class="modal-title">Create Hashtag Group</h3>
        <button class="modal-close" onclick="this.closest('.modal-overlay').remove()">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </div>
      <div class="modal-body">
        <div class="form-group">
          <label class="form-label">Group Name</label>
          <input type="text" class="form-input" id="hashtag-group-name" placeholder="e.g., Tech startup">
        </div>
        <div class="form-group">
          <label class="form-label">Platform</label>
          <select class="form-select" id="hashtag-group-platform">
            ${PLATFORMS.map((p) => `<option value="${p.key}">${p.name}</option>`).join("")}
          </select>
        </div>
        <div class="form-group">
          <label class="form-label">Hashtags (one per line)</label>
          <textarea class="form-textarea" id="hashtag-group-tags" placeholder="#startup&#10;#tech&#10;#innovation"></textarea>
          <span class="form-helper">Make sure each hashtag starts with #</span>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-secondary" onclick="this.closest('.modal-overlay').remove()">Cancel</button>
        <button class="btn btn-primary" id="btn-save-hashtag-group">Create</button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);
  
  modal.querySelector("#btn-save-hashtag-group").addEventListener("click", async () => {
    const name = modal.querySelector("#hashtag-group-name").value.trim();
    const platform = modal.querySelector("#hashtag-group-platform").value;
    const tagsText = modal.querySelector("#hashtag-group-tags").value.trim();
    const hashtags = tagsText.split("\n").map((t) => t.trim()).filter((t) => t);
    
    if (!name || hashtags.length === 0) {
      alert("Please fill in all fields");
      return;
    }
    
    try {
      const res = await apiFetch(`/api/hashtags`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.access_token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name, platform, hashtags }),
      });
      
      if (res.ok) {
        modal.remove();
        fetchHashtagGroups();
      } else {
        const data = await res.json();
        alert(data.error || "Failed to create hashtag group");
      }
    } catch (error) {
      alert("Network error");
    }
  });
}

async function addHashtagsToCompose(groupId) {
  if (!session) return;
  
  try {
    const res = await apiFetch(`/api/hashtags`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    
    if (res.ok) {
      const data = await res.json();
      const group = data.groups.find((g) => g.id === groupId);
      if (group) {
        const textarea = $("#post-text");
        textarea.value += " " + group.hashtags.join(" ");
        updatePostButtonState();
        updatePlatformPreviews();
        switchView("compose");
      }
    }
  } catch (error) {
    console.error("Failed to add hashtags:", error);
  }
}

async function deleteHashtagGroup(groupId) {
  if (!(await confirmModal("Are you sure you want to delete this hashtag group?"))) return;
  
  try {
    const res = await apiFetch(`/api/hashtags/${groupId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    
    if (res.ok) {
      fetchHashtagGroups();
    }
  } catch (error) {
    console.error("Failed to delete hashtag group:", error);
  }
}

// ── Saved Replies Feature ──

let savedRepliesData = [];

async function fetchSavedReplies() {
  if (!session) return;
  
  try {
    const res = await apiFetch(`/api/replies/templates`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    
    if (res.ok) {
      const data = await res.json();
      savedRepliesData = data.replies || [];
      renderSavedReplies(savedRepliesData);
    }
  } catch (error) {
    console.error("Failed to fetch saved replies:", error);
  }
}

async function toggleComposeSavedDropdown() {
  const dd = $("#compose-saved-dropdown");
  if (!dd) return;
  if (!dd.classList.contains("hidden")) { dd.classList.add("hidden"); return; }
  if (!savedRepliesData.length && session?.access_token) await fetchSavedReplies();
  renderComposeSavedDropdown();
  dd.classList.remove("hidden");
}

function renderComposeSavedDropdown() {
  const dd = $("#compose-saved-dropdown");
  if (!dd) return;
  if (!savedRepliesData.length) {
    dd.innerHTML = `<div style="font-size:0.8rem;color:var(--text-muted);padding:4px;">No saved text yet. Save a snippet from the Content tab.</div>`;
    return;
  }
  dd.innerHTML = savedRepliesData.map((r) => `
    <button type="button" class="btn btn-ghost btn-xs" data-insert-saved="${escapeHtml(r.id)}" style="display:block;width:100%;text-align:left;margin:2px 0;">
      <span style="display:block;font-weight:600;">${escapeHtml(r.title || "Untitled")}</span>
      <span style="color:var(--text-muted);font-size:0.72rem;">${escapeHtml((r.content || "").slice(0, 60))}${(r.content || "").length > 60 ? "…" : ""}</span>
    </button>`).join("");
}

function insertSavedTextIntoCompose(id) {
  const r = savedRepliesData.find((x) => x.id === id);
  if (!r) return;
  const ta = $("#post-text");
  if (!ta) return;
  const snippet = r.content || "";
  ta.value = ta.value ? `${ta.value}\n\n${snippet}` : snippet;
  $("#compose-saved-dropdown")?.classList.add("hidden");
  ta.focus();
}

$("#btn-compose-saved-text")?.addEventListener("click", toggleComposeSavedDropdown);
$("#compose-saved-dropdown")?.addEventListener("click", (e) => {
  const btn = e.target && e.target.closest ? e.target.closest("[data-insert-saved]") : null;
  if (btn) insertSavedTextIntoCompose(btn.dataset.insertSaved);
});
document.addEventListener("click", (e) => {
  const dd = $("#compose-saved-dropdown");
  if (!dd || dd.classList.contains("hidden")) return;
  if (!e.target.closest("#compose-saved-dropdown") && !e.target.closest("#btn-compose-saved-text")) {
    dd.classList.add("hidden");
  }
});

function renderSavedReplies(replies) {
  const container = $("#saved-replies");
  
  if (!replies || replies.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">
          <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
        </div>
        <p class="empty-state-text">No saved text yet. Save a snippet to get started.</p>
      </div>
    `;
    return;
  }
  
  container.innerHTML = replies.map((reply) => `
    <div class="reply-card">
      <div class="reply-header">
        <span class="reply-title">${escapeHtml(reply.title)}</span>
        <div class="reply-actions">
          <button class="btn btn-sm btn-secondary" onclick="copyReply('${reply.id}')">Copy</button>
          <button class="btn btn-sm btn-secondary" onclick="editSavedReply('${reply.id}')">Edit</button>
          <button class="btn btn-sm btn-ghost" onclick="deleteSavedReply('${reply.id}')">Delete</button>
        </div>
      </div>
      <div class="reply-content">${escapeHtml(reply.content)}</div>
      <div class="draft-platforms">
        ${reply.platforms.map((p) => `<span class="draft-platform-tag">${p}</span>`).join("")}
      </div>
    </div>
  `).join("");
}

function showCreateReplyModal(reply = null) {
  const isEdit = !!reply;
  const modal = document.createElement("div");
  modal.className = "modal-overlay";
  modal.innerHTML = `
    <div class="modal">
      <div class="modal-header">
        <h3 class="modal-title">${isEdit ? "Edit Text" : "Save Text"}</h3>
        <button class="modal-close" onclick="this.closest('.modal-overlay').remove()">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </div>
      <div class="modal-body">
        <div class="form-group">
          <label class="form-label">Name</label>
          <input type="text" class="form-input" id="reply-title" placeholder="e.g., Launch hashtags" value="${reply ? escapeHtml(reply.title) : ""}">
        </div>
        <div class="form-group">
          <label class="form-label">Content</label>
          <textarea class="form-textarea" id="reply-content" placeholder="Thanks for following! Looking forward to connecting with you.">${reply ? escapeHtml(reply.content) : ""}</textarea>
        </div>
        <div class="form-group">
          <label class="form-label">Platforms (optional)</label>
          <div style="display:flex;flex-wrap:wrap;gap:8px;">
            ${PLATFORMS.map((p) => `
              <label style="display:flex;align-items:center;gap:4px;font-size:0.875rem;">
                <input type="checkbox" value="${p.key}" class="reply-platform-checkbox" ${reply && reply.platforms.includes(p.key) ? "checked" : ""}>
                ${p.name}
              </label>
            `).join("")}
          </div>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-secondary" onclick="this.closest('.modal-overlay').remove()">Cancel</button>
        <button class="btn btn-primary" id="btn-save-reply">${isEdit ? "Save" : "Create"}</button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);
  
  modal.querySelector("#btn-save-reply").addEventListener("click", async () => {
    const title = modal.querySelector("#reply-title").value.trim();
    const content = modal.querySelector("#reply-content").value.trim();
    const platforms = Array.from(modal.querySelectorAll(".reply-platform-checkbox:checked")).map((cb) => cb.value);
    
    if (!title || !content) {
      alert("Please fill in all required fields");
      return;
    }
    
    try {
      const res = await apiFetch(isEdit ? `/api/replies/templates/${reply.id}` : `/api/replies/templates`, {
        method: isEdit ? "PATCH" : "POST",
        headers: {
          Authorization: `Bearer ${session.access_token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ title, content, platforms }),
      });
      
      if (res.ok) {
        modal.remove();
        fetchSavedReplies();
      } else {
        const data = await res.json();
        alert(data.error || (isEdit ? "Failed to update saved text" : "Failed to create saved text"));
      }
    } catch (error) {
      alert("Network error");
    }
  });
}

async function copyReply(replyId) {
  if (!session) return;
  
  try {
    const res = await apiFetch(`/api/replies/templates`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    
    if (res.ok) {
      const data = await res.json();
      const reply = data.replies.find((r) => r.id === replyId);
      if (reply) {
        const ok = await copyTextToClipboard(reply.content);
        if (ok) alert("Text copied to clipboard!");
        else alert("Copy failed. Please copy manually.");
      }
    }
  } catch (error) {
    console.error("Failed to copy reply:", error);
    alert("Copy failed. Please copy manually.");
  }
}

async function editSavedReply(replyId) {
  if (!session) return;
  
  try {
    const res = await apiFetch(`/api/replies/templates`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    
    if (res.ok) {
      const data = await res.json();
      const reply = data.replies.find((r) => r.id === replyId);
      if (reply) {
        showCreateReplyModal(reply);
      }
    }
  } catch (error) {
    console.error("Failed to load saved text for editing:", error);
  }
}

async function copyTextToClipboard(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (e) {
    // fall through to legacy method
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch (e) {
    return false;
  }
}

async function deleteSavedReply(replyId) {
  if (!(await confirmModal("Are you sure you want to delete this saved text?"))) return;
  
  try {
    const res = await apiFetch(`/api/replies/templates/${replyId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    
    if (res.ok) {
      fetchSavedReplies();
    }
  } catch (error) {
    console.error("Failed to delete saved reply:", error);
  }
}

// ── Queue Feature ──

async function fetchQueue() {
  if (!session) return;
  
  try {
    const res = await apiFetch(`/api/queue`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    
    if (res.ok) {
      const data = await res.json();
      renderQueue(data.queue || []);
    }
  } catch (error) {
    console.error("Failed to fetch queue:", error);
  }
}

function renderQueue(queue) {
  const container = $("#queue-list");
  
  if (!queue || queue.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">
          <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>
        </div>
        <p class="empty-state-text">Your queue is empty. Add posts to schedule them.</p>
      </div>
    `;
    return;
  }
  
  container.innerHTML = queue.map((item) => `
    <div class="queue-card">
      <div class="queue-header">
        <div class="queue-schedule">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>
          ${new Date(item.scheduled_at || item.created_at).toLocaleString()}
        </div>
        <div class="queue-actions">
          <button class="btn btn-sm btn-ghost" onclick="removeFromQueue('${item.id}')">Remove</button>
        </div>
      </div>
      <div class="queue-text">${escapeHtml(item.text.substring(0, 200))}${item.text.length > 200 ? "..." : ""}</div>
      <div class="queue-footer">
        <div class="queue-platforms">
          ${item.platforms.map((p) => `<span class="draft-platform-tag">${p}</span>`).join("")}
        </div>
      </div>
    </div>
  `).join("");
}

async function refillQueue() {
  if (!(await confirmModal("Refill queue with drafts? This will add posts from your drafts to fill a 7-day schedule."))) return;
  
  try {
    const res = await apiFetch(`/api/queue/refill`, {
      method: "POST",
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    
    if (res.ok) {
      const data = await res.json();
      alert(data.message || "Queue refilled!");
      fetchQueue();
    } else {
      const data = await res.json();
      alert(data.error || "Failed to refill queue");
    }
  } catch (error) {
    alert("Network error");
  }
}

async function removeFromQueue(queueId) {
  if (!(await confirmModal("Are you sure you want to remove this post from the queue?"))) return;
  
  try {
    const res = await apiFetch(`/api/queue/${queueId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    
    if (res.ok) {
      fetchQueue();
    }
  } catch (error) {
    console.error("Failed to remove from queue:", error);
  }
}

// ── Analytics Feature ──

const IMPORT_PLATFORMS = [
  { key: "x", name: "X" }, { key: "bluesky", name: "Bluesky" }, { key: "threads", name: "Threads" },
  { key: "tiktok", name: "TikTok" }, { key: "linkedin", name: "LinkedIn" }, { key: "instagram", name: "Instagram" },
  { key: "facebook", name: "Facebook" }, { key: "pinterest", name: "Pinterest" }, { key: "youtube", name: "YouTube" },
  { key: "reddit", name: "Reddit" }, { key: "mastodon", name: "Mastodon" },
];
const IMPORT_COST_PER_X_RESULT = 0.005; // $ per imported X result (metered)

function populateImportPlatforms() {
  const sel = $("#import-platform");
  if (!sel) return;
  if (sel.options.length) return;
  IMPORT_PLATFORMS.forEach((p) => {
    const o = document.createElement("option");
    o.value = p.key;
    o.textContent = p.name;
    sel.appendChild(o);
  });
}

function updateImportEstimate() {
  const sel = $("#import-platform");
  const cnt = Math.max(1, Math.floor(Number($("#import-count")?.value) || 1));
  if (!sel) return;
  const cost = sel.value === "x" ? (cnt * IMPORT_COST_PER_X_RESULT) : 0;
  const el = $("#import-cost-estimate");
  if (el) {
    el.textContent = cost > 0
      ? `~$${cost.toFixed(2)} X fee ($${IMPORT_COST_PER_X_RESULT}/result)`
      : "no X fees";
  }
}

// Load the Analytics view from cached data. Live engagement is only pulled when the
// user hits Refresh (platform pulls can be metered, so we never do it automatically).
async function loadAnalyticsView() {
  if (!session?.access_token) return;
  populateImportPlatforms();
  updateImportEstimate();
  fetchTeams();
  fetchRecentPosts();
  loadAnalyticsPrefs();
  loadAnalyticsChart();
}

// Per-user analytics preferences (the "skip X in bulk refresh" toggle).
async function loadAnalyticsPrefs() {
  const box = $("#skip-x-analytics");
  if (!box) return;
  try {
    const res = await apiFetch(`/api/analytics/prefs`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    const data = await res.json().catch(() => ({}));
    box.checked = Boolean(data?.skipXAnalytics);
  } catch { /* leave unchecked */ }
}

$("#skip-x-analytics")?.addEventListener("change", async (e) => {
  const box = e.target;
  if (!box || !session?.access_token) return;
  const original = box.disabled;
  box.disabled = true;
  try {
    await apiFetch(`/api/analytics/prefs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify({ skipXAnalytics: box.checked }),
    });
  } catch {
    box.checked = !box.checked;
  }
  box.disabled = original;
});

// Engagement-over-time bar chart (sums current metrics by publication day).
// Default to whatever range button is marked active in the markup (7d), so the
// chart always matches the highlighted toggle on first load.
let chartRange = Number($$("[data-chart-range].active")?.[0]?.dataset.chartRange) || 7;
async function loadAnalyticsChart() {
  const el = $("#analytics-chart");
  if (!el) return;
  try {
    const params = new URLSearchParams({ days: String(chartRange) });
    if (analyticsPlatformFilter) params.set("platform", analyticsPlatformFilter);
    if (analyticsTeamFilter) params.set("teamId", analyticsTeamFilter);
    const res = await apiFetch(`/api/analytics/trends?${params.toString()}`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    const data = await res.json().catch(() => ({}));
    const trends = data?.trends || {};
    renderAnalyticsChart(el, trends);
    renderPlatformSummary(data?.byPlatform || {});
  } catch {
    el.innerHTML = `<div class="chart-empty">Unable to load chart.</div>`;
  }
}

function renderPlatformSummary(byPlatform) {
  const el = $("#analytics-platform-summary");
  if (!el) return;
  const entries = Object.entries(byPlatform || {}).sort((a, b) => b[1].impressions - a[1].impressions);
  if (!entries.length) { el.innerHTML = ""; return; }
  const total = entries.reduce((sum, [, v]) => sum + (v.impressions + v.likes + v.comments + v.shares), 0) || 1;
  el.innerHTML = `<div style="font-size:0.8rem;font-weight:600;color:var(--text-secondary);margin-bottom:6px;">Engagement by channel</div>` +
    entries.map(([platform, v]) => {
      const eng = v.impressions + v.likes + v.comments + v.shares;
      const pct = Math.max(1, Math.round((eng / total) * 100));
      return `<div style="display:flex;align-items:center;gap:8px;margin-bottom:4px;">
        <span style="font-size:0.78rem;font-weight:700;text-transform:uppercase;min-width:70px;color:var(--text-secondary);">${escapeHtml(platform)}</span>
        <span style="font-size:0.72rem;color:var(--text-muted);white-space:nowrap;text-align:right;min-width:150px;">${fmtNum(v.posts)} posts · ${fmtNum(v.impressions)} imp · ${fmtNum(v.likes)} likes · ${fmtNum(v.comments)} cmts</span>
        <div style="flex:1;height:8px;background:var(--bg-alt);border-radius:999px;overflow:hidden;">
          <div style="width:${pct}%;height:100%;background:var(--brand);border-radius:999px;"></div>
        </div>
      </div>`;
    }).join("");
}

function renderAnalyticsChart(el, trends) {
  const legendEl = $("#analytics-chart-legend");
  const days = Object.keys(trends).sort();
  const series = [
    { key: "impressions", label: "Impressions", color: "var(--brand)" },
    { key: "likes", label: "Likes", color: "#e0245e" },
    { key: "comments", label: "Comments", color: "#1d9bf0" },
    { key: "shares", label: "Shares", color: "#00ba7c" },
  ];
  if (!days.length) {
    el.innerHTML = `<div class="chart-empty">No published posts in this period yet.</div>`;
    if (legendEl) legendEl.innerHTML = "";
    return;
  }
  const totals = series.map((s) => days.reduce((sum, d) => sum + (Number(trends[d][s.key]) || 0), 0));
  const hasEngagement = totals.some((v) => v > 0);
  if (!hasEngagement) {
    el.innerHTML = `<div class="chart-empty">No engagement data yet — click <strong>Refresh</strong> to pull metrics.</div>`;
    if (legendEl) legendEl.innerHTML = "";
    return;
  }
  const max = Math.max(1, ...totals);
  const cols = days.map((d) => {
    const t = trends[d];
    const total = series.reduce((sum, s) => sum + (Number(t[s.key]) || 0), 0);
    const h = Math.max(total > 0 ? 3 : 0, Math.round((total / max) * 100));
    return `<div class="chart-col" title="${d}: ${fmtNum(total)} engagement">
      <div class="chart-bar" style="height:${h}%"></div>
      <div class="chart-label">${d.slice(5)}</div>
    </div>`;
  }).join("");
  const legend = series
    .map((s, i) => `<span style="--legend-color:${s.color}">${s.label} · ${fmtNum(totals[i])}</span>`)
    .join("");
  el.innerHTML = cols;
  if (legendEl) legendEl.innerHTML = legend;
}

$$("[data-chart-range]")?.forEach((btn) => {
  btn.addEventListener("click", () => {
    chartRange = Number(btn.dataset.chartRange) || 30;
    $$("[data-chart-range]").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    loadAnalyticsChart();
  });
});

// Manual refresh: pull live per-post engagement for the posts currently shown.
// The server processes a bounded batch per request (to stay inside Cloudflare's
// subrequest cap), so advance its cursor until every selected post is covered.
// Per-post refresh errors, keyed `${postRowId}::${platform}`, so the recent-posts
// list can annotate individual rows that failed to pull fresh metrics instead of
// dumping a long error string into the feedback banner.
const refreshErrors = new Map();

function condenseRefreshError(s) {
  let msg = humanError(s);
  const m = msg.match(/"message"\s*:\s*"([^"]+)"/);
  if (m) msg = m[1];
  msg = msg.replace(/\s+/g, " ").trim();
  if (msg.length > 80) msg = msg.slice(0, 77) + "…";
  return msg || "couldn't refresh";
}

async function refreshAnalytics() {
  const btn = $("#btn-refresh-analytics");
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  const original = btn.textContent;
  const pulling = Math.min(Math.max(Number($("#refresh-count")?.value) || 50, 1), 500);
  btn.textContent = `Pulling ${pulling} posts…`;
  let refreshed = 0;
  let processed = 0;
  let skippedX = 0;
  let failed = false;
  refreshErrors.clear();
  try {
    let offset = 0;
    let guard = 0;
    while (offset < pulling && guard++ < 100) {
      const res = await apiFetch(`/api/analytics/refresh?limit=${pulling}&offset=${offset}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({ skipXAnalytics: Boolean($("#skip-x-analytics")?.checked) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showAnalyticsFeedback(data?.error || data?.detail || `Refresh failed (${res.status}).`, "error");
        failed = true;
        break;
      }
      refreshed += Number(data?.refreshed) || 0;
      processed += Number(data?.processed) || 0;
      skippedX += Number(data?.skippedX) || 0;
      for (const d of data?.details || []) {
        if (!d.ok) refreshErrors.set(`${d.postRowId}::${d.platform}`, condenseRefreshError(d.error));
      }
      const next = Number(data?.nextOffset);
      if (data?.done || !Number.isFinite(next) || next <= offset) break;
      offset = next;
      btn.textContent = `Pulling ${Math.min(offset, pulling)}/${pulling}…`;
    }
    if (!failed) {
      const failedCount = refreshErrors.size;
      let msg = refreshed
        ? `Refreshed ${processed} posts (${refreshed} with new engagement).`
        : `Checked ${processed} posts — no fresh metrics yet.`;
      if (skippedX) msg += ` Skipped ${skippedX} X post${skippedX === 1 ? "" : "s"}.`;
      if (failedCount) msg += ` ${failedCount} couldn't refresh — see the note on each post.`;
      showAnalyticsFeedback(msg, refreshed ? "success" : "warning");
      if (failedCount) console.warn("[analytics] post read failures", [...refreshErrors.entries()]);
    }
  } catch (e) {
    showAnalyticsFeedback("Refresh failed — " + (e?.message || "network error"), "error");
  }
  btn.textContent = original;
  btn.disabled = false;
  fetchRecentPosts();
}

$("#btn-refresh-analytics")?.addEventListener("click", refreshAnalytics);

async function startHistoryImport() {
  const btn = $("#btn-import-history");
  const status = $("#import-status");
  if (!btn || btn.disabled) return;
  const platform = $("#import-platform")?.value || "x";
  const count = Math.min(Math.max(Math.floor(Number($("#import-count")?.value) || 20), 1), 200);
  btn.disabled = true;
  const original = btn.textContent;
  btn.textContent = "Importing…";
  if (status) status.textContent = "Starting import…";
  try {
    const res = await apiFetch(`/api/import`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify({ platform, count, withAnalytics: true }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error || data?.message || "Import failed");
    const jobId = data?.import?.id || data?.id || "";
    if (status) status.textContent = `Import started — processing up to ${count} ${platform} posts…`;
    await pollImport(jobId, platform, count, status);
  } catch (e) {
    if (status) status.textContent = `Import failed: ${e.message}`;
  } finally {
    btn.textContent = original;
    btn.disabled = false;
  }
}

async function pollImport(jobId, platform, count, status) {
  for (let i = 0; i < 15; i++) {
    await new Promise((r) => setTimeout(r, 8000));
    try {
      const res = await apiFetch(`/api/imports?platform=${encodeURIComponent(platform)}`, {
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      const data = await res.json();
      const items = data?.items || data?.imports || [];
      const job = items.find((j) => j.id === jobId) || items[0];
      if (!job) continue;
      if (job.status === "COMPLETED" || job.status === "FINISHED") {
        if (status) status.textContent = `Imported ${job.postsImported || "—"} posts — now interleaved into the timeline below by date.`;
        fetchRecentPosts();
        return;
      }
      if (job.status === "FAILED" || job.status === "ERROR") {
        if (status) status.textContent = `Import failed: ${job.error || job.status}`;
        return;
      }
      if (status) status.textContent = `Import ${String(job.status).toLowerCase()} — ${job.postsImported || 0} done…`;
    } catch { /* keep polling */ }
  }
  if (status) status.textContent = "Still processing — check back shortly.";
}

function populateAnalyticsFilters() {
  const pf = $("#analytics-platform-filter");
  if (pf && pf.options.length <= 1) {
    pf.innerHTML = `<option value="">All platforms</option>` +
      PLATFORMS.map((p) => `<option value="${p.key}" ${analyticsPlatformFilter === p.key ? "selected" : ""}>${p.name}</option>`).join("");
  }
  const tf = $("#analytics-team-filter");
  if (tf) {
    const cur = tf.value || analyticsTeamFilter;
    tf.innerHTML = `<option value="">All teams</option>` +
      teams.map((t) => {
        const v = t.bundle_team_id || t.id;
        return `<option value="${v}" ${cur === v ? "selected" : ""}>${escapeHtml(t.label)}</option>`;
      }).join("");
  }
}

$("#analytics-platform-filter")?.addEventListener("change", (e) => {
  analyticsPlatformFilter = e.target.value;
  renderRecentPosts();
  loadAnalyticsChart();
});
$("#analytics-team-filter")?.addEventListener("change", (e) => {
  analyticsTeamFilter = e.target.value;
  renderRecentPosts();
  loadAnalyticsChart();
});

async function fetchRecentPosts() {
  if (!session?.access_token) return;
  // Keep the list + status reconciliation scoped to the same "Last X" the Refresh
  // button uses, so the pills and the analytics pull stay in lockstep.
  const limit = Math.min(Math.max(Number($("#refresh-count")?.value) || 50, 1), 500);
  let app = [];
  try {
    const res = await apiFetch(`/api/posts/recent?limit=${limit}`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    app = (await res.json()) || [];
  } catch { /* ignore */ }

  const appItems = (app || []).map((p) => ({
    id: p.id, kind: "app", date: p.postedAt || p.created_at, text: p.text || "",
    results: p.results || [], metrics: p.metrics || {},
    metricsUpdatedAt: p.metricsUpdatedAt || null,
    mediaUrls: p.mediaUrls || [], teamId: p.teamId || "",
  }));

  recentPostsAll = appItems.filter((x) => x.date).sort((a, b) => new Date(b.date) - new Date(a.date));
  // Keep however far the user expanded (Load more) across refreshes, but never
  // show fewer than the first page or more than we actually have.
  recentPostsShown = Math.min(Math.max(recentPostsShown, 6), Math.max(recentPostsAll.length, 6));
  populateAnalyticsFilters();
  renderRecentPosts();
}

function humanError(s) {
  return String(s || "").replace(/^Bundle error:\s*/i, "").replace(/^Bundle:\s*/i, "").replace(/^Bundle\.social[^:]*:\s*/i, "");
}

// Imported X replies to other accounts start with a handle; anything else is a post.
// (Reply-vs-post isn't flagged by the import source, so this is a best-effort label.)
function isReplyText(text) {
  return /^\s*@[\w.]+/.test(String(text || ""));
}

function itemBadge(p, text) {
  const label = p.kind === "import" ? (isReplyText(text) ? "Reply" : "Post") : "Post";
  return `<span style="font-size:0.68rem;text-transform:uppercase;letter-spacing:0.5px;padding:1px 7px;border-radius:999px;background:var(--bg-alt);border:1px solid var(--border);color:var(--text-secondary);font-weight:600;">${label}</span>`;
}

function fmtNum(n) {
  n = Number(n) || 0;
  if (n >= 1000000) return (n / 1000000).toFixed(1).replace(/\.0$/, "") + "M";
  if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, "") + "k";
  return String(n);
}

function renderRecentPosts() {
  const container = $("#recent-posts-list");
  const loadMore = $("#btn-load-more-posts");
  if (!container) return;

  const all = recentPostsAll || [];

  // "Metrics last updated ..." summary across the posts shown. ISO strings sort
  // lexicographically, so the last one after .sort() is the most recent.
  const latestUpdated = all.map((p) => p.metricsUpdatedAt).filter(Boolean).sort().pop() || null;
  const lastUpdatedEl = $("#analytics-last-updated");
  if (lastUpdatedEl) {
    lastUpdatedEl.innerHTML = latestUpdated
      ? `Metrics last updated ${fmtDate(latestUpdated)}`
      : `Metrics not refreshed yet — click <strong>Refresh</strong> to pull engagement.`;
  }

  const posts = all.filter((p) => {
    if (analyticsPlatformFilter && !(p.results || []).some((r) => r.platform === analyticsPlatformFilter)) return false;
    if (analyticsTeamFilter && (p.teamId || "") !== analyticsTeamFilter) return false;
    return true;
  });
  if (!all.length) {
    container.innerHTML = `<div class="empty-state"><p class="empty-state-text">No posts yet. Publish something, or use <strong>Import past posts</strong> to pull in history.</p></div>`;
    if (loadMore) loadMore.classList.add("hidden");
    return;
  }
  if (!posts.length) {
    container.innerHTML = `<div class="empty-state"><p class="empty-state-text">No posts match the current filters.</p></div>`;
    if (loadMore) loadMore.classList.add("hidden");
    return;
  }

  const STAT_LABELS = {
    impressions: "impressions", reach: "reach", likes: "likes", comments: "comments",
    shares: "shares", saves: "saves", dislikes: "dislikes", viewsUnique: "unique views",
  };
  const CORE_STATS = ["impressions", "likes", "comments", "shares"];
  const RICH_STATS = ["reach", "saves", "dislikes", "viewsUnique"];
  const statsFor = (m) => {
    const parts = [];
    for (const k of CORE_STATS) if (m[k] != null) parts.push(`${STAT_LABELS[k]}: <strong>${fmtNum(m[k])}</strong>`);
    for (const k of RICH_STATS) if (Number(m[k]) > 0) parts.push(`${STAT_LABELS[k]}: <strong>${fmtNum(m[k])}</strong>`);
    return parts.join(" · ");
  };

  const visible = posts.slice(0, recentPostsShown);
  container.innerHTML = visible.map((p) => {
    const when = new Date(p.date).toLocaleString();
    const text = (p.text || "").replace(/\n/g, " ");
    const name = escapeHtml(text.length > 160 ? text.slice(0, 160) + "…" : text);

    if (p.kind === "import") {
      const m = p.metrics || {};
      const stats = statsFor(m);
      const pulled = ["impressions", "likes", "comments", "shares"].every((k) => m[k] != null);
      const status = stats && !(pulled && Object.values(m).every((v) => Number(v) === 0))
        ? `<span style="font-size:0.8rem;color:var(--text-muted);">${stats}</span>`
        : pulled
          ? `<span style="font-size:0.8rem;color:var(--text-muted);">no engagement yet</span>`
          : `<span style="font-size:0.8rem;color:var(--text-muted);">no metrics yet</span>`;
      return `
      <div class="account-item" style="flex-direction:column;align-items:stretch;gap:4px;">
        <div class="sli-meta" style="font-size:0.72rem;color:var(--text-muted);display:flex;align-items:center;gap:8px;flex-wrap:wrap;">${when} · imported ${itemBadge(p, p.text)}</div>
        <div class="account-item-name">${name || "<i>untitled</i>"}</div>
        <div style="display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;padding:6px 0;border-bottom:1px dashed var(--border-light);">
          <span style="font-size:0.8rem;font-weight:700;text-transform:uppercase;letter-spacing:0.4px;min-width:70px;color:var(--text-secondary);">${escapeHtml(p.platform)}</span>
          ${status}
          ${p.url ? `<a class="btn btn-xs btn-ghost" href="${escapeHtml(p.url)}" target="_blank">View</a>` : ""}
        </div>
      </div>`;
    }

    // App-published post: one row per successful platform + failures inline.
    const rows = (p.results || []).filter((r) => r.success);
    const metrics = p.metrics || {};
    const failed = (p.results || []).filter((r) => !r.success);
    const platformChips = rows.map((r) => {
      const m = metrics[r.platform] || {};
      const stats = statsFor(m);
      const pulled = ["impressions", "likes", "comments", "shares"].every((k) => m[k] != null);
      const allZero = pulled && Object.values(m).every((v) => Number(v) === 0);
      const status = stats && !allZero
        ? `<span style="font-size:0.8rem;color:var(--text-muted);">${stats}</span>`
        : pulled
          ? `<span style="font-size:0.8rem;color:var(--text-muted);">no engagement yet</span>`
          : `<span style="font-size:0.8rem;color:var(--text-muted);">no metrics yet</span>`;
      const commentCount = Number(m.comments) || 0;
      const canComments = r.postId;
      const pill = (label, bg) => `<span style="font-size:0.7rem;font-weight:600;padding:1px 8px;border-radius:999px;color:#fff;background:${bg};white-space:nowrap;">${label}</span>`;
      const delivery = r.status === "ERROR"
        ? pill(`Failed${r.error ? `: ${escapeHtml(r.error)}` : ""}`, "var(--error)")
        : r.status === "POSTED"
          ? (r.draft ? pill("Sent to drafts", "#2563eb") : pill("Live", "var(--success)"))
          : r.status === "PROCESSING" || r.status === "REVIEW"
            ? pill(r.status === "REVIEW" ? "Review" : "Processing", "#d97706")
            : r.status === "SCHEDULED"
              ? pill("Scheduled", "#2563eb")
              : r.status
                ? pill(escapeHtml(String(r.status).toLowerCase()), "var(--text-muted)")
                : "";
      const refreshErr = refreshErrors.get(`${p.id}::${r.platform}`);
      return `
        <div style="display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;padding:6px 0;border-bottom:1px dashed var(--border-light);">
          <span style="font-size:0.8rem;font-weight:700;text-transform:uppercase;letter-spacing:0.4px;min-width:70px;color:var(--text-secondary);">${escapeHtml(r.platform)}</span>
          ${status}
          ${r.postId ? `<button class="btn btn-xs btn-secondary" data-force-post="${escapeHtml(r.postId)}" data-force-platform="${escapeHtml(r.platform)}" data-force-row="${escapeHtml(p.id)}" data-force-via="${escapeHtml(r.via || "bundle")}" title="Refresh just this post's metrics${r.platform === "x" ? " (~$0.005 X read)" : ""}. The platform allows up to 6 refreshes per post per day.">Refresh</button>` : ""}
          ${delivery}
          ${r.postUrl ? `<a class="btn btn-xs btn-ghost" href="${escapeHtml(r.postUrl)}" target="_blank">View</a>` : ""}
          ${canComments ? `<button class="btn btn-xs btn-ghost" data-show-comments="${escapeHtml(r.postId)}" data-comments-platform="${escapeHtml(r.platform)}"><span class="comments-chevron" style="display:inline-block;transition:transform .15s ease;margin-right:4px;">\u25B8</span>Comments${commentCount ? ` (${commentCount})` : ""}</button>` : ""}
          ${r.platform === "x" && r.postId ? `<button class="btn btn-xs btn-ghost" data-delete-post="${escapeHtml(r.postId)}" style="color:var(--error);" title="Delete from X (permanent, $0.01)">Delete</button>` : ""}
          ${refreshErr ? `<span style="font-size:0.75rem;color:var(--error);">couldn't refresh — ${escapeHtml(refreshErr)}</span>` : ""}
        </div>
        ${canComments ? `<div class="post-comments hidden" data-comments-for="${escapeHtml(r.postId)}" data-comments-platform="${escapeHtml(r.platform)}" style="border-left:2px solid var(--border);padding-left:10px;margin:2px 0 8px 0;"></div>` : ""}`;
    }).join("");
    const failedText = failed.length
      ? `<div style="font-size:0.75rem;color:var(--text-muted);margin-top:4px;">${failed.map((r) => `<span><strong style="color:var(--error);">${escapeHtml(r.platform)}:</strong> ${escapeHtml(humanError(r.error) || "failed")}</span>`).join(" · ")}</div>`
      : "";
    return `
      <div class="account-item" style="flex-direction:column;align-items:stretch;gap:4px;">
        <div class="sli-meta" style="font-size:0.72rem;color:var(--text-muted);display:flex;align-items:center;gap:8px;flex-wrap:wrap;">${when} ${itemBadge(p, p.text)}${p.metricsUpdatedAt ? ` · <span>metrics updated ${fmtDate(p.metricsUpdatedAt)}</span>` : ""}</div>
        <div class="account-item-name">${name || "<i>untitled</i>"}</div>
        ${p.mediaUrls?.length ? `<div class="recent-post-media" data-media-for="${p.id}" style="display:flex;gap:6px;flex-wrap:wrap;margin:2px 0;"></div>` : ""}
        ${platformChips}
        ${failedText}
      </div>`;
  }).join("");

  // Resolve + render media thumbnails for posts that carry uploads (best-effort,
  // async so a slow upload lookup never blocks the list).
  visible.forEach((p) => {
    if (!p.mediaUrls?.length) return;
    const slot = container.querySelector(`[data-media-for="${p.id}"]`);
    if (!slot) return;
    (async () => {
      try {
        const idsStr = p.mediaUrls.join(",");
        const items = await getUploads(idsStr);
        slot.innerHTML = items.slice(0, 3).map((u) => u.thumbnailUrl
          ? `<img src="${esc(u.thumbnailUrl)}" style="width:56px;height:56px;object-fit:cover;border-radius:8px;border:1px solid var(--border);" alt="media" loading="lazy" />`
          : "").join("");
      } catch {}
    })();
  });

  if (loadMore) {
    const remaining = Math.max(0, posts.length - recentPostsShown);
    loadMore.classList.toggle("hidden", remaining === 0);
    loadMore.textContent = `Load more (${remaining} left)`;
  }

  // A re-render (Refresh / Load more) replaces the list HTML, so re-open any
  // comment panels the user had expanded and repaint them from cache.
  commentOpen.forEach((key) => {
    const { platform, postId } = splitCommentKey(key);
    const panel = container.querySelector(`[data-comments-for="${selEscape(postId)}"]`);
    if (!panel) return;
    panel.classList.remove("hidden");
    renderCommentsPanel(panel, platform, postId);
    const btn = container.querySelector(`[data-show-comments="${selEscape(postId)}"]`);
    const chevron = btn?.querySelector(".comments-chevron");
    if (chevron) chevron.style.transform = "rotate(90deg)";
  });
}

$("#btn-load-more-posts")?.addEventListener("click", () => {
  recentPostsShown += 12;
  renderRecentPosts();
});

// Delete a post from the platform itself (currently X). The wording is deliberate —
// this removes it from the platform, not just from this analytics list.
$("#recent-posts-list")?.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-delete-post]");
  if (!btn || !session?.access_token) return;
  const postId = btn.dataset.deletePost;
  const ok = window.confirm(
    "Delete this post from X permanently?\n\nThis deletes the actual post from X — it is NOT just removing it from this list. There is no undo, and the delete is metered at $0.01 from your credit balance."
  );
  if (!ok) return;
  btn.disabled = true;
  const original = btn.textContent;
  btn.textContent = "Deleting…";
  try {
    const res = await apiFetch(`/api/posts/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify({ platform: "x", postId }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.message || data?.error || "Delete failed");
    fetchRecentPosts();
  } catch (err) {
    btn.textContent = original;
    btn.disabled = false;
    window.alert(`Delete failed: ${err.message}`);
  }
});

// ── Comments (view + reply, in the Analytics tab) ──
// Lists a post's replies via GET /api/comments, lazily loads them from the
// platform via POST /api/comments/import (Bundle, metered), and posts replies
// (to the post or to a specific comment) via POST /api/reply.

const commentCache = new Map();       // key -> { items, error }
const commentOpen = new Set();        // keys the user has expanded
const commentBusy = new Set();        // keys with a platform import in flight
const commentReplyTarget = new Map(); // key -> commentId being replied to ("" = post)

function commentKey(platform, postId) { return `${platform}::${postId}`; }
function splitCommentKey(key) {
  const idx = key.indexOf("::");
  return { platform: key.slice(0, idx), postId: key.slice(idx + 2) };
}
function selEscape(value) {
  const s = String(value ?? "");
  return typeof CSS !== "undefined" && CSS.escape ? CSS.escape(s) : s.replace(/["\\]/g, "\\$&");
}
function commentPlatformLabel(platform) {
  return platform === "x" ? "X" : platform === "bluesky" ? "Bluesky" : platform;
}

async function fetchComments(platform, postId) {
  const key = commentKey(platform, postId);
  const prev = commentCache.get(key) || { items: [], error: "" };
  try {
    const res = await apiFetch(`/api/comments?platform=${encodeURIComponent(platform)}&postId=${encodeURIComponent(postId)}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const error = data?.error || data?.message || `Couldn't load comments (${res.status}).`;
      commentCache.set(key, { items: prev.items, error, debug: data?.debug || "" });
    } else {
      const items = Array.isArray(data?.items) ? data.items
        : Array.isArray(data?.comments) ? data.comments
        : Array.isArray(data) ? data : [];
      commentCache.set(key, { items, error: "", debug: data?.debug || "" });
    }
  } catch (err) {
    commentCache.set(key, { items: prev.items, error: err?.message || "Network error loading comments.", debug: "" });
  }
  return commentCache.get(key);
}

function commentsHtml(platform, postId) {
  const key = commentKey(platform, postId);
  const state = commentCache.get(key) || { items: [], error: "" };
  const label = commentPlatformLabel(platform);
  const target = commentReplyTarget.get(key) || "";
  const loadBtn = `<button class="btn btn-xs btn-secondary" data-import-comments="1" data-comments-platform="${escapeHtml(platform)}" data-comments-post-id="${escapeHtml(postId)}">Reload from ${escapeHtml(label)}</button>`;
  const composer = `
    <div style="margin-top:10px;padding-top:8px;border-top:1px dashed var(--border-light);">
      ${target ? `<div style="font-size:0.72rem;color:var(--text-muted);margin-bottom:4px;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">Replying to a comment <button type="button" class="btn btn-xs btn-ghost" data-cancel-reply="${escapeHtml(key)}">Cancel</button></div>` : ""}
      <textarea class="form-input" data-reply-input="${escapeHtml(key)}" rows="2" placeholder="${target ? "Write a reply…" : `Reply to this ${escapeHtml(label)} post…`}" style="width:100%;resize:vertical;font-family:inherit;font-size:0.85rem;"></textarea>
      <div style="display:flex;justify-content:flex-start;margin-top:6px;">
        <button class="btn btn-xs btn-primary" data-submit-reply="1" data-reply-platform="${escapeHtml(platform)}" data-reply-post-id="${escapeHtml(postId)}" data-reply-key="${escapeHtml(key)}">${target ? "Post reply" : "Reply to post"}</button>
      </div>
    </div>`;

  if (commentBusy.has(key)) {
    return `<div style="padding:8px 0;font-size:0.8rem;color:var(--text-muted);"><span class="spinner spinner-surface" style="width:14px;height:14px;"></span> Loading comments from ${escapeHtml(label)}…</div>`;
  }

  if (!state.items.length) {
    const msg = state.error
      ? `<span style="color:var(--error);">${escapeHtml(state.error)}</span>`
      : "No comments found yet.";
    const debug = state.debug
      ? `<div style="margin-top:4px;font-size:0.7rem;color:var(--text-muted);word-break:break-word;opacity:0.8;">provider: ${escapeHtml(state.debug)}</div>`
      : "";
    const sent = state.sent
      ? `<div style="margin-top:4px;font-size:0.7rem;color:var(--text-muted);word-break:break-word;opacity:0.8;">sent: ${escapeHtml(state.sent)}</div>`
      : "";
    return `<div style="padding:8px 0;font-size:0.8rem;color:var(--text-muted);display:flex;align-items:center;gap:8px;flex-wrap:wrap;">${msg} ${loadBtn}</div>${debug}${sent}${composer}`;
  }

  const rows = state.items.map((c) => {
    const when = c.publishedAt ? new Date(c.publishedAt).toLocaleString() : "";
    const author = escapeHtml(c.authorName || "unknown");
    const handle = c.authorProfileUrl ? "@" + escapeHtml(String(c.authorProfileUrl).split("/").pop() || "") : "";
    const avatar = c.authorAvatarUrl
      ? `<img src="${escapeHtml(c.authorAvatarUrl)}" alt="" style="width:24px;height:24px;border-radius:50%;object-fit:cover;flex-shrink:0;">`
      : "";
    const replyLink = c.id
      ? `<button class="btn btn-xs btn-ghost" data-reply-comment="1" data-reply-key="${escapeHtml(key)}" data-reply-comment-id="${escapeHtml(c.id)}">Reply to comment</button>`
      : "";
    return `
      <div style="display:flex;gap:8px;padding:8px 0;border-bottom:1px dashed var(--border-light);">
        ${avatar}
        <div style="min-width:0;flex:1;">
          <div style="font-size:0.78rem;color:var(--text-muted);display:flex;gap:8px;flex-wrap:wrap;align-items:baseline;">
            <span style="display:flex;gap:8px;flex-wrap:wrap;align-items:baseline;">
              ${c.authorProfileUrl
                ? `<a href="${escapeHtml(c.authorProfileUrl)}" target="_blank" rel="noopener" style="font-weight:700;color:var(--text);">${author}</a>`
                : `<span style="font-weight:700;color:var(--text);">${author}</span>`}
              ${handle ? `<span>${handle}</span>` : ""}
              ${when ? `<span>${escapeHtml(when)}</span>` : ""}
            </span>
          </div>
          <div style="font-size:0.85rem;white-space:pre-wrap;margin-top:2px;">${escapeHtml(c.text || "")}</div>
          ${replyLink ? `<div style="margin-top:4px;">${replyLink}</div>` : ""}
        </div>
      </div>`;
  }).join("");

  return `
    <div style="padding:4px 0 0;">
      ${rows}
      <div style="padding:8px 0;display:flex;align-items:center;gap:8px;flex-wrap:wrap;">${loadBtn} <span style="font-size:0.72rem;color:var(--text-muted);">checks for new replies${platform === "x" ? " (~$0.005 each)" : ""}</span></div>
      ${composer}
    </div>`;
}

function renderCommentsPanel(panel, platform, postId) {
  if (panel) panel.innerHTML = commentsHtml(platform, postId);
}

async function importComments(panel, platform, postId) {
  const key = commentKey(platform, postId);
  commentBusy.add(key);
  renderCommentsPanel(panel, platform, postId);
  let error = "";
  try {
    const res = await apiFetch(`/api/comments/import`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ platform, postId }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      error = data?.error || data?.detail || data?.message || `Import failed (${res.status}).`;
    } else if (data?.error) {
      // The import started but the job failed upstream (e.g. TikTok).
      error = data.error;
    }
    if (data?.debug) {
      const prev = commentCache.get(key) || { items: [], error: "" };
      commentCache.set(key, { items: prev.items, error, debug: data.debug });
    }
    if (data?.sent) {
      const prev = commentCache.get(key) || { items: [], error: "" };
      commentCache.set(key, { items: prev.items, error: prev.error, debug: prev.debug || "", sent: JSON.stringify(data.sent) });
    }
  } catch (err) {
    error = err?.message || "Import request failed.";
  }
  if (error) {
    commentBusy.delete(key);
    const prev = commentCache.get(key) || { items: [], error: "" };
    commentCache.set(key, { items: prev.items, error, debug: prev.debug || "", sent: prev.sent || "" });
    renderCommentsPanel(panel, platform, postId);
    return;
  }
  // The import is async — poll until comments appear (or give up).
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 4000));
    const state = await fetchComments(platform, postId);
    if (state.items.length) break;
  }
  commentBusy.delete(key);
  renderCommentsPanel(panel, platform, postId);
}

async function submitReply(panel, key, platform, postId, commentId) {
  if (!panel) return;
  const input = panel.querySelector(`[data-reply-input="${selEscape(key)}"]`);
  const text = (input?.value || "").trim();
  const btn = panel.querySelector("[data-submit-reply]");
  if (!text) { showFeedback("Write something before replying.", "warning"); return; }
  const original = btn?.textContent || "Reply";
  if (btn) { btn.disabled = true; btn.textContent = "Sending…"; }
  try {
    const res = await apiFetch(`/api/reply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ platform, postId, commentId: commentId || undefined, text }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.message || data?.error || `Reply failed (${res.status})`);
    const state = commentCache.get(key) || { items: [], error: "" };
    state.items = [{ id: data?.id || "", text, authorName: "You", publishedAt: new Date().toISOString() }, ...state.items];
    state.error = "";
    commentCache.set(key, state);
    commentReplyTarget.delete(key);
    renderCommentsPanel(panel, platform, postId);
    showFeedback("Reply posted.", "success");
  } catch (err) {
    if (btn) { btn.disabled = false; btn.textContent = original; }
    showFeedback(`Reply failed — ${err.message}`, "error");
  }
}

$("#recent-posts-list")?.addEventListener("click", async (e) => {
  const showBtn = e.target.closest("[data-show-comments]");
  if (showBtn) {
    const postId = showBtn.dataset.showComments;
    const platform = showBtn.dataset.commentsPlatform;
    const key = commentKey(platform, postId);
    const panel = document.querySelector(`[data-comments-for="${selEscape(postId)}"]`);
    if (!panel) return;
    if (commentOpen.has(key)) {
      commentOpen.delete(key);
      panel.classList.add("hidden");
    } else {
      commentOpen.add(key);
      panel.classList.remove("hidden");
      if (!commentCache.has(key)) {
        // Auto-pull from the platform on first open, so the chevron alone is enough.
        await importComments(panel, platform, postId);
      } else {
        renderCommentsPanel(panel, platform, postId);
      }
    }
    const chevron = showBtn.querySelector(".comments-chevron");
    if (chevron) chevron.style.transform = commentOpen.has(key) ? "rotate(90deg)" : "";
    return;
  }

  const importBtn = e.target.closest("[data-import-comments]");
  if (importBtn) {
    const panel = importBtn.closest(".post-comments");
    if (panel) await importComments(panel, importBtn.dataset.commentsPlatform, importBtn.dataset.commentsPostId);
    return;
  }

  const replyCommentBtn = e.target.closest("[data-reply-comment]");
  if (replyCommentBtn) {
    const key = replyCommentBtn.dataset.replyKey;
    const { platform, postId } = splitCommentKey(key);
    commentReplyTarget.set(key, replyCommentBtn.dataset.replyCommentId || "");
    const panel = replyCommentBtn.closest(".post-comments");
    if (panel) {
      renderCommentsPanel(panel, platform, postId);
      panel.querySelector(`[data-reply-input="${selEscape(key)}"]`)?.focus();
    }
    return;
  }

  const cancelReplyBtn = e.target.closest("[data-cancel-reply]");
  if (cancelReplyBtn) {
    const key = cancelReplyBtn.dataset.cancelReply;
    const { platform, postId } = splitCommentKey(key);
    commentReplyTarget.delete(key);
    const panel = cancelReplyBtn.closest(".post-comments");
    if (panel) renderCommentsPanel(panel, platform, postId);
    return;
  }

  const submitBtn = e.target.closest("[data-submit-reply]");
  if (submitBtn) {
    const key = submitBtn.dataset.replyKey;
    const { platform, postId } = splitCommentKey(key);
    await submitReply(submitBtn.closest(".post-comments"), key, platform, postId, commentReplyTarget.get(key) || "");
    return;
  }
});

// Per-post metrics refresh — pulls just one post (bounded X spend) instead of
// the whole list. Persists via /api/analytics/force (postRowId), then re-renders.
$("#recent-posts-list")?.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-force-post]");
  if (!btn || !session?.access_token) return;
  const original = btn.textContent;
  btn.disabled = true;
  btn.textContent = "…";
  try {
    const res = await apiFetch(`/api/analytics/force`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        platform: btn.dataset.forcePlatform,
        postId: btn.dataset.forcePost,
        postRowId: btn.dataset.forceRow,
        via: btn.dataset.forceVia || undefined,
      }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data?.message || data?.error || "Refresh failed");
    }
    await fetchRecentPosts();
  } catch (err) {
    btn.disabled = false;
    btn.textContent = original;
    window.alert(`Refresh failed: ${err.message}`);
  }
});

// ── Helper Functions ──

function escapeHtml(text) {
  const div = document.createElement("div");
  div.textContent = text;
  return div.innerHTML;
}

// ── Init ──

async function init() {
  const initialHash = location.hash.replace("#", "");
  renderAccounts();
  renderPlatformChips();
  await refreshAuth();
  await fetchScheduled();

  // Re-render accounts now that profiles are loaded (connection state + handles)
  renderAccounts();
  renderPlatformChips();
  fetchTeams();

  // Handle Bundle OAuth connect callback (Bundle sends ?success=<platform>-callback or ?success=true)
  const params = new URLSearchParams(location.search);
  if (params.get("tab") === "fees") {
    // Returned from a Stripe checkout (success or cancelled) → show the X fees tab.
    history.replaceState(null, "", location.pathname);
    if (session) {
      showView("fees");
      fetchCredits();
      // The Stripe webhook lands a few seconds after the redirect; poll every ~1.5s
      // for the first ~10s so the credit balance appears as soon as it's written.
      let n = 0;
      const poll = setInterval(() => {
        n++;
        fetchCredits();
        if (n >= 6) clearInterval(poll);
      }, 1500);
    }
  } else if (params.get("success")) {
    history.replaceState(null, "", location.pathname);
    // Only show the accounts view if there's an active session; a signed-out
    // visitor returning from OAuth should land on the home page instead.
    if (session) {
      await fetchTeams();
      await fetchProfiles();
      renderAccounts();
      renderPlatformChips();
      showView("accounts");
    } else {
      showView("welcome");
    }
  } else if (params.get("error")) {
    console.error("Connect callback error:", params.get("error"));
    history.replaceState(null, "", location.pathname);
    alert(`Account connection failed: ${params.get("error")}`);
  }

  // Deep-link routing via URL hash (e.g. #accounts)
  if (initialHash === "auth") {
    showAuth();
  } else if (initialHash && $(`#view-${initialHash}`)) {
    if (!session && PROTECTED_VIEWS.has(initialHash)) showView("welcome");
    else showView(initialHash);
  }
  
  // Initialize new feature views
  if ($("#view-drafts")) { fetchDrafts(); fetchSavedReplies(); }
  if ($("#view-queue")) fetchQueue();
  if ($("#view-analytics")) loadAnalyticsView();
}

// Open the auth view when the URL hash becomes #auth (shared nav "Sign in" link).
window.addEventListener("hashchange", () => {
  if (location.hash === "#auth") showAuth();
});

// ── Navigation ──

$$(".sidebar-nav-item").forEach((btn) => {
  btn.addEventListener("click", () => {
    const view = btn.dataset.view;
    if (!view) return; // external links (e.g. Google Play) handle their own navigation
    switchView(view);
  });
});

function switchView(viewName) {
  // Never open a protected view (compose/accounts) without a session.
  if (!session && PROTECTED_VIEWS.has(viewName)) { showView("welcome"); return; }
  currentView = viewName;
  
  $$(".view").forEach((v) => v.classList.add("hidden"));
  $(`#view-${viewName}`)?.classList.remove("hidden");
  
  $$(".sidebar-nav-item").forEach((i) => i.classList.remove("sidebar-nav-item-active"));
  $(`.sidebar-nav-item[data-view="${viewName}"]`)?.classList.add("sidebar-nav-item-active");
  
  // Close sidebar on mobile
  $(".sidebar")?.classList.remove("sidebar-open");
  $(".sidebar-overlay")?.classList.remove("active");
  
  // Refresh data for the view
  if (viewName === "compose") fetchTeams();
  if (viewName === "accounts") { fetchTeams(); fetchProfiles().then(renderAccounts); }
  if (viewName === "docs") fetchKeys();
  if (viewName === "drafts") { fetchDrafts(); fetchSavedReplies(); }
  if (viewName === "queue") fetchQueue();
  if (viewName === "analytics") loadAnalyticsView();
  if (viewName === "fees") fetchCredits();
  if (viewName === "schedule") fetchScheduled();
}

// ── Event Listeners ──

$("#btn-create-hashtag-group")?.addEventListener("click", showCreateHashtagGroupModal);
$("#btn-create-reply")?.addEventListener("click", showCreateReplyModal);
$("#btn-refill-queue")?.addEventListener("click", refillQueue);
$("#btn-topup")?.addEventListener("click", topUp);

// Expose functions referenced by inline onclick handlers (dashboard.js is an ES
// module, so these must be attached to the global scope for inline handlers).
Object.assign(window, {
  loadDraftIntoCompose,
  editDraft,
  cancelDraftEdit,
  saveDraftEdit,
  deleteDraft,
  addHashtagsToCompose,
  deleteHashtagGroup,
  copyReply,
  editSavedReply,
  deleteSavedReply,
  removeFromQueue,
});

init();

// ── YouTube comments (direct-connection test, test account only) ──
async function youtubeComments(options = {}) {
  const res = await apiFetch(`/api/direct/youtube/comments`, {
    ...options,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${session?.access_token}` },
  });
  const data = await readJson(res);
  if (!res.ok) throw new Error(data?.error || `YouTube comments failed (HTTP ${res.status}).`);
  return data;
}

function youtubeCommentRow(comment, isReply) {
  const row = document.createElement("div");
  row.style.cssText = `padding:12px 0;border-top:1px solid var(--border);${isReply ? "margin-left:24px;" : ""}`;
  const who = document.createElement("strong");
  who.textContent = comment.author;
  const when = document.createElement("span");
  when.style.cssText = "font-size:0.75rem;color:var(--text-muted);margin-left:8px;";
  when.textContent = comment.publishedAt ? new Date(comment.publishedAt).toLocaleString() : "";
  const text = document.createElement("div");
  text.style.cssText = "white-space:pre-wrap;overflow-wrap:anywhere;margin-top:4px;";
  text.textContent = comment.text;
  row.append(who, when, text);
  return row;
}

function youtubeReplyForm(comment, row) {
  const form = document.createElement("form");
  form.style.cssText = "display:flex;gap:8px;margin-top:8px;";
  const input = document.createElement("input");
  input.className = "form-input";
  input.placeholder = "Write a reply";
  input.setAttribute("aria-label", `Reply to ${comment.author}`);
  const send = document.createElement("button");
  send.className = "btn btn-primary btn-sm";
  send.textContent = "Reply";
  form.append(input, send);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text || send.disabled) return;
    send.disabled = true;
    try {
      await youtubeComments({ method: "POST", body: JSON.stringify({ commentId: comment.id, text }) });
      input.value = "";
      row.append(youtubeCommentRow({ author: "You", text, publishedAt: new Date().toISOString() }, true));
      $("#youtube-comments-note").textContent = "Reply sent.";
    } catch (err) {
      $("#youtube-comments-note").textContent = err.message;
    } finally {
      send.disabled = false;
    }
  });
  return form;
}

$("#youtube-comments-load")?.addEventListener("click", async (e) => {
  const note = $("#youtube-comments-note");
  const list = $("#youtube-comments");
  e.target.disabled = true;
  note.textContent = "Loading…";
  list.replaceChildren();
  try {
    const { items } = await youtubeComments();
    note.textContent = items.length ? "" : "No comments yet.";
    for (const comment of items) {
      const row = youtubeCommentRow(comment);
      if (comment.canReply) row.append(youtubeReplyForm(comment, row));
      for (const reply of comment.replies) row.append(youtubeCommentRow(reply, true));
      list.append(row);
    }
  } catch (err) {
    note.textContent = err.message;
  } finally {
    e.target.disabled = false;
  }
});

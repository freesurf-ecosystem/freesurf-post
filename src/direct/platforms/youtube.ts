import type { PlatformPostResult } from "../../types";
import { decryptAccountRow } from "../../crypto";

/** The choices YouTube requires us to let people make. Names match `platformOptions.youtube`. */
export interface YouTubeOptions {
  title?: string;
  privacy?: unknown;
  madeForKids?: unknown;
  containsSyntheticMedia?: unknown;
  /** ISO time. YouTube keeps the video private and makes it public then. */
  publishAt?: string;
}

const fail = (error: string): PlatformPostResult => ({ platform: "youtube", success: false, error });

/** Google access tokens last about an hour, so get a fresh one before each upload. Null means our access was removed. */
export async function refreshYouTubeToken(
  refreshToken: string,
  clientId: string,
  clientSecret: string
): Promise<string | null> {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }).toString(),
  });
  const data = (await res.json().catch(() => ({}))) as { access_token?: string; error?: string };
  if (data.access_token) return data.access_token;
  if (data.error === "invalid_grant") return null;
  throw new Error(`Google sign-in is not responding (${res.status}). Try again in a few minutes.`);
}

/**
 * Once a day: delete connections whose access was removed at Google (YouTube's
 * policies allow 7 days) and refresh the stored channel name (they allow 30).
 */
export async function checkYouTubeConnections(env: {
  SUPABASE_SECRET_KEY?: string;
  TOKEN_ENCRYPTION_KEY?: string;
  YOUTUBE_CLIENT_ID?: string;
  YOUTUBE_CLIENT_SECRET?: string;
}, supabaseUrl: string): Promise<void> {
  const { SUPABASE_SECRET_KEY: key, YOUTUBE_CLIENT_ID: id, YOUTUBE_CLIENT_SECRET: secret } = env;
  if (!key || !id || !secret) return;
  const headers = { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  const res = await fetch(`${supabaseUrl}/rest/v1/post_accounts?platform=eq.youtube&metadata->>connection=eq.direct&select=*`, { headers });
  if (!res.ok) return console.error("[youtube] daily check could not read connections", res.status);
  for (const stored of (await res.json()) as Array<Record<string, any>>) {
    const url = `${supabaseUrl}/rest/v1/post_accounts?id=eq.${stored.id}`;
    try {
      const row = await decryptAccountRow(stored, env.TOKEN_ENCRYPTION_KEY);
      const token = row.refresh_token ? await refreshYouTubeToken(row.refresh_token, id, secret) : null;
      if (!token) {
        await fetch(url, { method: "DELETE", headers });
        continue;
      }
      const channels = await fetch("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", {
        headers: { Authorization: `Bearer ${token}` },
      });
      const name = channels.ok && ((await channels.json()) as any).items?.[0]?.snippet?.title;
      if (name) {
        await fetch(url, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ platform_handle: name, metadata: { ...stored.metadata, channel_title: name } }),
        });
      }
    } catch (e) {
      console.error("[youtube] daily check failed for one connection", e instanceof Error ? e.message : String(e));
    }
  }
}

/** Tell Google to cancel our access when someone disconnects. */
export async function revokeYouTubeToken(token: string): Promise<boolean> {
  const res = await fetch("https://oauth2.googleapis.com/revoke", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token }).toString(),
  });
  return res.ok;
}

/**
 * Upload a video to YouTube from a public media URL using the resumable upload
 * endpoint. Requires `youtube.upload`. YouTube's policies don't let us shorten
 * or change what the person wrote, so text that doesn't fit is an error.
 */
export async function postToYouTube(
  text: string,
  accessToken: string,
  mediaUrl?: string,
  options: YouTubeOptions = {}
): Promise<PlatformPostResult> {
  if (!mediaUrl) return fail("YouTube requires a video URL.");

  const title = (options.title || text).trim();
  if (!title) return fail("Add a YouTube title.");
  if ([...title].length > 100) return fail("YouTube titles can be up to 100 characters. Add a shorter YouTube title.");
  if (new TextEncoder().encode(text).length > 5000) return fail("YouTube descriptions can be up to 5,000 bytes. Shorten your caption.");
  if (/[<>]/.test(title + text)) return fail("YouTube doesn't allow < or > in titles or descriptions.");

  const privacyStatus = String(options.privacy ?? "PUBLIC").toLowerCase();
  if (!["public", "unlisted", "private"].includes(privacyStatus)) {
    return fail("YouTube visibility must be PUBLIC, UNLISTED, or PRIVATE.");
  }

  if (options.publishAt && privacyStatus !== "public") {
    return fail("YouTube makes scheduled videos public. Choose Public, or upload now without a schedule.");
  }

  try {
    const mediaRes = await fetch(mediaUrl);
    if (!mediaRes.ok || !mediaRes.body) return fail(`Could not fetch video (${mediaRes.status}).`);
    const contentType = mediaRes.headers.get("content-type") || "video/mp4";
    const size = Number(mediaRes.headers.get("content-length"));
    if (!size) return fail("Could not read the video's size.");

    const initRes = await fetch(
      "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          "X-Upload-Content-Type": contentType,
          "X-Upload-Content-Length": String(size),
        },
        body: JSON.stringify({
          snippet: { title, description: text },
          status: {
            privacyStatus: options.publishAt ? "private" : privacyStatus,
            ...(options.publishAt ? { publishAt: options.publishAt } : {}),
            ...(typeof options.madeForKids === "boolean" ? { selfDeclaredMadeForKids: options.madeForKids } : {}),
            ...(typeof options.containsSyntheticMedia === "boolean"
              ? { containsSyntheticMedia: options.containsSyntheticMedia }
              : {}),
          },
        }),
      }
    );
    const uploadUrl = initRes.headers.get("location");
    if (!initRes.ok || !uploadUrl) {
      return fail(`YouTube upload init failed (${initRes.status}): ${await initRes.text()}`);
    }

    // Pass the video straight through: a Worker can't hold a large file in memory.
    const { readable, writable } = new FixedLengthStream(size);
    const copying = mediaRes.body.pipeTo(writable);
    copying.catch(() => {}); // a broken download also fails the upload below
    const putRes = await fetch(uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": contentType },
      body: readable,
    });
    const data = (await putRes.json()) as { id?: string; error?: { message?: string } };
    if (!putRes.ok || !data.id) {
      return fail(`YouTube upload failed (${putRes.status}): ${data.error?.message ?? JSON.stringify(data)}`);
    }
    return { platform: "youtube", success: true, postId: data.id, postUrl: `https://youtu.be/${data.id}` };
  } catch (e) {
    return fail(e instanceof Error ? e.message : "Unknown YouTube error");
  }
}

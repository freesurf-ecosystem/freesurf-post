import { fetchUserTokens, findToken } from "../tokens";
import { canPostDirect, type DirectEnv } from "./gate";
import { refreshYouTubeToken } from "./platforms/youtube";

interface Env extends DirectEnv {
  SUPABASE_SECRET_KEY?: string;
  TOKEN_ENCRYPTION_KEY?: string;
  YOUTUBE_CLIENT_ID?: string;
  YOUTUBE_CLIENT_SECRET?: string;
}
interface Result {
  status: number;
  body: Record<string, unknown>;
}

const API = "https://www.googleapis.com/youtube/v3";
const no = (status: number, error: string): Result => ({ status, body: { error } });

/**
 * GET lists the newest comments on the connected channel's videos. POST { commentId, text }
 * sends one reply the person wrote. Nothing is stored, and nothing replies automatically.
 */
export async function handleYouTubeComments(
  request: Request,
  user: { sub: string; email?: string },
  env: Env
): Promise<Result> {
  if (request.method !== "GET" && request.method !== "POST") return no(405, "Method not allowed");
  if (!env.SUPABASE_SECRET_KEY) return no(501, "Not configured");
  const tokens = await fetchUserTokens(user.sub, env.SUPABASE_SECRET_KEY, env.TOKEN_ENCRYPTION_KEY);
  if (!canPostDirect("youtube", user, env, tokens)) return no(403, "YouTube isn't connected directly for this account.");
  const account = findToken(tokens, "youtube");
  if (!account?.refresh_token || !env.YOUTUBE_CLIENT_ID || !env.YOUTUBE_CLIENT_SECRET) return no(403, "Reconnect YouTube in Accounts.");

  try {
    const token = await refreshYouTubeToken(account.refresh_token, env.YOUTUBE_CLIENT_ID, env.YOUTUBE_CLIENT_SECRET);
    if (!token) return no(403, "YouTube access has ended. Reconnect YouTube in Accounts.");
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

    if (request.method === "POST") {
      const sent = (await request.json().catch(() => null)) as { commentId?: unknown; text?: unknown } | null;
      const text = typeof sent?.text === "string" ? sent.text.trim() : "";
      if (typeof sent?.commentId !== "string" || !sent.commentId || !text) return no(400, "commentId and text are required");
      const res = await fetch(`${API}/comments?part=snippet`, {
        method: "POST",
        headers,
        body: JSON.stringify({ snippet: { parentId: sent.commentId, textOriginal: text } }),
      });
      const data = (await res.json()) as any;
      return res.ok && data.id ? { status: 201, body: { id: data.id } } : no(502, problem(data));
    }

    const query = new URLSearchParams({
      part: "snippet,replies",
      allThreadsRelatedToChannelId: account.platform_user_id || "",
      order: "time",
      maxResults: "50",
      textFormat: "plainText",
    });
    const res = await fetch(`${API}/commentThreads?${query}`, { headers });
    const data = (await res.json()) as any;
    if (!res.ok) return no(502, problem(data));
    const item = (c: any) => ({
      id: c.id,
      author: c.snippet?.authorDisplayName || "",
      text: c.snippet?.textDisplay || "",
      publishedAt: c.snippet?.publishedAt || "",
    });
    return {
      status: 200,
      body: {
        items: (data.items || []).map((t: any) => ({
          ...item(t.snippet.topLevelComment),
          videoId: t.snippet.videoId,
          canReply: t.snippet.canReply !== false,
          replies: (t.replies?.comments || []).map(item),
        })),
      },
    };
  } catch (e) {
    return no(502, e instanceof Error ? e.message : "YouTube is not responding");
  }
}

function problem(data: any): string {
  const reason = data?.error?.errors?.[0]?.reason || data?.error?.status || "";
  if (/insufficientPermissions|insufficient_scope|PERMISSION_DENIED/i.test(reason)) {
    return "YouTube didn't allow this. Reconnect YouTube in Accounts and leave every permission ticked.";
  }
  return `YouTube: ${data?.error?.message || "something went wrong"}`;
}

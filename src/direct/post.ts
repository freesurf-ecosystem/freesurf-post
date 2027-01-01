import type { Platform, PlatformPostResult } from "../types";
import { findToken, type PlatformToken } from "../tokens";
import { postToBluesky } from "./platforms/bluesky";
import { postToFacebook } from "./platforms/facebook";
import { postToInstagram } from "./platforms/instagram";
import { postToLinkedIn } from "./platforms/linkedin";
import { postToPinterest } from "./platforms/pinterest";
import { postToThreads } from "./platforms/threads";
import { postToTikTok } from "./platforms/tiktok";
import { postToYouTube, refreshYouTubeToken } from "./platforms/youtube";

/**
 * Route a post to the correct platform handler.
 */
export async function postToPlatform(
  platform: Platform,
  text: string,
  env: { YOUTUBE_CLIENT_ID?: string; YOUTUBE_CLIENT_SECRET?: string },
  mediaUrls?: string[],
  replyTo?: string,
  userTokens?: PlatformToken[],
  titles?: Record<string, string>,
  platformOptions?: Record<string, Record<string, unknown>>,
  publishAt?: string
): Promise<PlatformPostResult> {
  // Only the caller's own stored login. No env fallback: see canPostDirect.
  const token = userTokens ? findToken(userTokens, platform) : null;

  switch (platform) {
    case "bluesky": {
      const handle = token?.platform_handle;
      const password = token?.access_token;
      if (!handle || !password) return { platform, success: false, error: "Bluesky not connected" };
      return postToBluesky(text, handle, password, mediaUrls);
    }
    case "linkedin": {
      const accessToken = token?.access_token;
      const author = token?.platform_user_id;
      if (!accessToken || !author) return { platform, success: false, error: "LinkedIn not connected" };
      return postToLinkedIn(text, accessToken, author, mediaUrls?.[0]);
    }
    case "facebook": {
      const accessToken = token?.access_token;
      const pageId = (token?.metadata as any)?.page_id;
      if (!accessToken || !pageId) return { platform, success: false, error: "Facebook not connected" };
      return postToFacebook(text, accessToken, pageId, mediaUrls?.[0]);
    }
    case "instagram": {
      const accessToken = token?.access_token;
      const igUserId = (token?.metadata as any)?.ig_user_id;
      if (!accessToken || !igUserId) return { platform, success: false, error: "Instagram not connected" };
      return postToInstagram(text, accessToken, igUserId, mediaUrls);
    }
    case "tiktok": {
      const accessToken = token?.access_token;
      const openId = token?.platform_user_id;
      if (!accessToken || !openId) return { platform, success: false, error: "TikTok not connected" };
      return postToTikTok(text, accessToken, openId, mediaUrls);
    }
    case "threads": {
      const accessToken = token?.access_token;
      const userId = (token?.metadata as any)?.threads_user_id;
      if (!accessToken || !userId) return { platform, success: false, error: "Threads not connected" };
      return postToThreads(text, accessToken, userId, mediaUrls);
    }
    case "pinterest": {
      const accessToken = token?.access_token;
      const boardId = (token?.metadata as any)?.board_id;
      if (!accessToken || !boardId) {
        return {
          platform,
          success: false,
          error: "Pinterest not connected or no board selected",
        };
      }
      return postToPinterest(text, accessToken, boardId, mediaUrls?.[0]);
    }
    case "youtube": {
      if (!token?.refresh_token || !env.YOUTUBE_CLIENT_ID || !env.YOUTUBE_CLIENT_SECRET) {
        return { platform, success: false, error: "YouTube not connected" };
      }
      const accessToken = await refreshYouTubeToken(token.refresh_token, env.YOUTUBE_CLIENT_ID, env.YOUTUBE_CLIENT_SECRET);
      if (!accessToken) {
        return { platform, success: false, error: "YouTube access has ended. Reconnect YouTube in Accounts and try again." };
      }
      return postToYouTube(text, accessToken, mediaUrls?.[0], { ...platformOptions?.youtube, title: titles?.youtube, publishAt });
    }
    case "x":
      return { platform, success: false, error: "X posts go through your connected account. Reconnect X in Accounts and try again." };

    default:
      return { platform, success: false, error: `Unknown platform: ${platform}` };
  }
}

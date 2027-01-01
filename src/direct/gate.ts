import type { Platform } from "../types";
import { findToken, type PlatformToken } from "../tokens";

/** Who may use direct connections, and which platforms are switched on. See README.md. */
export interface DirectEnv {
  REVIEWER_USER_IDS?: string;
  REVIEWER_EMAILS?: string;
  /** Comma-separated platforms. Empty turns every direct connection off. */
  DIRECT_CONNECT_PLATFORMS?: string;
}

/**
 * Reviewer/demo allowlist. Kept server-side so demo-only routes can require a
 * real signed-in reviewer account rather than trusting a client flag.
 *
 * Prefer REVIEWER_USER_IDS (Supabase user IDs) in production: they are
 * unguessable and do not depend on email confirmation being enabled.
 */
export function isReviewerUser(user: { sub: string; email?: string }, env: DirectEnv): boolean {
  const ids = commaSeparated(env.REVIEWER_USER_IDS);
  if (user.sub && ids.includes(user.sub.toLowerCase())) return true;
  const emails = commaSeparated(env.REVIEWER_EMAILS || "reviewer@freesurf.tools");
  return Boolean(user.email && emails.includes(user.email.trim().toLowerCase()));
}

export function commaSeparated(value: string | undefined): string[] {
  return (value || "")
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
}

export function directConnectEnabled(platform: string, env: DirectEnv): boolean {
  return commaSeparated(env.DIRECT_CONNECT_PLATFORMS).includes(platform.toLowerCase());
}

/**
 * QUARANTINE: the only gate to posting straight to a platform instead of through
 * Bundle. Bundle keeps users apart by team; our own adapters have no such wall,
 * so a direct post needs BOTH the app-review account AND that user's own stored
 * login. Never let a server-wide credential (an env secret) satisfy this: it
 * would publish one user's post on someone else's account.
 * X has no direct posting at all: every X post goes through the user's Bundle team.
 * Check with: node checks/no-shared-logins.mjs
 */
export function canPostDirect(
  platform: Platform,
  user: { sub: string; email?: string },
  env: DirectEnv,
  userTokens: PlatformToken[]
): boolean {
  if (!isReviewerUser(user, env) || !directConnectEnabled(platform, env)) return false;
  const token = findToken(userTokens, platform);
  if (!token?.access_token) return false;
  const meta = (token.metadata || {}) as any;
  switch (platform) {
    case "bluesky":
      return Boolean(token.platform_handle);
    case "linkedin":
    case "tiktok":
    case "threads":
    case "youtube":
      return Boolean(token.platform_user_id);
    case "facebook":
      return Boolean(meta.page_id);
    case "instagram":
      return Boolean(meta.ig_user_id);
    case "pinterest":
      return Boolean(meta.board_id);
    default:
      return false;
  }
}

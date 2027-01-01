# Direct connections (sandbox)

Our own connections to each platform, used instead of Bundle. **Only the test account can use them.** Everyone else posts through Bundle.

- `gate.ts`: the only way in. It needs the test account (`REVIEWER_EMAILS` or `REVIEWER_USER_IDS`), the platform listed in `DIRECT_CONNECT_PLATFORMS`, and that person's own saved login.
- `post.ts`: sends a post to the right platform.
- `platforms/`, `oauth/`, `media/`: posting, sign-in and file storage.
- **Turn it all off:** set `DIRECT_CONNECT_PLATFORMS = ""` in `wrangler.toml` and deploy.
- Scheduled posts never go direct.

## Before opening a platform to everyone
1. The platform has approved our app.
2. Real posts, disconnects and expired logins tested with the test account.
3. Scheduled posts work directly.
4. Move one platform at a time. People must reconnect it, so keep Bundle working for anyone who hasn't yet.

Checks: `node checks/youtube-direct.mjs`, `node checks/no-shared-logins.mjs`, `node checks/tiktok-drafts.mjs`

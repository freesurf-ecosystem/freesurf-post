const NOINDEX = { "X-Robots-Tag": "noindex, nofollow" };

export default {
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/")) {
      return Response.redirect(`https://post.freesurf.tools${url.pathname}${url.search}`, 308);
    }
    if (url.pathname === "/robots.txt") {
      // Allow crawling so search engines can see the 410s.
      return new Response("User-agent: *\nAllow: /\n", { headers: { "Content-Type": "text/plain", ...NOINDEX } });
    }
    const body = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex, nofollow"><title>Gone</title></head>
<body style="font-family:system-ui,sans-serif;max-width:560px;margin:15vh auto;padding:0 24px;line-height:1.6">
<h1>This site has closed</h1><p>catvideo.app is no longer in use. FreeSurf Post is at <a href="https://free.surf/post">free.surf/post</a>.</p></body></html>`;
    return new Response(req.method === "HEAD" ? null : body, {
      status: 410,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=86400", ...NOINDEX },
    });
  },
};

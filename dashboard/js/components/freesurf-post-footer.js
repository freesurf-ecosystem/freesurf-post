const FOOTER_TEMPLATE = `
  <footer class="freesurf-footer">
    <div class="freesurf-footer-inner">
      <div class="freesurf-footer-brand">
        <a href="https://free.surf/post" class="freesurf-footer-logo"><svg class="logo-mark" viewBox="0 0 100 100" aria-hidden="true"><defs><mask id="card-mask-footer" maskUnits="userSpaceOnUse" x="0" y="0" width="100" height="100"><rect x="0" y="0" width="100" height="100" fill="#ffffff"/><rect x="44" y="24" width="34" height="60" rx="7" transform="rotate(8 61 54)" fill="#000000" stroke="#000000" stroke-width="6"/></mask></defs><g fill="none" stroke="currentColor" stroke-width="5" stroke-linejoin="round"><rect x="18" y="12" width="34" height="68" rx="7" transform="rotate(-12 35 46)" mask="url(#card-mask-footer)"/><rect x="44" y="24" width="34" height="60" rx="7" transform="rotate(8 61 54)"/></g></svg>FreeSurf Post</a>
        <p class="freesurf-footer-tagline">FreeSurf Post is a free social media scheduler. FreeSurf is an ecosystem of tools supporting a free, open-source contractor network connecting clients and contractors directly. No middleman fees, no subscriptions necessary.</p>
      </div>
      <div class="freesurf-footer-links">
        <div class="freesurf-footer-col">
          <span class="freesurf-footer-heading">Resources</span>
          <a href="https://free.surf/post/resources">Comparisons</a>
          <a href="https://free.surf/post/llms.txt" title="Machine-readable information for LLMs">LLMs.txt</a>
        </div>
        <div class="freesurf-footer-col">
          <span class="freesurf-footer-heading">Newsletter</span>
          <a href="https://feedfree.tech" target="_blank" rel="noopener">Feedfree Digest</a>
        </div>
        <div class="freesurf-footer-col">
          <span class="freesurf-footer-heading">FreeSurf tools</span>
          <a href="https://free.surf/">Hiring Network</a>
          <a href="https://free.surf/invoices">Invoices</a>
          <a href="https://free.surf/links">Link-in-bio</a>
          <a href="https://free.surf/transcriber">Meeting Transcriber</a>
          <a href="https://free.surf/reader">Natural Voice Reader</a>
          <a href="https://free.surf/directories">Directories</a>
        </div>
        <div class="freesurf-footer-col">
          <span class="freesurf-footer-heading">Platform</span>
          <a href="https://free.surf/post">Home</a>
          <a href="https://github.com/freesurf-ecosystem/freesurf-post">GitHub</a>
          <a href="https://free.surf/post/llms.txt">API reference</a>
        </div>
        <div class="freesurf-footer-col">
          <span class="freesurf-footer-heading">Review us</span>
          <a href="https://github.com/freesurf-ecosystem/freesurf-post" target="_blank" rel="noopener">Add a star on GitHub</a>
          <a href="https://www.g2.com/products/freesurf-post" target="_blank" rel="noopener">G2</a>
          <a href="https://www.producthunt.com/products/freesurf-post" target="_blank" rel="noopener">Product Hunt</a>
        </div>
        <div class="freesurf-footer-col">
          <span class="freesurf-footer-heading">Legal</span>
          <a href="https://free.surf/privacy">Privacy</a>
          <a href="https://free.surf/terms">Terms</a>
          <a href="https://free.surf/support">Support</a>
        </div>
      </div>
    </div>
    <div class="freesurf-footer-bottom">
      <span>&copy; <span class="freesurf-footer-year"></span> FreeSurf Post. Built for independent workers.</span>
    </div>
    <div class="freesurf-footer-badges" style="display:flex;justify-content:center;padding:12px 0 4px;">
      <span style="display:inline-block;text-align:center;font-family:system-ui,sans-serif;line-height:1;"><a href="https://tools.launchllama.co/products/freesurf-post" target="_blank" rel="noopener noreferrer" style="display:block;line-height:0;"> <img src="https://tools.launchllama.co/featured-badge.png?v=2" alt="Launch Llama Tools" width="200" height="52" style="display:block;border:0;" /> </a><a href="https://launchmcp.co/?utm_source=badge&amp;utm_medium=referral" target="_blank" rel="noopener noreferrer" style="display:block;margin-top:-2px;padding-top:0;font-size:7px;font-weight:600;color:#888;text-decoration:none;line-height:1;letter-spacing:0.02em;">Launch MCP</a></span>
    </div>
  </footer>
`;

class FreeSurfPostFooter extends HTMLElement {
  static get observedAttributes() {
    return ["theme-toggle"];
  }

  connectedCallback() {
    if (this.dataset.rendered === "true") return;
    this.dataset.rendered = "true";
    this.style.display = "block";
    this.innerHTML = FOOTER_TEMPLATE;

    const year = this.querySelector(".freesurf-footer-year");
    if (year) year.textContent = String(new Date().getFullYear());

    if (this.hasAttribute("theme-toggle")) {
      this.mountThemeToggle();
    }
  }

  mountThemeToggle() {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "footer-theme-toggle";
    button.id = "btn-theme-toggle";
    button.title = "Toggle dark mode";
    button.setAttribute("aria-label", "Toggle dark mode");
    button.textContent = "◐";

    const bottom = this.querySelector(".freesurf-footer-bottom");
    if (bottom) bottom.appendChild(button);

    const applyTheme = (theme) => {
      if (theme) document.documentElement.dataset.theme = theme;
      else delete document.documentElement.dataset.theme;
    };

    applyTheme(localStorage.getItem("freesurf-theme"));

    button.addEventListener("click", () => {
      const next = document.documentElement.dataset.theme === "dark" ? "" : "dark";
      applyTheme(next);
      localStorage.setItem("freesurf-theme", next);
    });
  }
}

if (!customElements.get("freesurf-post-footer")) {
  customElements.define("freesurf-post-footer", FreeSurfPostFooter);
}

<div align="center">

<h1>☁️ Cloudflare Worker Nav</h1>

[简体中文](README.md) | English

![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-F38020?style=for-the-badge&logo=Cloudflare&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-007ACC?style=for-the-badge&logo=typescript&logoColor=white)
![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-38B2AC?style=for-the-badge&logo=tailwind-css&logoColor=white)
![Hono](https://img.shields.io/badge/Hono-E36002?style=for-the-badge&logo=hono&logoColor=white)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=for-the-badge)](LICENSE)

An open-source personal bookmark startpage built on Cloudflare Workers + D1, featuring public/private separation, smart icon fetching, and a built-in web admin panel.

[Highlights](#highlights) · [Quick Deploy](#deploy) · [Cloudflare Setup](#cloudflare) · [Usage](#usage) · [FAQ](#faq)

</div>

<a id="highlights"></a>

- **Runs on the Free Tier**: Uses Cloudflare Workers + D1 free quotas. Static files are served via Workers Static Assets (zero Worker invocations), with optional inline letter icons (zero icon requests) and no R2 billing setup required.
- **Public / Private Isolation**: `/` hides the login entry and never returns private categories or links to guests; sign in at `/admin` to manage everything.
- **Smart Icon & Metadata Fetching**: One-click title/description/icon detection (falls back to the site homepage if a subpath fails or redirects to login). Icon proxying falls back through DuckDuckGo → Google Favicon → HTML/manifest → safe parent domain → letter SVG.
- **Zero Local Setup to Deploy**: Fork the repo, add 6 GitHub Secrets, and trigger GitHub Actions once to initialize D1 and deploy.

<div align="center">
  <img width="1853" height="915" alt="Cloudflare Worker Nav preview" src="https://github.com/user-attachments/assets/3aae9fbc-b383-4fbf-8717-91513233e81a" />
</div>

---

## ✨ Features

- **Two-level Categories**: Top-level categories and subcategories with hover dropdowns on desktop, tap toggle on mobile, and right-click edit/delete when logged in.
- **Drag Sorting & Batch Actions**: Lazy-loaded `SortableJS` drag-and-drop sorting, plus multi-select mode to move categories, toggle privacy, switch to local letter icons, or delete in bulk.
- **Metadata & Icon Management**: One-click auto-fill for blank link fields; toggle "Use local letter icon" (or set icon to `letter`) to emit inline SVGs with zero external requests. IP/`localhost` links default to local letter avatars automatically; purge and immediately reload individual icons from the edit modal.
- **Popular Links**: Tracks clicks from logged-in admins only (30-minute per-device cooldown) and displays the top 24 bookmarks at the top when signed in, with per-link reset.
- **Search, Themes & Shortcuts**: Local search (ranked by title > description > URL), external search engine switcher, dark/light themes, `Ctrl/Cmd + K` to focus search, `Esc` to close/clear, and `Enter` to open the top local match.
- **Settings, Import/Export & Read-only Tokens**: Update site title and background URL, export JSON backups, import JSON or Chrome/Edge/Firefox HTML bookmarks (skips non-`http/https` URLs and inline icons, flattens >2-level folders, auto-chunks uploads), manage read-only API tokens, inspect paginated security logs, and add to home screen (no offline Service Worker cache).

<details>
<summary><b>Expand caching strategy & security implementation details</b></summary>

### Caching & Request Control
- **Static Assets Free of Quota**: `output.css`, `client.min.js`, and site favicons under `public/` are served by Workers Static Assets without consuming Worker requests. CSS/JS URLs include content hashes (`?v=...`) with 1-year caching in [public/_headers](public/_headers).
- **Edge Caching (`caches.default`)**: Guest `/` SSR HTML (5 min), `/manifest.json` (1 hour), and `/api/icon` (fetched icons: 24h browser / 7d edge; fallback/generated icons: 24h). Admin mutations and imports automatically purge public caches.
- **Lazy Image Loading**: Only the active visible category loads icon images on initial render.

### Privacy & Security
- **Hidden Admin & Stealth 404**: `/` omits the login button; `/admin` (or `?admin`) reveals it in the bottom Dock. Unauthenticated requests to private/admin endpoints return `404`.
- **Auth & Limits**: CSP headers, CSRF origin checks, `50KB` `/api/*` body limit, constant-time password comparison, server-side 7-day signed sessions with sliding renewal, and D1 rate limiting (5 failed attempts lock the IP for 15 minutes).
- **Icon Proxy Protection**: `GET /api/icon` enforces strict single-domain same-origin checks via `Sec-Fetch-Site` / `Referer` / `Origin` (`403` otherwise), rejects non-public/reserved hosts and self-requests (`400`), validates image magic bytes, and filters out HTML error pages and Google's default globe placeholder.
- **Custom URL Fallback**: If a custom icon URL fails, `/api/icon` falls back to probing the bookmark's domain (cached for 24h so recovery stays possible).
- **Metadata Fetch Limits**: `POST /api/link/meta` is admin-only, blocks private/credentialed/self URLs (`400`), follows up to 6 redirects with an 8s timeout, streams up to `1.5MB` with bounded early-stop after `</head>` + title detection, supports UTF-8/GBK decoding, and falls back to the origin homepage when subpaths fail or redirect to login pages. DNS resolution to private IPs is additionally constrained by Cloudflare's runtime egress rules.

</details>

---

<a id="deploy"></a>

## 🚀 Quick Deploy

### Prerequisite: Create a D1 Database
1. Sign in to the [Cloudflare Dashboard](https://dash.cloudflare.com).
2. Go to **Workers & Pages** → **D1 SQL Database** and create a database named `nav-db` (keep the name as `nav-db` to match `wrangler.toml.example` and the GitHub Actions init step).
3. Copy the **Database ID** (UUID format).

### Option 1: GitHub Actions (Recommended)
1. **Fork this repository** to your GitHub account.
2. **Prepare Cloudflare credentials**:
   - **API Token**: Create one at [API Tokens](https://dash.cloudflare.com/profile/api-tokens) using the `Edit Cloudflare Workers` template, then click **Add more** to add **`Account` → `D1` → `Edit`** (not included in the template by default, and required for first-run automatic schema initialization).
   - **Account ID**: Copy it from the right sidebar of **Workers & Pages** in the Cloudflare Dashboard.
3. **Add 6 GitHub Secrets** under **Settings** → **Secrets and variables** → **Actions** → **New repository secret**:

| Secret Name | Description |
|---|---|
| `CLOUDFLARE_API_TOKEN` | Cloudflare API Token |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare Account ID |
| `CLOUDFLARE_D1_ID` | D1 Database ID (UUID) |
| `PASSWORD` | Your own admin login password (used at `/admin`) |
| `COOKIE_SECRET` | Self-generated random string (32+ chars, signs login cookies; no need to memorize) |
| `TOKEN_SALT` | Another self-generated random string (32+ chars, different from `COOKIE_SECRET`, hashes read-only API tokens; no need to memorize) |

> Tip: `PASSWORD`, `COOKIE_SECRET`, and `TOKEN_SALT` are values **you create yourself**, not copied from Cloudflare. Generate the last two with any password manager or by running `openssl rand -hex 32` twice. Changing `COOKIE_SECRET` later just signs you out; changing `TOKEN_SALT` invalidates previously created read-only API tokens.

4. **Deploy**:
   - **First deploy**: Go to **Actions** → **Deploy Worker** → **Run workflow** (leave `init_db` as `auto`; an empty database automatically runs `migrations/0001_init.sql` without overwriting existing data).
   - **Updates**: Pushing to `main` automatically builds, typechecks, tests, and deploys.

### Option 2: Local Wrangler CLI
Requires Node.js (v20/v22+ recommended):

```bash
# 1. Clone and install dependencies
git clone https://github.com/<your-username>/cf-worker-nav.git
cd cf-worker-nav
npm install

# 2. Authenticate with Cloudflare
npx wrangler login

# 3. Copy config template and fill in your D1 Database ID
cp wrangler.toml.example wrangler.toml

# 4. Initialize remote database (fresh empty DB only — do NOT re-run on existing data!)
npx wrangler d1 execute nav-db --remote --file=migrations/0001_init.sql

# 5. Build and deploy
npm run deploy
```

> After your first local deploy, add `PASSWORD`, `COOKIE_SECRET`, and `TOKEN_SALT` under **Workers & Pages** → `cf-worker-nav` → **Settings** → **Variables and Secrets**.

### Option 3: Cloudflare Pages (Connect Git Directly)
Ideal if you prefer connecting your fork directly in the Cloudflare Dashboard (outputs `_worker.js` + auto-generated `_routes.json` to `dist/pages` without affecting the Workers setup):

1. **Fork this repository** to your GitHub account.
2. Go to Cloudflare Dashboard → **Workers & Pages** → **Create** → **Pages** → **Connect to Git**, pick your fork, and set:
   - **Build command**: `npm run build:pages`
   - **Build output directory**: `dist/pages`
3. After the first automatic build finishes, complete these 4 steps (otherwise requests return `500`):
   1. Under **Settings → Bindings**, bind your D1 database with variable name **`DB`** → `nav-db`.
   2. Under **Settings → Variables and Secrets**, add `PASSWORD`, `COOKIE_SECRET`, and `TOKEN_SALT` (all self-chosen; generate 32+ random characters for the last two, no need to memorize).
   3. **Initialize schema once (empty DB only)**: open `nav-db` → **Console** in the D1 dashboard and run [migrations/0001_init.sql](migrations/0001_init.sql) (or run `npx wrangler d1 execute nav-db --remote --file=migrations/0001_init.sql` locally).
   4. Open **Deployments** in your Pages project and click **Retry deployment** so the new D1 binding and environment variables take effect.

> Note: Local CLI deploy is also supported (`npm run build:pages && npx wrangler pages deploy dist/pages`). Pages Functions share the same free-tier `100,000` req/day quota as Workers (static assets are free and unlimited). Custom WAF rules only apply after attaching a custom domain (not on default `*.pages.dev`).

---

<a id="cloudflare"></a>

## ⚙️ Cloudflare Domain Setup

- **Caching**: Under **Caching → Configuration**, set **Browser Cache TTL** to **`Respect Existing Headers`**. No extra Cache Rules or Page Rules are needed—static assets are served directly by Workers Static Assets and dynamic routes use `caches.default`.
- **Force HTTPS**: Under **SSL/TLS → Edge Certificates**, enable **Always Use HTTPS** so plain HTTP redirects at the edge instead of hitting the Worker.
- **Optional WAF Custom Rule Template** (**Security → WAF → Custom rules**, Action: **Block**, replace `nav.yourdomain.com` with your domain):

```text
(http.host eq "nav.yourdomain.com") and (
  not (cf.edge.server_port in {80 443}) or
  not (
    (http.request.uri.path in {"/" "/admin" "/manifest.json" "/robots.txt" "/client.min.js" "/output.css"}) or
    (starts_with(http.request.uri.path, "/api/")) or
    (ends_with(http.request.uri.path, ".png")) or
    (ends_with(http.request.uri.path, ".jpg")) or
    (ends_with(http.request.uri.path, ".jpeg")) or
    (ends_with(http.request.uri.path, ".webp")) or
    (ends_with(http.request.uri.path, ".svg")) or
    (ends_with(http.request.uri.path, ".ico")) or
    (ends_with(http.request.uri.path, ".avif"))
  ) or (
    not (http.request.method in {"GET" "HEAD" "OPTIONS"}) and
    not (http.request.method eq "POST" and starts_with(http.request.uri.path, "/api/"))
  )
)
```

> Blocks non-`80/443` ports (such as `:8080` and `:8443`), scanner paths outside the allowlist (such as `/.env` and `/wp-login.php`), and unexpected HTTP methods at the Cloudflare edge without spending Worker requests.

---

<a id="usage"></a>

## 📖 Usage

1. Visit `/` for public bookmarks only; visit `/admin` (e.g., `https://nav.yourdomain.com/admin`) to reveal the **Login** button in the bottom Dock.
2. After signing in with `PASSWORD`, the bottom Dock expands all management controls:

| Button | Action |
|---|---|
| **Add / Categories** | Add bookmarks (with auto-detect and local letter icon toggle) or manage 2-level categories |
| **Sort** | Toggle drag-and-drop sorting (saves automatically) |
| **Select** | Multi-select cards to move, toggle privacy, set local letter icons, or delete in bulk |
| **Settings** | Edit site title and background URL, import JSON/HTML bookmarks, export JSON, manage read-only API tokens |
| **Logs** | View paginated login/security logs or clear logs |

---

<a id="dev"></a>

## 🛠️ Tech Stack & Local Development

| Layer | Technology | Notes |
|---|---|---|
| **Runtime** | Cloudflare Workers | Free tier: `100,000` req/day, `10ms` CPU, `128 MB` memory |
| **Framework** | Hono v4 | Routing, JSX SSR, security headers & CSRF middleware |
| **Database** | Cloudflare D1 | SQLite (free tier: `5M` reads/day, `100k` writes/day, `500 MB` max DB) |
| **Language & Validation** | TypeScript v5 + Zod v3 | Separate server/client typechecks and schema validation |
| **Frontend & Styling** | esbuild + Tailwind CSS v4 + DaisyUI v5 | Bundles `src/client/` → `public/client.min.js`, compiles `public/output.css` |
| **Testing** | Vitest + Miniflare | Unit tests and local `workerd` + D1 integration tests |

```bash
# 1. Copy local env and Wrangler templates
cp .env.example .dev.vars
cp wrangler.toml.example wrangler.toml
# Edit wrangler.toml and insert your D1 Database ID

# 2. Initialize local D1 database
npx wrangler d1 execute nav-db --local --file=migrations/0001_init.sql

# 3. Start local dev server
npm run dev

# 4. Run typecheck and tests
npm run typecheck
npm test
```

---

<a id="faq"></a>

## ❓ FAQ

**Q: Getting `"Database D1 is not bound"` after deploy?**
> Make sure `CLOUDFLARE_D1_ID` (or `database_id` in `wrangler.toml`) is the UUID Database ID, not the database name `nav-db`.

**Q: Locked out after 5 wrong password attempts?**
> Lockouts expire automatically after 15 minutes. To unlock immediately, run `DELETE FROM login_attempts;` in the Cloudflare D1 console.

**Q: How do I use a read-only API token, or grant write access?**
> Generate one in **Settings → Read-only API Tokens** (shown once). Pass `Authorization: Bearer <token>` to call `GET /api/data` (includes private bookmarks). Write access is blocked by default; modify [src/middleware/auth.ts](src/middleware/auth.ts#L160) and redeploy if you need it.

**Q: What if a site has no icon or a broken icon?**
> Open the edit modal and click **Refresh icon cache** to re-fetch and reload immediately, or paste a stable icon URL. For iconless sites, enable **Use local letter icon** (individually or in bulk) to avoid future icon requests.

**Q: Can I add the same URL twice?**
> Duplicate URLs are blocked within the same category, but allowed across different categories.

---

## 📄 License

Licensed under the [MIT License](LICENSE). You are free to use, modify, and distribute this project while keeping the original copyright and license notice.

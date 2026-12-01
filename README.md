# Instagram Intelligence

Instagram lead discovery with a **real browser**, permanent deduplication, and an **MCP server** you can use from Claude.
Built under a hard **$0 budget**: GitHub + Render free web service + Neon free Postgres + open-source libraries only.

## What it does
1. You give keywords **and (optionally) locations**. Every keyword x location is searched with Instagram's own search box (Playwright/Chromium, human-paced). No search engines.
2. Matching public profiles are opened. Bio, business contact fields and the captions of recent posts are scanned for public **emails, phone numbers and WhatsApp**. Nothing is guessed: if a completed scan finds nothing the cell says **"not found"**; an unfinished scan says **"scan incomplete"**.
3. Every account is saved immediately in Postgres as `DISCOVERED`. The normalized username (and canonical profile URL) is unique, so the same account can never appear twice, across keywords, locations, sessions, restarts and redeploys.
4. `instagram_export` produces Excel/CSV of **new** leads only. Leads become `DELIVERED` (permanent) only when the file is really downloaded (or confirmed). Delivered leads are never exported as new again. Nothing is ever deleted: the database refuses deletes, truncates and un-delivering.

## Architecture
`src/server.mjs` HTTP + auth gate -> `src/mcp.mjs` (MCP, both the 2025-11-25 handshake and the stateless 2026-07-28 revision) -> `src/tools.mjs`.
`src/browser/*` (Playwright manager with encrypted session in Postgres, Instagram navigation/extraction, human-assist page) is separate from extraction/analysis (`src/jobs.mjs`, `src/contacts.mjs`), storage (`src/leads.mjs`, `db/schema.sql`) and spreadsheets (`src/export.mjs`, `src/xlsx.mjs`, dependency-free).
Durable state lives only in Neon Postgres (Render's free filesystem is wiped on every deploy).

## Laptop mode (recommended)
Render's free instance has a 0.1 CPU share, which is too slow for Instagram's pages, and Instagram trusts a home connection far more than a datacenter IP.
So the cloud server runs with `BROWSER_MODE=remote` (Claude connection, exports, delivery rules, database) and a small **worker on your laptop** opens a normal, visible Chrome window and does the browsing.
The worker only makes outbound connections to the database (no tunnel, no open port) and picks up queued searches and live browser commands from it. If the laptop is off, searches wait in the queue.
Setup: install Node.js LTS, unzip this project, put `env.txt` next to `start-worker.bat` (Windows) or `start-worker.command` (macOS), run it, log in to Instagram in the Chrome window once. `env.txt` holds the database password: never commit or share it.

## Environment variables
| name | purpose |
|---|---|
| `DATABASE_URL` | Neon Postgres connection string (required) |
| `APP_SECRET` | >= 32 random chars; signs tokens/links, encrypts the Instagram session (required) |
| `OWNER_PASSPHRASE` | >= 12 chars; the owner login for the OAuth consent page and `/assist` (required) |
| `MCP_STATIC_TOKEN` | optional bearer token for clients that cannot do OAuth (Claude Code, scripts) |
| `IG_USERNAME`, `IG_PASSWORD` | optional; otherwise log in once through `/assist` (no password ever needs to be shared) |
| `BROWSER_MODE` | `remote` on the server when the browser runs in the laptop worker (default `local`) |
| `HEADED`, `BROWSER_CHANNEL`, `WORKER_NAME` | worker only: `1` = visible window, `chrome` = use installed Google Chrome |
| `IG_TIMEZONE`, `IG_LOCALE` | browser timezone/locale, default `Asia/Dubai`, `en-US` |
| `DAILY_PROFILE_BUDGET`, `MAX_PROFILES_PER_RUN`, `POSTS_TO_SCAN` | safety limits (150/24h, 40, 12) |

## Connect from Claude
Settings -> Connectors -> Add custom connector -> URL `https://<your-service>.onrender.com/mcp`. Claude registers itself automatically (OAuth 2.1, PKCE) and shows a consent page: enter `OWNER_PASSPHRASE`.
Claude Code: `claude mcp add --transport http instagram-intelligence https://<host>/mcp --header "Authorization: Bearer <MCP_STATIC_TOKEN>"`.

## Tools
`instagram_check_connection`, `instagram_get_browser_status`, `instagram_assist_link`, `instagram_search_leads` (keywords + locations), `instagram_get_run`, `instagram_cancel_run`, `instagram_search_accounts`, `instagram_browse_profile`, `instagram_extract_contacts`, `instagram_list_leads`, `instagram_search_history`, `instagram_export`, `instagram_confirm_delivery`, `instagram_cancel_export`, `instagram_get_statistics`, `instagram_backup`, `instagram_self_test`.

## Human assist
If Instagram wants a login or verification, open `https://<host>/assist`, enter the owner passphrase, and operate the server's browser live (click/type), then press **Save session**. The session is stored AES-256-GCM encrypted in Postgres.

## Honest limitations
* Render uses datacenter IPs; Instagram may challenge or block them. Residential proxies are paid and excluded by the $0 rule. The app stops at the first challenge/rate limit instead of pushing on.
* Instagram's terms prohibit automated collection; use a dedicated account and low volumes (defaults are deliberately low).
* Free Render sleeps after 15 min idle and has 512 MB RAM (one browser, one page). Neon free keeps only a few hours of point-in-time history, so use `instagram_backup` for off-site copies.
* Contact scan reads text only (bio, business fields, captions); text inside images, stories and comments is not read.

## Tests
`npm test` runs offline unit/protocol/browser tests (extractor, normalization, XLSX/CSV, OAuth+PKCE, MCP both eras, real Chromium against fixture pages). `instagram_self_test` runs the database rules on the live DB inside a rolled-back transaction.

# RecievO (ReceivO)

ReceivO is a zero-build thermal-receipt web app for friend groups (*barkadas*) to split itemized restaurant bills fairly—complete with proportional VAT and service charges, *Libre* (treat) redistribution, *Taya* (front-payer) roulette, multi-wallet QR settlement, and repayment/refund tracking.

## Key Features

- **Dual-Mode Architecture:**
  - **Offline Pass-Around Mode (default):** Runs 100% locally in the browser via `localStorage` with zero network cost and full offline PWA support.
  - **Optional Live Rooms:** Upgrade any draft into a realtime collaborative room powered by Supabase. Hosts sign in with Google OAuth or passwordless 6-digit Email OTP; friends join via invite link/QR with zero sign-up (anonymous seat sessions).
- **Accurate Group Bill Math:**
  - **Qty Slots & Shared Platters** with atomic claim concurrency in Live Mode.
  - **Proportional VAT, Service Charge & Promos** (fixed `₱` or `%`), plus equal-split flat delivery fees.
  - **Option B Centavo-Up Rounding** (`roundUpCentavo`) so the *Taya* is never shortchanged on repeating decimals (`₱100 / 3 → ₱33.34`).
  - **Two-Pass *Libre* Redistribution** splits a treated member's share evenly across paying members.
  - **Order-Independent Refund Accounting** detects overpayments when late claims shift totals and tracks verified repayments and refunds.
- **Thermal Receipt UX & Settlement:**
  - 4-stage flow: **Lobby → Taya Roulette → Receipt & Wallets → Claim & Settle**.
  - Multi-wallet support (GCash, Maya, SeaBank, GoTyme, BPI, etc.) with private QR image storage and 1-hour signed URLs.
  - Exportable high-DPI thermal receipt PNG (Web Share API + download fallback), copyable text summary, local receipt history restore, and JSON backup export.

## Tech Stack

- **Frontend:** Vanilla HTML5, CSS3, ES2020 JavaScript (zero bundler/framework overhead; ~94 KB gzipped app shell), offline Service Worker (`sw.js`), custom zero-dependency ISO/IEC 18004 QR SVG encoder (`qr-svg.js`).
- **Backend (Optional Live Mode):** Supabase (PostgreSQL 17 with strict Row Level Security, `SECURITY DEFINER` RPCs, Auth, Private Storage bucket `wallet-qrs`, Realtime Broadcast/Postgres Changes, Deno Edge Functions, Vault + `pg_cron`).
- **Hosting:** Static hosting (Vercel-ready via `vercel.json` with strict CSP and security headers).

## Repository Structure

| Path | Purpose |
| --- | --- |
| `index.html` | Single-page application shell, dialogs, splash screen, and semantic structure |
| `styles.css` | Thermal-receipt design system, responsive mobile bottom-sheets, motion & WCAG AA tokens |
| `app.js` | Application state, financial math engine, UI rendering, Live Mode sync, and export logic |
| `supabase-client.js` | Lazy-loaded Supabase SDK bridge (SRI-verified), RPC wrappers, Realtime, and QR Storage |
| `qr-svg.js` | Offline QR code encoder (Versions 1–10, ECC M with automatic L fallback) |
| `config.js` | Public client configuration (`SUPABASE_URL`, publishable key, pinned SDK CDN + SRI hash) |
| `sw.js` / `manifest.json` | Offline PWA manifest, icons (`icon-192.png`, `icon-512.png`, `apple-touch-icon.png`), and network-first Service Worker |
| `privacy.html` / `terms.html` | Privacy Policy (RA 10173 aligned) and Terms of Service pages |
| `vercel.json` | Production HTTP security headers (CSP, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`) |
| `supabase/schema.sql` | Canonical PostgreSQL schema, RLS policies, indexes, and atomic RPC functions |
| `supabase/migration_v2_1.sql` | Incremental migration from v2.0 to v2.1 (refunds, host controls, expiry enforcement) |
| `supabase/migration_v2_2.sql` | Incremental migration from v2.1 to v2.2 (atomic split/claim RPCs, caps, `delete-account` support) |
| `supabase/migration_v2_3.sql` | Incremental pre-launch hardening from v2.2 to v2.3 (Taya handoff with payments, expired-room claim lock, atomic qty-drop claim reset) |
| `supabase/functions/purge-expired-rooms/` | Scheduled Edge Function wiping expired (>30d) rooms, Storage QR folders, and stale anonymous users |
| `supabase/functions/delete-account/` | Authenticated self-service account, room, and Storage QR wipe endpoint |
| `math.test.mjs` | Node.js unit test suite covering 16 core math, refund, and XSS sanitization scenarios |
| `tests/verify.py` | Zero-dependency full verification suite (syntax, static/security/WCAG, unit, QR, perf, mocked Supabase) |
| `docs/ARCHITECTURE.md` | Deep-dive architecture, math specification, security invariants, and tradeoffs |

## Local Development

No build step or package install is required. Serve the repository root over HTTP:

```bash
python3 -m http.server 8080
```

Then open `http://localhost:8080` in your browser. Offline Pass-Around mode works immediately with no backend configuration.

## Testing

Run the full automated verification suite (works with `node` on Linux/macOS/Windows, or macOS built-in `jsc` when Node is unavailable):

```bash
python3 tests/verify.py
```

If Node.js (v18+) is installed, you can also run the standalone math & security test file directly:

```bash
node math.test.mjs
```

GitHub Actions automatically runs both suites on every push and pull request via `.github/workflows/ci.yml`.

## Supabase & Live Mode Setup

> **Security Note:** `config.js` contains **only** public client credentials (`SUPABASE_URL` and the public `sb_publishable_...` key), which are safe in static frontends because all tables and Storage buckets enforce strict Row Level Security. **Never** commit `service_role` keys, `CRON_SECRET`, or `.env` files.

To connect your own Supabase project:

1. **Apply Database Schema:** Run `supabase/schema.sql` in the Supabase SQL Editor (or apply `migration_v2_1.sql`, `migration_v2_2.sql`, and `migration_v2_3.sql` sequentially on an existing v2.0 database).
2. **Update Client Config & CSP:**
   - Update `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY` in `config.js`.
   - Update the Supabase project origin inside `vercel.json`'s `Content-Security-Policy` (`img-src` and `connect-src`).
   - To verify or re-pin the Supabase UMD SDK Subresource Integrity (SRI) hash:
     ```bash
     curl -s https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.49.4/dist/umd/supabase.min.js \
       | openssl dgst -sha384 -binary | openssl base64 -A
     ```
3. **Configure Supabase Auth:**
   - Enable **Anonymous Sign-Ins** (for zero-login Live Room guests), **Email** (OTP / Magic Link), and **Google** provider.
   - Set **Site URL** and **Redirect URLs** to your production HTTPS origin (and local dev URL for testing).
   - Ensure the Magic Link email template displays `{{ .Token }}` so users in mobile in-app browsers can enter the 6-digit OTP code directly.
   - Enable Auth CAPTCHA / rate limiting in the Supabase Dashboard before public launch.
4. **Deploy Edge Functions & Daily Purge Cron:**
   - Deploy `supabase/functions/purge-expired-rooms` (`verify_jwt: false`, protected by constant-time `x-cron-secret`) and `supabase/functions/delete-account` (`verify_jwt: false`, verifies caller JWT via `auth.getUser()`).
   - Set `CRON_SECRET` as an Edge Function secret and store the same secret in Supabase Vault (`purge_cron_secret`).
   - Schedule a daily `pg_cron` job (`0 4 * * *`) using `pg_net` to POST to `/functions/v1/purge-expired-rooms` reading `x-cron-secret` from `vault.decrypted_secrets` (never hardcode the secret inside `cron.job`).

## Known Limitations & Manual Pre-Launch Checklist

The automated suite verifies math, XSS sanitization, QR generation, static security/WCAG rules, and mocked client recovery. Before opening public traffic, complete these manual verifications:

- [ ] **HTTPS Deployment & Auth URLs:** Deploy to production HTTPS, confirm `vercel.json` headers are active, and verify Supabase Auth Site URL, Redirect URLs, and Google OAuth production credentials.
- [ ] **Email OTP Template:** Confirm the Supabase Auth email template shows the 6-digit `{{ .Token }}` code and test OTP sign-in end-to-end.
- [ ] **Auth Abuse Controls:** Enable Supabase Auth CAPTCHA / Turnstile and verify email/anonymous sign-in rate limits.
- [ ] **Secret Hygiene:** Rotate `CRON_SECRET` if it was ever shared in logs or chat, updating both the Edge Function secret and the `purge_cron_secret` Vault entry.
- [ ] **Real-Device 2-Phone E2E Test:** Verify on iOS Safari and Android Chrome (plus Messenger/Viber in-app WebViews): splash tear, Go Live, QR invite scan, seat claim, concurrent item claim, QR upload + 1h signed display, overpayment + refund, PNG share/download, offline airplane-mode reload, and Delete Account.
- [ ] **Database Backups:** Enable automated backups / Point-in-Time Recovery (PITR) on Supabase if moving beyond controlled beta.

For detailed architectural invariants and design decisions, see [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md).

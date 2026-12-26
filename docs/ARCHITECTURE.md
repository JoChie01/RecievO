# ReceivO Architecture & Technical Decisions

This document captures the core architecture, financial calculation rules, database/security invariants, and operational tradeoffs for **ReceivO (v2.2)**.

## 1. Dual-Mode Frontend Architecture

ReceivO uses a zero-build static frontend (`index.html`, `styles.css`, `app.js`, `qr-svg.js`, `supabase-client.js`, `config.js`) designed to load fast on mobile data and work reliably inside restaurants with poor signal.

- **Offline Pass-Around Mode (`sessionMode: "pass-around"`):**
  - Default mode on launch. Zero network requests to Supabase; `@supabase/supabase-js` is not even loaded unless the user opens a `?room=XXXXXX` link, clicks **Go Live**, or already has a stored Supabase auth session.
  - Session state is normalized on boot (`normalize()`) and saved to `localStorage` (`receivo_v1_4_session`), with local history archives stripping base64 QR payloads (`archiveCurrentSession()`) to prevent 5 MB storage quota exhaustion.
- **Live Room Mode (`sessionMode: "live"`):**
  - Lazily injects the SRI-pinned `@supabase/supabase-js` UMD bundle from `config.js`.
  - Hosts authenticate via Google OAuth or passwordless 6-digit Email OTP (`verifyEmailOtp`). Guests join with automatic anonymous sessions (`ensureAnonymousSession`) and claim a seat (`claim_room_seat` RPC).
  - Local `state` mirrors the server snapshot returned by `fetchFullRoom(roomId)`.

## 2. Financial Math Engine

All monetary calculations live in the pure math block of `app.js` (`roundUpCentavo`, `computeBillTotals`, `calculateShares`), verified by `math.test.mjs` and `tests/verify.py`.

1. **Subtotal & Modifiers (`computeBillTotals`):**
   - Item prices and quantities are clamped to finite non-negative numbers.
   - `totalTax = subtotal * (taxPercent / 100)` (clamped `0..100`).
   - `totalService = subtotal * (serviceChargePercent / 100)` (clamped `0..100`).
   - `discountAmount` supports fixed (`₱`, clamped to `subtotal`) or percent (`0..100%` of `subtotal`).
   - `flatFee` (e.g., delivery fee) is split equally among paying (non-Libre) members.
   - Note on Philippine VAT: menu prices are often VAT-inclusive; the UI warns hosts to leave VAT at `0%` unless the receipt adds VAT separately.
2. **Option B Centavo-Up Rounding (`roundUpCentavo`):**
   - Individual shares round up to the nearest `₱0.01` with floating-point noise tolerance (`1e-9`) so exact splits (`200 / 2 = 100.00`) never falsely bump by a centavo, while repeating splits (`100 / 3 = 33.34`) guarantee the *Taya* never absorbs rounding shortfalls.
3. **Two-Pass *Libre* Redistribution:**
   - Pass 1 calculates every member's raw itemized + proportional share.
   - Pass 2 sums all `isLibre: true` members into `librePool`, sets their `totalOwed` to `0`, and distributes `librePool` evenly across paying (`!isLibre`) members. If all participants are marked Libre, `normalize()` preserves at least one paying member.
4. **Order-Independent Payment & Refund Accounting (Pass 4):**
   - Verified inflows (`kind !== "refund"`) and verified refunds (`kind === "refund"`) are aggregated separately (`paidInById` and `refundedById`) before computing `verifiedPaid = max(0, paidIn - refunded)`.
   - This ensures that regardless of array order or Realtime arrival order, partial payments, overpayments (`overpaid > 0`), and refunds settle accurately. Voided and declined entries are excluded.

## 3. Database, RLS & Security Model

The Supabase PostgreSQL 17 backend (`supabase/schema.sql`, `migration_v2_1.sql`, `migration_v2_2.sql`, `migration_v2_3.sql`) enforces defense-in-depth:

- **Strict Row Level Security (RLS):** Every table (`rooms`, `participants`, `items`, `item_claims`, `room_wallets`, `payments`, `saved_wallets`) enforces RLS. Expired rooms (`expires_at <= now()`) are blocked consistently across SELECT, INSERT, UPDATE, and DELETE policies.
- **Atomic `SECURITY DEFINER` RPCs:** Concurrency-sensitive operations execute server-side with row locks and validation:
  - `lookup_room_by_code`, `claim_room_seat`, `release_seat`
  - `claim_qty_slot`, `toggle_all_shared_claims`, `split_unclaimed_evenly`, `replace_items_with_equal_split`
  - `reassign_taya` (with host confirmation in the UI to prevent accidental handoffs), `host_remove_participant`, `toggle_participant_libre`, `set_claims_locked`
  - `submit_member_payment`, `log_refund`
- **Abuse & Resource Caps:** Server-side constraints enforce bounds on participants (40), items (150), room wallets (10), saved wallets (15), and active rooms per host (25).
- **Scoped Private QR Storage (`wallet-qrs`):**
  - Strictly isolates `rooms/<roomId>/...` from `users/<uid>/...`.
  - Room deletion wipes only `rooms/<roomId>/...` blobs and never touches a host's personal `users/<uid>/...` saved wallet QR codes.
  - QR images are served via 1-hour signed URLs (`SIGNED_URL_TTL_SEC = 3600`), cached with a 10-minute refresh buffer, and automatically re-signed via `resignQrPath()` on `<img>` `onerror`.
- **XSS & Transport Hardening:**
  - `sanitizeDataImageUrl()` permits only base64 `jpeg`/`png`/`webp` data URLs or exact HTTPS URLs matching the configured `wallet-qrs` signed-URL prefix, rejecting quotes, angle brackets, whitespace, and empty-prefix bypasses.
  - All interpolated QR `src` attributes are additionally wrapped in `escapeHtml()`.
  - `config.js` pins `@supabase/supabase-js@2.49.4` with a `sha384` Subresource Integrity hash.
  - `vercel.json` enforces CSP, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `Permissions-Policy`.

## 4. Realtime Sync & Client Resilience

- **Silent Refresh Queueing:** `refreshLiveRoomSilently()` serializes refreshes (`liveRefreshQueued`), deduplicates self-echoes within a 280 ms window (`lastLiveRefreshCompletedAt`), and defers full DOM re-renders while the user is actively typing (`liveRenderDeferred` flushes on blur).
- **Guest Tab Preservation:** Tracks `lastSyncedRoomStep` so Realtime updates on the same stage do not snap a guest back to another tab.
- **All-or-Nothing Snapshot Fetch:** `fetchFullRoom()` validates all 6 parallel queries and rejects if any table query fails—preventing partial network errors from wiping local items or payments.
- **Recovery & Concurrency:**
  - `visibilitychange` triggers a foreground resync when returning from GCash/Maya apps.
  - Realtime channel disconnects reconnect with exponential backoff.
  - `runLockedAction()` guards live mutations against double-taps (`inFlightActions` Set + `aria-busy="true"` spinner), with global `error`/`unhandledrejection` handlers clearing stuck locks.
  - `PGRST116` / deleted-room errors cleanly return released guests to seat selection or exit deleted/expired rooms.

## 5. Lifecycle, Retention & Service Worker

- **30-Day Automatic Purge:** `supabase/functions/purge-expired-rooms` runs daily via `pg_cron` + `pg_net` using `purge_cron_secret` from Supabase Vault (verified in constant time). It deletes expired rooms (`admin_purge_expired_rooms`), lists and wipes entire `rooms/<roomId>/` folders in Storage, and purges stale anonymous `auth.users` older than 30 days with no active rooms or seats (`admin_list_stale_anon_users`).
- **Self-Service Account Deletion:** `supabase/functions/delete-account` validates the caller's Bearer JWT via `auth.getUser()`, wipes `users/<uid>/` and all owned `rooms/<roomId>/` Storage folders, and deletes the Auth user (cascading DB rows).
- **Service Worker (`sw.js`):** Uses **network-first with cache fallback** for same-origin shell assets (`receivo-shell-v2-2`) so deployments never mix a new `index.html` with stale JS/CSS, while strictly bypassing `.supabase.co` and `jsdelivr.net` requests and remaining offline-capable.

## 6. Key Tradeoffs & Future Roadmap

- **Why Vanilla JS (No Framework/Bundler)?** Instant zero-toolchain edits, tiny gzipped footprint (~94 KB total), and zero npm supply-chain churn. Tradeoff: `app.js` is monolithic (~7.8k lines) and would benefit from future modular ES module splitting (`math.js`, `state.js`, `render.js`, `live.js`) if the team grows.
- **Why Client-Side Canvas Receipt Export?** Keeps receipt images private (never uploaded to a server) and works 100% offline.
- **Future Enhancements:**
  - Optional OCR receipt scanning (on-device or opt-in serverless function).
  - Modularizing `app.js` into native ES modules with Playwright browser E2E tests in CI.
  - Multi-currency display selector beyond Philippine Peso (`₱`).

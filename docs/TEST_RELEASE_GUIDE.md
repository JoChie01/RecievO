# ReceivO — Controlled Test Release Guide (`v2.3.0-rc.1`)

Welcome to the ReceivO controlled beta test! ReceivO is a thermal-receipt group bill splitter supporting **Offline Pass-Around mode** (100% local, zero login) and **Live Room mode** (realtime multi-phone claiming and repayment tracking via Supabase).

> **Important Beta Notice:** ReceivO is a **calculation and coordination tool only**—it does not move money or connect to banks/e-wallets. Always verify the recipient's real name and account number before transferring real funds, and use **dummy/test QR images and fictional amounts** during beta testing.

---

## 1. How to Access & Test

### Option A: Hosted Staging / Preview URL (Once Approved & Deployed)
Open the test-release HTTPS URL shared by the release owner in **Safari (iOS)** or **Chrome (Android / Desktop)**.

### Option B: Local Preview (Developer / QA)
```bash
git clone https://github.com/JoChie01/RecievO.git
cd RecievO
python3 -m http.server 8080
```
Open `http://localhost:8080` in your browser. Offline Pass-Around mode works immediately with no account.

---

## 2. Test Accounts & Sample Data

- **Host Test Account:** Sign in using a test email via **Go Live → Send Code (6-digit Email OTP)** or **Continue with Google**. Only the Host needs an account.
- **Guest Test Devices (Zero Login):** Open the Host's invite link or scan the QR code on a second phone or an Incognito/Private browser window. Guests claim a seat with zero sign-up.
- **Realistic Sample Bill Reference:** See [`docs/sample-barkada-receipt.json`](./sample-barkada-receipt.json) for a 5-person *Manam BGC Barkada Dinner* scenario (4 payers + 1 Birthday *Libre* celebrant, 12% VAT, 10% Service Charge, ₱75 flat fee, ₱200 promo, mixed Qty Slots & Shared Platters) with pre-computed expected shares for cross-checking.

---

## 3. Core Test Scenarios (Please Run Through All 10)

| # | Scenario | Steps | Expected Result |
| --- | --- | --- | --- |
| **T1** | **Offline Pass-Around Flow** | Add 4 friends → mark 1 as *Libre* → pick Taya → add 2 Qty items + 2 Shared Platters + 10% SC → switch viewer role → claim items → mark Cash paid. | Libre friend owes `₱0.00`; their share spreads evenly across the 3 paying members; sum of shares never shorts the Taya; stamp turns **PAID ★ THANK YOU ★**. |
| **T2** | **Rounding & Math Check** | Create a single `₱100.00` Shared Platter claimed by 3 paying members (`0%` VAT/SC). | Each member owes **`₱33.34`** (Option B centavo-up rounding). |
| **T3** | **Go Live & QR Invite** | Sign in as Host (Google or 6-digit Email OTP) → click **Go Live** → open **Invite** ticket. | Live room `#RCV-XXXXXX` created; crisp QR SVG renders; link copies cleanly. |
| **T4** | **Zero-Login Guest Join & Realtime** | Scan QR on Phone 2 (or Incognito) → claim a seat → tap items simultaneously on Phone 1 and Phone 2. | Claims sync within ~1–2s without snapping tabs or losing text typed in inputs; last slot on a Qty item cannot be double-claimed. |
| **T5** | **Taya Handoff With Active Payments** | Designate Phone 2 as Taya before they join → log 1 payment as Host → Phone 2 claims their seat → Host opens **Invite → Confirm Taya Handoff**. | Phone 2 gains Taya controls and existing payments remain intact. |
| **T6** | **Payment, Overpayment & Refund** | Phone 2 submits GCash payment → Taya verifies → another friend joins a shared platter lowering Phone 2's share → Taya taps **Log Refund**. | Phone 2 flips to **Refund Due** with exact excess amount; logging refund returns status to **Settled**. |
| **T7** | **Edit Item Qty Below Claims** | Claim 3 slots on a `4x` item → Taya edits qty down to `2` (or switches Qty ↔ Shared). | Claims reset cleanly on both Host and Guest phones; no member is overcharged. |
| **T8** | **Private QR Upload & Wipe** | Upload a dummy QR image to a Live wallet → confirm Phone 2 sees it → Host opens **Invite → Delete Room & Wipe Wallets**. | Room deletes cleanly; Phone 2 exits gracefully back to Offline Pass-Around; personal Saved Wallets are untouched. |
| **T9** | **Offline Reload & PNG Export** | Switch to Airplane Mode on a loaded Pass-Around receipt → reload page → tap **Download Receipt PNG** and **Copy Group Summary**. | App loads offline from Service Worker; PNG downloads/shares cleanly without clipped bottom lines. |
| **T10** | **In-App WebView & Account Deletion** | Open a Live link inside Messenger/Viber/IG in-app browser (verify warning banner appears) → test **My Tabs → Delete Account** on a throwaway Host account. | In-app browser warning shows "Open in Chrome or Safari"; Delete Account wipes live rooms, saved wallets, and signs out cleanly. |

---

## 4. Known Limitations in This Test Release

1. **Manual Receipt Entry Only:** No OCR/camera receipt scanning yet; items and charges are entered manually (or via Quick Equal Split).
2. **Philippine Peso (`₱`) Formatting:** Currency formatting is fixed to `₱` (PHP) with Philippine VAT-inclusive guidance.
3. **In-App Browsers (Messenger / Viber / Instagram):** Google OAuth is blocked by Google inside embedded WebViews; Hosts in WebViews should open in Chrome/Safari or use the 6-digit Email OTP flow.
4. **30-Day Live Room Expiry:** Live rooms and uploaded room QR images automatically purge after 30 days. Always export a PNG or JSON backup if you want permanent records.
5. **Local JSON Export Only:** Users can export JSON backups and restore bills from local browser history (`My Tabs → Local history`), but importing an arbitrary `.json` file back into the browser is not yet supported.
6. **Beta Monitoring & Backups:** External crash telemetry (e.g., Sentry) and Point-in-Time Recovery (PITR) are not enabled during the initial controlled beta; do not store mission-critical financial records exclusively in Live Rooms.

---

## 5. How to Report Bugs & Feedback

Open an issue at https://github.com/JoChie01/RecievO/issues (or send feedback to the release owner) using this template:

```text
Device & OS:       (e.g., iPhone 15 / iOS 18 Safari, Pixel 8 / Android Chrome)
Mode:              Offline Pass-Around  /  Live Room (#RCV-XXXXXX)
Scenario / Step:   (What were you doing?)
Expected:          (What should have happened?)
Actual:            (What actually happened? Include exact error toast or screenshot)
Reproducible?:     Always / Sometimes / Once
```

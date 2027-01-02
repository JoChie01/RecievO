#!/usr/bin/env python3
"""
ReceivO Automated Verification Suite (Zero-Dependency)
Runs syntax checks, static security/linkage/WCAG/PWA checks, and JavaScript
unit, edge-case, XSS, QR, performance, workflow, and mocked-Supabase recovery
tests using Node.js (when available) or macOS JavaScriptCore (`jsc`).
"""

import gzip
import json
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parent.parent


def find_js_runtime():
    node = shutil.which("node")
    if node:
        return ("node", node)
    jsc = pathlib.Path("/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc")
    if jsc.exists():
        return ("jsc", str(jsc))
    raise SystemExit("ERROR: No JavaScript runtime found (need `node` on PATH or macOS `jsc`).")


def rel_luminance(hex_color: str) -> float:
    h = hex_color.lstrip("#")
    r, g, b = (int(h[i : i + 2], 16) / 255.0 for i in (0, 2, 4))

    def lin(c: float) -> float:
        return c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4

    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)


def contrast_ratio(c1: str, c2: str) -> float:
    l1, l2 = sorted([rel_luminance(c1), rel_luminance(c2)], reverse=True)
    return (l1 + 0.05) / (l2 + 0.05)


def check_syntax(runtime_kind: str, runtime_bin: str) -> int:
    js_files = ["config.js", "qr-svg.js", "supabase-client.js", "app.js", "sw.js"]
    for fname in js_files:
        fpath = ROOT / fname
        if runtime_kind == "node":
            res = subprocess.run([runtime_bin, "--check", str(fpath)], capture_output=True, text=True)
        else:
            code = fpath.read_text(encoding="utf-8")
            res = subprocess.run(
                [runtime_bin, "-e", f"new Function({json.dumps(code)});"],
                capture_output=True,
                text=True,
            )
        if res.returncode != 0:
            raise AssertionError(f"Syntax error in {fname}: {res.stderr or res.stdout}")
    print(f"[PASS] Syntax check ({len(js_files)}/{len(js_files)} JS files via {runtime_kind})")
    return len(js_files)


def check_static_and_security() -> int:
    checks = 0

    def expect(cond: bool, msg: str):
        nonlocal checks
        if not cond:
            raise AssertionError(msg)
        checks += 1

    html = (ROOT / "index.html").read_text(encoding="utf-8")
    app = (ROOT / "app.js").read_text(encoding="utf-8")
    supa = (ROOT / "supabase-client.js").read_text(encoding="utf-8")
    schema = (ROOT / "supabase" / "schema.sql").read_text(encoding="utf-8")
    manifest = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))
    vercel = json.loads((ROOT / "vercel.json").read_text(encoding="utf-8"))
    sw = (ROOT / "sw.js").read_text(encoding="utf-8")
    css = (ROOT / "styles.css").read_text(encoding="utf-8")

    # 1. Script load order & privacy meta tags
    expect(
        re.findall(r'<script\s+src="([^"]+)"', html)
        == ["config.js", "qr-svg.js", "supabase-client.js", "app.js"],
        "index.html script order must be config.js -> qr-svg.js -> supabase-client.js -> app.js",
    )
    expect('name="referrer" content="strict-origin-when-cross-origin"' in html, "Missing strict-origin-when-cross-origin referrer meta tag in index.html")
    csp_match = re.search(r'http-equiv="Content-Security-Policy"\s+content="([^"]+)"', html)
    expect(csp_match is not None, "Missing Content-Security-Policy meta tag in index.html")
    csp_val = csp_match.group(1)
    for bad_dir in ["frame-ancestors", "report-uri", "sandbox"]:
        expect(bad_dir not in csp_val, f"Meta CSP must not include unsupported directive: {bad_dir}")
    for req_dir in [
        "https://cdn.jsdelivr.net",
        "https://badelrcjcbarzloebdzd.supabase.co",
        "wss://badelrcjcbarzloebdzd.supabase.co",
        "connect-src 'self' https://badelrcjcbarzloebdzd.supabase.co wss://badelrcjcbarzloebdzd.supabase.co data: blob:",
        "worker-src 'self'",
        "object-src 'none'",
        "base-uri 'self'",
    ]:
        expect(req_dir in csp_val, f"index.html CSP missing required token: {req_dir}")
    expect("script-src 'self' https://cdn.jsdelivr.net;" in csp_val, "index.html script-src must not allow unsafe-inline")
    priv_html = (ROOT / "privacy.html").read_text(encoding="utf-8")
    expect('http-equiv="Content-Security-Policy"' in priv_html and "script-src 'none'" in priv_html, "privacy.html missing strict CSP meta tag")
    expect('name="referrer" content="strict-origin-when-cross-origin"' in priv_html, "privacy.html missing referrer meta tag")
    expect('rel="icon"' in priv_html, "privacy.html missing favicon link")
    terms_html = (ROOT / "terms.html").read_text(encoding="utf-8")
    expect('http-equiv="Content-Security-Policy"' in terms_html and "script-src 'none'" in terms_html, "terms.html missing strict CSP meta tag")
    expect('name="referrer" content="strict-origin-when-cross-origin"' in terms_html, "terms.html missing referrer meta tag")
    expect('rel="icon"' in terms_html, "terms.html missing favicon link")
    expect("apple-touch-icon.png" in html, "Missing apple-touch-icon link")
    expect('id="landingView"' in html and 'id="landingStartBtn"' in html, "Missing Landing Page elements in index.html")
    expect('id="helpGuideBtn"' not in html and 'id="loadDemoBtn"' not in html and 'landingDemo' not in html, "Demo buttons and top-bar help clutter must be removed from index.html")
    expect('id="toastRegion"' in html and 'popover="manual"' in html, "index.html toastRegion must use popover=\"manual\" to render above modal dialogs")
    expect('id="squadDialog"' in html and 'id="squadDialogBody"' in html, "index.html missing #squadDialog modal")
    expect("localStorage.setItem(RECENT_KEY" not in app and "localStorage.getItem(RECENT_KEY" not in app, "app.js must not read/write deprecated RECENT_KEY (single source of truth is ARCHIVE_KEY)")
    expect("cleanupLegacyRecentKey();" in app and "data-recent-delete-id=" in app and 'aria-label="Delete saved receipt"' in app, "app.js missing legacy recent cleanup or Lobby delete button")
    for dlg_id in ["billsDialog", "qrDialog", "authDialog", "inviteDialog", "guideDialog"]:
        expect(re.search(rf'id="{dlg_id}"[^>]*tabindex="-1"', html) is not None, f"#{dlg_id} should have tabindex='-1' so click opens do not focus close button")
    expect(".thermal-dialog:focus {" in css and ".dialog-close-btn:focus:not(:focus-visible)" in css, "styles.css missing dialog :focus-visible guards")
    expect("data-recent-delete-id" in app and "handleDeleteArchivedBill(delBtn.dataset.recentDeleteId" in app, "Lobby delete must reuse handleDeleteArchivedBill")
    expect("renderBillsDialogBody();\n    }\n    render();" in app, "handleDeleteArchivedBill must re-render both #billsDialog and Lobby")
    expect('id="guideDialog"' in html and 'id="guideDialogTitle"' in html and 'tabindex="-1"' in html, "index.html missing accessible #guideDialog modal with tabindex=-1")
    expect('data-close-dialog="guideDialog"' in html and 'closedby="any"' in html and 'aria-label="Close guide"' in html, "#guideDialog must support close button (aria-label='Close guide') and light dismiss")
    guide_html = html[html.index('id="guideDialog"') : html.index('</dialog>', html.index('id="guideDialog"'))]
    expect('role="tablist"' in guide_html and guide_html.count('role="tab"') == 5 and guide_html.count('role="tabpanel"') == 5, "#guideDialog must have WAI-ARIA tablist with 5 tabs and 5 tabpanels")
    expect("How ReceivO Works" in guide_html and "How Receiv0 Works" not in html, "#guideDialog title must read 'How ReceivO Works' (capital O)")
    expect("dock-model" not in html and "RCV-85S" not in html, "Conflicting RCV-85S printer badge must be removed from sticky bottom bar")
    for req_token in [
        ">Modes</button>", ">Squad</button>", ">Taya</button>", ">Receipt</button>", ">Settle</button>",
        "guideBackBtn", "guideStepProgress", "guideNextBtn",
        "Offline Mode", "1 Phone &middot; Default", "NO LOGIN", "Go Live", "MULTI-PHONE",
        "Start right away on 1 phone. Switch <em>Viewing as</em> per friend.",
        "guide-mini-input", "+ Add",
        "JM", "Carlo", "Mia", "Libre", "TAYA", "Exempt (Libre)",
        "Sizzling Sisig", "&#8369;320.00", "2&times; Qty Slots",
        "Barkada Platter", "&#8369;680.00", "Shared Split", "&divide; 3 friends",
        "+10% Service Charge", "&#8369;0.00 left", "ALL SETTLED",
        "Scan QR", "Copy Text", "Save PNG", "Share", "1 / 5",
    ]:
        expect(req_token in guide_html, f"#guideDialog missing visual walkthrough token: {req_token}")
    expect("guideSkipBtn" not in guide_html, "Redundant Skip button must be removed from #guideDialog footer")
    modes_section = guide_html[guide_html.index('id="guidePanel-0"') : guide_html.index('id="guidePanel-1"')]
    expect("guide-preview-frame" not in modes_section, "Modes tab must not wrap the two comparison cards in a nested dashed frame")
    expect("guide-live-dot" not in html and "guide-live-dot" not in css, "Orange dot beside Go Live in Modes tab must be removed for clean left-edge alignment")
    for preview_part in guide_html.split('class="guide-preview-frame"')[1:]:
        frame_html = preview_part.split("guide-explanation", 1)[0]
        expect("<button" not in frame_html, "Mini-UI preview frames must not contain focusable fake <button> elements")
    role_bar_html = html[html.index('class="role-utilities"') : html.index('</header>')]
    expect("openSquadModalBtn" not in role_bar_html and "lobbyHowItWorksBtn" not in role_bar_html and "howItWorks" not in role_bar_html, "+ Squad and How it works buttons must never be added to the top utility bar")
    expect("privacy.html" in html and "terms.html" in html, "Missing legal page links in index.html")
    expect((ROOT / "privacy.html").exists() and (ROOT / "terms.html").exists(), "Missing legal HTML files")

    # 2. PWA icons & Service Worker app shell assets
    expect(manifest.get("start_url") == "./?app=1", 'manifest.json start_url must be "./?app=1" to bypass landing for PWA launches')
    expect(len(manifest.get("icons", [])) >= 2, "manifest.json must declare at least 2 icons")
    for icon in manifest["icons"]:
        expect((ROOT / icon["src"]).exists(), f"Missing manifest icon: {icon['src']}")
        expect(icon.get("purpose") == "any", f"Unexpected icon purpose: {icon.get('purpose')}")

    shell_match = re.search(r"APP_SHELL\s*=\s*\[([^\]]+)\]", sw, re.S)
    expect(shell_match is not None, "Missing APP_SHELL array in sw.js")
    for entry in re.findall(r'"([^"]+)"', shell_match.group(1)):
        if entry != "./":
            expect((ROOT / entry).exists(), f"Missing APP_SHELL asset: {entry}")
    expect(".supabase.co" in sw and "jsdelivr.net" in sw, "sw.js must bypass Supabase & CDN")
    expect('cache: "no-cache"' in sw and "self.skipWaiting()" in sw and "self.clients.claim()" in sw, "sw.js must use network-first no-cache + instant takeover")
    expect('url.origin !== self.location.origin' in sw, "sw.js must bypass all cross-origin requests")

    # 3. Frontend <-> Supabase client <-> Postgres RPC linkage
    called = set(re.findall(r"ReceivoCloud\.([A-Za-z0-9_]+)", app))
    cloud_block = supa[supa.rfind("global.ReceivoCloud = {") :]
    exported = set(re.findall(r"\b([A-Za-z0-9_]+)\s*[,}]", cloud_block))
    expect(not (called - exported), f"Missing ReceivoCloud methods: {sorted(called - exported)}")

    rpcs = set(re.findall(r'\.rpc\("([^"]+)"', supa))
    schema_fns = set(re.findall(r"create or replace function public\.([a-z0-9_]+)", schema))
    expect(not (rpcs - schema_fns), f"Missing RPCs in supabase/schema.sql: {sorted(rpcs - schema_fns)}")

    expect((ROOT / "supabase" / "migration_v2_3.sql").exists(), "Missing supabase/migration_v2_3.sql")
    expect((ROOT / "supabase" / "migration_v2_4.sql").exists(), "Missing supabase/migration_v2_4.sql")
    expect((ROOT / "supabase" / "migration_v2_2_hardening.sql").exists(), "Missing supabase/migration_v2_2_hardening.sql")
    expect((ROOT / "supabase" / "migration_v2_3_late_participants.sql").exists(), "Missing supabase/migration_v2_3_late_participants.sql")
    expect((ROOT / "supabase" / "migration_v2_4_price_limits.sql").exists(), "Missing supabase/migration_v2_4_price_limits.sql")
    expect((ROOT / "supabase" / "migration_v2_5_zero_share_confirm.sql").exists(), "Missing supabase/migration_v2_5_zero_share_confirm.sql")
    mig25 = (ROOT / "supabase" / "migration_v2_5_zero_share_confirm.sql").read_text(encoding="utf-8")
    for req_sql in [
        "zero_share_confirmed_sig",
        "rooms_guard_zero_share_confirm",
        "clear_room_zero_share_confirm",
        "item_claims_clear_zero_share_confirm",
        "items_clear_zero_share_confirm",
        "participants_clear_zero_share_confirm",
    ]:
        expect(req_sql in mig25, f"migration_v2_5_zero_share_confirm.sql missing {req_sql}")
    expect("items_price_max_chk" in (ROOT / "supabase" / "migration_v2_4_price_limits.sql").read_text(encoding="utf-8"), "migration_v2_4_price_limits.sql missing items_price_max_chk")
    expect("const MAX_ITEM_PRICE = 1000000;" in app and "const MAX_ITEM_QTY = 1000;" in app, "app.js missing MAX_ITEM_PRICE / MAX_ITEM_QTY constants")
    expect("Whole numbers only" in app and "Capped at bill subtotal." in app and "0%\\u2013100% max." in app, "app.js missing visible inline blur validation notes")
    expect("roundingSurplus" in app and "squadSharesTotal" in app and "coveredByPromo" in app, "app.js missing dynamic rounding surplus or coveredByPromo logic")
    expect("needsZeroShareConfirm" in app and "settledReady" in app and "confirmZeroShareBtn" in app and "setZeroShareConfirmedSig" in app, "app.js missing Fix #1 zero-share confirmation guard or DB persistence call")
    expect("LIVE_ZERO_SHARE_CONFIRM_KEY" not in app and "liveZeroShareConfirmCache" not in app, "app.js must store Live Room zero-share confirmation in Supabase, not sessionStorage")
    expect("setZeroShareConfirmedSig" in supa and "isMissingZeroShareColumnError" in supa, "supabase-client.js missing setZeroShareConfirmedSig or pre-migration column fallback")
    expect(".zero-share-confirm-card" in css and ".zero-share-confirm-btn" in css, "styles.css missing .zero-share-confirm-card styles")
    expect("scroll-margin-top:" in css and ".zero-share-confirm-card," in css, "styles.css missing scroll-margin-top for Review Split / Settle anchors")
    expect("unclaimed item${" not in app and 'sub: "UNCLAIMED ITEMS"' not in app, "app.js must count unclaimed servings, not unclaimed items")
    expect('id="liveStepBannerWrap"' in html and 'id="liveStepBannerBtn"' in html, "index.html missing fixed #liveStepBannerWrap strip above bottom dock")
    expect(".live-step-banner-wrap" in css and ".repay-editing-notice" in css and "body.has-live-step-banner" in css, "styles.css missing fixed Live step banner or repay editing notice styles")
    expect("resolveLiveRoomStepTransition" in app and "getLiveRoomStepBannerInfo" in app and "renderLiveStepBanner" in app and "syncRepayEditingNotice" in app and "Bill is being edited. Amounts may change." in app and "The receipt is being edited" in app, "app.js missing Live Mode navigation state machine, neutral banner, or payment editing notice")
    expect("Rounded up \\u20B10.01" not in app, "app.js must not hardcode Rounded up ₱0.01")
    expect("host_add_participant" in schema and "host_rename_participant" in schema and "host_remove_unclaimed_participant" in schema, "schema.sql missing late-participant Host RPCs")
    expect("getParticipantRemovalGuard" in app and "canManageSquad" in app and "openSquadDialog" in app and "openSquadModalBtn" in app, "app.js missing Manage Squad modal & removal guards")
    expect((ROOT / "tests" / "load-test.mjs").exists(), "Missing tests/load-test.mjs")
    expect("v_current_slots := coalesce(v_current_slots, 0);" in schema, "schema.sql claim_qty_slot missing NULL coalesce guard")
    expect("participants_guard_protected_columns" in schema, "schema.sql missing participants immutability guard trigger")
    expect("rooms_host_expires_updated_idx" in schema and "payments_room_participant_pending_idx" in schema, "schema.sql missing composite scaling indexes")
    expect("file_size_limit = 3145728" in schema, "schema.sql wallet-qrs bucket must enforce 3 MB cap")
    expect("p_batch_limit integer default 50" in schema, "schema.sql purge_expired_rooms must use bounded batches")
    expect('.select("*")' not in supa, "supabase-client.js must not use select(\"*\")")
    expect("ALLOWED_QR_MIMES" in supa and "MAX_QR_UPLOAD_BYTES" in supa, "supabase-client.js missing QR MIME/size validation")
    expect("ALLOWED_QR_MIME_TYPES" in app and "formatFriendlyError(" in app, "app.js missing QR MIME allowlist or error sanitizer")
    expect(not re.search(r'(?:showToast|authSheetNote\s*=|pendingJoinError\s*=)\s*\(?\s*err\.message', app), "app.js must not expose raw err.message to user UI")
    expect("items_cleanup_invalid_claims_after_update" in schema, "schema.sql missing atomic item claim cleanup trigger")
    expect("expires_at <= now()" in schema, "schema.sql missing expired-room claim lock check")
    expect("stripLiveMetadataForOffline" in app and "resetLiveRuntimeState" in app, "app.js missing offline teardown helpers")
    expect("isTayaPickerLocked" in app and "isTayaRerollBlocked" in app and "handleToggleSingleQtyClaim" in app, "app.js missing Taya lock/reroll & single-item claim helpers")
    expect("toggleTayaRerollLockBtn" in app and "deleteLiveRoomBillsBtn" in app and "deleteLiveLobbyBtn" in app, "app.js missing v2.7 reroll unlock & accessible room delete controls")
    expect("billsJoinRoomForm" in app and "inlineTayaHandoffBtn" in app and "payAmountManuallyEdited" in app, "app.js missing v2.7 join-by-code, inline handoff & live pay sync")
    expect("createDemoSession" not in app and "loadDemoBtn" not in app, "app.js must not contain createDemoSession or loadDemoBtn")
    expect('const ONBOARDED_KEY = "receivo_onboarded";' in app and 'id="howItWorksBtn"' in app, "app.js missing receivo_onboarded key or Saved Receipts How it works button")
    expect('id="lobbyHowItWorksBtn"' in app and 'function openGuideDialog()' in app and 'function setGuideStep(' in app, "app.js missing Lobby How it works button or guide step helpers")
    expect('function renderEditSquadButtonHtml(' in app and 'Edit Squad (' in app and 'Squad (' in app and 'Edit or add squad participants (' in app, "app.js missing count-aware Edit Squad / Squad button helper")
    expect('titleEl.textContent = `Edit Squad (${state.participants.length})`;' in app and '+ Add latecomer' in app, "app.js #squadDialog must display Edit Squad (N) title and + Add latecomer input")
    expect("+ Squad</button>" not in app, "Ambiguous '+ Squad' button label must be replaced")
    expect('Add 2+ friends, then tap who paid (Taya).' in app, "app.js missing concise Lobby subtitle")
    expect('Add dishes, then optional fees or promos.' in app, "app.js missing concise Encode Receipt subtitle")
    expect('switch friends above.' in app and 'Everyone&apos;s paid up. Share or start a new bill.' in app, "app.js missing concise Claim & Settle subtitles")
    for eyebrow in ["01 &middot; SQUAD", "02 &middot; TAYA", "03 &middot; ENCODE", "04 &middot; SETTLE"]:
        expect(eyebrow in app, f"app.js missing step eyebrow: {eyebrow}")
    expect("stage-header-bar" not in app and "lobby-header-top" not in app, "Old pinched single-row header classes must be replaced by two-row .stage-header")
    expect('placeholder="Type a friend\'s name (e.g. Carlo)"' in app and '>+ Add</button>' in app, "app.js missing clear Lobby friend placeholder or + Add button")
    guide_fn_body = app[app.index("const GUIDE_STEP_COUNT =") : app.index("/* --- Scoped Add / Manage Squad Modal")]
    for forbidden_call in ["ONBOARDED_KEY", "markOnboarded", "splashOverlay", "openLandingView", "render(", "saveSession"]:
        expect(forbidden_call not in guide_fn_body, f"guide dialog helpers must be non-destructive (found {forbidden_call})")
    bills_how_idx = app.index('if (btn.id === "howItWorksBtn")')
    bills_how_snippet = app[bills_how_idx : bills_how_idx + 140]
    expect("openGuideDialog();" in bills_how_snippet and "openLandingView" not in bills_how_snippet, "Saved Receipts How it works button must open #guideDialog, not #landingView")
    expect('const RELEASE_RESET_KEY = "receivo_release_v";' in app and 'const CURRENT_RELEASE = "2.2";' in app and "runOneTimeReleaseReset();" in app, "app.js missing one-time beta release reset")
    expect("controllerchange" in app and "registration.update()" in app and "isActiveAuthCallbackUrl" in app, "app.js missing guarded SW auto-refresh on controllerchange")
    expect("hasStoredPermanentAuthSession" in supa and "hasStoredPermanentAuthSession" in app, "Missing permanent vs anonymous auth session distinction")
    expect("receipt-ready-card" in app and "export-progress-box" in app and "export-locked-box" not in app, "app.js must use enabled export-progress-box instead of disabled export-locked-box")
    expect("PENDING COLLECTION" in app and "UNCLAIMED ITEMS" in app and "IN PROGRESS" in app, "app.js missing pre-settlement export status markers")
    expect("Same Squad, Next Round" in app and "Auto-saved to Saved Receipts" in app and "Saved in Live Tabs" in app, "app.js missing post-settlement exit buttons or status copy")
    expect("handleSettledBackToLobby" in app and "handleShareSettledReceipt" in app and "canUseNativeShare" in app, "app.js missing settled exit or Web Share API handlers")
    expect("Receipt Settled" in app and "is-settled-offline" in app and "isSessionSettled" in app, "app.js missing settled header copy or Go Live auto-hide")
    expect("shouldShowLandingOnBoot" in app and "hasExistingLocalReceiptData" in app and "hasLandingBypassParams" in app and "handleJoinFromLanding" in app, "app.js missing strict onboarding bypass helpers")
    expect("if (delErr) throw delErr" in supa, "supabase-client.js upsertItem must check claim delete error")

    # 4. Template XSS & security headers
    expect(
        not re.findall(r'src="\$\{(?:safeQr|activeQrUrl|sanitizeDataImageUrl)', app),
        "Found unescaped QR src attribute interpolation in app.js",
    )
    expect("headers" in vercel and len(vercel["headers"]) >= 2, "vercel.json missing security headers")
    header_keys = {h["key"] for rule in vercel["headers"] for h in rule.get("headers", [])}
    for req_hdr in [
        "Content-Security-Policy",
        "X-Content-Type-Options",
        "X-Frame-Options",
        "Referrer-Policy",
        "Permissions-Policy",
        "Cache-Control",
    ]:
        expect(req_hdr in header_keys, f"vercel.json missing header: {req_hdr}")

    # 5. CSS integrity, tokens, iOS zoom guard, motion & WCAG AA contrast
    expect(css.count("{") == css.count("}"), "Unbalanced braces in styles.css")
    expect(re.search(r"\[hidden\]\s*\{\s*display:\s*none\s*!important;", css) is not None, "styles.css must enforce [hidden] { display: none !important; }")
    expect("--border-hairline:" in css and "--border-strong:" in css, "Missing CSS border tokens")
    expect("@media (prefers-reduced-motion: reduce)" in css, "Missing prefers-reduced-motion rules")
    expect(
        re.search(r"\.identity-strip-select\s*\{[^}]*font-size:\s*16px", css, re.S) is not None,
        ".identity-strip-select must use font-size: 16px to prevent iOS Safari zoom",
    )
    expect(
        re.search(r"\.bills-join-code-input\s*\{[^}]*font-size:\s*16px", css, re.S) is not None,
        ".bills-join-code-input must use font-size: 16px to prevent iOS Safari zoom",
    )
    expect(
        re.search(r"\.role-select-wrap\s*\{[^}]*max-width:\s*none", css, re.S) is not None,
        "styles.css must remove restrictive max-width on .role-select-wrap"
    )
    expect(
        re.search(r"\.role-bar\.is-settled-offline\s+\.role-select-wrap\s*\{[^}]*max-width:\s*none", css, re.S) is not None,
        "styles.css must expand .role-select-wrap when settled offline",
    )
    expect(
        ".field-note {" in css and "@media (max-width: 380px)" in css and "@media (max-width: 360px)" in css,
        "styles.css missing .field-note or <=380px/<=360px responsive fixes",
    )
    expect(".export-progress-box" in css and ".export-locked-box" not in css, "styles.css must replace .export-locked-box with .export-progress-box")
    expect(
        re.search(r"\.export-exit-btn\s*\{[^}]*min-height:\s*44px", css, re.S) is not None,
        ".export-exit-btn must keep 44px+ touch targets",
    )
    expect(
        re.search(r"\.squad-rename-input\s*\{[^}]*font-size:\s*16px", css, re.S) is not None,
        ".squad-rename-input must use font-size: 16px to prevent iOS Safari zoom",
    )
    expect(
        re.search(r"\.squad-trigger-btn\s*\{[^}]*min-height:\s*42px", css, re.S) is not None
        and "font-variant-numeric: tabular-nums" in css,
        ".squad-trigger-btn must keep 42px touch target and tabular-nums",
    )
    expect('Everyone on their own phone? <button type="button" id="goLiveLobbyBtn" class="lobby-live-link">' in app, "Lobby Go Live cue must be a quiet muted link below squad list, not an orange banner button")
    expect("Everyone on their own phone?</span>" not in app, "Redundant orange Go Live banner must be removed from Lobby top")
    expect("is-viewer-hidden" in app and "is-viewer-hidden" in css, "Top role bar must hide Viewing as when in Lobby / no squad")
    expect(
        ".guide-dialog:focus {" in css and ".dialog-close-btn:focus:not(:focus-visible)" in css and ".guide-tab:focus:not(:focus-visible)" in css and ".how-it-works-pill:focus:not(:focus-visible)" in css,
        "styles.css missing :focus-visible guards on dialog close, guide tabs, and How it works pill",
    )
    expect(".dock-model" not in css, "Removed .dock-model styles must be cleaned from styles.css")
    expect(".how-it-works-pill" in css and ".stage-header-row" in css and ".stage-eyebrow" in css and ".subcopy-anchor" in css, "styles.css missing two-row header, eyebrow, or How it works pill styles")
    for removed_dot in ["stage-eyebrow-dot", "go-live-dot", "role-led", "live-status-dot"]:
        expect(removed_dot not in html and removed_dot not in css and removed_dot not in app, f"Removed decorative dot class still present: {removed_dot}")
    expect(".toast::before" not in css, "Removed decorative toast dot must not be present in styles.css")
    expect("Waiting for Host or Taya to spin." not in app, "Old 'Waiting for Host or Taya to spin.' wording must be removed")
    expect("Only the Host or current Taya can" not in app, "Old 'Only the Host or current Taya can...' messages must be updated")
    expect("Waiting for Host to spin" in app, "app.js must show 'Waiting for Host to spin'")
    expect("Not picked yet" in app, "app.js must show 'Not picked yet' for non-Hosts before Taya is picked")
    expect("is the Taya." in app, "app.js must show '[name] is the Taya.' for non-Hosts after Taya is picked")
    expect("autoMovedToSettle" not in app and "autoMovedToRoulette" in app, "app.js must auto-move only on Roulette with empty tayaId, never Claim & Settle")
    expect("broadcastRouletteSpin" in supa and "broadcastRouletteSpin" in app and '"roulette_spin"' in supa, "Live Mode Roulette spin broadcast must use existing Realtime channel")
    expect('const CACHE_NAME = "receivo-shell-v2-26";' in sw, "sw.js CACHE_NAME must be bumped to receivo-shell-v2-26")
    expect("Only the Host can spin Roulette in Live mode." in app, "app.js must enforce Host-only Roulette spin message")
    expect("Only the Host can pick Taya in Live mode." in app, "app.js must enforce Host-only direct-pick Taya message")

    # WCAG AA contrast checks for muted helper text & guide visual preview elements
    muted_pairs = [
        ("muted helper on paper", "#57534a", "#f8f6f1"),
        ("muted helper on white card", "#57534a", "#ffffff"),
        ("muted helper on tinted panel", "#57534a", "#f0ede5"),
        ("guide callout chip", "#9f300c", "#fff4ef"),
        ("field validation note on paper", "#9f300c", "#f8f6f1"),
        ("field validation note on tinted panel", "#9f300c", "#f0ede5"),
        ("png pending banner", "#9f300c", "#fff1e8"),
        ("zero-share confirm title", "#8a4b04", "#fff7ed"),
        ("guide libre badge", "#146c42", "#e5f4ec"),
        ("guide exempt badge", "#4c4942", "#e7e2d7"),
        ("guide exempt name", "#57534a", "#f3f0e9"),
        ("guide dark settled pill", "#34d389", "#1c1b19"),
        ("guide live dark badge", "#ffc7b3", "#3d1c11"),
        ("guide live dark sub", "#c5bfb4", "#131210"),
        ("guide live dark desc", "#ece8de", "#131210"),
        ("guide mini add btn", "#ffffff", "#c83d13"),
        ("guide inactive tab", "#4c4942", "#f0ede5"),
        ("guide active tab", "#f8f6f1", "#151514"),
    ]
    for label, fg, bg in muted_pairs:
        cr = contrast_ratio(fg, bg)
        expect(cr >= 4.5, f"{label} contrast {cr:.2f}:1 < 4.5:1 ({fg} on {bg})")

    m_orange = re.search(r"--accent-orange-btn:\s*(#[0-9a-fA-F]{6})", css)
    m_green = re.search(r"--accent-green-text:\s*(#[0-9a-fA-F]{6})", css)
    expect(m_orange is not None and m_green is not None, "Missing accent contrast tokens")
    orange_cr = contrast_ratio(m_orange.group(1), "#ffffff")
    green_cr = contrast_ratio(m_green.group(1), "#f8f6f1")
    expect(orange_cr >= 4.5, f"Orange button contrast {orange_cr:.2f}:1 < 4.5:1")
    expect(green_cr >= 4.5, f"Green text contrast {green_cr:.2f}:1 < 4.5:1")

    # 6. Secret-leak guard across repository files
    secret_patterns = [
        ("sb_secret", re.compile(r"sb_secret_[A-Za-z0-9_-]+")),
        ("jwt", re.compile(r"eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}")),
        ("private_key", re.compile(r"BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY")),
        ("cron_secret_literal", re.compile(r"x-cron-secret[\"'\s:=]+[A-Za-z0-9_-]{12,}", re.I)),
    ]
    for p in sorted(ROOT.rglob("*")):
        if ".git" in p.parts or p.is_dir() or p.suffix in {".png", ".jpg", ".ico"} or p.name == ".DS_Store":
            continue
        if p == pathlib.Path(__file__).resolve():
            continue
        text = p.read_text(encoding="utf-8", errors="ignore")
        for sname, srx in secret_patterns:
            expect(srx.search(text) is None, f"Potential secret ({sname}) found in {p.relative_to(ROOT)}")

    print(
        f"[PASS] Static, linkage, security & WCAG checks ({checks} assertions; "
        f"orange={orange_cr:.2f}:1, green={green_cr:.2f}:1)"
    )
    return checks


def run_js_suite(runtime_kind: str, runtime_bin: str) -> int:
    app_src = (ROOT / "app.js").read_text(encoding="utf-8")
    supa_src = (ROOT / "supabase-client.js").read_text(encoding="utf-8")
    qr_src = (ROOT / "qr-svg.js").read_text(encoding="utf-8")
    cfg_src = (ROOT / "config.js").read_text(encoding="utf-8")
    sw_src = (ROOT / "sw.js").read_text(encoding="utf-8")

    block1 = app_src[app_src.index("const SAFE_DATA_IMAGE_RE =") : app_src.index("function readRoomParamFromUrl(")]
    block2 = app_src[app_src.index("function makeId(") : app_src.index("function runOneTimeReleaseReset(")]
    reset_block = app_src[app_src.index("function runOneTimeReleaseReset(") : app_src.index("runOneTimeReleaseReset();")]
    auth_cb_block = app_src[app_src.index("function isActiveAuthCallbackUrl(") : app_src.index('if (\n  typeof navigator !== "undefined" &&\n  "serviceWorker" in navigator')]
    lock_block = app_src[app_src.index("const inFlightActions = new Set();") : app_src.index("function flashButtonCopied(")]
    helper_block = app_src[app_src.index("function escapeHtml(") : app_src.index("function getParticipant(")]
    strip_block = app_src[app_src.index("function stripLiveMetadataForOffline(") : app_src.index("function resetLiveRuntimeState(")]
    taya_lock_block = app_src[app_src.index("function hasActivePayments(") : app_src.index("function requestRouletteSpin(")]
    roulette_engine_block = app_src[app_src.index("function cancelRouletteSpin(") : app_src.index("function hasActivePayments(")]
    roulette_actions_block = app_src[app_src.index("function requestRouletteSpin(") : app_src.index("/* --------------------------------------------------------------------------\n   6. Stage 3 Actions:")]
    totals_ledger_block = app_src[app_src.index("function renderTotalsLedgerHtml(") : app_src.index("function updateEncodeTotalsUI(")]
    roulette_render_block = app_src[app_src.index("function renderRouletteStage(") : app_src.index("function renderPendingTayaHandoffBannerHtml(")]
    taya_entry_render_block = app_src[app_src.index("function renderTayaEntryStage(") : app_src.index("function renderGuestUpgradeStripHtml(")]
    settled_check_block = app_src[app_src.index("function isSessionSettled(") : app_src.index("function renderRoleBar(")]
    squad_guard_block = app_src[app_src.index("function isLiveMode(") : app_src.index("function isActualTaya(")]
    settle_helpers_block = (
        app_src[app_src.index("function getParticipant(") : app_src.index("function isLiveMode(")]
        + "\n"
        + app_src[app_src.index("function isActualTaya(") : app_src.index("function detectInAppWebView(")]
        + "\n"
        + app_src[app_src.index("function getStatusBadgeMeta(") : app_src.index("function openCopyFallbackDialog(")]
        + "\n"
        + app_src[app_src.index("function renderPendingTayaHandoffBannerHtml(") : app_src.index("function renderEditSquadButtonHtml(")]
    )
    settle_render_block = app_src[app_src.index("function renderGuestUpgradeStripHtml(") : app_src.index("function bindLobbyEvents(")]
    stamp_dock_block = app_src[app_src.index("function getStampInfo(") : app_src.index("/* --------------------------------------------------------------------------\n   9. Rendering")]
    scroll_anchor_block = app_src[app_src.index("function findClaimSettleAnchorElement(") : app_src.index("function render(options = {}) {")]
    live_banner_chrome_block = app_src[app_src.index("function syncRepayEditingNotice(") : app_src.index("function renderChrome(")]
    schedule_sync_block = app_src[app_src.index("function scheduleLiveRoomFieldsSync(") : app_src.index("function formatReceiptDate(")]
    defer_render_block = app_src[app_src.index("function handlePayMethodSelectChange(") : app_src.index("async function enterLiveRoom(")]
    goto_stage_block = app_src[app_src.index("function goToStage(") : app_src.index("function initEventListeners(")]
    guide_dialog_block = app_src[app_src.index("const GUIDE_STEP_COUNT =") : app_src.index("/* --- Scoped Add / Manage Squad Modal")]
    squad_btn_block = app_src[app_src.index("function renderEditSquadButtonHtml(") : app_src.index("function renderTayaEntryStage(")]
    archive_block = app_src[app_src.index("function cleanupLegacyRecentKey()") : app_src.index("  load(options = {}) {")] + "};"
    onboard_keys_block = app_src[app_src.index("const STORAGE_KEY =") : app_src.index("const MAX_QR_FILE_BYTES =")]
    onboard_block = app_src[app_src.index("function hasOnboarded(") : app_src.index("function openLandingView(")]

    suite_js = f"""
const _log = (typeof console !== "undefined" && typeof console.log === "function")
  ? (...args) => console.log(...args)
  : (...args) => print(...args);

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {{
  try {{
    const res = fn();
    if (res && typeof res.then === "function") {{
      return res.then(() => {{
        passed += 1;
      }}, (err) => {{
        failed += 1;
        failures.push(name + " -> " + (err && err.message ? err.message : String(err)));
      }});
    }}
    passed += 1;
  }} catch (err) {{
    failed += 1;
    failures.push(name + " -> " + (err && err.message ? err.message : String(err)));
  }}
}}

function eq(a, b, msg) {{
  if (a !== b) throw new Error((msg || "eq") + ": expected " + JSON.stringify(b) + ", got " + JSON.stringify(a));
}}
function ok(cond, msg) {{
  if (!cond) throw new Error(msg || "expected truthy");
}}

// Minimal URL, URLSearchParams, window, localStorage & fetch shims for both Node and JSC
var URLSearchParams = globalThis.URLSearchParams || function(search) {{
  var map = {{}};
  String(search || "").replace(/^\\?/, "").split("&").forEach(function(part) {{
    if (!part) return;
    var idx = part.indexOf("=");
    var k = decodeURIComponent(idx >= 0 ? part.slice(0, idx) : part);
    var v = decodeURIComponent(idx >= 0 ? part.slice(idx + 1) : "");
    map[k] = v;
  }});
  this.get = function(k) {{ return Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null; }};
  this.has = function(k) {{ return Object.prototype.hasOwnProperty.call(map, k); }};
}};
var URL = globalThis.URL || function(href) {{
  var m = String(href).match(/^(https?:)\\/\\/([^/?#]+)([^?#]*)(\\?[^#]*)?(#.*)?$/);
  if (!m) throw new Error("Invalid URL: " + href);
  this.protocol = m[1];
  this.hostname = m[2].split(":")[0];
  this.origin = m[1] + "//" + m[2];
  this.pathname = m[3] || "/";
  this.search = m[4] || "";
  this.hash = m[5] || "";
  this.href = href;
  this.toString = function() {{ return this.href; }};
}};
var window = {{ location: {{ href: "https://receivo.app/", search: "", hash: "" }} }};
globalThis.window = window;

var localStorageStore = {{}};
var localStorage = {{
  get length() {{ return Object.keys(localStorageStore).length; }},
  key: function(i) {{ var keys = Object.keys(localStorageStore); return i >= 0 && i < keys.length ? keys[i] : null; }},
  getItem: function(k) {{ return Object.prototype.hasOwnProperty.call(localStorageStore, k) ? localStorageStore[k] : null; }},
  setItem: function(k, v) {{ localStorageStore[k] = String(v); }},
  removeItem: function(k) {{ delete localStorageStore[k]; }}
}};
globalThis.localStorage = localStorage;

var fetchCalls = [];
var fetchImpl = function(url, opts) {{
  fetchCalls.push({{ url, opts }});
  return Promise.resolve({{
    ok: true,
    status: 200,
    blob: function() {{ return Promise.resolve({{ type: "image/jpeg", size: 120 }}); }},
    json: function() {{ return Promise.resolve({{ ok: true, deletedRooms: 1, removedFiles: 2 }}); }}
  }});
}};
var fetch = function(url, opts) {{ return fetchImpl(url, opts); }};
globalThis.fetch = fetch;

{cfg_src}
{qr_src}
{supa_src}
{block1}
{block2}
{lock_block}
{helper_block}
{strip_block}
var tayaRerollUnlocked = false;
var hostEmergencyEditMode = false;
{taya_lock_block}
{settled_check_block}
var authUser = null;
var SessionStore = {{
  isLive: function(s) {{ return Boolean(s && s.sessionMode === "cloud-room" && s.liveRoomId); }},
  adapters: {{
    cloud: {{
      fetchRoom: function() {{ return Promise.resolve(null); }},
      reassignTaya: function(roomId, participantId, clearPayments) {{
        testReassignTayaCalls.push({{ roomId: roomId, participantId: participantId, clearPayments: Boolean(clearPayments) }});
        return Promise.resolve({{ ok: true }});
      }},
      broadcastRouletteSpin: function(roomId, payload) {{
        testBroadcastSpinCalls.push({{ roomId: roomId, payload: payload }});
        return Promise.resolve(true);
      }}
    }},
    local: {{ load: function() {{ return createBlankSession(); }} }}
  }}
}};
{squad_guard_block}
{guide_dialog_block}
var state = null;
var liveConnectionStatus = "connected";
var pendingJoinLookup = null;
var pendingJoinLoading = false;
var pendingJoinError = "";
var pendingAutoAdvanceStep = null;
var localNavEpoch = 0;
var pendingStepWrites = 0;
var liveRefreshInFlight = false;
var liveRefreshQueued = false;
var lastSyncedRoomStep = null;
var lastLiveRefreshCompletedAt = 0;
var roomFieldSyncTimer = null;
var renamingParticipantId = null;
var pendingConfirms = new Set();
var isWalletFormOpen = false;
var savedWalletsCache = [];
var editingWalletId = null;
var walletDraft = {{ label: "", accountDetails: "", feeTag: "", qrDataUrl: "", qrStoragePath: null }};
var walletFormError = "";
var isCompressingQr = false;
var saveWalletToProfile = false;
var payDraftViewerId = null;
var payAmountDraft = "";
var payAmountManuallyEdited = false;
var payMethodDraft = "GCash";
var payRefDraft = "";
var payFormError = "";
var isSummaryCopiedStamp = false;
var SPIN_RECONCILE_DELAY_MS = 1200;
var isSpinning = false;
var isBroadcastSpin = false;
var spinTimer = null;
var spinReconcileTimer = null;
var spinPendingFreshState = null;
var liveRenderDeferred = false;
var liveDeferredPopStamp = false;
var deferredBlurTarget = null;
var testRenderSpy = null;
var testToasts = [];
var testBroadcastSpinCalls = [];
var testReassignTayaCalls = [];
var SoundFX = {{ playWinChime: function() {{}}, playClick: function() {{}}, playRouletteTick: function() {{}} }};
var editingItemId = null;
var itemDraft = {{ name: "", qty: "1", price: "", splitMode: "qty" }};
var itemFormError = "";
var qtyValidationNote = "";
var taxValidationNote = "";
var serviceValidationNote = "";
var flatFeeValidationNote = "";
var discountValidationNote = "";
var quickEqualDraft = "";
var testReducedMotion = true;
function confirmTap(_key, _msg, onConfirm) {{ if (typeof onConfirm === "function") onConfirm(); }}
function render(opts) {{ if (typeof testRenderSpy === "function") testRenderSpy(opts); }}
function renderDock() {{}}
function renderChrome() {{}}
function renderInviteDialogBody() {{}}
function renderSquadDialogBody() {{}}
function unsubscribeLiveRoom() {{}}
function leaveLiveRoomToPassAround() {{}}
function transitionToStage(stage) {{ state.currentStep = stage; render(); }}
function showToast(msg, tone) {{ testToasts.push({{ msg: msg, tone: tone || "info" }}); }}
function getDefaultPayMethodForWallet() {{ return "GCash"; }}
function canUseNativeShare() {{ return false; }}
function prefersReducedMotion() {{ return testReducedMotion; }}
{settle_helpers_block}
{roulette_engine_block}
{roulette_actions_block}
{totals_ledger_block}
{schedule_sync_block}
{squad_btn_block}
{roulette_render_block}
{taya_entry_render_block}
{stamp_dock_block}
{settle_render_block}
{live_banner_chrome_block}
{scroll_anchor_block}
{defer_render_block}
{goto_stage_block}
{onboard_keys_block}
{archive_block}
{reset_block}
{onboard_block}
{auth_cb_block}

function makeSession(o) {{
  return Object.assign({{
    id: "bill_test", roomCode: "RCV-TEST", title: "Test", currentStep: "claiming-settle",
    tayaId: "p1", activeViewerId: "p1", taxPercent: 0, serviceChargePercent: 0, flatFee: 0,
    discountType: "fixed", discountValue: 0,
    participants: [{{ id: "p1", name: "Alex", isLibre: false }}, {{ id: "p2", name: "Sam", isLibre: false }}],
    items: [], payments: [], tayaWallets: []
  }}, o || {{}});
}}

// === A. UNIT & EDGE-CASE TESTS ===
test("U01 roundUpCentavo handles exact, repeating, 0, negative, NaN, Infinity", () => {{
  eq(roundUpCentavo(100), 100);
  eq(roundUpCentavo(33.3333333), 33.34);
  eq(roundUpCentavo(0.001), 0.01);
  eq(roundUpCentavo(0), 0);
  eq(roundUpCentavo(-50), 0);
  eq(roundUpCentavo(NaN), 0);
  eq(roundUpCentavo(Infinity), 0);
  eq(roundUpCentavo(-Infinity), 0);
}});

test("U02 computeBillTotals clamps negative & invalid inputs safely", () => {{
  var t = computeBillTotals(makeSession({{
    taxPercent: -10, serviceChargePercent: NaN, flatFee: -50,
    discountType: "fixed", discountValue: 999999,
    items: [{{ id: "i1", name: "Free", qty: 1, price: -20, splitMode: "qty", claims: [] }}, {{ id: "i2", name: "Drink", qty: 1, price: 100, splitMode: "qty", claims: [] }}]
  }}));
  eq(t.billSubtotal, 100);
  eq(t.totalTax, 0);
  eq(t.totalService, 0);
  eq(t.flatFee, 0);
  eq(t.discountAmount, 100);
  eq(t.grandTotal, 0);
}});

test("U03 penny split (0.01 across 3 people rounds up cleanly without NaN)", () => {{
  var r = calculateShares(makeSession({{
    participants: [{{ id: "p1", name: "A", isLibre: false }}, {{ id: "p2", name: "B", isLibre: false }}, {{ id: "p3", name: "C", isLibre: false }}],
    items: [{{ id: "i1", name: "Candy", qty: 1, price: 0.01, splitMode: "shared", claims: [{{ participantId: "p1", slots: 1 }}, {{ participantId: "p2", slots: 1 }}, {{ participantId: "p3", slots: 1 }}] }}]
  }}));
  eq(r.sharesById.get("p1").totalOwed, 0.01);
  eq(r.sharesById.get("p2").totalOwed, 0.01);
  eq(r.sharesById.get("p3").totalOwed, 0.01);
}});

test("U04 large bill (999,999.99) preserves centavo precision", () => {{
  var r = calculateShares(makeSession({{
    items: [{{ id: "i1", name: "Banquet", qty: 2, price: 999999.99, splitMode: "qty", claims: [{{ participantId: "p1", slots: 1 }}, {{ participantId: "p2", slots: 1 }}] }}]
  }}));
  eq(r.sharesById.get("p1").totalOwed, 500000);
  eq(r.sharesById.get("p2").totalOwed, 500000);
}});

test("U05 normalize recovers corrupted localStorage object cleanly", () => {{
  var corrupted = {{
    title: "   ",
    roomCode: "",
    sessionMode: "evil",
    currentStep: "claiming-settle",
    tayaId: "ghost_id",
    selectedWalletId: "ghost_wallet",
    taxPercent: 999,
    serviceChargePercent: -5,
    flatFee: -10,
    discountType: "percent",
    discountValue: 400,
    participants: [{{ id: "p1", name: "Alex", isLibre: true }}, {{ id: "p2", name: "Sam", isLibre: true }}],
    items: [{{ id: "i1", name: "Dish", qty: 0, price: -50, splitMode: "weird", claims: [{{ participantId: "ghost", slots: 2 }}, {{ participantId: "p1", slots: 0 }}] }}],
    payments: [{{ id: "pay1", fromParticipantId: "ghost", amount: 50, status: "verified" }}, {{ id: "pay2", fromParticipantId: "p2", kind: "unknown", amount: 50, status: "verified" }}],
    tayaWallets: [{{ id: "w1", label: "GCash", accountDetails: "0917", qrDataUrl: "javascript:alert(1)" }}]
  }};
  var n = normalize(corrupted);
  eq(n.title, "Barkada Receipt");
  ok(n.roomCode.startsWith("RCV-"));
  eq(n.sessionMode, "pass-around");
  eq(n.taxPercent, 100);
  eq(n.serviceChargePercent, 0);
  eq(n.flatFee, 0);
  eq(n.discountValue, 100);
  eq(n.participants[0].isLibre, false, "all-libre forced first payer");
  eq(n.tayaId, null, "ghost taya cleared");
  eq(n.currentStep, "roulette", "demoted from claiming-settle because tayaId is null");
  eq(n.items[0].splitMode, "qty");
  eq(n.items[0].qty, 1);
  eq(n.items[0].price, 0);
  eq(n.items[0].claims.length, 0);
  eq(n.payments.length, 1);
  eq(n.payments[0].kind, "payment");
  eq(n.tayaWallets[0].qrDataUrl, "");
  eq(n.selectedWalletId, "w1");
}});

test("U06 refund exceeds paid amount clamps verifiedPaid at 0 (no negative paid)", () => {{
  var r = calculateShares(makeSession({{
    items: [{{ id: "i1", name: "Dish", qty: 1, price: 200, splitMode: "shared", claims: [{{ participantId: "p1", slots: 1 }}, {{ participantId: "p2", slots: 1 }}] }}],
    payments: [
      {{ id: "pay1", fromParticipantId: "p2", kind: "payment", amount: 100, method: "GCash", status: "verified" }},
      {{ id: "pay2", fromParticipantId: "p2", kind: "refund", amount: 150, method: "Cash", status: "verified" }}
    ]
  }}));
  eq(r.sharesById.get("p2").verifiedPaid, 0);
  eq(r.sharesById.get("p2").remaining, 100);
}});

test("U07 multiple payments + partial refund + reverse order all net accurately", () => {{
  var r = calculateShares(makeSession({{
    items: [{{ id: "i1", name: "Dish", qty: 1, price: 200, splitMode: "shared", claims: [{{ participantId: "p1", slots: 1 }}, {{ participantId: "p2", slots: 1 }}] }}],
    payments: [
      {{ id: "r1", fromParticipantId: "p2", kind: "refund", amount: 30, method: "Cash", status: "verified" }},
      {{ id: "p1", fromParticipantId: "p2", kind: "payment", amount: 80, method: "GCash", status: "verified" }},
      {{ id: "r2", fromParticipantId: "p2", kind: "refund", amount: 20, method: "Cash", status: "verified" }},
      {{ id: "p2", fromParticipantId: "p2", kind: "payment", amount: 70, method: "Maya", status: "verified" }}
    ]
  }}));
  eq(r.sharesById.get("p2").verifiedPaid, 100);
  eq(r.sharesById.get("p2").overpaid, 0);
  eq(r.sharesById.get("p2").status, "settled");
  eq(r.allSettled, true);
}});

test("U08 zero-price free item does not cause division-by-zero in proportional charges", () => {{
  var r = calculateShares(makeSession({{
    taxPercent: 12, serviceChargePercent: 10, flatFee: 50,
    items: [{{ id: "i1", name: "Complimentary Dessert", qty: 1, price: 0, splitMode: "shared", claims: [{{ participantId: "p1", slots: 1 }}, {{ participantId: "p2", slots: 1 }}] }}]
  }}));
  ok(Number.isFinite(r.sharesById.get("p1").totalOwed));
  eq(r.sharesById.get("p1").totalOwed, 25);
  eq(r.sharesById.get("p2").totalOwed, 25);
}});

test("U09 getInitials handles empty, single, multi-word, extra spaces", () => {{
  eq(getInitials(""), "?");
  eq(getInitials("   "), "?");
  eq(getInitials("Alex"), "AL");
  eq(getInitials("Juan Dela Cruz"), "JC");
  eq(getInitials("  sam   lee  "), "SL");
}});

test("U10 centavo boundary: 0.01 share is unpaid, 0.01 paid is partial, pending on 0 owed is pending", () => {{
  var r1 = calculateShares(makeSession({{
    participants: [{{ id: "p1", name: "A", isLibre: false }}, {{ id: "p2", name: "B", isLibre: false }}, {{ id: "p3", name: "C", isLibre: false }}],
    items: [{{ id: "i1", name: "Candy", qty: 1, price: 0.01, splitMode: "shared", claims: [{{ participantId: "p1", slots: 1 }}, {{ participantId: "p2", slots: 1 }}, {{ participantId: "p3", slots: 1 }}] }}]
  }}));
  eq(r1.sharesById.get("p2").status, "unpaid");
  eq(r1.allSettled, false);

  var r2 = calculateShares(makeSession({{
    items: [{{ id: "i1", name: "Snack", qty: 1, price: 10, splitMode: "qty", claims: [{{ participantId: "p2", slots: 1 }}] }}],
    payments: [{{ id: "pay1", fromParticipantId: "p2", amount: 0.01, method: "Cash", status: "verified" }}]
  }}));
  eq(r2.sharesById.get("p2").status, "partial");

  var r3 = calculateShares(makeSession({{
    items: [{{ id: "i1", name: "Solo", qty: 1, price: 100, splitMode: "qty", claims: [{{ participantId: "p1", slots: 1 }}] }}],
    payments: [{{ id: "pay1", fromParticipantId: "p2", amount: 50, method: "GCash", status: "pending" }}]
  }}));
  eq(r3.sharesById.get("p2").status, "pending");
  eq(r3.allSettled, false);
}});

test("U11 normalize clamps over-claimed qty slots & deduplicates claimers", () => {{
  var cleaned = normalize(makeSession({{
    items: [{{
      id: "i1", name: "Steak", qty: 2, price: 200, splitMode: "qty",
      claims: [
        {{ participantId: "p1", slots: 2 }},
        {{ participantId: "p1", slots: 1 }},
        {{ participantId: "p2", slots: 3 }}
      ]
    }}]
  }}));
  var sumSlots = cleaned.items[0].claims.reduce((s, c) => s + c.slots, 0);
  eq(sumSlots, 2, "total qty slots clamped to item.qty");
  var res = calculateShares(cleaned);
  eq(res.sharesById.get("p1").totalOwed, 200);
  eq(res.sharesById.get("p2").totalOwed, 0);
}});

test("U12 stripLiveMetadataForOffline strips cloud session & signed QR URLs cleanly", () => {{
  var live = makeSession({{
    sessionMode: "cloud-room",
    liveRoomId: "room-uuid-1",
    rawRoomCode: "ABC123",
    ownerUserId: "u1",
    hostUid: "u1",
    tayaUid: "u2",
    myParticipantId: "p1",
    claimsLocked: true,
    participants: [{{ id: "p1", name: "Alex", isLibre: false, userId: "u1" }}],
    tayaWallets: [{{ id: "w1", label: "GCash", accountDetails: "0917", feeTag: "0 FEE", qrStoragePath: "rooms/r1/a.jpg", qrDataUrl: "https://example.com/signed" }}]
  }});
  var off = stripLiveMetadataForOffline(live);
  eq(off.sessionMode, "pass-around");
  eq(off.liveRoomId, null);
  eq(off.hostUid, null);
  eq(off.claimsLocked, false);
  eq(off.participants[0].userId, null);
  eq(off.tayaWallets[0].qrStoragePath, null);
  eq(off.tayaWallets[0].qrDataUrl, "");
}});

test("U13 isTayaPickerLocked allows reroll until claims or active payments exist & respects unlock toggle", () => {{
  tayaRerollUnlocked = false;
  hostEmergencyEditMode = false;
  eq(isTayaPickerLocked(makeSession({{ tayaId: null, items: [], payments: [] }})), false);
  eq(isTayaPickerLocked(makeSession({{ tayaId: "p1", items: [], payments: [] }})), false);
  // Encoded items with zero claims still allow free rerolling
  eq(isTayaPickerLocked(makeSession({{ tayaId: "p1", items: [{{ id: "i1", name: "Ramen", qty: 1, price: 125, splitMode: "qty", claims: [] }}], payments: [] }})), false);
  // Once any item is claimed, Taya auto-locks against accidental re-spins
  var claimedSess = makeSession({{ tayaId: "p1", items: [{{ id: "i1", name: "Ramen", qty: 1, price: 125, splitMode: "qty", claims: [{{ participantId: "p2", slots: 1 }}] }}], payments: [] }});
  eq(isTayaPickerLocked(claimedSess), true);
  eq(isTayaRerollBlocked(claimedSess), true);
  // Intentional Unlock Reroll unblocks Stage 2 without mutating auto-lock predicate
  tayaRerollUnlocked = true;
  eq(isTayaRerollBlocked(claimedSess), false);
  tayaRerollUnlocked = false;
  // Pending/verified payments lock Taya; voided/declined payments do not
  eq(isTayaPickerLocked(makeSession({{ tayaId: "p1", items: [], payments: [{{ id: "pay1", fromParticipantId: "p2", amount: 50, status: "pending" }}] }})), true);
  eq(isTayaPickerLocked(makeSession({{ tayaId: "p1", items: [], payments: [{{ id: "pay1", fromParticipantId: "p2", amount: 50, status: "voided" }}] }})), false);
  eq(isTayaPickerLocked(makeSession({{ tayaId: "p1", items: [], payments: [{{ id: "pay1", fromParticipantId: "p2", amount: 50, status: "declined" }}] }})), false);
}});

test("U14 shouldShowLandingOnBoot enforces strict first-visit & URL/storage/auth bypass rules", () => {{
  var resetStore = function() {{
    Object.keys(localStorageStore).forEach(function(k) {{ delete localStorageStore[k]; }});
  }};
  resetStore();
  // Fresh incognito on / -> shows landing
  eq(shouldShowLandingOnBoot("", ""), true);
  // Bypass URL params always skip landing
  eq(shouldShowLandingOnBoot("?room=8CK7U2", ""), false);
  eq(shouldShowLandingOnBoot("?room=RCV-842", ""), false);
  eq(shouldShowLandingOnBoot("?app=1", ""), false);
  eq(shouldShowLandingOnBoot("?golive=1", ""), false);
  eq(shouldShowLandingOnBoot("?code=oauth123", ""), false);
  eq(shouldShowLandingOnBoot("", "#access_token=abc"), false);
  eq(shouldShowLandingOnBoot("", "#refresh_token=xyz"), false);
  eq(shouldShowLandingOnBoot("", "#type=magiclink"), false);
  // receivo_onboarded = 1 skips landing
  localStorage.setItem("receivo_onboarded", "1");
  eq(shouldShowLandingOnBoot("", ""), false);
  resetStore();
  // Any local receipt key (current or legacy) skips landing
  ["receivo_v1_4_session", "receivo_v1_2_session"].forEach(function(k) {{
    resetStore();
    localStorage.setItem(k, '{{"id":"b1"}}');
    eq(shouldShowLandingOnBoot("", ""), false, "should bypass for " + k);
  }});
  ["receivo_v1_4_archive", "receivo_v1_2_archive"].forEach(function(k) {{
    resetStore();
    localStorage.setItem(k, '[{{"id":"b1"}}]');
    eq(shouldShowLandingOnBoot("", ""), false, "should bypass for " + k);
  }});
  // Leftover anonymous guest auth session MUST STILL show landing on bare /
  resetStore();
  var sbRef = new URL(window.RECEIVO_CONFIG.SUPABASE_URL).hostname.split(".")[0];
  localStorage.setItem("sb-" + sbRef + "-auth-token", JSON.stringify({{ access_token: "t", user: {{ id: "anon1", is_anonymous: true }} }}));
  eq(window.ReceivoCloud.hasStoredPermanentAuthSession(), false, "anonymous guest is not a permanent Host");
  eq(shouldShowLandingOnBoot("", ""), true, "returning anonymous QR guest still sees landing on bare /");

  // Signed-in permanent Host auth session skips landing
  localStorage.setItem("sb-" + sbRef + "-auth-token", JSON.stringify({{ access_token: "t", user: {{ id: "host1", is_anonymous: false, email: "host@example.com" }} }}));
  eq(window.ReceivoCloud.hasStoredPermanentAuthSession(), true, "permanent Google/email Host detected");
  eq(shouldShowLandingOnBoot("", ""), false, "permanent Host bypasses landing");
  resetStore();
}});

test("U15 runOneTimeReleaseReset clears stale beta storage once, keeps auth tokens & survives reload", () => {{
  var resetStore = function() {{
    Object.keys(localStorageStore).forEach(function(k) {{ delete localStorageStore[k]; }});
  }};
  resetStore();
  var sbRef = new URL(window.RECEIVO_CONFIG.SUPABASE_URL).hostname.split(".")[0];
  var authKey = "sb-" + sbRef + "-auth-token";
  // Simulate returning beta tester with stale session, archive, recent, old onboarded & anonymous token
  localStorage.setItem("receivo_v1_4_session", '{{"id":"old"}}');
  localStorage.setItem("receivo_v1_4_archive", '[{{"id":"old"}}]');
  localStorage.setItem("receivo_v1_4_recent", '[{{"id":"old"}}]');
  localStorage.setItem("receivo_v1_0_custom", 'stale');
  localStorage.setItem("receivo_onboarded", "1");
  localStorage.setItem("receivo_landing_seen_v1", "1");
  localStorage.setItem(authKey, JSON.stringify({{ access_token: "tok", user: {{ id: "g1", is_anonymous: true }} }}));

  // First boot under release 2.2 runs reset once
  eq(runOneTimeReleaseReset(), true);
  eq(localStorage.getItem("receivo_release_v"), "2.2");
  eq(localStorage.getItem("receivo_v1_4_session"), null);
  eq(localStorage.getItem("receivo_v1_4_archive"), null);
  eq(localStorage.getItem("receivo_v1_4_recent"), null);
  eq(localStorage.getItem("receivo_v1_0_custom"), null);
  eq(localStorage.getItem("receivo_onboarded"), null);
  eq(localStorage.getItem("receivo_landing_seen_v1"), null);
  ok(localStorage.getItem(authKey) !== null, "Supabase auth token preserved");
  // Returning anonymous guest sees new landing page once
  eq(shouldShowLandingOnBoot("", ""), true);

  // User clicks Start Splitting and creates a new receipt; second boot must NOT wipe it
  localStorage.setItem("receivo_onboarded", "1");
  localStorage.setItem("receivo_v1_4_session", '{{"id":"fresh_bill"}}');
  eq(runOneTimeReleaseReset(), false, "second boot is a no-op");
  eq(localStorage.getItem("receivo_v1_4_session"), '{{"id":"fresh_bill"}}');
  eq(shouldShowLandingOnBoot("", ""), false);

  // Guarded controllerchange auth callback detector
  eq(isActiveAuthCallbackUrl("?code=abc", ""), true);
  eq(isActiveAuthCallbackUrl("", "#access_token=xyz"), true);
  eq(isActiveAuthCallbackUrl("", "#refresh_token=xyz"), true);
  eq(isActiveAuthCallbackUrl("", "#type=magiclink"), true);
  eq(isActiveAuthCallbackUrl("?room=8CK7U2", ""), false);
  eq(isActiveAuthCallbackUrl("", ""), false);
  resetStore();
}});

test("U16 isSessionSettled tracks 100% settled state and reverts immediately when unsettled", () => {{
  var empty = makeSession({{ items: [], payments: [] }});
  eq(isSessionSettled(empty), false, "blank bill is not settled");

  var settled = makeSession({{
    items: [{{ id: "i1", name: "Ramen", qty: 2, price: 300, splitMode: "qty", claims: [{{ participantId: "p1", slots: 1 }}, {{ participantId: "p2", slots: 1 }}] }}],
    payments: [{{ id: "pay1", fromParticipantId: "p2", kind: "payment", amount: 150, method: "GCash", status: "verified" }}]
  }});
  eq(isSessionSettled(settled), true, "fully claimed & verified bill is settled");

  // Unmarking payment reverts settled state immediately
  settled.payments[0].status = "pending";
  eq(isSessionSettled(settled), false, "reverted pending payment unsets settled state");

  // Re-verifying then adding a new item via Edit Bill unsets settled state immediately
  settled.payments[0].status = "verified";
  eq(isSessionSettled(settled), true);
  settled.items.push({{ id: "i2", name: "Gyoza", qty: 1, price: 180, splitMode: "qty", claims: [] }});
  eq(isSessionSettled(settled), false, "adding a new item unsets settled state");
}});

test("U17 Latecomer math, refund recalculation, removal guardrails & Host-only squad gating", () => {{
  var base = makeSession({{
    participants: [
      {{ id: "p1", name: "Alex", isLibre: false, userId: "u_host" }},
      {{ id: "p2", name: "Sam", isLibre: false, userId: "u_guest" }}
    ],
    items: [{{
      id: "i1", name: "Crispy Pata", qty: 1, price: 300, splitMode: "shared",
      claims: [{{ participantId: "p1", slots: 1 }}, {{ participantId: "p2", slots: 1 }}]
    }}],
    payments: [{{ id: "pay1", fromParticipantId: "p2", kind: "payment", amount: 150, method: "GCash", status: "verified" }}]
  }});
  var before = calculateShares(base);
  eq(before.sharesById.get("p2").totalOwed, 150);
  eq(before.allSettled, true);

  // 1. Add latecomer Kai with 0 claims -> existing totals stay untouched
  var kai = {{ id: "p3", name: "Kai", isLibre: false, userId: null }};
  base.participants.push(kai);
  var afterAdd = calculateShares(base);
  eq(afterAdd.sharesById.get("p1").totalOwed, 150, "Taya unchanged when latecomer has 0 claims");
  eq(afterAdd.sharesById.get("p2").totalOwed, 150, "Sam unchanged when latecomer has 0 claims");
  eq(afterAdd.sharesById.get("p3").totalOwed, 0, "Latecomer starts at 0");
  eq(afterAdd.allSettled, true);

  // 2. Guardrails: unclaimed/unpaid Kai can be removed; Taya & Sam (claimed + paid) cannot
  eq(getParticipantRemovalGuard(kai, base).canRemove, true);
  eq(getParticipantRemovalGuard(base.participants[0], base).canRemove, false);
  eq(getParticipantRemovalGuard(base.participants[0], base).label, "Taya");
  eq(getParticipantRemovalGuard(base.participants[1], base).canRemove, false);
  eq(getParticipantRemovalGuard(base.participants[1], base).label, "Has claims");

  // Pending / verified payment without claims still blocks removal with Paid/Pending label
  var paidOnly = makeSession({{
    participants: [{{ id: "p1", name: "Alex", isLibre: false }}, {{ id: "p2", name: "Sam", isLibre: false }}, {{ id: "p3", name: "Kai", isLibre: false }}],
    items: [],
    payments: [
      {{ id: "pay1", fromParticipantId: "p2", kind: "payment", amount: 50, method: "GCash", status: "verified" }},
      {{ id: "pay2", fromParticipantId: "p3", kind: "payment", amount: 50, method: "GCash", status: "pending" }}
    ]
  }});
  eq(getParticipantRemovalGuard(paidOnly.participants[1], paidOnly).label, "Paid");
  eq(getParticipantRemovalGuard(paidOnly.participants[2], paidOnly).label, "Pending");

  // 3. Latecomer joins already-paid shared platter -> triggers exact overpayment/refund on Sam
  base.items[0].claims.push({{ participantId: "p3", slots: 1 }});
  var afterJoin = calculateShares(base);
  eq(afterJoin.sharesById.get("p2").totalOwed, 100);
  eq(afterJoin.sharesById.get("p2").status, "overpaid");
  eq(afterJoin.sharesById.get("p2").overpaid, 50);
  eq(afterJoin.tayaRefundOwed, 50);
  eq(afterJoin.allSettled, false);
  eq(getParticipantRemovalGuard(kai, base).canRemove, false);
  eq(getParticipantRemovalGuard(kai, base).label, "Has claims");

  // 4. Live Room Host vs Guest gating & Host seat removal guard
  var liveRoom = Object.assign({{}}, base, {{ sessionMode: "cloud-room", liveRoomId: "r1", hostUid: "u_host" }});
  authUser = {{ id: "u_host" }};
  eq(canManageSquad(liveRoom), true, "Live Host can manage squad");
  var hostSeat = {{ id: "p_host_seat", name: "HostSeat", isLibre: false, userId: "u_host" }};
  eq(getParticipantRemovalGuard(hostSeat, liveRoom).canRemove, false, "Host seat cannot be removed in Live mode");
  eq(getParticipantRemovalGuard(hostSeat, liveRoom).label, "Host");
  authUser = {{ id: "u_guest" }};
  eq(canManageSquad(liveRoom), false, "Live Guest cannot manage squad");
  authUser = null;
}});

test("U18 openGuideDialog & setGuideStep are non-destructive and step cleanly through all 5 visual slides", () => {{
  var opened = 0;
  var closed = 0;
  var dlgFocused = 0;
  var elems = {{}};
  function makeMockEl(id) {{
    return {{
      id: id,
      hidden: false,
      disabled: false,
      tabIndex: 0,
      textContent: "",
      attrs: {{}},
      focused: 0,
      setAttribute: function(k, v) {{ this.attrs[k] = v; }},
      focus: function() {{ this.focused += 1; }}
    }};
  }}
  for (var i = 0; i < 5; i++) {{
    elems["guideTab-" + i] = makeMockEl("guideTab-" + i);
    elems["guidePanel-" + i] = makeMockEl("guidePanel-" + i);
  }}
  ["guideBackBtn", "guideNextBtn", "guideStepProgress"].forEach(function(id) {{
    elems[id] = makeMockEl(id);
  }});
  elems.guideBackBtn.classList = {{
    classes: {{}},
    toggle: function(name, force) {{ if (force) this.classes[name] = true; else delete this.classes[name]; }}
  }};
  var mockGuide = {{
    open: false,
    showModal: function() {{ this.open = true; opened += 1; }},
    close: function() {{ this.open = false; closed += 1; }},
    focus: function() {{ dlgFocused += 1; }}
  }};
  elems.guideDialog = mockGuide;

  var prevDoc = globalThis.document;
  globalThis.document = {{
    getElementById: function(id) {{ return elems[id] || null; }}
  }};
  try {{
    localStorage.removeItem("receivo_onboarded");
    var draft = makeSession({{
      title: "Friday Samgyup",
      sessionMode: "cloud-room",
      liveRoomId: "room-live-1",
      participants: [{{ id: "p1", name: "Carlo", isLibre: false }}, {{ id: "p2", name: "Mia", isLibre: false }}]
    }});
    var beforeSnapshot = JSON.stringify(draft);

    openGuideDialog();
    eq(opened, 1, "guideDialog opened via showModal");
    eq(dlgFocused, 1, "dialog container focused so close button avoids stuck focus ring");
    eq(elems.guideBackBtn.disabled, true, "Back disabled on tab 1 (Modes)");
    eq(elems.guideBackBtn.attrs["aria-hidden"], "true", "Back hidden on tab 1 for centered progress");
    eq(Boolean(elems.guideBackBtn.classList.classes["is-hidden-step"]), true);
    eq(elems.guideStepProgress.textContent, "1 / 5");
    eq(elems.guideNextBtn.textContent, "Next \u2192");
    eq(elems["guidePanel-0"].hidden, false);
    eq(elems["guidePanel-1"].hidden, true);
    eq(elems["guideTab-0"].attrs["aria-selected"], "true");

    // Step forward to final tab (Settle) via setGuideStep with keyboard focusTab
    setGuideStep(4, {{ focusTab: true }});
    eq(elems["guideTab-4"].focused, 1, "keyboard tab switch moves focus");
    eq(elems.guideBackBtn.disabled, false);
    eq(elems.guideBackBtn.attrs["aria-hidden"], "false");
    eq(Boolean(elems.guideBackBtn.classList.classes["is-hidden-step"]), false);
    eq(elems.guideStepProgress.textContent, "5 / 5");
    eq(elems.guideNextBtn.textContent, "Got it", "Next becomes Got it on tab 5");
    eq(elems["guidePanel-4"].hidden, false);
    eq(elems["guidePanel-0"].hidden, true);

    // Wraparound via ArrowRight from Tab 5 -> Tab 1 (Modes)
    setGuideStep(5);
    eq(elems.guideStepProgress.textContent, "1 / 5");

    // Calling openGuideDialog while already open stays safe and resets to Tab 1
    setGuideStep(2);
    openGuideDialog();
    eq(opened, 1, "already-open guideDialog does not re-call showModal");
    eq(elems.guideStepProgress.textContent, "1 / 5", "openGuideDialog resets to tab 1");

    // Dismissing leaves onboarded flag & active receipt completely untouched
    mockGuide.close();
    eq(closed, 1);
    eq(localStorage.getItem("receivo_onboarded"), null, "guide never mutates receivo_onboarded");
    eq(JSON.stringify(draft), beforeSnapshot, "guide never mutates active draft or Live Room metadata");

    // Direct bypass rules remain preserved
    eq(shouldShowLandingOnBoot("?room=8CK7U2", ""), false, "?room= bypass preserved");
    eq(shouldShowLandingOnBoot("?app=1", ""), false, "?app=1 bypass preserved");
  }} finally {{
    globalThis.document = prevDoc;
  }}
}});

test("U19 Edit Squad button labels & counts update dynamically on Encode and Claim & Settle", () => {{
  state = makeSession({{
    participants: [
      {{ id: "p1", name: "JM", isLibre: false }},
      {{ id: "p2", name: "Carlo", isLibre: false }},
      {{ id: "p3", name: "Mia", isLibre: true }}
    ]
  }});
  var enc3 = renderEditSquadButtonHtml("encode");
  ok(enc3.indexOf("Edit Squad (") !== -1 && enc3.indexOf(">3<") !== -1, "Encode shows Edit Squad (3)");
  ok(enc3.indexOf('aria-label="Edit or add squad participants (3)"') !== -1);
  ok(enc3.indexOf('stroke-width="1.75"') !== -1);

  var set3 = renderEditSquadButtonHtml("settle");
  ok(set3.indexOf("Squad (") !== -1 && set3.indexOf(">3<") !== -1, "Settle shows compact Squad (3)");
  ok(set3.indexOf("squad-trigger-pencil") !== -1, "Settle includes subtle pencil icon");
  ok(set3.indexOf('aria-label="Edit or add squad participants (3)"') !== -1);

  state.participants.push({{ id: "p4", name: "Kai", isLibre: false }});
  var enc4 = renderEditSquadButtonHtml("encode");
  var set4 = renderEditSquadButtonHtml("settle");
  ok(enc4.indexOf(">4<") !== -1 && set4.indexOf(">4<") !== -1, "Count updates dynamically to 4");
}});

test("U20 Single-source-of-truth local history unifies archive & recent, cleans ghosts, and syncs deletes", () => {{
  ["receivo_v1_4_archive", "receivo_v1_2_archive", "receivo_v1_4_recent"].forEach(function(k) {{
    localStorage.removeItem(k);
  }});

  // 1. Orphaned legacy receivo_v1_4_recent ghost entry (#RCV-WPE2) is ignored & cleaned up
  localStorage.setItem("receivo_v1_4_recent", JSON.stringify([{{ id: "ghost_1", roomCode: "RCV-WPE2", title: "Ghost Bill" }}]));
  eq(localStorageAdapter.loadRecent().length, 0, "loadRecent never reads deprecated receivo_v1_4_recent");
  cleanupLegacyRecentKey();
  eq(localStorage.getItem("receivo_v1_4_recent"), null, "legacy receivo_v1_4_recent removed on cleanup");

  // 2. archiveRecent writes directly to receivo_v1_4_archive with autoSaved=true
  var s1 = makeSession({{ id: "bill_a", roomCode: "RCV-AAA1", title: "Samgyup Night", items: [{{ id: "i1", name: "Beef", qty: 1, price: 500, splitMode: "shared", claims: [] }}] }});
  eq(localStorageAdapter.archiveRecent(s1), true);
  eq(localStorage.getItem("receivo_v1_4_recent"), null, "archiveRecent never recreates receivo_v1_4_recent");
  eq(localStorageAdapter.loadArchive().length, 1);
  eq(localStorageAdapter.loadArchive()[0].autoSaved, true);
  eq(localStorageAdapter.loadRecent().length, 1);
  eq(localStorageAdapter.loadRecent()[0].roomCode, "RCV-AAA1");

  // 3. Deduplicates by id / roomCode, caps archive at 20, and loadRecent shows top 3 newest-first
  for (var i = 0; i < 24; i++) {{
    localStorageAdapter.archiveRecent(makeSession({{ id: "bill_" + i, roomCode: "RCV-B" + String(i).padStart(3, "0"), title: "Bill " + i }}));
  }}
  var dup = makeSession({{ id: "bill_dup", roomCode: "RCV-B023", title: "Updated Bill 23" }});
  localStorageAdapter.archiveRecent(dup);
  eq(localStorageAdapter.loadArchive().length, 20, "archive capped at 20");
  eq(localStorageAdapter.loadArchive()[0].title, "Updated Bill 23", "deduped by roomCode and sorted newest-first");
  eq(localStorageAdapter.loadRecent().length, 3, "Lobby recent capped at top 3");

  // 4. Deleting from archive drops both archive and Lobby recent immediately to 0
  localStorageAdapter.saveArchive([]);
  eq(localStorageAdapter.loadArchive().length, 0);
  eq(localStorageAdapter.loadRecent().length, 0);
  eq(localStorage.getItem("receivo_v1_4_recent"), null);
}});

test("U21 Dynamic rounding surplus, promo-covered zero-total state, and MAX_ITEM_PRICE clamping", () => {{
  // 1. ₱100 split 3 ways = ₱33.34 × 3 = ₱100.02 -> surplus ₱0.02
  var split3 = calculateShares(makeSession({{
    participants: [
      {{ id: "p1", name: "Alex", isLibre: false }},
      {{ id: "p2", name: "Sam", isLibre: false }},
      {{ id: "p3", name: "Mia", isLibre: false }}
    ],
    items: [{{
      id: "i1", name: "Cake", qty: 1, price: 100, splitMode: "shared",
      claims: [{{ participantId: "p1", slots: 1 }}, {{ participantId: "p2", slots: 1 }}, {{ participantId: "p3", slots: 1 }}]
    }}]
  }}));
  eq(split3.squadSharesTotal, 100.02);
  eq(split3.roundingSurplus, 0.02);

  // 2. ₱100 split 2 ways = exact ₱100.00 -> surplus ₱0.00
  var split2 = calculateShares(makeSession({{
    items: [{{
      id: "i1", name: "Pizza", qty: 1, price: 100, splitMode: "shared",
      claims: [{{ participantId: "p1", slots: 1 }}, {{ participantId: "p2", slots: 1 }}]
    }}]
  }}));
  eq(split2.squadSharesTotal, 100);
  eq(split2.roundingSurplus, 0);

  // 3. Empty receipt (0 items) must NOT settle
  var empty = calculateShares(makeSession({{ items: [], discountValue: 100 }}));
  eq(empty.coveredByPromo, false);
  eq(empty.allSettled, false);
  eq(isSessionSettled(makeSession({{ items: [], discountValue: 100 }})), false);

  // 4. Encoded items fully covered by promo/discount settle cleanly without forcing claims
  var promoSess = makeSession({{
    discountType: "fixed",
    discountValue: 100,
    items: [{{ id: "i1", name: "Meal", qty: 1, price: 100, splitMode: "qty", claims: [] }}]
  }});
  var promoRes = calculateShares(promoSess);
  eq(promoRes.totals.grandTotal, 0);
  eq(promoRes.coveredByPromo, true);
  eq(promoRes.allSettled, true);
  eq(promoRes.roundingSurplus, 0);
  eq(isSessionSettled(promoSess), true);

  // 5. Prior verified payment on a promo-covered bill keeps bill unsettled until refunded
  promoSess.payments.push({{ id: "pay1", fromParticipantId: "p2", kind: "payment", amount: 50, method: "GCash", status: "verified" }});
  var promoRefund = calculateShares(promoSess);
  eq(promoRefund.coveredByPromo, false);
  eq(promoRefund.allSettled, false);
  eq(promoRefund.tayaRefundOwed, 50);

  // 6. normalize() clamps absurd price/qty/fee/discount to MAX_ITEM_PRICE / MAX_ITEM_QTY
  var absurd = normalize(makeSession({{
    flatFee: 999999999,
    discountType: "fixed",
    discountValue: 999999999,
    items: [{{ id: "i1", name: "Typo", qty: 5000, price: 999999999999, splitMode: "qty", claims: [] }}]
  }}));
  eq(absurd.items[0].price, 1000000);
  eq(absurd.items[0].qty, 1000);
  eq(absurd.flatFee, 1000000);
  eq(absurd.discountValue, 1000000);
}});

test("U22 Zero-share confirmation blocks premature settled state, resets on claim changes & works in Live Rooms", () => {{
  // 1. Repro: 3 people, ₱600 shared platter, Taya claims alone -> NOT settled until confirmed
  var s = makeSession({{
    participants: [
      {{ id: "p1", name: "Alex", isLibre: false }},
      {{ id: "p2", name: "Ben", isLibre: false }},
      {{ id: "p3", name: "Cara", isLibre: false }}
    ],
    items: [{{
      id: "i1", name: "Platter", qty: 1, price: 600, splitMode: "shared",
      claims: [{{ participantId: "p1", slots: 1 }}]
    }}]
  }});
  var c1 = calculateShares(s);
  eq(c1.zeroShareMembers.length, 2);
  eq(formatZeroSharePrompt(c1.zeroShareMembers), "Ben and Cara have no items. Is that right?");
  eq(c1.needsZeroShareConfirm, true);
  eq(c1.settledReady, false);
  eq(isSessionSettled(s, c1), false);

  // 2. Confirm current claims -> becomes settled
  s.zeroShareConfirmedSig = c1.claimsSignature;
  normalize(s);
  var c2 = calculateShares(s);
  eq(c2.needsZeroShareConfirm, false);
  eq(c2.settledReady, true);
  eq(isSessionSettled(s, c2), true);

  // 3. Any claim change invalidates confirmation (even if toggled back to original claims)
  s.items[0].claims.push({{ participantId: "p2", slots: 1 }});
  normalize(s);
  eq(s.zeroShareConfirmedSig, null, "claim change clears confirmation");
  s.items[0].claims = [{{ participantId: "p1", slots: 1 }}];
  normalize(s);
  var c3 = calculateShares(s);
  eq(c3.needsZeroShareConfirm, true, "asks again after claims toggled back");
  eq(isSessionSettled(s, c3), false);

  // 4. Live Room refresh simulation: preserves confirmation while claims match, clears when remote claim changes
  var liveFresh = makeSession({{
    sessionMode: "cloud-room",
    liveRoomId: "room-live-99",
    participants: [
      {{ id: "p1", name: "Alex", isLibre: false }},
      {{ id: "p2", name: "Ben", isLibre: false }},
      {{ id: "p3", name: "Cara", isLibre: false }}
    ],
    items: [{{
      id: "i1", name: "Platter", qty: 1, price: 600, splitMode: "shared",
      claims: [{{ participantId: "p1", slots: 1 }}]
    }}]
  }});
  var liveSig = calculateShares(liveFresh).claimsSignature;
  liveFresh.zeroShareConfirmedSig = liveSig;
  normalize(liveFresh);
  eq(isSessionSettled(liveFresh), true, "Live Room stays settled when remote claims unchanged");

  // Remote friend claims an item -> fresh payload has different claims -> normalize clears confirmation
  liveFresh.items[0].claims.push({{ participantId: "p3", slots: 1 }});
  normalize(liveFresh);
  eq(liveFresh.zeroShareConfirmedSig, null, "Live Room clears confirmation on remote claim change");
  eq(isSessionSettled(liveFresh), false);

  // 5. Large bill signature (40 UUID members x 100 shared items) stays fixed-length < 100 chars and detects any single claim change
  var bigParts = [];
  for (var bp = 0; bp < 40; bp += 1) {{
    bigParts.push({{ id: "00000000-0000-4000-8000-" + String(bp + 1).padStart(12, "0"), name: "M" + (bp + 1), isLibre: false }});
  }}
  var bigItems = [];
  for (var bi = 0; bi < 100; bi += 1) {{
    var cls = [];
    for (var bc = 0; bc < 39; bc += 1) cls.push({{ participantId: bigParts[bc].id, slots: 1 }});
    bigItems.push({{ id: "11111111-1111-4000-8000-" + String(bi + 1).padStart(12, "0"), name: "Dish " + bi, qty: 1, price: 400, splitMode: "shared", claims: cls }});
  }}
  var bigSess = makeSession({{ tayaId: bigParts[0].id, participants: bigParts, items: bigItems }});
  var bigSig1 = computeClaimsSignature(bigSess);
  ok(bigSig1.length > 0 && bigSig1.length < 100, "40x100 signature must stay < 100 chars (got " + bigSig1.length + ")");
  eq(bigSig1.length, 67, "fixed-length v1:sha256 signature");
  bigSess.items[99].claims.push({{ participantId: bigParts[39].id, slots: 1 }});
  var bigSig2 = computeClaimsSignature(bigSess);
  ok(bigSig2.length < 100 && bigSig2 !== bigSig1, "single claim addition changes signature");
  bigSess.items[0].claims.pop();
  var bigSig3 = computeClaimsSignature(bigSess);
  ok(bigSig3.length < 100 && bigSig3 !== bigSig2 && bigSig3 !== bigSig1, "single claim removal changes signature");
}});

test("U23 Settle layout puts Claiming as + items above wallets while unclaimed (offline & Live, Taya & guest) and preserves Fix #1", () => {{
  var prevState = state;
  var prevAuth = authUser;
  var prevLiveStatus = liveConnectionStatus;
  try {{
    var baseUnclaimed = {{
      currentStep: "claiming-settle",
      tayaId: "p1",
      activeViewerId: "p1",
      participants: [
        {{ id: "p1", name: "Alex", isLibre: false, userId: "u_host" }},
        {{ id: "p2", name: "Ben", isLibre: false, userId: "u_guest" }},
        {{ id: "p3", name: "Cara", isLibre: false, userId: null }}
      ],
      items: [
        {{ id: "i1", name: "Crispy Pata", qty: 1, price: 600, splitMode: "shared", claims: [] }},
        {{ id: "i2", name: "Iced Tea", qty: 2, price: 180, splitMode: "qty", claims: [] }}
      ],
      tayaWallets: [
        {{ id: "w1", label: "GCash", accountDetails: "Alex · 0917-000-0001", feeTag: "0 FEE", qrDataUrl: "" }}
      ],
      selectedWalletId: "w1"
    }};

    // 1. Offline Taya (unclaimed) -> Claiming as + items before summary & payment channels + servings wording
    authUser = null;
    state = normalize(makeSession(Object.assign({{}}, baseUnclaimed, {{ sessionMode: "pass-around", activeViewerId: "p1" }})));
    var cOffTaya = calculateShares(state);
    eq(shouldPrioritizeClaiming(cOffTaya), true);
    eq(cOffTaya.totalUnclaimedSlots, 3);
    eq(getDockConfig(state, cOffTaya).status, "3 unclaimed servings", "dock counts unclaimed servings, not items");
    eq(getStampInfo(state, cOffTaya).sub, "UNCLAIMED SERVINGS", "stamp counts unclaimed servings, not items");
    var htmlOffTaya = renderClaimSettleStage(cOffTaya);
    ok(htmlOffTaya.indexOf("3 servings left") > -1, "meta row counts unclaimed servings");
    ok(htmlOffTaya.indexOf('id="inlineViewerSelect"') > -1, "Offline Taya has Claiming as picker");
    ok(htmlOffTaya.indexOf('id="inlineViewerSelect"') < htmlOffTaya.indexOf('id="claimItemsList"'), "Offline Taya picker precedes item list");
    ok(htmlOffTaya.indexOf('id="claimItemsList"') < htmlOffTaya.indexOf('class="summary-card"'), "Offline Taya items precede summary card");
    ok(htmlOffTaya.indexOf('id="claimItemsList"') < htmlOffTaya.indexOf('id="walletsSection"'), "Offline Taya items precede payment channels");

    // Singular serving wording when exactly 1 slot left
    var oneLeft = normalize(makeSession(Object.assign({{}}, baseUnclaimed, {{
      items: [{{ id: "i1", name: "Iced Tea", qty: 2, price: 180, splitMode: "qty", claims: [{{ participantId: "p1", slots: 1 }}] }}]
    }})));
    var cOneLeft = calculateShares(oneLeft);
    eq(cOneLeft.totalUnclaimedSlots, 1);
    eq(getDockConfig(oneLeft, cOneLeft).status, "1 unclaimed serving");
    eq(getStampInfo(oneLeft, cOneLeft).sub, "UNCLAIMED SERVING");

    // 2. Offline Guest (unclaimed) -> Claiming as + items before summary & payment channels
    state = normalize(makeSession(Object.assign({{}}, baseUnclaimed, {{ sessionMode: "pass-around", activeViewerId: "p2" }})));
    var cOffGuest = calculateShares(state);
    eq(shouldPrioritizeClaiming(cOffGuest), true);
    var htmlOffGuest = renderClaimSettleStage(cOffGuest);
    ok(htmlOffGuest.indexOf('id="inlineViewerSelect"') > -1, "Offline Guest has Claiming as picker");
    ok(htmlOffGuest.indexOf('id="inlineViewerSelect"') < htmlOffGuest.indexOf('id="claimItemsList"'), "Offline Guest picker precedes item list");
    ok(htmlOffGuest.indexOf('id="claimItemsList"') < htmlOffGuest.indexOf('class="summary-card"'), "Offline Guest items precede summary card");
    ok(htmlOffGuest.indexOf('id="claimItemsList"') < htmlOffGuest.indexOf('id="walletsSection"'), "Offline Guest items precede payment channels");

    // 3. Live Room Taya (unclaimed) -> lock guard + items before summary & payment channels
    liveConnectionStatus = "connected";
    authUser = {{ id: "u_host", is_anonymous: false, email: "alex@example.com" }};
    state = normalize(makeSession(Object.assign({{}}, baseUnclaimed, {{
      sessionMode: "cloud-room",
      liveRoomId: "r_live_2",
      hostUid: "u_host",
      tayaUid: "u_host",
      myParticipantId: "p1",
      activeViewerId: "p1"
    }})));
    var cLiveTaya = calculateShares(state);
    eq(shouldPrioritizeClaiming(cLiveTaya), true);
    var htmlLiveTaya = renderClaimSettleStage(cLiveTaya);
    eq(htmlLiveTaya.indexOf('id="inlineViewerSelect"'), -1, "Live Room omits offline viewer switcher");
    ok(htmlLiveTaya.indexOf('class="live-guard-bar') < htmlLiveTaya.indexOf('id="claimItemsList"'), "Live Taya lock bar precedes items");
    ok(htmlLiveTaya.indexOf('id="claimItemsList"') < htmlLiveTaya.indexOf('class="summary-card"'), "Live Taya items precede summary card");
    ok(htmlLiveTaya.indexOf('id="claimItemsList"') < htmlLiveTaya.indexOf('id="walletsSection"'), "Live Taya items precede payment channels");

    // 4. Live Room Guest (anonymous, unclaimed) -> items before summary card (+ guest upgrade strip) & payment channels
    authUser = {{ id: "u_guest", is_anonymous: true }};
    state = normalize(makeSession(Object.assign({{}}, baseUnclaimed, {{
      sessionMode: "cloud-room",
      liveRoomId: "r_live_2",
      hostUid: "u_host",
      tayaUid: "u_host",
      myParticipantId: "p2",
      activeViewerId: "p2"
    }})));
    var cLiveGuest = calculateShares(state);
    eq(shouldPrioritizeClaiming(cLiveGuest), true);
    var htmlLiveGuest = renderClaimSettleStage(cLiveGuest);
    ok(htmlLiveGuest.indexOf('id="claimItemsList"') < htmlLiveGuest.indexOf('class="summary-card"'), "Live Guest items precede summary card");
    ok(htmlLiveGuest.indexOf('id="claimItemsList"') < htmlLiveGuest.indexOf('guest-upgrade-strip'), "Live Guest items precede guest upgrade strip");
    ok(htmlLiveGuest.indexOf('id="claimItemsList"') < htmlLiveGuest.indexOf('id="walletsSection"'), "Live Guest items precede payment channels");

    // 5. All items claimed with zero-share non-Taya friends (Fix #1) -> summary + zeroShareConfirmCard + wallets come BEFORE items
    authUser = null;
    state = normalize(makeSession(Object.assign({{}}, baseUnclaimed, {{
      sessionMode: "pass-around",
      activeViewerId: "p1",
      items: [{{ id: "i1", name: "Crispy Pata", qty: 1, price: 600, splitMode: "shared", claims: [{{ participantId: "p1", slots: 1 }}] }}]
    }})));
    var cFix1 = calculateShares(state);
    eq(cFix1.totalUnclaimedSlots, 0);
    eq(cFix1.needsZeroShareConfirm, true);
    eq(shouldPrioritizeClaiming(cFix1), false);
    var htmlFix1 = renderClaimSettleStage(cFix1);
    ok(htmlFix1.indexOf('id="zeroShareConfirmCard"') > -1, "Fix #1 confirmation card renders");
    ok(htmlFix1.indexOf('class="summary-card"') < htmlFix1.indexOf('id="zeroShareConfirmCard"'), "Summary card precedes Fix #1 card");
    ok(htmlFix1.indexOf('id="zeroShareConfirmCard"') < htmlFix1.indexOf('id="walletsSection"'), "Fix #1 card precedes payment channels");
    ok(htmlFix1.indexOf('id="walletsSection"') < htmlFix1.indexOf('id="claimItemsList"'), "Payment channels precede item list once all items claimed");
    // Dock "Review Split" action scrolls to #zeroShareConfirmCard
    var dockFix1 = getDockConfig(state, cFix1);
    eq(dockFix1.actionLabel, "Review Split");
    var scrolledTarget = null;
    var prevDocFix1 = globalThis.document;
    globalThis.document = {{
      getElementById: function(id) {{
        if (id === "zeroShareConfirmCard") {{
          return {{ scrollIntoView: function(opts) {{ scrolledTarget = {{ id: id, opts: opts }}; }} }};
        }}
        return null;
      }}
    }};
    try {{
      dockFix1.onAction();
    }} finally {{
      globalThis.document = prevDocFix1;
    }}
    ok(scrolledTarget && scrolledTarget.id === "zeroShareConfirmCard" && scrolledTarget.opts.block === "start", "Review Split scrolls to #zeroShareConfirmCard");

    // 6. All items claimed & unpaid -> payment channels precede item list
    state = normalize(makeSession(Object.assign({{}}, baseUnclaimed, {{
      sessionMode: "pass-around",
      activeViewerId: "p2",
      items: [{{ id: "i1", name: "Crispy Pata", qty: 1, price: 600, splitMode: "shared", claims: [{{ participantId: "p1", slots: 1 }}, {{ participantId: "p2", slots: 1 }}] }}]
    }})));
    var cSettling = calculateShares(state);
    eq(shouldPrioritizeClaiming(cSettling), false);
    var htmlSettling = renderClaimSettleStage(cSettling);
    ok(htmlSettling.indexOf('class="summary-card"') < htmlSettling.indexOf('id="walletsSection"'));
    ok(htmlSettling.indexOf('id="walletsSection"') < htmlSettling.indexOf('id="claimItemsList"'));

    // 7. 100% promo-covered ₱0 bill (unclaimed slots allowed) -> settled card stays at top, does not force claiming
    state = normalize(makeSession(Object.assign({{}}, baseUnclaimed, {{
      sessionMode: "pass-around",
      activeViewerId: "p1",
      discountType: "percent",
      discountValue: 100
    }})));
    var cPromo = calculateShares(state);
    eq(cPromo.coveredByPromo, true);
    eq(shouldPrioritizeClaiming(cPromo), false);
    var htmlPromo = renderClaimSettleStage(cPromo);
    ok(htmlPromo.indexOf('receipt-ready-card') < htmlPromo.indexOf('id="claimItemsList"'), "Promo-covered settled card stays above items");
  }} finally {{
    state = prevState;
    authUser = prevAuth;
    liveConnectionStatus = prevLiveStatus;
  }}
}});

test("U24 Claim & Settle scroll anchor prevents screen jump on remote Live Room layout flip when scrolled partway", () => {{
  var prevState = state;
  var prevDoc = globalThis.document;
  var prevScrollY = window.scrollY;
  var prevScrollBy = window.scrollBy;
  try {{
    state = normalize(makeSession({{
      currentStep: "claiming-settle",
      items: [{{ id: "i1", name: "Crispy Pata", qty: 1, price: 600, splitMode: "shared", claims: [] }}]
    }}));
    var scrolledBy = [];
    window.scrollBy = function(x, y) {{
      scrolledBy.push({{ x: x, y: y }});
      window.scrollY += y;
    }};

    // 1. At top of page (scrollY <= 40), no scroll anchor is captured so top layout updates naturally
    window.scrollY = 0;
    globalThis.document = {{
      activeElement: null,
      querySelectorAll: function() {{ return []; }},
      getElementById: function() {{ return null; }}
    }};
    eq(captureClaimSettleScrollAnchor(), null, "scrollY=0 stays unanchored");

    // 2. Scrolled partway down to #walletsSection (rect.top = 120), then layout flips & moves #walletsSection up by 380px
    window.scrollY = 760;
    var walletsTop = 120;
    var mockWallets = {{
      contains: function() {{ return false; }},
      getBoundingClientRect: function() {{ return {{ top: walletsTop, bottom: walletsTop + 195 }}; }}
    }};
    globalThis.document = {{
      activeElement: null,
      querySelectorAll: function() {{ return []; }},
      getElementById: function(id) {{ return id === "walletsSection" ? mockWallets : null; }}
    }};
    var anchor = captureClaimSettleScrollAnchor();
    ok(anchor && anchor.id === "walletsSection" && anchor.beforeTop === 120, "captures visible #walletsSection anchor");

    // Simulate DOM flip moving #walletsSection up by 380px before restore
    walletsTop = -260;
    restoreClaimSettleScrollAnchor(anchor);
    eq(scrolledBy.length, 1);
    eq(scrolledBy[0].y, -380, "adjusts scrollY by exact delta to keep #walletsSection visually stationary");
    eq(window.scrollY, 380);

    // 3. Regression (browser-found +44px jump): Iced Tea (i1) straddles the top bar while Crispy Pata (i2)
    //    is what the user is reading. Remote claim grows i1 by 44px. Anchor MUST be i2, not i1.
    scrolledBy = [];
    window.scrollY = 294;
    var i1Rect = {{ top: 40, bottom: 150 }};
    var i2Rect = {{ top: 160, bottom: 270 }};
    var mkLi = function(id, r) {{
      return {{ getAttribute: function() {{ return id; }}, getBoundingClientRect: function() {{ return {{ top: r.top, bottom: r.bottom }}; }} }};
    }};
    var liI1 = mkLi("i1", i1Rect);
    var liI2 = mkLi("i2", i2Rect);
    globalThis.document = {{
      activeElement: null,
      querySelectorAll: function() {{ return [liI1, liI2]; }},
      getElementById: function(id) {{
        if (id === "roleBar") return {{ getBoundingClientRect: function() {{ return {{ top: 12, bottom: 60 }}; }} }};
        return null;
      }}
    }};
    var itemAnchor = captureClaimSettleScrollAnchor();
    ok(itemAnchor && itemAnchor.itemId === "i2", "anchors the item the user is reading (i2), not the straddling i1 (got " + JSON.stringify(itemAnchor) + ")");
    // i1 grows by 44px after remote claim -> i2 is pushed down 44px; restore must pull it back
    i1Rect.bottom += 44;
    i2Rect.top += 44;
    i2Rect.bottom += 44;
    restoreClaimSettleScrollAnchor(itemAnchor);
    eq(scrolledBy.length, 1);
    eq(scrolledBy[0].y, 44, "compensates the 44px growth so i2 stays visually still");

    // 4. Regression (browser-found +6px jump): #personalShareCard straddles the top bar, #walletsSection at 120px.
    scrolledBy = [];
    window.scrollY = 793;
    var cardRect = {{ top: -90, bottom: 110 }};
    var walRect = {{ top: 120, bottom: 315 }};
    globalThis.document = {{
      activeElement: null,
      querySelectorAll: function() {{ return []; }},
      getElementById: function(id) {{
        if (id === "roleBar") return {{ getBoundingClientRect: function() {{ return {{ top: 12, bottom: 60 }}; }} }};
        if (id === "personalShareCard") return {{ contains: function() {{ return false; }}, getBoundingClientRect: function() {{ return {{ top: cardRect.top, bottom: cardRect.bottom }}; }} }};
        if (id === "walletsSection") return {{ contains: function() {{ return false; }}, getBoundingClientRect: function() {{ return {{ top: walRect.top, bottom: walRect.bottom }}; }} }};
        return null;
      }}
    }};
    var walAnchor = captureClaimSettleScrollAnchor();
    ok(walAnchor && walAnchor.id === "walletsSection", "anchors #walletsSection, not the straddling #personalShareCard (got " + JSON.stringify(walAnchor) + ")");
  }} finally {{
    state = prevState;
    globalThis.document = prevDoc;
    window.scrollY = prevScrollY;
    window.scrollBy = prevScrollBy;
  }}
}});

test("U25 Live Mode navigation auto-moves ONLY on advance to Roulette with empty tayaId, shows Settle banner instead of auto-moving, keeps payment enabled during Encode, and handles late joiners & invalid screens", () => {{
  var prevState = state;
  var prevAuth = authUser;
  var prevPending = pendingJoinLookup;
  try {{
    pendingJoinLookup = null;
    authUser = {{ id: "u_guest", is_anonymous: true }};
    var liveBase = makeSession({{
      sessionMode: "cloud-room",
      liveRoomId: "r_nav_1",
      hostUid: "u_host",
      tayaUid: "u_host",
      myParticipantId: "p2",
      activeViewerId: "p2",
      tayaId: "p1",
      participants: [
        {{ id: "p1", name: "Alex", isLibre: false, userId: "u_host" }},
        {{ id: "p2", name: "Ben", isLibre: false, userId: "u_guest" }}
      ],
      items: [{{ id: "i1", name: "Iced Tea", qty: 2, price: 180, splitMode: "qty", claims: [{{ participantId: "p2", slots: 1 }}] }}]
    }});
    var liveNoTaya = Object.assign({{}}, liveBase, {{ tayaId: null, tayaUid: null, items: [] }});

    // 1. Advancing lobby -> roulette with EMPTY tayaId auto-moves member to Roulette
    var rLobbyToRouletteEmpty = resolveLiveRoomStepTransition({{
      previousLocalStep: "lobby",
      previousRoomStep: "lobby",
      freshSession: liveNoTaya,
      rawRoomStep: "roulette"
    }});
    eq(rLobbyToRouletteEmpty.nextLocalStep, "roulette", "auto-moves to roulette when tayaId is empty");
    eq(rLobbyToRouletteEmpty.effectiveRoomStep, "roulette");
    eq(rLobbyToRouletteEmpty.autoMovedToRoulette, true);
    eq(rLobbyToRouletteEmpty.forcedFallbackFrom, null);

    // Already on Roulette when room advances lobby -> roulette with empty tayaId: no redundant auto-move
    var rAlreadyOnRoulette = resolveLiveRoomStepTransition({{
      previousLocalStep: "roulette",
      previousRoomStep: "lobby",
      freshSession: liveNoTaya,
      rawRoomStep: "roulette"
    }});
    eq(rAlreadyOnRoulette.nextLocalStep, "roulette");
    eq(rAlreadyOnRoulette.autoMovedToRoulette, false);

    // Member peeking back at Lobby while roomStep was ALREADY roulette (empty tayaId) is NOT yanked back
    var rPeekLobbyDuringRoulette = resolveLiveRoomStepTransition({{
      previousLocalStep: "lobby",
      previousRoomStep: "roulette",
      freshSession: liveNoTaya,
      rawRoomStep: "roulette"
    }});
    eq(rPeekLobbyDuringRoulette.nextLocalStep, "lobby");
    eq(rPeekLobbyDuringRoulette.autoMovedToRoulette, false);

    // 2. Once a Taya exists, advancing to roulette does NOT auto-move (shows banner instead)
    var rLobbyToRouletteWithTaya = resolveLiveRoomStepTransition({{
      previousLocalStep: "lobby",
      previousRoomStep: "lobby",
      freshSession: liveBase,
      rawRoomStep: "roulette"
    }});
    eq(rLobbyToRouletteWithTaya.nextLocalStep, "lobby", "does NOT auto-move to roulette once a Taya exists");
    eq(rLobbyToRouletteWithTaya.effectiveRoomStep, "roulette");
    eq(rLobbyToRouletteWithTaya.autoMovedToRoulette, false);

    var rBackToRouletteWithTaya = resolveLiveRoomStepTransition({{
      previousLocalStep: "claiming-settle",
      previousRoomStep: "claiming-settle",
      freshSession: liveBase,
      rawRoomStep: "roulette"
    }});
    eq(rBackToRouletteWithTaya.nextLocalStep, "claiming-settle");
    eq(rBackToRouletteWithTaya.autoMovedToRoulette, false);

    var rRouletteToEncode = resolveLiveRoomStepTransition({{
      previousLocalStep: "lobby",
      previousRoomStep: "roulette",
      freshSession: liveBase,
      rawRoomStep: "taya-entry"
    }});
    eq(rRouletteToEncode.nextLocalStep, "lobby");
    eq(rRouletteToEncode.effectiveRoomStep, "taya-entry");
    eq(rRouletteToEncode.autoMovedToRoulette, false);

    var rBackToEncode = resolveLiveRoomStepTransition({{
      previousLocalStep: "claiming-settle",
      previousRoomStep: "claiming-settle",
      freshSession: liveBase,
      rawRoomStep: "taya-entry"
    }});
    eq(rBackToEncode.nextLocalStep, "claiming-settle", "member stays on Claim & Settle when Host/Taya clicks Edit Bill");
    eq(rBackToEncode.effectiveRoomStep, "taya-entry");
    eq(rBackToEncode.autoMovedToRoulette, false);
    eq(rBackToEncode.forcedFallbackFrom, null);

    // 3. Advancing to Claim & Settle does NOT auto-move; members stay put and see the Go to Settle banner
    ["lobby", "roulette", "taya-entry"].forEach((fromStep) => {{
      var adv = resolveLiveRoomStepTransition({{
        previousLocalStep: fromStep,
        previousRoomStep: "taya-entry",
        freshSession: liveBase,
        rawRoomStep: "claiming-settle"
      }});
      eq(adv.nextLocalStep, fromStep, "does NOT auto-move from " + fromStep + " to claiming-settle");
      eq(adv.effectiveRoomStep, "claiming-settle");
      eq(adv.autoMovedToRoulette, false);
      eq(adv.forcedFallbackFrom, null);
      var b = getLiveRoomStepBannerInfo(normalize(Object.assign({{}}, liveBase, {{ currentStep: fromStep, roomStep: "claiming-settle" }})));
      ok(b !== null, "Settle banner appears on " + fromStep);
      eq(b.text, "Bill is ready to claim & settle");
      eq(b.actionLabel, "Go to Settle");
      eq(b.targetStep, "claiming-settle");
    }});

    // 4. Neutral banner wording across all 4 roomStep values & hidden when matched/offline
    var cases = [
      ["claiming-settle", "taya-entry", "The receipt is being edited", "Go to Encode"],
      ["claiming-settle", "lobby", "The squad list is being updated", "Go to Lobby"],
      ["lobby", "roulette", "Taya Roulette is open", "Go to Roulette"],
      ["lobby", "claiming-settle", "Bill is ready to claim & settle", "Go to Settle"]
    ];
    cases.forEach(([cur, rm, expectedText, expectedBtn]) => {{
      var s = normalize(Object.assign({{}}, liveBase, {{ currentStep: cur, roomStep: rm }}));
      var info = getLiveRoomStepBannerInfo(s);
      ok(info !== null, "banner visible when " + cur + " !== " + rm);
      eq(info.text, expectedText);
      eq(info.actionLabel, expectedBtn);
      eq(info.targetStep, rm);
    }});
    eq(getLiveRoomStepBannerInfo(normalize(Object.assign({{}}, liveBase, {{ currentStep: "claiming-settle", roomStep: "claiming-settle" }}))), null, "hidden when steps match");
    eq(getLiveRoomStepBannerInfo(normalize(Object.assign({{}}, liveBase, {{ sessionMode: "pass-around", liveRoomId: null, currentStep: "claiming-settle", roomStep: "taya-entry" }}))), null, "hidden offline");

    // 5. Payment form shows non-disabling editing notice while roomStep === "taya-entry"
    state = normalize(Object.assign({{}}, liveBase, {{ currentStep: "claiming-settle", roomStep: "taya-entry" }}));
    var repayHtmlEdit = renderMemberRepaymentSection(calculateShares(state));
    ok(repayHtmlEdit.indexOf('id="repayEditingNotice"') > -1 && repayHtmlEdit.indexOf("Bill is being edited. Amounts may change.") > -1, "renders editing notice");
    ok(repayHtmlEdit.indexOf('id="repayEditingNotice" class="repay-editing-notice" role="status">') > -1, "notice is visible when roomStep=taya-entry");
    ok(repayHtmlEdit.indexOf('<button type="submit" class="btn-primary btn-accent" >') > -1 || !/type="submit"[^>]*disabled/.test(repayHtmlEdit), "payment submit button stays enabled");

    state = normalize(Object.assign({{}}, liveBase, {{ currentStep: "claiming-settle", roomStep: "claiming-settle" }}));
    var repayHtmlNormal = renderMemberRepaymentSection(calculateShares(state));
    ok(repayHtmlNormal.indexOf('id="repayEditingNotice" class="repay-editing-notice" role="status" hidden>') > -1, "notice hidden when roomStep=claiming-settle");

    // 6. Late joiner starting on room's current valid step + invalid-screen forced fallbacks
    eq(clampStageToValid(liveBase, "claiming-settle"), "claiming-settle", "late joiner starts on claiming-settle when valid");
    eq(clampStageToValid(liveBase, "taya-entry"), "taya-entry", "late joiner starts on taya-entry when valid");
    eq(clampStageToValid(liveNoTaya, "roulette"), "roulette", "late joiner starts on roulette when valid");
    var noItems = Object.assign({{}}, liveBase, {{ items: [] }});
    eq(clampStageToValid(noItems, "claiming-settle"), "taya-entry", "late joiner clamps stale claiming-settle to taya-entry when 0 items");
    var fallItems = resolveLiveRoomStepTransition({{
      previousLocalStep: "claiming-settle",
      previousRoomStep: "claiming-settle",
      freshSession: noItems,
      rawRoomStep: "taya-entry"
    }});
    eq(fallItems.nextLocalStep, "taya-entry");
    eq(fallItems.forcedFallbackFrom, "claiming-settle");
    ok(/cleared/i.test(fallItems.fallbackReason));

    var noTaya = Object.assign({{}}, liveBase, {{ tayaId: null }});
    var fallTaya = resolveLiveRoomStepTransition({{
      previousLocalStep: "taya-entry",
      previousRoomStep: "taya-entry",
      freshSession: noTaya,
      rawRoomStep: "roulette"
    }});
    eq(fallTaya.nextLocalStep, "roulette");
    eq(fallTaya.forcedFallbackFrom, "taya-entry");
    ok(/Taya/i.test(fallTaya.fallbackReason));

    var oneFriend = Object.assign({{}}, liveBase, {{ participants: [{{ id: "p1", name: "Alex", isLibre: false }}], tayaId: null, items: [] }});
    var fallSquad = resolveLiveRoomStepTransition({{
      previousLocalStep: "roulette",
      previousRoomStep: "roulette",
      freshSession: oneFriend,
      rawRoomStep: "lobby"
    }});
    eq(fallSquad.nextLocalStep, "lobby");
    eq(fallSquad.forcedFallbackFrom, "roulette");
    ok(/2 friends/i.test(fallSquad.fallbackReason));
  }} finally {{
    state = prevState;
    authUser = prevAuth;
    pendingJoinLookup = prevPending;
  }}
}});

// === B. END-TO-END 4-STAGE LIFECYCLE SIMULATION ===
test("E01 4-stage barkada bill lifecycle: lobby -> roulette -> taya-entry -> settle + refund", () => {{
  var s = createBlankSession();
  eq(canEnterStage(s, "lobby"), true);
  eq(canEnterStage(s, "roulette"), false);

  s.participants = [
    {{ id: "p1", name: "Alex", isLibre: false }},
    {{ id: "p2", name: "Sam", isLibre: false }},
    {{ id: "p3", name: "Marco", isLibre: true }}
  ];
  eq(canEnterStage(s, "roulette"), true);
  eq(canEnterStage(s, "taya-entry"), false);

  s.tayaId = "p1";
  eq(canEnterStage(s, "taya-entry"), true);
  eq(canEnterStage(s, "claiming-settle"), false);

  s.taxPercent = 12;
  s.serviceChargePercent = 10;
  s.flatFee = 50;
  s.items = [
    {{ id: "i1", name: "Sisig", qty: 1, price: 400, splitMode: "shared", claims: [{{ participantId: "p1", slots: 1 }}, {{ participantId: "p2", slots: 1 }}, {{ participantId: "p3", slots: 1 }}] }},
    {{ id: "i2", name: "Iced Tea", qty: 2, price: 200, splitMode: "qty", claims: [{{ participantId: "p1", slots: 1 }}, {{ participantId: "p2", slots: 1 }}] }}
  ];
  eq(canEnterStage(s, "claiming-settle"), true);

  var rBefore = calculateShares(s);
  eq(rBefore.sharesById.get("p3").totalOwed, 0, "Libre friend owes 0");
  var samOwed = rBefore.sharesById.get("p2").totalOwed;
  ok(samOwed > 0, "Sam owes positive share");

  // Overpay then refund exact excess
  s.payments.push({{ id: "pay1", fromParticipantId: "p2", kind: "payment", amount: samOwed + 25, method: "GCash", status: "verified" }});
  var rOver = calculateShares(s);
  eq(rOver.sharesById.get("p2").status, "overpaid");
  eq(rOver.sharesById.get("p2").overpaid, 25);

  s.payments.push({{ id: "pay2", fromParticipantId: "p2", kind: "refund", amount: 25, method: "Cash", status: "verified" }});
  var rSettled = calculateShares(s);
  eq(rSettled.sharesById.get("p2").status, "settled");
  eq(rSettled.allSettled, true);
}});

test("E02 Realistic 5-person barkada dinner: VAT + SC + Flat Fee + Promo + Libre + never shorts Taya", () => {{
  var s = makeSession({{
    title: "Manam BGC Barkada Dinner",
    taxPercent: 12,
    serviceChargePercent: 10,
    flatFee: 75,
    discountType: "fixed",
    discountValue: 200,
    tayaId: "p1",
    participants: [
      {{ id: "p1", name: "Alex", isLibre: false }},
      {{ id: "p2", name: "Sam", isLibre: false }},
      {{ id: "p3", name: "Bea", isLibre: false }},
      {{ id: "p4", name: "Carlo", isLibre: false }},
      {{ id: "p5", name: "Marco (Bday)", isLibre: true }}
    ],
    items: [
      {{ id: "i1", name: "House Crispy Sisig (L)", qty: 1, price: 485, splitMode: "shared", claims: [{{ participantId: "p1", slots: 1 }}, {{ participantId: "p2", slots: 1 }}, {{ participantId: "p3", slots: 1 }}, {{ participantId: "p4", slots: 1 }}, {{ participantId: "p5", slots: 1 }}] }},
      {{ id: "i2", name: "Sinigang Beef Short Rib", qty: 1, price: 695, splitMode: "shared", claims: [{{ participantId: "p1", slots: 1 }}, {{ participantId: "p2", slots: 1 }}, {{ participantId: "p3", slots: 1 }}, {{ participantId: "p5", slots: 1 }}] }},
      {{ id: "i3", name: "Garlic Rice Platter", qty: 5, price: 325, splitMode: "qty", claims: [{{ participantId: "p1", slots: 1 }}, {{ participantId: "p2", slots: 1 }}, {{ participantId: "p3", slots: 1 }}, {{ participantId: "p4", slots: 1 }}, {{ participantId: "p5", slots: 1 }}] }},
      {{ id: "i4", name: "Calamansi Shake", qty: 3, price: 375, splitMode: "qty", claims: [{{ participantId: "p2", slots: 1 }}, {{ participantId: "p4", slots: 1 }}, {{ participantId: "p5", slots: 1 }}] }}
    ]
  }});
  var r = calculateShares(s);
  eq(r.totalUnclaimedSlots, 0);
  eq(r.sharesById.get("p5").totalOwed, 0, "birthday celebrant owes 0");
  var sumShares = r.shares.reduce((sum, x) => sum + x.totalOwed, 0);
  ok(sumShares + 1e-6 >= r.totals.grandTotal, "Option B rounding must never shortchange Taya");
  ok(sumShares - r.totals.grandTotal <= 0.04 + 1e-6, "Rounding surplus bounded to at most 0.01 per paying member");

  // Everyone pays exact shares, Bea overpays by 40 then receives verified refund
  s.payments = [
    {{ id: "pay1", fromParticipantId: "p2", kind: "payment", amount: r.sharesById.get("p2").totalOwed, method: "GCash", status: "verified" }},
    {{ id: "pay2", fromParticipantId: "p3", kind: "payment", amount: Number((r.sharesById.get("p3").totalOwed + 40).toFixed(2)), method: "Maya", status: "verified" }},
    {{ id: "pay3", fromParticipantId: "p4", kind: "payment", amount: r.sharesById.get("p4").totalOwed, method: "Cash", status: "verified" }}
  ];
  var rOver = calculateShares(s);
  eq(rOver.sharesById.get("p3").status, "overpaid");
  eq(rOver.tayaRefundOwed, 40);
  eq(rOver.allSettled, false);

  s.payments.push({{ id: "pay4", fromParticipantId: "p3", kind: "refund", amount: 40, method: "GCash", status: "verified" }});
  var rDone = calculateShares(s);
  eq(rDone.allSettled, true);
  eq(rDone.tayaLeftToCollect, 0);
}});

// === C. SECURITY TESTS ===
test("S01 sanitizeDataImageUrl blocks 10 XSS/injection vectors", () => {{
  var prefix = window.ReceivoCloud.getSignedQrOriginPrefix();
  var bad = [
    "javascript:alert(1)",
    "JAVASCRIPT:alert(1)",
    "data:image/svg+xml;base64,PHN2Zy8+",
    "data:text/html;base64,PHNjcmlwdD4=",
    "data:image/png;base64,abc\\" onerror=\\"alert(1)",
    prefix + "\\" onerror=\\"alert(1)",
    prefix + "<script>alert(1)</script>",
    prefix + "rooms/1/a.jpg\\nalert(1)",
    "http://badelrcjcbarzloebdzd.supabase.co/storage/v1/object/sign/wallet-qrs/rooms/1/a.jpg",
    "https://evil.com/storage/v1/object/sign/wallet-qrs/rooms/1/a.jpg"
  ];
  bad.forEach((v) => eq(sanitizeDataImageUrl(v), "", "should block: " + v));
  eq(sanitizeDataImageUrl("data:image/jpeg;base64,/9j/4AAQ"), "data:image/jpeg;base64,/9j/4AAQ");
  eq(sanitizeDataImageUrl(prefix + "rooms/abc/qr.jpg?token=xyz"), prefix + "rooms/abc/qr.jpg?token=xyz");
}});

test("S02 escapeHtml neutralizes all HTML special characters", () => {{
  eq(escapeHtml(`<img src="x" onerror='a&b'>`), "&lt;img src=&quot;x&quot; onerror=&#39;a&amp;b&#39;&gt;");
  eq(escapeHtml(null), "");
  eq(escapeHtml(undefined), "");
}});

test("S03 formatFriendlyError sanitizes raw Postgres/RLS errors & preserves safe user messages", () => {{
  var rlsErr = formatFriendlyError({{ code: "42501", message: 'new row violates row-level security policy for table "payments"' }}, "Action failed.");
  ok(!/payments|row-level|policy/i.test(rlsErr), "RLS error must not leak table/policy");
  var dupErr = formatFriendlyError({{ code: "23505", message: 'duplicate key value violates unique constraint "participants_room_lower_name_unique_idx"' }}, "Failed.");
  ok(!/participants_room|unique constraint/i.test(dupErr), "Duplicate error must not leak constraint");
  var colErr = formatFriendlyError({{ message: 'column rooms.host_uid does not exist' }}, "Could not sync.");
  eq(colErr, "Could not sync.", "Unknown SQL error falls back cleanly");
  eq(formatFriendlyError(makeFriendlyError("Image is too large (max 3 MB)."), "Fallback"), "Image is too large (max 3 MB).");
}});

// === D. QR ENCODER BOUNDARY TESTS ===
test("Q01 QR encoder handles Version 1 through Version 10 ECC M & L fallback", () => {{
  var m1 = window.ReceivoQR.encodeMatrix("A");
  eq(m1.version, 1); eq(m1.ecc, "M"); eq(m1.size, 21);

  var mUrl = window.ReceivoQR.encodeMatrix("https://receivo.app/?room=ABCD12");
  ok(mUrl.version >= 2 && mUrl.ecc === "M");

  var m213 = window.ReceivoQR.encodeMatrix("x".repeat(213));
  eq(m213.version, 10); eq(m213.ecc, "M");

  var m260 = window.ReceivoQR.encodeMatrix("x".repeat(260));
  eq(m260.version, 10); eq(m260.ecc, "L", "auto fallback to ECC L");

  var threw = false;
  try {{ window.ReceivoQR.encodeMatrix("x".repeat(272)); }} catch (e) {{ threw = true; }}
  ok(threw, "272 bytes must throw cleanly");
}});

// === E. PERFORMANCE BENCHMARKS ===
test("P01 Stress: 40 pax x 150 items x 200 payments calculateShares < 50ms", () => {{
  var parts = [];
  for (var i = 0; i < 40; i += 1) parts.push({{ id: "p" + i, name: "User " + i, isLibre: i === 39 }});
  var items = [];
  for (var j = 0; j < 150; j += 1) {{
    var claims = [];
    for (var k = 0; k < 5; k += 1) claims.push({{ participantId: "p" + ((j + k) % 40), slots: 1 }});
    items.push({{ id: "i" + j, name: "Dish " + j, qty: j % 2 === 0 ? 1 : 5, price: 350.5, splitMode: j % 2 === 0 ? "shared" : "qty", claims }});
  }}
  var pays = [];
  for (var m = 0; m < 200; m += 1) {{
    pays.push({{ id: "pay" + m, fromParticipantId: "p" + ((m % 38) + 1), kind: m % 20 === 0 ? "refund" : "payment", amount: 50, method: "GCash", status: "verified" }});
  }}
  var big = makeSession({{ taxPercent: 12, serviceChargePercent: 10, flatFee: 200, discountType: "fixed", discountValue: 500, participants: parts, items, payments: pays, tayaId: "p0" }});
  var t0 = Date.now();
  var res = calculateShares(big);
  var dt = Date.now() - t0;
  ok(Number.isFinite(res.totals.grandTotal) && res.shares.length === 40);
  ok(dt < 50, "calculateShares took too long: " + dt + "ms");
}});

test("P02 Stress: QR Version 10 SVG generation < 100ms", () => {{
  var t0 = Date.now();
  var svg = window.ReceivoQR.toSvg("https://receivo.app/room/invite?room=ABC123&src=" + "x".repeat(160));
  var dt = Date.now() - t0;
  ok(svg.startsWith("<svg") && dt < 100, "QR V10 took " + dt + "ms");
}});

// === F. ASYNC MOCKED SUPABASE-CLIENT FAILURE, RECOVERY & CONCURRENCY TESTS ===
var asyncTests = [];
asyncTests.push(["U33 Live Mode Roulette is Host-only: non-Host Taya sees member Roulette UI and retains Taya permissions", async () => {{
  var prevState = state;
  var prevAuth = authUser;
  var prevConn = liveConnectionStatus;
  var prevUnlock = tayaRerollUnlocked;
  var prevEmergency = hostEmergencyEditMode;
  var prevFetchRoom = SessionStore.adapters.cloud.fetchRoom;
  var prevDoc = globalThis.document;
  var flushMicrotasks = () => new Promise((r) => setTimeout(r, 0));
  try {{
    globalThis.document = {{ activeElement: null, getElementById: function() {{ return null; }} }};
    SessionStore.adapters.cloud.fetchRoom = function() {{
      return Promise.resolve(Object.assign({{}}, state));
    }};
    liveConnectionStatus = "connected";
    tayaRerollUnlocked = false;
    hostEmergencyEditMode = false;

    var makeLiveRoulette = function(overrides) {{
      return Object.assign(makeSession({{
        sessionMode: "cloud-room",
        liveRoomId: "room_roulette_1",
        rawRoomCode: "RLT123",
        roomCode: "RCV-RLT123",
        hostUid: "u_host",
        tayaUid: "u_taya",
        tayaId: "p2",
        myParticipantId: "p2",
        activeViewerId: "p2",
        currentStep: "roulette",
        roomStep: "roulette",
        participants: [
          {{ id: "p1", name: "Alex", isLibre: false, userId: "u_host" }},
          {{ id: "p2", name: "Sam", isLibre: false, userId: "u_taya" }},
          {{ id: "p3", name: "Ben", isLibre: false, userId: "u_guest" }}
        ],
        items: [],
        payments: [],
        tayaWallets: []
      }}), overrides || {{}});
    }};

    // 1. Non-Host Taya (Sam, u_taya) on Roulette with Taya crowned -> identical UI to regular member (Ben, u_guest)
    authUser = {{ id: "u_taya", is_anonymous: true }};
    state = makeLiveRoulette();
    eq(isLiveHost(state), false, "non-Host Taya is not Host");
    eq(isActualTaya(state), true, "non-Host Taya is still actual Taya");
    eq(isViewerTaya(state), true, "non-Host Taya retains isViewerTaya()");
    eq(canManageRoulette(state), false, "non-Host Taya cannot manage Roulette in Live Mode");
    var tayaRouletteHtml = renderRouletteStage();

    authUser = {{ id: "u_guest", is_anonymous: true }};
    state = makeLiveRoulette({{ myParticipantId: "p3", activeViewerId: "p3" }});
    eq(isViewerTaya(state), false, "regular guest is not Taya");
    eq(canManageRoulette(state), false, "regular guest cannot manage Roulette");
    var guestRouletteHtml = renderRouletteStage();

    eq(tayaRouletteHtml, guestRouletteHtml, "non-Host Taya sees the exact same Roulette screen as other members");
    ok(!tayaRouletteHtml.includes('id="spinDrumBtn"'), "non-Host Taya sees no Spin / Spin Again button");
    ok(!tayaRouletteHtml.includes("Spin the Drum") && !tayaRouletteHtml.includes("Spin Again"), "no Spin/Spin Again text for non-Host Taya");
    ok(!tayaRouletteHtml.includes('id="directPickGrid"') && !tayaRouletteHtml.includes('data-action="direct-pick"'), "no direct-pick controls for non-Host Taya");
    ok(!tayaRouletteHtml.includes('id="toggleTayaRerollLockBtn"'), "no Unlock Reroll button for non-Host Taya");
    ok(tayaRouletteHtml.includes("Sam is the Taya."), "after Taya is picked, non-Host subtitle says '[name] is the Taya.'");
    ok(!tayaRouletteHtml.includes("Waiting for Host to spin."), "picked Taya does not show Waiting for Host to spin");
    ok(!tayaRouletteHtml.includes("Waiting for Host or Taya"), "old Host-or-Taya subcopy is gone");
    ok(tayaRouletteHtml.includes('id="drumName">Sam<'), "drum shows crowned Taya name");

    // When Taya IS crowned, non-Host Taya and regular member both get dock Next -> to enter Encode
    authUser = {{ id: "u_taya", is_anonymous: true }};
    state = makeLiveRoulette();
    var dockCrownedTaya = getDockConfig(state);
    eq(dockCrownedTaya.actionLabel, "Next \u2192");
    eq(dockCrownedTaya.actionEnabled, true, "non-Host Taya can advance from Roulette to Encode");

    // 2. Non-Host Taya attempting spin, direct-pick, or crownTaya directly is blocked with Host-only messages
    testToasts = [];
    testBroadcastSpinCalls = [];
    testReassignTayaCalls = [];
    requestRouletteSpin();
    eq(testBroadcastSpinCalls.length, 0, "requestRouletteSpin must not broadcast or spin for non-Host Taya");
    eq(isSpinning, false);
    eq(testToasts[testToasts.length - 1].msg, "Only the Host can spin Roulette in Live mode.");

    requestDirectPickTaya("p1");
    eq(testReassignTayaCalls.length, 0, "requestDirectPickTaya must not pick for non-Host Taya");
    eq(testToasts[testToasts.length - 1].msg, "Only the Host can pick Taya in Live mode.");

    crownTaya("p1", false, false);
    eq(testReassignTayaCalls.length, 0, "crownTaya must not reassign for non-Host Taya");
    eq(testToasts[testToasts.length - 1].msg, "Only the Host can pick Taya in Live mode.");

    // 3. Before Taya is picked (or even with stale tayaUid while tayaId is null), dock 'Spin' is disabled and drum shows 'Not picked yet'
    authUser = {{ id: "u_taya", is_anonymous: true }};
    state = makeLiveRoulette({{ tayaId: null, tayaUid: "u_taya" }});
    var dockNoTayaNonHost = getDockConfig(state);
    eq(dockNoTayaNonHost.actionLabel, "Spin", "dock shows Spin button before Taya is picked");
    eq(dockNoTayaNonHost.actionEnabled, false, "dock Spin button is disabled for non-Host (even with stale tayaUid)");
    eq(dockNoTayaNonHost.status, "Waiting for Host to spin", "dock status says Waiting for Host to spin");
    eq(getStampInfo(state).sub, "WAITING FOR HOST", "stamp sub says WAITING FOR HOST for non-Host");
    var noTayaHtml = renderRouletteStage();
    ok(!noTayaHtml.includes('id="spinDrumBtn"') && !noTayaHtml.includes('id="directPickGrid"'), "no spin/pick controls when uncrowned for non-Host");
    ok(noTayaHtml.includes("Waiting for Host to spin."), "uncrowned non-Host subtitle says 'Waiting for Host to spin.'");
    ok(noTayaHtml.includes('id="drumName">Not picked yet<'), "uncrowned non-Host drum shows 'Not picked yet'");
    ok(!noTayaHtml.includes("Alex") && !noTayaHtml.includes('id="drumAvatar"'), "uncrowned non-Host drum must not show first payer name or avatar");

    authUser = {{ id: "u_guest", is_anonymous: true }};
    state = makeLiveRoulette({{ tayaId: null, tayaUid: null, myParticipantId: "p3", activeViewerId: "p3" }});
    var dockNoTayaGuest = getDockConfig(state);
    eq(dockNoTayaGuest.actionLabel, "Spin");
    eq(dockNoTayaGuest.actionEnabled, false, "dock Spin button is disabled for regular member");
    eq(dockNoTayaGuest.status, "Waiting for Host to spin");
    var noTayaGuestHtml = renderRouletteStage();
    eq(noTayaGuestHtml, noTayaHtml, "uncrowned non-Host Roulette HTML matches across members");
    ok(noTayaGuestHtml.includes('id="drumName">Not picked yet<') && !noTayaGuestHtml.includes("Alex"));

    // 4. Locked-while-settling state: non-Host Taya sees locked message without Unlock Reroll prompt/button
    authUser = {{ id: "u_taya", is_anonymous: true }};
    state = makeLiveRoulette({{
      items: [{{ id: "i1", name: "Ramen", qty: 1, price: 300, splitMode: "qty", claims: [{{ participantId: "p3", slots: 1 }}] }}]
    }});
    var lockedTayaHtml = renderRouletteStage();
    ok(!lockedTayaHtml.includes('id="toggleTayaRerollLockBtn"'), "non-Host Taya has no Unlock Reroll button");
    ok(!lockedTayaHtml.includes("Tap Unlock Reroll"), "non-Host Taya is not told to tap Unlock Reroll");
    ok(!lockedTayaHtml.includes('id="spinDrumBtn"') && !lockedTayaHtml.includes('id="directPickGrid"'));
    testToasts = [];
    requestRouletteSpin();
    eq(testToasts[testToasts.length - 1].msg, "Only the Host can spin Roulette in Live mode.", "Host-only check runs before lock message");

    // 5. Non-Host Taya KEEPS other Taya permissions: Encode Receipt & Settle payment approvals/wallets/lock
    authUser = {{ id: "u_taya", is_anonymous: true }};
    state = makeLiveRoulette({{
      currentStep: "taya-entry",
      roomStep: "taya-entry",
      items: [{{ id: "i1", name: "Ramen", qty: 2, price: 600, splitMode: "qty", claims: [{{ participantId: "p2", slots: 1 }}, {{ participantId: "p3", slots: 1 }}] }}],
      payments: [{{ id: "pay1", fromParticipantId: "p3", amount: 300, method: "GCash", referenceNo: "REF1", status: "pending" }}]
    }});
    var encodeHtml = renderTayaEntryStage();
    ok(encodeHtml.includes('id="itemForm"'), "non-Host Taya can still encode items");
    ok(!encodeHtml.includes("Only Taya can edit items and charges."), "non-Host Taya is not locked out of Encode");

    state.currentStep = "claiming-settle";
    state.roomStep = "claiming-settle";
    var settleCalc = calculateShares(state);
    var settleHtml = renderClaimSettleStage(settleCalc);
    ok(settleHtml.includes('data-action="confirm-payment"'), "non-Host Taya can still approve payments");
    ok(settleHtml.includes('data-action="decline-payment"'), "non-Host Taya can still decline payments");
    ok(settleHtml.includes('id="backToEncodeBtn"'), "non-Host Taya can still edit bill");
    ok(settleHtml.includes('id="toggleLockClaimsBtn"'), "non-Host Taya can still lock/unlock claims");
    ok(settleHtml.includes('id="openAddWalletBtn"'), "non-Host Taya can still manage payment wallets");
    ok(!settleHtml.includes('id="openSquadModalBtn"'), "Edit Squad stays Host-only");

    // 6. Live Room Host retains full Roulette controls (even after handing Taya to Sam!)
    authUser = {{ id: "u_host", is_anonymous: false }};
    state = makeLiveRoulette({{ myParticipantId: "p1", activeViewerId: "p1", currentStep: "roulette", roomStep: "roulette" }});
    eq(canManageRoulette(state), true, "Host can manage Roulette even when another member is Taya");
    var hostCrownedHtml = renderRouletteStage();
    ok(hostCrownedHtml.includes('id="spinDrumBtn"') && hostCrownedHtml.includes("Spin Again"), "Host sees Spin Again button");
    ok(hostCrownedHtml.includes('id="directPickGrid"') && hostCrownedHtml.includes('data-action="direct-pick"'), "Host sees direct-pick controls");
    ok(hostCrownedHtml.includes("Spin or tap who fronted the bill."));

    testBroadcastSpinCalls = [];
    testReassignTayaCalls = [];
    requestRouletteSpin();
    await flushMicrotasks();
    eq(testBroadcastSpinCalls.length, 1, "Host spin broadcasts winner and payer order");
    eq(testReassignTayaCalls.length, 1, "Host spin assigns Taya (reduced motion in U33)");
    requestDirectPickTaya("p3");
    await flushMicrotasks();
    eq(testBroadcastSpinCalls.length, 1, "Direct pick sends no spin broadcast");
    eq(testReassignTayaCalls.length, 2, "Host can direct-pick Taya");
    eq(testReassignTayaCalls[1].participantId, "p3");

    state = makeLiveRoulette({{ myParticipantId: "p1", activeViewerId: "p1", tayaId: null, tayaUid: null, currentStep: "roulette", roomStep: "roulette" }});
    var hostUncrownedHtml = renderRouletteStage();
    ok(hostUncrownedHtml.includes('id="drumName">Alex<') && !hostUncrownedHtml.includes("Not picked yet"), "Host still sees first payer in drum before spin");
    var dockHostUncrowned = getDockConfig(state);
    eq(dockHostUncrowned.actionLabel, "Spin");
    eq(dockHostUncrowned.actionEnabled, true, "Host has enabled dock Spin button");
    eq(dockHostUncrowned.status, "3 eligible \u00B7 spin or direct pick");
    eq(getStampInfo(state).sub, "SPIN OR DIRECT PICK");

    // Reconnecting Host temporarily sees disabled dock Spin button and reconnecting subcopy
    liveConnectionStatus = "reconnecting";
    eq(getDockConfig(state).actionEnabled, false, "Host dock Spin disables while reconnecting");
    ok(renderRouletteStage().includes("Reconnecting"), "Host sees reconnecting subcopy while disconnected");
    liveConnectionStatus = "connected";

    // 7. Offline pass-around mode stays unchanged: Spin, direct-pick, first payer in drum, enabled dock Spin
    authUser = null;
    state = makeSession({{
      sessionMode: "local",
      liveRoomId: null,
      currentStep: "roulette",
      tayaId: null,
      activeViewerId: "p2",
      participants: [{{ id: "p1", name: "Alex", isLibre: false }}, {{ id: "p2", name: "Sam", isLibre: false }}]
    }});
    eq(canManageRoulette(state), true, "Offline mode allows Roulette controls");
    var offHtml = renderRouletteStage();
    ok(offHtml.includes('id="spinDrumBtn"') && offHtml.includes("Spin the Drum"));
    ok(offHtml.includes('id="directPickGrid"'));
    ok(offHtml.includes('id="drumName">Alex<') && !offHtml.includes("Not picked yet"), "Pass-around mode keeps first payer in drum");
    var offDock = getDockConfig(state);
    eq(offDock.actionLabel, "Spin");
    eq(offDock.actionEnabled, true);
  }} finally {{
    state = prevState;
    authUser = prevAuth;
    liveConnectionStatus = prevConn;
    tayaRerollUnlocked = prevUnlock;
    hostEmergencyEditMode = prevEmergency;
    SessionStore.adapters.cloud.fetchRoom = prevFetchRoom;
    globalThis.document = prevDoc;
    liveRefreshInFlight = false;
    liveRefreshQueued = false;
    testToasts = [];
    testBroadcastSpinCalls = [];
    testReassignTayaCalls = [];
    cancelRouletteSpin({{ discardPendingDb: true }});
  }}
}}]);
var mockState = {{
  errors: {{}},
  removedStorage: [],
  uploadedStorage: [],
  signedCalls: 0,
  signedOut: false,
  activeUid: "u1",
  missingZeroShareColumn: false,
  liveDb: null,
  channels: [],
  removedChannels: []
}};

function makeTableChain(table) {{
  var op = "select";
  var selectCols = "";
  var updatePatch = null;
  var chain = {{
    select: function(cols) {{ selectCols = String(cols || ""); return chain; }},
    eq: function() {{ return chain; }},
    order: function() {{ return chain; }},
    gt: function() {{ return chain; }},
    limit: function() {{ return chain; }},
    insert: function() {{ op = "insert"; return chain; }},
    update: function(patch) {{ op = "update"; updatePatch = patch || {{}}; return chain; }},
    delete: function() {{ op = "delete"; return chain; }},
    single: function() {{
      if (mockState.errors[table]) return Promise.resolve({{ data: null, error: new Error(mockState.errors[table]) }});
      if (table === "rooms" && mockState.liveDb) {{
        var roomRow = mockState.liveDb.room;
        if (mockState.missingZeroShareColumn && (selectCols.indexOf("zero_share_confirmed_sig") !== -1 || (updatePatch && Object.prototype.hasOwnProperty.call(updatePatch, "zero_share_confirmed_sig")))) {{
          return Promise.resolve({{ data: null, error: Object.assign(new Error('column rooms.zero_share_confirmed_sig does not exist'), {{ code: "42703" }}) }});
        }}
        if (op === "update") {{
          var isAllowed = mockState.activeUid === roomRow.host_uid || mockState.activeUid === roomRow.taya_uid;
          if (!isAllowed) {{
            return Promise.resolve({{ data: null, error: Object.assign(new Error("new row violates row-level security policy"), {{ code: "42501" }}) }});
          }}
          Object.assign(roomRow, updatePatch);
        }}
        var copy = Object.assign({{}}, roomRow);
        if (mockState.missingZeroShareColumn) delete copy.zero_share_confirmed_sig;
        return Promise.resolve({{ data: copy, error: null }});
      }}
      if (table === "rooms") return Promise.resolve({{ data: {{ id: "r1", room_code: "ABC123", host_uid: "u1", title: "Dinner", current_step: "claiming-settle", claims_locked: false, zero_share_confirmed_sig: null, taya_participant_id: "p1", taya_uid: "u1", tax_percent: 0, service_charge_percent: 0, flat_fee: 0, discount_type: "fixed", discount_value: 0 }}, error: null }});
      if (table === "room_wallets") return Promise.resolve({{ data: {{ id: "w1", qr_storage_path: "rooms/r1/new.jpg" }}, error: null }});
      return Promise.resolve({{ data: {{}}, error: null }});
    }},
    then: function(resolve, reject) {{
      if (mockState.errors[table]) return Promise.resolve({{ data: null, error: new Error(mockState.errors[table]) }}).then(resolve, reject);
      if (mockState.liveDb) {{
        if (table === "participants") return Promise.resolve({{ data: mockState.liveDb.participants.map((p) => Object.assign({{}}, p)), error: null }}).then(resolve, reject);
        if (table === "items") return Promise.resolve({{ data: mockState.liveDb.items.map((it) => Object.assign({{}}, it)), error: null }}).then(resolve, reject);
        if (table === "item_claims") return Promise.resolve({{ data: mockState.liveDb.item_claims.map((c) => Object.assign({{}}, c)), error: null }}).then(resolve, reject);
        if (table === "room_wallets") return Promise.resolve({{ data: mockState.liveDb.room_wallets.slice(), error: null }}).then(resolve, reject);
        if (table === "payments") return Promise.resolve({{ data: mockState.liveDb.payments.slice(), error: null }}).then(resolve, reject);
      }}
      if (table === "participants") return Promise.resolve({{ data: [{{ id: "p1", name: "Alex", is_libre: false, user_id: "u1" }}], error: null }}).then(resolve, reject);
      if (table === "items") return Promise.resolve({{ data: [{{ id: "i1", name: "Pizza", qty: 1, price: 200, split_mode: "shared" }}], error: null }}).then(resolve, reject);
      if (table === "item_claims") return Promise.resolve({{ data: [{{ item_id: "i1", participant_id: "p1", slots: 1 }}], error: null }}).then(resolve, reject);
      if (table === "room_wallets") return Promise.resolve({{ data: [{{ id: "w1", label: "GCash", account_details: "0917", fee_tag: "0 FEE", qr_storage_path: "rooms/r1/a.jpg" }}, {{ id: "w2", label: "Personal", account_details: "0918", fee_tag: "", qr_storage_path: "users/u1/personal.jpg" }}], error: null }}).then(resolve, reject);
      if (table === "payments") return Promise.resolve({{ data: [{{ id: "pay1", from_participant_id: "p1", kind: "refund", amount: 50, method: "Cash", status: "verified", display_time: "12:00" }}], error: null }}).then(resolve, reject);
      return Promise.resolve({{ data: [], error: null }}).then(resolve, reject);
    }}
  }};
  return chain;
}}

window.supabase = {{
  createClient: function() {{
    return {{
      auth: {{
        getSession: function() {{ return Promise.resolve({{ data: {{ session: {{ access_token: "tok123", user: {{ id: mockState.activeUid, is_anonymous: mockState.activeUid !== "u1" }} }} }}, error: null }}); }},
        signOut: function() {{ mockState.signedOut = true; return Promise.resolve({{ error: null }}); }}
      }},
      from: makeTableChain,
      channel: function(topic) {{
        var ch = {{
          topic: topic,
          handlers: [],
          sent: [],
          statusCb: null,
          on: function(type, filter, cb) {{
            ch.handlers.push({{ type: type, filter: filter, cb: cb }});
            return ch;
          }},
          subscribe: function(cb) {{
            ch.statusCb = cb || null;
            if (typeof cb === "function") cb("SUBSCRIBED");
            return ch;
          }},
          send: function(msg) {{
            ch.sent.push(msg);
            return Promise.resolve("ok");
          }},
          emitBroadcast: function(eventName, payload) {{
            ch.handlers.forEach(function(h) {{
              if (h.type === "broadcast" && h.filter && h.filter.event === eventName) {{
                h.cb({{ type: "broadcast", event: eventName, payload: payload }});
              }}
            }});
          }}
        }};
        mockState.channels.push(ch);
        return ch;
      }},
      removeChannel: function(ch) {{
        mockState.removedChannels.push(ch);
      }},
      storage: {{
        from: function() {{
          return {{
            upload: function(path) {{ mockState.uploadedStorage.push(path); return Promise.resolve({{ error: null }}); }},
            remove: function(paths) {{ mockState.removedStorage = mockState.removedStorage.concat(paths); return Promise.resolve({{ error: null }}); }},
            createSignedUrl: function(path) {{ mockState.signedCalls += 1; return Promise.resolve({{ data: {{ signedUrl: "https://badelrcjcbarzloebdzd.supabase.co/storage/v1/object/sign/wallet-qrs/" + path + "?n=" + mockState.signedCalls }}, error: null }}); }},
            createSignedUrls: function(paths) {{ mockState.signedCalls += 1; return Promise.resolve({{ data: paths.map((p) => ({{ path: p, signedUrl: "https://badelrcjcbarzloebdzd.supabase.co/storage/v1/object/sign/wallet-qrs/" + p + "?n=" + mockState.signedCalls }})), error: null }}); }}
          }};
        }}
      }}
    }};
  }}
}};

asyncTests.push(["F01 fetchFullRoom rejects if ANY of the 6 child queries errors", async () => {{
  for (const tbl of ["rooms", "participants", "items", "item_claims", "room_wallets", "payments"]) {{
    mockState.errors = {{}};
    mockState.errors[tbl] = "simulated failure on " + tbl;
    let threw = false;
    try {{ await window.ReceivoCloud.fetchFullRoom("r1"); }} catch (e) {{ threw = true; }}
    ok(threw, "fetchFullRoom MUST reject when " + tbl + " errors");
  }}
  mockState.errors = {{}};
  var room = await window.ReceivoCloud.fetchFullRoom("r1");
  eq(room.payments[0].kind, "refund", "maps refund kind cleanly");
  eq(room.participants.length, 1);
}}]);

asyncTests.push(["F02 resignQrPath bypasses cache and fetches fresh signed URL", async () => {{
  mockState.errors = {{}};
  var u1 = await window.ReceivoCloud.signQrPath("rooms/r1/test.jpg");
  var u2 = await window.ReceivoCloud.signQrPath("rooms/r1/test.jpg");
  eq(u1, u2, "cache hit returns same signed URL");
  var u3 = await window.ReceivoCloud.resignQrPath("rooms/r1/test.jpg");
  ok(u3 !== u1, "resignQrPath forces fresh signed URL");
}}]);

asyncTests.push(["F03 upsertRoomWallet cleans up orphan blob on DB error & GC old blob on replace", async () => {{
  mockState.uploadedStorage = [];
  mockState.removedStorage = [];
  mockState.errors = {{ room_wallets: "DB insert failed" }};
  let threw = false;
  try {{
    await window.ReceivoCloud.upsertRoomWallet("r1", {{ label: "GCash", accountDetails: "0917", qrDataUrl: "data:image/jpeg;base64,/9j/4AAQ" }}, null);
  }} catch (e) {{ threw = true; }}
  ok(threw, "upsertRoomWallet throws on DB error");
  eq(mockState.uploadedStorage.length, 1);
  eq(mockState.removedStorage[0], mockState.uploadedStorage[0], "orphan blob rolled back from storage");

  mockState.errors = {{}};
  mockState.removedStorage = [];
  await window.ReceivoCloud.upsertRoomWallet("r1", {{ id: "11111111-1111-1111-1111-111111111111", label: "GCash", accountDetails: "0917", qrDataUrl: "data:image/jpeg;base64,/9j/4AAQ" }}, "rooms/r1/old.jpg");
  ok(mockState.removedStorage.includes("rooms/r1/old.jpg"), "previous room QR garbage-collected");
}}]);

asyncTests.push(["F04 deleteRoomAndWipeWallets ONLY deletes rooms/<id>/ blobs, NEVER users/<uid>/", async () => {{
  mockState.errors = {{}};
  mockState.removedStorage = [];
  await window.ReceivoCloud.deleteRoomAndWipeWallets("r1");
  ok(mockState.removedStorage.includes("rooms/r1/a.jpg"), "room QR deleted");
  ok(!mockState.removedStorage.some((p) => p.startsWith("users/")), "personal user QR NEVER touched");
}}]);

asyncTests.push(["F05 deleteAccount sends Bearer JWT and signs out locally", async () => {{
  mockState.errors = {{}};
  fetchCalls = [];
  mockState.signedOut = false;
  var res = await window.ReceivoCloud.deleteAccount();
  ok(res.ok === true);
  eq(fetchCalls.length, 1);
  eq(fetchCalls[0].opts.headers.Authorization, "Bearer tok123");
  ok(mockState.signedOut === true, "local signOut called");
}}]);

asyncTests.push(["F06 runLockedAction blocks concurrent double-submits & unlocks after rejection", async () => {{
  let calls = 0;
  var p1 = runLockedAction("double-tap", () => new Promise((resolve) => {{ calls += 1; resolve("ok"); }}));
  var p2 = runLockedAction("double-tap", () => new Promise((resolve) => {{ calls += 1; resolve("dup"); }}));
  var p3 = runLockedAction("double-tap", () => new Promise((resolve) => {{ calls += 1; resolve("dup2"); }}));
  await Promise.all([p1, p2, p3]);
  eq(calls, 1, "concurrent triple-tap executed exactly once");

  let errCaught = false;
  try {{ await runLockedAction("err-key", () => Promise.reject(new Error("boom"))); }} catch (e) {{ errCaught = true; }}
  ok(errCaught);
  eq(inFlightActions.has("err-key"), false, "lock released after rejection");
}}]);

asyncTests.push(["F07 upsertItem propagates item_claims delete error when clearClaims=true", async () => {{
  mockState.errors = {{ item_claims: "claim delete failed" }};
  let threw = false;
  try {{
    await window.ReceivoCloud.upsertItem("r1", {{ id: "11111111-1111-1111-1111-111111111111", name: "Pizza", qty: 1, price: 200, splitMode: "qty" }}, true);
  }} catch (e) {{ threw = true; }}
  ok(threw, "upsertItem MUST reject if clearing invalidated claims fails");
  mockState.errors = {{}};
}}]);

asyncTests.push(["F08 sw.js uses network-first no-cache, purges old caches, serves offline / & /?app=1, bypasses cross-origin", async () => {{
  var swListeners = {{}};
  var deletedCaches = [];
  var precachedItems = [];
  var claimed = false;
  var skippedWaiting = false;
  var fetchLog = [];
  var swSelf = {{
    location: {{ origin: "https://jochie01.github.io" }},
    addEventListener: function(type, fn) {{ swListeners[type] = fn; }},
    skipWaiting: function() {{ skippedWaiting = true; }},
    clients: {{ claim: function() {{ claimed = true; return Promise.resolve(); }} }}
  }};
  var activeCacheMatch = {json.dumps(sw_src)}.match(/const CACHE_NAME = "([^"]+)"/);
  var activeCacheName = activeCacheMatch ? activeCacheMatch[1] : "receivo-shell-v2-10";
  var swCaches = {{
    match: function(key) {{
      var k = typeof key === "string" ? key : (key && key.url);
      if (k === "./index.html") return Promise.resolve({{ ok: true, status: 200, body: "CACHED_INDEX_HTML" }});
      if (k === "https://jochie01.github.io/RecievO/icon-192.png") return Promise.resolve({{ ok: true, status: 200, body: "CACHED_PNG" }});
      return Promise.resolve(undefined);
    }},
    open: function() {{ return Promise.resolve({{ addAll: function(items) {{ precachedItems = items || []; return Promise.resolve(); }}, put: function() {{ return Promise.resolve(); }} }}); }},
    keys: function() {{ return Promise.resolve(["receivo-shell-v2-6", "receivo-shell-v2-8", activeCacheName]); }},
    delete: function(k) {{ deletedCaches.push(k); return Promise.resolve(true); }}
  }};
  var onlineMode = true;
  var swFetch = function(url, opts) {{
    fetchLog.push({{ url: String(url), cache: opts && opts.cache }});
    if (!onlineMode) return Promise.reject(new Error("offline"));
    return Promise.resolve({{ ok: true, status: 200, type: "basic", body: "FRESH_NET:" + url, clone: function() {{ return this; }} }});
  }};
  var MockRequest = function(url, opts) {{ this.url = url; this.cache = opts && opts.cache; }};
  var runner = new Function("self", "caches", "fetch", "URL", "Response", "Request", {json.dumps(sw_src)});
  runner(swSelf, swCaches, swFetch, URL, function(b, init) {{ this.body = b; this.status = init && init.status; }}, MockRequest);

  // 1. Install precaches with cache: no-cache & calls skipWaiting; Activate purges old caches + claims clients
  var installDone = null;
  swListeners.install({{ waitUntil: function(p) {{ installDone = p; }} }});
  await installDone;
  ok(skippedWaiting === true, "sw.js install calls skipWaiting");
  ok(precachedItems.length >= 10 && precachedItems.every((r) => r && r.cache === "no-cache"), "sw.js precaches with cache: no-cache");

  var activateDone = null;
  swListeners.activate({{ waitUntil: function(p) {{ activateDone = p; }} }});
  await activateDone;
  ok(deletedCaches.includes("receivo-shell-v2-6") && deletedCaches.includes("receivo-shell-v2-8"), "old caches deleted");
  ok(!deletedCaches.includes(activeCacheName), "current cache kept");
  ok(claimed === true, "activate calls clients.claim()");

  // 2. Online navigate & core JS asset use network-first with cache: no-cache
  onlineMode = true;
  var navOnline = null;
  swListeners.fetch({{ request: {{ method: "GET", mode: "navigate", url: "https://jochie01.github.io/RecievO/" }}, respondWith: function(p) {{ navOnline = p; }} }});
  var navOnlineRes = await navOnline;
  eq(navOnlineRes.body, "FRESH_NET:https://jochie01.github.io/RecievO/");
  eq(fetchLog[fetchLog.length - 1].cache, "no-cache");

  var jsOnline = null;
  swListeners.fetch({{ request: {{ method: "GET", mode: "no-cors", url: "https://jochie01.github.io/RecievO/app.js" }}, respondWith: function(p) {{ jsOnline = p; }} }});
  var jsOnlineRes = await jsOnline;
  eq(jsOnlineRes.body, "FRESH_NET:https://jochie01.github.io/RecievO/app.js");
  eq(fetchLog[fetchLog.length - 1].cache, "no-cache");

  // 3. Static PNG icon uses cache-first
  var pngHit = null;
  swListeners.fetch({{ request: {{ method: "GET", mode: "no-cors", url: "https://jochie01.github.io/RecievO/icon-192.png" }}, respondWith: function(p) {{ pngHit = p; }} }});
  eq((await pngHit).body, "CACHED_PNG");

  // 4. Offline navigate to / and /?app=1 falls back to cached ./index.html
  onlineMode = false;
  for (const offlineUrl of ["https://jochie01.github.io/RecievO/", "https://jochie01.github.io/RecievO/?app=1"]) {{
    var navOffline = null;
    swListeners.fetch({{ request: {{ method: "GET", mode: "navigate", url: offlineUrl }}, respondWith: function(p) {{ navOffline = p; }} }});
    eq((await navOffline).body, "CACHED_INDEX_HTML", "offline fallback for " + offlineUrl);
  }}

  // 5. Cross-origin (Supabase / CDN / Fonts) requests are never intercepted
  for (const extUrl of [
    "https://badelrcjcbarzloebdzd.supabase.co/rest/v1/rooms",
    "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.49.4/dist/umd/supabase.min.js",
    "https://fonts.googleapis.com/css2?family=Space+Grotesk"
  ]) {{
    var intercepted = false;
    swListeners.fetch({{ request: {{ method: "GET", mode: "cors", url: extUrl }}, respondWith: function() {{ intercepted = true; }} }});
    eq(intercepted, false, "sw.js must bypass " + extUrl);
  }}
}}]);

asyncTests.push(["F09 Two-device Live Room zero-share confirmation persists on rooms row, enforces Host/Taya RLS, clears on claim change & survives pre-migration deploy", async () => {{
  mockState.errors = {{}};
  mockState.missingZeroShareColumn = false;
  mockState.liveDb = {{
    room: {{
      id: "r_live_2dev",
      room_code: "TWO222",
      host_uid: "u1",
      taya_participant_id: "p1",
      taya_uid: "u1",
      title: "Barkada Dinner",
      current_step: "claiming-settle",
      claims_locked: false,
      zero_share_confirmed_sig: null,
      selected_wallet_id: null,
      tax_percent: 0,
      service_charge_percent: 0,
      flat_fee: 0,
      discount_type: "fixed",
      discount_value: 0
    }},
    participants: [
      {{ id: "p1", name: "Alex", is_libre: false, user_id: "u1" }},
      {{ id: "p2", name: "Ben", is_libre: false, user_id: "u_guest_ben" }},
      {{ id: "p3", name: "Cara", is_libre: false, user_id: "u_guest_cara" }}
    ],
    items: [{{ id: "i1", name: "Crispy Pata", qty: 1, price: 600, split_mode: "shared" }}],
    item_claims: [{{ item_id: "i1", participant_id: "p1", slots: 1 }}],
    room_wallets: [],
    payments: []
  }};

  try {{
    // 1. Device A (Host/Taya) and Device B (Guest Ben) both fetch the Live Room before confirmation
    mockState.activeUid = "u1";
    var devABefore = normalize(await window.ReceivoCloud.fetchFullRoom("r_live_2dev"));
    var calcABefore = calculateShares(devABefore);
    eq(calcABefore.needsZeroShareConfirm, true, "Device A must confirm before settled");
    eq(isSessionSettled(devABefore, calcABefore), false);

    mockState.activeUid = "u_guest_ben";
    var devBBefore = normalize(await window.ReceivoCloud.fetchFullRoom("r_live_2dev"));
    var calcBBefore = calculateShares(devBBefore);
    eq(devBBefore.myParticipantId, "p2", "Device B resolves Ben seat");
    eq(calcBBefore.needsZeroShareConfirm, true, "Device B sees unconfirmed state");
    eq(isSessionSettled(devBBefore, calcBBefore), false);

    // 2. Guest (Device B) attempts to confirm -> DB RLS rejects
    var guestBlocked = false;
    try {{
      await window.ReceivoCloud.setZeroShareConfirmedSig("r_live_2dev", calcBBefore.claimsSignature);
    }} catch (e) {{
      guestBlocked = e && e.code === "42501";
    }}
    ok(guestBlocked, "Guest must be blocked by DB RLS from setting zero_share_confirmed_sig");
    eq(mockState.liveDb.room.zero_share_confirmed_sig, null);

    // 3. Host/Taya (Device A) confirms -> persisted to rooms.zero_share_confirmed_sig in Supabase
    mockState.activeUid = "u1";
    await window.ReceivoCloud.setZeroShareConfirmedSig("r_live_2dev", calcABefore.claimsSignature);
    eq(mockState.liveDb.room.zero_share_confirmed_sig, calcABefore.claimsSignature);

    // 4. Second device (Device B, Guest Ben) fetches via Realtime refresh -> sees settled receipt!
    mockState.activeUid = "u_guest_ben";
    var devBAfter = normalize(await window.ReceivoCloud.fetchFullRoom("r_live_2dev"));
    var calcBAfter = calculateShares(devBAfter);
    eq(devBAfter.zeroShareConfirmedSig, calcABefore.claimsSignature, "Device B receives persisted confirmation from rooms row");
    eq(calcBAfter.needsZeroShareConfirm, false, "Device B no longer waits for confirmation");
    eq(calcBAfter.settledReady, true, "Device B sees settled receipt");
    eq(isSessionSettled(devBAfter, calcBAfter), true);

    // 5. Device A reopens fresh (new fetch, zero local/session storage) -> still settled
    mockState.activeUid = "u1";
    var devAReopen = normalize(await window.ReceivoCloud.fetchFullRoom("r_live_2dev"));
    eq(isSessionSettled(devAReopen), true, "Device A stays settled after reopening app");

    // 6. Claim changes on Device B (Ben claims, triggering DB clear, then unclaims back) -> both devices ask again
    mockState.liveDb.item_claims.push({{ item_id: "i1", participant_id: "p2", slots: 1 }});
    mockState.liveDb.room.zero_share_confirmed_sig = null; // DB trigger item_claims_clear_zero_share_confirm
    mockState.liveDb.item_claims = [{{ item_id: "i1", participant_id: "p1", slots: 1 }}];

    mockState.activeUid = "u1";
    var devAAfterChange = normalize(await window.ReceivoCloud.fetchFullRoom("r_live_2dev"));
    eq(calculateShares(devAAfterChange).needsZeroShareConfirm, true, "Device A asks again after claim change");
    eq(isSessionSettled(devAAfterChange), false);

    mockState.activeUid = "u_guest_ben";
    var devBAfterChange = normalize(await window.ReceivoCloud.fetchFullRoom("r_live_2dev"));
    eq(calculateShares(devBAfterChange).needsZeroShareConfirm, true, "Device B reverts to unconfirmed after claim change");
    eq(isSessionSettled(devBAfterChange), false);

    // 7. Pre-migration deploy safety: missing DB column falls back cleanly on fetch & fails friendly on confirm
    mockState.missingZeroShareColumn = true;
    mockState.activeUid = "u1";
    var preMigRoom = normalize(await window.ReceivoCloud.fetchFullRoom("r_live_2dev"));
    eq(preMigRoom.zeroShareConfirmedSig, null, "fetchFullRoom falls back gracefully before migration");
    eq(preMigRoom.items.length, 1, "Live Room still loads normally before migration");
    var migErrCode = "";
    try {{
      await window.ReceivoCloud.setZeroShareConfirmedSig("r_live_2dev", calcABefore.claimsSignature);
    }} catch (e) {{
      migErrCode = e && e.code;
    }}
    eq(migErrCode, "ZERO_SHARE_MIGRATION_REQUIRED", "confirm surfaces clean migration error before SQL runs");
  }} finally {{
    mockState.activeUid = "u1";
    mockState.missingZeroShareColumn = false;
    mockState.liveDb = null;
  }}
}}]);

asyncTests.push(["F10 Picking a payment Method saves choice, blurs SELECT, and flushes deferred Live Room render", async () => {{
  var prevDoc = globalThis.document;
  var prevDraft = payMethodDraft;
  var prevSpy = testRenderSpy;
  try {{
    var renderCalls = [];
    testRenderSpy = function(opts) {{ renderCalls.push(opts); }};
    liveRenderDeferred = false;
    liveDeferredPopStamp = false;
    deferredBlurTarget = null;

    var blurListeners = [];
    var mockSelect = {{
      tagName: "SELECT",
      value: "GCash",
      blurred: 0,
      addEventListener: function(type, fn) {{ if (type === "blur") blurListeners.push(fn); }},
      blur: function() {{
        this.blurred += 1;
        if (globalThis.document.activeElement === this) {{
          globalThis.document.activeElement = {{ tagName: "BODY" }};
        }}
        var list = blurListeners.splice(0, blurListeners.length);
        list.forEach(function(fn) {{ fn({{ relatedTarget: null }}); }});
      }}
    }};
    globalThis.document = {{ activeElement: mockSelect }};

    // 1. Remote claim arrives while Method dropdown is open/focused -> render defers cleanly
    eq(isFormInputElement(globalThis.document.activeElement), true);
    deferLiveRenderUntilBlur(mockSelect, true);
    eq(liveRenderDeferred, true);
    eq(renderCalls.length, 0);

    // 2. User picks "Maya" -> saves draft, blurs SELECT, and pending Live Room render flushes
    mockSelect.value = "Maya";
    handlePayMethodSelectChange(mockSelect);
    eq(payMethodDraft, "Maya", "saves selected payment method");
    eq(mockSelect.blurred, 1, "blurs SELECT after picking method");
    eq(isFormInputElement(globalThis.document.activeElement), false, "focus no longer stuck on SELECT");

    await new Promise(function(resolve) {{ setTimeout(resolve, 25); }});
    eq(liveRenderDeferred, false, "deferred render flushed after blur");
    eq(renderCalls.length, 1, "pending Live Room update rendered once");
    eq(renderCalls[0].preserveScrollAnchor, true, "preserves scroll anchor on flush");
    eq(payMethodDraft, "Maya", "chosen payment method preserved after render");

    // 3. Picking "Cash" first blurs SELECT immediately so a subsequent remote claim is NOT blocked
    globalThis.document.activeElement = mockSelect;
    mockSelect.value = "Cash";
    handlePayMethodSelectChange(mockSelect);
    eq(payMethodDraft, "Cash");
    eq(isFormInputElement(globalThis.document.activeElement), false, "subsequent Live Room updates will not be delayed");
  }} finally {{
    globalThis.document = prevDoc;
    payMethodDraft = prevDraft;
    testRenderSpy = prevSpy;
    liveRenderDeferred = false;
    liveDeferredPopStamp = false;
    deferredBlurTarget = null;
  }}
}}]);

asyncTests.push(["F11 Fixed banner and payment editing notice appear via renderChrome while an input is focused without losing typed text, and deferred advance to Settle flushes on blur", async () => {{
  var prevState = state;
  var prevDoc = globalThis.document;
  var prevSpy = testRenderSpy;
  var prevScrollBy = window.scrollBy;
  var prevScrollTo = window.scrollTo;
  var prevInnerH = window.innerHeight;
  var prevPending = pendingJoinLookup;
  try {{
    pendingJoinLookup = null;
    testToasts = [];
    var renderCalls = [];
    testRenderSpy = function(opts) {{ renderCalls.push(opts); }};
    var scrolledBy = [];
    window.scrollBy = function(x, y) {{ scrolledBy.push({{ x: x, y: y }}); }};
    window.scrollTo = function() {{}};
    window.innerHeight = 667;

    liveRenderDeferred = false;
    liveDeferredPopStamp = false;
    deferredBlurTarget = null;
    pendingAutoAdvanceStep = null;

    var bodyClasses = {{}};
    var wrapEl = {{ hidden: true, getBoundingClientRect: function() {{ return {{ top: 483, bottom: 523, height: 40 }}; }} }};
    var textEl = {{ textContent: "" }};
    var btnEl = {{ textContent: "", dataset: {{}} }};
    var noticeEl = {{ hidden: true }};
    var roleBarEl = {{ getBoundingClientRect: function() {{ return {{ top: 12, bottom: 60, height: 48 }}; }} }};
    var inputBottom = 390;
    var submitBottom = 435;
    var blurListeners = [];
    var mockRefInput = {{
      id: "payRefInput",
      tagName: "INPUT",
      value: "GCASH-4201",
      addEventListener: function(type, fn) {{ if (type === "blur") blurListeners.push(fn); }},
      getBoundingClientRect: function() {{ return {{ top: inputBottom - 42, bottom: inputBottom, height: 42 }}; }},
      closest: function() {{ return null; }}
    }};
    var mockSubmitBtn = {{
      getBoundingClientRect: function() {{ return {{ top: submitBottom - 44, bottom: submitBottom, height: 44 }}; }}
    }};

    globalThis.document = {{
      activeElement: mockRefInput,
      body: {{
        classList: {{
          toggle: function(name, force) {{ if (force) bodyClasses[name] = true; else delete bodyClasses[name]; }}
        }}
      }},
      getElementById: function(id) {{
        if (id === "liveStepBannerWrap") return wrapEl;
        if (id === "liveStepBannerText") return textEl;
        if (id === "liveStepBannerBtn") return btnEl;
        if (id === "repayEditingNotice") return noticeEl;
        if (id === "roleBar") return roleBarEl;
        return null;
      }},
      querySelector: function(sel) {{
        if (sel === '#repayForm button[type="submit"]') return mockSubmitBtn;
        return null;
      }}
    }};

    // 1. Guest is actively typing in #payRefInput on Claim & Settle; room moves to Encode (taya-entry)
    state = normalize(makeSession({{
      sessionMode: "cloud-room",
      liveRoomId: "r_focus_1",
      hostUid: "u_host",
      tayaUid: "u_host",
      myParticipantId: "p2",
      activeViewerId: "p2",
      currentStep: "claiming-settle",
      roomStep: "taya-entry",
      items: [{{ id: "i1", name: "Iced Tea", qty: 2, price: 180, splitMode: "qty", claims: [{{ participantId: "p2", slots: 1 }}] }}]
    }}));
    deferLiveRenderUntilBlur(mockRefInput, false);
    renderLiveStepBanner();
    syncRepayEditingNotice();
    ensureInteractiveNotCoveredByLiveBanner();

    eq(wrapEl.hidden, false, "fixed banner visible while input is focused");
    eq(textEl.textContent, "The receipt is being edited");
    eq(btnEl.textContent, "Go to Encode");
    eq(bodyClasses["has-live-step-banner"], true);
    eq(noticeEl.hidden, false, "repay editing notice visible even while typing");
    eq(globalThis.document.activeElement, mockRefInput, "input focus preserved");
    eq(mockRefInput.value, "GCASH-4201", "typed text preserved");
    eq(liveRenderDeferred, true);
    eq(renderCalls.length, 0, "body render stayed deferred");
    eq(scrolledBy.length, 0, "no scroll nudge when form is already above banner");

    // 2. If I've Paid button would be covered by banner (bottom 512 > bannerTop - 8 = 475), nudges just enough
    submitBottom = 512;
    ensureInteractiveNotCoveredByLiveBanner();
    eq(scrolledBy.length, 1, "nudges scroll when submit button overlaps fixed banner");
    ok(scrolledBy[0].y >= 37, "nudge clears banner + 8px margin (got " + scrolledBy[0].y + ")");

    // 3. Member typing in Lobby when room advances lobby -> roulette (empty tayaId):
    //    keeps typed text while focused, shows banner, and auto-moves to Roulette after blur
    var prevFetchRoom = SessionStore.adapters.cloud.fetchRoom;
    var prevLastRoomStep = lastSyncedRoomStep;
    var prevAuth = authUser;
    try {{
      authUser = {{ id: "u_guest", is_anonymous: true }};
      state = normalize(makeSession({{
        sessionMode: "cloud-room",
        liveRoomId: "r_focus_1",
        hostUid: "u_host",
        tayaUid: null,
        tayaId: null,
        myParticipantId: "p2",
        activeViewerId: "p2",
        currentStep: "lobby",
        roomStep: "lobby",
        items: []
      }}));
      lastSyncedRoomStep = "lobby";
      liveRenderDeferred = false;
      deferredBlurTarget = null;
      pendingAutoAdvanceStep = null;
      blurListeners = [];
      renderCalls = [];
      mockRefInput.value = "Draft text kept";
      globalThis.document.activeElement = mockRefInput;

      SessionStore.adapters.cloud.fetchRoom = function() {{
        return Promise.resolve(makeSession({{
          sessionMode: "cloud-room",
          liveRoomId: "r_focus_1",
          hostUid: "u_host",
          tayaUid: null,
          tayaId: null,
          myParticipantId: "p2",
          activeViewerId: "p2",
          currentStep: "roulette",
          roomStep: "roulette",
          items: []
        }}));
      }};

      await refreshLiveRoomSilently();
      eq(state.currentStep, "lobby", "stays on Lobby while input is focused");
      eq(mockRefInput.value, "Draft text kept", "typed text preserved while Roulette waits for blur");
      eq(pendingAutoAdvanceStep, "roulette", "queued auto-advance to Roulette");
      eq(renderCalls.length, 0, "body render deferred until blur");
      renderLiveStepBanner();
      eq(textEl.textContent, "Taya Roulette is open");
      eq(btnEl.textContent, "Go to Roulette");

      // Blur -> flushes pending auto-advance to Roulette
      globalThis.document.activeElement = {{ tagName: "BODY" }};
      blurListeners.splice(0).forEach(function(fn) {{ fn({{ relatedTarget: null }}); }});
      await new Promise(function(resolve) {{ setTimeout(resolve, 25); }});
      eq(state.currentStep, "roulette", "auto-moves to Roulette after blur when tayaId is still empty");
      eq(pendingAutoAdvanceStep, null);
      eq(renderCalls.length, 1);

      // 4. If a Taya is picked BEFORE blur while member is typing, blur must NOT auto-move to Roulette (show banner instead)
      state = normalize(makeSession({{
        sessionMode: "cloud-room",
        liveRoomId: "r_focus_1",
        hostUid: "u_host",
        tayaUid: null,
        tayaId: null,
        myParticipantId: "p2",
        activeViewerId: "p2",
        currentStep: "lobby",
        roomStep: "lobby",
        items: []
      }}));
      lastSyncedRoomStep = "lobby";
      liveRenderDeferred = false;
      deferredBlurTarget = null;
      pendingAutoAdvanceStep = null;
      blurListeners = [];
      renderCalls = [];
      globalThis.document.activeElement = mockRefInput;

      await refreshLiveRoomSilently();
      eq(pendingAutoAdvanceStep, "roulette");
      // Second refresh arrives with tayaId now set before user blurs
      SessionStore.adapters.cloud.fetchRoom = function() {{
        return Promise.resolve(makeSession({{
          sessionMode: "cloud-room",
          liveRoomId: "r_focus_1",
          hostUid: "u_host",
          tayaUid: "u_host",
          tayaId: "p1",
          myParticipantId: "p2",
          activeViewerId: "p2",
          currentStep: "roulette",
          roomStep: "roulette",
          items: []
        }}));
      }};
      await refreshLiveRoomSilently();
      eq(pendingAutoAdvanceStep, null, "picking a Taya cancels pending auto-move to Roulette");

      globalThis.document.activeElement = {{ tagName: "BODY" }};
      blurListeners.splice(0).forEach(function(fn) {{ fn({{ relatedTarget: null }}); }});
      await new Promise(function(resolve) {{ setTimeout(resolve, 25); }});
      eq(state.currentStep, "lobby", "stays on Lobby after blur once Taya exists");
      renderLiveStepBanner();
      eq(textEl.textContent, "Taya Roulette is open");
      eq(btnEl.textContent, "Go to Roulette");

      // 5. Room advancing to Claim & Settle NEVER auto-moves (even when idle); member moves only on banner tap
      state = normalize(makeSession({{
        sessionMode: "cloud-room",
        liveRoomId: "r_focus_1",
        hostUid: "u_host",
        tayaUid: "u_host",
        tayaId: "p1",
        myParticipantId: "p2",
        activeViewerId: "p2",
        currentStep: "taya-entry",
        roomStep: "taya-entry",
        items: [{{ id: "i1", name: "Iced Tea", qty: 2, price: 180, splitMode: "qty", claims: [] }}]
      }}));
      lastSyncedRoomStep = "taya-entry";
      globalThis.document.activeElement = {{ tagName: "BODY" }};
      SessionStore.adapters.cloud.fetchRoom = function() {{
        return Promise.resolve(makeSession({{
          sessionMode: "cloud-room",
          liveRoomId: "r_focus_1",
          hostUid: "u_host",
          tayaUid: "u_host",
          tayaId: "p1",
          myParticipantId: "p2",
          activeViewerId: "p2",
          currentStep: "claiming-settle",
          roomStep: "claiming-settle",
          items: [{{ id: "i1", name: "Iced Tea", qty: 2, price: 180, splitMode: "qty", claims: [] }}]
        }}));
      }};
      await refreshLiveRoomSilently();
      eq(state.currentStep, "taya-entry", "member is NOT auto-moved to Claim & Settle");
      eq(state.roomStep, "claiming-settle");
      eq(pendingAutoAdvanceStep, null);
      renderLiveStepBanner();
      eq(textEl.textContent, "Bill is ready to claim & settle");
      eq(btnEl.textContent, "Go to Settle");
      goToStage("claiming-settle", {{ syncRoomStep: false }});
      eq(state.currentStep, "claiming-settle", "member moves to Claim & Settle only when tapping Go to Settle");

      // 6. Idle member in Lobby auto-moves to Roulette immediately when tayaId is empty,
      //    and stays in Lobby with banner when tayaId already exists
      state = normalize(makeSession({{
        sessionMode: "cloud-room",
        liveRoomId: "r_focus_1",
        hostUid: "u_host",
        tayaUid: null,
        tayaId: null,
        myParticipantId: "p2",
        activeViewerId: "p2",
        currentStep: "lobby",
        roomStep: "lobby",
        items: []
      }}));
      lastSyncedRoomStep = "lobby";
      globalThis.document.activeElement = {{ tagName: "BODY" }};
      SessionStore.adapters.cloud.fetchRoom = function() {{
        return Promise.resolve(makeSession({{
          sessionMode: "cloud-room",
          liveRoomId: "r_focus_1",
          hostUid: "u_host",
          tayaUid: null,
          tayaId: null,
          myParticipantId: "p2",
          activeViewerId: "p2",
          currentStep: "roulette",
          roomStep: "roulette",
          items: []
        }}));
      }};
      await refreshLiveRoomSilently();
      eq(state.currentStep, "roulette", "idle member auto-moves to Roulette when tayaId is empty");

      state = normalize(makeSession({{
        sessionMode: "cloud-room",
        liveRoomId: "r_focus_1",
        hostUid: "u_host",
        tayaUid: "u_host",
        tayaId: "p1",
        myParticipantId: "p2",
        activeViewerId: "p2",
        currentStep: "lobby",
        roomStep: "lobby",
        items: []
      }}));
      lastSyncedRoomStep = "lobby";
      SessionStore.adapters.cloud.fetchRoom = function() {{
        return Promise.resolve(makeSession({{
          sessionMode: "cloud-room",
          liveRoomId: "r_focus_1",
          hostUid: "u_host",
          tayaUid: "u_host",
          tayaId: "p1",
          myParticipantId: "p2",
          activeViewerId: "p2",
          currentStep: "roulette",
          roomStep: "roulette",
          items: []
        }}));
      }};
      await refreshLiveRoomSilently();
      eq(state.currentStep, "lobby", "idle member stays on Lobby once Taya exists");
      renderLiveStepBanner();
      eq(textEl.textContent, "Taya Roulette is open");
      eq(btnEl.textContent, "Go to Roulette");
    }} finally {{
      SessionStore.adapters.cloud.fetchRoom = prevFetchRoom;
      lastSyncedRoomStep = prevLastRoomStep;
      authUser = prevAuth;
    }}
  }} finally {{
    state = prevState;
    globalThis.document = prevDoc;
    testRenderSpy = prevSpy;
    window.scrollBy = prevScrollBy;
    window.scrollTo = prevScrollTo;
    window.innerHeight = prevInnerH;
    pendingJoinLookup = prevPending;
    liveRenderDeferred = false;
    liveDeferredPopStamp = false;
    deferredBlurTarget = null;
    pendingAutoAdvanceStep = null;
  }}
}}]);

asyncTests.push(["F12 Live navigation race guard prevents stale fetchRoom replies from overwriting Host back-to-Encode, Host forward-to-Settle, or member banner tap", async () => {{
  var prevState = state;
  var prevAuth = authUser;
  var prevDoc = globalThis.document;
  var prevSpy = testRenderSpy;
  var prevFetchRoom = SessionStore.adapters.cloud.fetchRoom;
  var prevUpdateRoomFields = window.ReceivoCloud.updateRoomFields;
  var prevScrollTo = window.scrollTo;
  try {{
    window.scrollTo = function() {{}};
    testRenderSpy = function() {{}};
    globalThis.document = {{ activeElement: null, getElementById: function() {{ return null; }} }};

    var sleep = function(ms) {{ return new Promise(function(resolve) {{ setTimeout(resolve, ms); }}); }};
    var waitIdle = async function() {{
      for (var w = 0; w < 60; w += 1) {{
        if (!liveRefreshInFlight && !liveRefreshQueued && pendingStepWrites === 0) break;
        await sleep(15);
      }}
    }};

    var makeLiveRoom = function(opts) {{
      return normalize(makeSession(Object.assign({{
        sessionMode: "cloud-room",
        liveRoomId: "r_race_1",
        hostUid: "u_host",
        tayaUid: "u_host",
        myParticipantId: "p1",
        activeViewerId: "p1",
        tayaId: "p1",
        participants: [
          {{ id: "p1", name: "Alex", isLibre: false, userId: "u_host" }},
          {{ id: "p2", name: "Ben", isLibre: false, userId: "u_guest" }}
        ],
        items: [{{ id: "i1", name: "Iced Tea", qty: 2, price: 180, splitMode: "qty", claims: [] }}]
      }}, opts || {{}})));
    }};

    var serverStep = "claiming-settle";
    var fetchDelayMs = 60;
    var writeDelayMs = 30;
    var fetchCount = 0;
    var updateCalls = [];

    SessionStore.adapters.cloud.fetchRoom = async function() {{
      fetchCount += 1;
      var snapStep = serverStep; // captured at request start -> stale if server changes while in flight
      await sleep(fetchDelayMs);
      return makeLiveRoom({{
        currentStep: snapStep,
        roomStep: snapStep,
        myParticipantId: authUser && authUser.id === "u_guest" ? "p2" : "p1",
        activeViewerId: authUser && authUser.id === "u_guest" ? "p2" : "p1"
      }});
    }};
    window.ReceivoCloud.updateRoomFields = async function(roomId, patch) {{
      updateCalls.push({{ roomId: roomId, patch: patch }});
      await sleep(writeDelayMs);
      if (patch && patch.current_step) serverStep = patch.current_step;
      return {{ ok: true }};
    }};

    // 1. Host back-to-Encode (claiming-settle -> taya-entry): fetchRoom 60ms > updateRoomFields 30ms
    liveRefreshInFlight = false;
    liveRefreshQueued = false;
    pendingStepWrites = 0;
    liveRenderDeferred = false;
    pendingAutoAdvanceStep = null;
    authUser = {{ id: "u_host", is_anonymous: false }};
    serverStep = "claiming-settle";
    fetchDelayMs = 60;
    writeDelayMs = 30;
    fetchCount = 0;
    updateCalls = [];
    state = makeLiveRoom({{ currentStep: "claiming-settle", roomStep: "claiming-settle" }});
    lastSyncedRoomStep = "claiming-settle";

    var pBack = refreshLiveRoomSilently();
    await sleep(10);
    goToStage("taya-entry");
    eq(state.currentStep, "taya-entry", "Host immediately moves to taya-entry");
    await pBack;
    await waitIdle();
    eq(state.currentStep, "taya-entry", "stale fetchRoom must NOT bounce Host back to claiming-settle");
    eq(state.roomStep, "taya-entry", "roomStep synced to taya-entry");
    eq(pendingStepWrites, 0);
    ok(fetchCount >= 2, "follow-up refresh ran after stale reply was discarded");

    // 1b. Host back-to-Encode with reverse timing (fetchRoom 20ms < updateRoomFields 60ms -> hits pendingStepWrites > 0 guard)
    serverStep = "claiming-settle";
    fetchDelayMs = 20;
    writeDelayMs = 60;
    state = makeLiveRoom({{ currentStep: "claiming-settle", roomStep: "claiming-settle" }});
    lastSyncedRoomStep = "claiming-settle";
    var pBackFast = refreshLiveRoomSilently();
    await sleep(5);
    goToStage("taya-entry");
    await pBackFast;
    await waitIdle();
    eq(state.currentStep, "taya-entry", "pendingStepWrites guard blocks fast stale fetchRoom before DB write finishes");
    eq(state.roomStep, "taya-entry");
    eq(pendingStepWrites, 0);

    // 2. Host forward-to-Settle (taya-entry -> claiming-settle): fetchRoom 60ms > updateRoomFields 30ms
    serverStep = "taya-entry";
    fetchDelayMs = 60;
    writeDelayMs = 30;
    fetchCount = 0;
    state = makeLiveRoom({{ currentStep: "taya-entry", roomStep: "taya-entry" }});
    lastSyncedRoomStep = "taya-entry";

    var pFwd = refreshLiveRoomSilently();
    await sleep(10);
    goToStage("claiming-settle");
    eq(state.currentStep, "claiming-settle", "Host immediately advances to claiming-settle");
    await pFwd;
    await waitIdle();
    eq(state.currentStep, "claiming-settle", "stale fetchRoom must NOT overwrite Host forward-to-Settle");
    eq(state.roomStep, "claiming-settle");
    eq(getLiveRoomStepBannerInfo(state), null, "no stale editing banner after forward-to-Settle");
    eq(pendingStepWrites, 0);

    // 3. Member (Guest) tapping the fixed banner during an in-flight refresh (claiming-settle -> taya-entry, syncRoomStep: false)
    authUser = {{ id: "u_guest", is_anonymous: true }};
    serverStep = "taya-entry";
    fetchDelayMs = 60;
    writeDelayMs = 30;
    fetchCount = 0;
    updateCalls = [];
    state = makeLiveRoom({{
      myParticipantId: "p2",
      activeViewerId: "p2",
      currentStep: "claiming-settle",
      roomStep: "taya-entry"
    }});
    lastSyncedRoomStep = "taya-entry";

    var pMember = refreshLiveRoomSilently();
    await sleep(10);
    var bannerInfo = getLiveRoomStepBannerInfo(state);
    ok(bannerInfo && bannerInfo.targetStep === "taya-entry");
    goToStage(bannerInfo.targetStep, {{ syncRoomStep: false }});
    eq(state.currentStep, "taya-entry", "member immediately moves to banner target");
    await pMember;
    await waitIdle();
    eq(state.currentStep, "taya-entry", "stale refresh captured on claiming-settle must NOT yank member back");
    eq(state.roomStep, "taya-entry");
    eq(updateCalls.length, 0, "member banner tap never writes rooms.current_step");
    ok(fetchCount >= 2, "member queued a fresh refresh after epoch change");
  }} finally {{
    state = prevState;
    authUser = prevAuth;
    globalThis.document = prevDoc;
    testRenderSpy = prevSpy;
    SessionStore.adapters.cloud.fetchRoom = prevFetchRoom;
    window.ReceivoCloud.updateRoomFields = prevUpdateRoomFields;
    window.scrollTo = prevScrollTo;
    liveRefreshInFlight = false;
    liveRefreshQueued = false;
    pendingStepWrites = 0;
    liveRenderDeferred = false;
    pendingAutoAdvanceStep = null;
  }}
}}]);

asyncTests.push(["F13 Live Mode Roulette spin broadcast: existing channel, member animation, mid-spin DB deferral, failure/miss reconciliation, screen/ID/reduced-motion guards, direct pick & offline", async () => {{
  var prevState = state;
  var prevAuth = authUser;
  var prevConn = liveConnectionStatus;
  var prevDoc = globalThis.document;
  var prevSpy = testRenderSpy;
  var prevFetchRoom = SessionStore.adapters.cloud.fetchRoom;
  var prevReassign = SessionStore.adapters.cloud.reassignTaya;
  var prevBroadcast = SessionStore.adapters.cloud.broadcastRouletteSpin;
  var prevReduced = testReducedMotion;
  var prevSetTimeout = globalThis.setTimeout;
  var prevClearTimeout = globalThis.clearTimeout;
  var prevLastRoomStep = lastSyncedRoomStep;
  var prevPending = pendingJoinLookup;

  // Deterministic manual timer queue for testing drum ticks & reconcile timers
  var nextTimerId = 1;
  var timers = new Map();
  var fakeSetTimeout = function(fn, ms) {{
    var id = nextTimerId++;
    timers.set(id, {{ id: id, fn: fn, ms: ms || 0 }});
    return id;
  }};
  var fakeClearTimeout = function(id) {{
    timers.delete(id);
  }};
  var runNextTimer = function() {{
    var first = timers.values().next().value;
    if (!first) return false;
    timers.delete(first.id);
    first.fn();
    return true;
  }};
  var flushAllTimers = function(maxSteps) {{
    var count = 0;
    var cap = maxSteps || 200;
    while (timers.size > 0 && count < cap) {{
      runNextTimer();
      count += 1;
    }}
    return count;
  }};

  // Minimal drum DOM mock (initially without #drumAvatar, matching non-Host 'Not picked yet' state)
  var makeDrumDom = function() {{
    var makeEl = function(id, text) {{
      var classes = new Set();
      return {{
        id: id,
        textContent: text || "",
        dataset: {{}},
        disabled: false,
        offsetWidth: 100,
        children: [],
        attrs: {{}},
        setAttribute: function(k, v) {{ this.attrs[k] = v; }},
        insertBefore: function(node) {{ this.children.unshift(node); domMap[node.id] = node; return node; }},
        classList: {{
          add: function(c) {{ classes.add(c); }},
          remove: function(c) {{ classes.delete(c); }},
          toggle: function(c, on) {{ if (on) classes.add(c); else classes.delete(c); }},
          contains: function(c) {{ return classes.has(c); }}
        }}
      }};
    }};
    var domMap = {{
      drumWindow: makeEl("drumWindow", ""),
      drumCandidate: makeEl("drumCandidate", ""),
      drumName: makeEl("drumName", "Not picked yet"),
      drumCaption: makeEl("drumCaption", "3 ELIGIBLE PAYERS \u00B7 READY"),
      dockStatus: makeEl("dockStatus", "Waiting for Host to spin")
    }};
    return {{
      map: domMap,
      doc: {{
        activeElement: null,
        getElementById: function(id) {{ return domMap[id] || null; }},
        querySelectorAll: function() {{ return []; }},
        createElement: function() {{ return makeEl("", ""); }}
      }}
    }};
  }};

  var makeRoomState = function(overrides) {{
    return Object.assign(makeSession({{
      sessionMode: "cloud-room",
      liveRoomId: "r_spin_1",
      rawRoomCode: "SPN123",
      roomCode: "RCV-SPN123",
      hostUid: "u_host",
      tayaUid: null,
      tayaId: null,
      myParticipantId: "p2",
      activeViewerId: "p2",
      currentStep: "roulette",
      roomStep: "roulette",
      participants: [
        {{ id: "p1", name: "Alex", isLibre: false, userId: "u_host" }},
        {{ id: "p2", name: "Sam", isLibre: false, userId: "u_mem2" }},
        {{ id: "p3", name: "Ben", isLibre: false, userId: "u_mem3" }},
        {{ id: "p4", name: "Cara", isLibre: true, userId: "u_mem4" }}
      ],
      items: [],
      payments: []
    }}), overrides || {{}});
  }};

  try {{
    liveConnectionStatus = "connected";
    pendingJoinLookup = null;

    // 1. Existing room Realtime channel carries roulette_spin broadcast (no extra channel, no DB migration)
    mockState.channels = [];
    mockState.removedChannels = [];
    var receivedBroadcasts = [];
    var unsub = await window.ReceivoCloud.subscribeToRoom(
      "r_spin_1",
      function() {{}},
      function() {{}},
      null,
      function(payload) {{ receivedBroadcasts.push(payload); }}
    );
    eq(mockState.channels.length, 1, "uses single existing room channel");
    eq(mockState.channels[0].topic, "receivo-room-r_spin_1");
    ok(
      mockState.channels[0].handlers.some(function(h) {{ return h.type === "broadcast" && h.filter && h.filter.event === "roulette_spin"; }}),
      "existing channel listens for roulette_spin broadcast"
    );
    var sentOk = await window.ReceivoCloud.broadcastRouletteSpin("r_spin_1", {{ winnerId: "p2", payerIds: ["p1", "p2", "p3"], startIndex: 0 }});
    eq(sentOk, true, "broadcastRouletteSpin sends over existing room channel");
    eq(mockState.channels[0].sent.length, 1);
    eq(mockState.channels[0].sent[0].type, "broadcast");
    eq(mockState.channels[0].sent[0].event, "roulette_spin");
    eq(mockState.channels[0].sent[0].payload.winnerId, "p2");
    eq(mockState.channels[0].sent[0].payload.payerIds.join(","), "p1,p2,p3");

    mockState.channels[0].emitBroadcast("roulette_spin", {{ winnerId: "p3", payerIds: ["p1", "p2", "p3"], startIndex: 0 }});
    eq(receivedBroadcasts.length, 1, "onBroadcast callback receives unwrapped payload");
    eq(receivedBroadcasts[0].winnerId, "p3");

    unsub();
    eq(mockState.removedChannels.length, 1);
    eq(await window.ReceivoCloud.broadcastRouletteSpin("r_spin_1", {{ winnerId: "p2", payerIds: ["p1", "p2"] }}), false, "closed channel cannot broadcast");

    // Switch to deterministic timers for animation & reconciliation tests
    globalThis.setTimeout = fakeSetTimeout;
    globalThis.clearTimeout = fakeClearTimeout;

    // 2. Host starts spin: sends winnerId + payerIds (excluding Libre) and writes Taya only when animation finishes
    var domHost = makeDrumDom();
    globalThis.document = domHost.doc;
    testReducedMotion = false;
    authUser = {{ id: "u_host", is_anonymous: false }};
    state = makeRoomState({{ myParticipantId: "p1", activeViewerId: "p1" }});
    lastSyncedRoomStep = "roulette";
    var broadcastSent = [];
    var reassignCalls = [];
    var renderCalls = [];
    testRenderSpy = function(opts) {{ renderCalls.push(opts || {{}}); }};
    SessionStore.adapters.cloud.broadcastRouletteSpin = function(roomId, payload) {{
      broadcastSent.push({{ roomId: roomId, payload: payload }});
      return Promise.resolve(true);
    }};
    SessionStore.adapters.cloud.reassignTaya = function(roomId, pid, clearPay) {{
      reassignCalls.push({{ roomId: roomId, participantId: pid, clearPayments: clearPay }});
      return Promise.resolve({{ ok: true }});
    }};
    SessionStore.adapters.cloud.fetchRoom = function() {{
      return Promise.resolve(makeRoomState({{ tayaId: reassignCalls[0] ? reassignCalls[0].participantId : null }}));
    }};

    requestRouletteSpin();
    eq(broadcastSent.length, 1, "Host immediately broadcasts spin when starting");
    eq(broadcastSent[0].roomId, "r_spin_1");
    eq(broadcastSent[0].payload.payerIds.join(","), "p1,p2,p3", "payer order excludes Libre participant p4");
    ok(broadcastSent[0].payload.payerIds.includes(broadcastSent[0].payload.winnerId), "winnerId is in payerIds");
    eq(isSpinning, true, "Host drum is animating");
    eq(reassignCalls.length, 0, "Host has not written Taya before drum ends");

    var flushMicrotasks = async function() {{
      for (var m = 0; m < 10; m += 1) await Promise.resolve();
    }};
    var hostTicks = flushAllTimers();
    ok(hostTicks >= 10, "Host played full drum animation ticks");
    eq(isSpinning, false);
    await flushMicrotasks();
    eq(reassignCalls.length, 1, "Host saves winner to DB when drum ends");
    eq(reassignCalls[0].participantId, broadcastSent[0].payload.winnerId);

    // 3. Direct pick has NO animation and sends NO broadcast
    broadcastSent = [];
    reassignCalls = [];
    timers.clear();
    var directTarget = state.tayaId === "p3" ? "p1" : "p3";
    requestDirectPickTaya(directTarget);
    eq(isSpinning, false, "direct pick does not spin");
    eq(timers.size, 0, "direct pick schedules no animation timer");
    eq(broadcastSent.length, 0, "direct pick sends no broadcast");
    await flushMicrotasks();
    eq(reassignCalls.length, 1, "direct pick writes Taya immediately");
    eq(reassignCalls[0].participantId, directTarget);

    // 4. Member on Roulette plays display-only animation in Host's payer order, NEVER writes Taya,
    //    and mid-spin DB update does NOT cut animation short — shows saved DB result when it ends
    var domMem = makeDrumDom();
    globalThis.document = domMem.doc;
    authUser = {{ id: "u_mem2", is_anonymous: true }};
    state = makeRoomState({{ tayaId: null, myParticipantId: "p2", activeViewerId: "p2" }});
    lastSyncedRoomStep = "roulette";
    reassignCalls = [];
    renderCalls = [];
    timers.clear();

    var started = handleIncomingRouletteSpinBroadcast({{
      winnerId: "p2",
      payerIds: ["p3", "p1", "p2"],
      startIndex: 0
    }});
    eq(started, true, "member accepts valid broadcast on Roulette");
    eq(isSpinning, true);
    eq(isBroadcastSpin, true);
    eq(domMem.map.drumName.textContent, "Alex", "tick 1 follows broadcasted payer order [p3, p1, p2] from index 0 -> index 1 (Alex)");
    ok(Boolean(domMem.map.drumAvatar), "dynamically creates #drumAvatar from Not picked yet placeholder");
    eq(reassignCalls.length, 0, "member NEVER writes Taya");
    eq(state.tayaId, null, "member does NOT mutate state.tayaId during spin");

    // Advance 3 ticks mid-spin, then deliver an authoritative DB update (with p3 to verify DB wins over broadcast!)
    runNextTimer();
    eq(domMem.map.drumName.textContent, "Sam", "tick 2 shows Sam");
    runNextTimer();
    eq(domMem.map.drumName.textContent, "Ben", "tick 3 shows Ben");
    SessionStore.adapters.cloud.fetchRoom = function() {{
      return Promise.resolve(makeRoomState({{ tayaId: "p3", tayaUid: "u_mem3", currentStep: "roulette", roomStep: "roulette" }}));
    }};
    await refreshLiveRoomSilently();
    eq(isSpinning, true, "mid-spin DB update must NOT cut member animation short");
    eq(renderCalls.length, 0, "mid-spin DB update defers render until animation ends");
    eq(state.tayaId, null, "state not prematurely stamped before drum stops");

    // Finish remaining animation ticks -> must immediately reveal saved DB result (p3)
    var remTicks = flushAllTimers();
    ok(remTicks >= 10, "animation played out all remaining ticks");
    eq(isSpinning, false);
    eq(isBroadcastSpin, false);
    eq(state.tayaId, "p3", "when animation ends, member shows authoritative DB result (p3)");
    eq(renderCalls.length, 1, "rendered saved DB result at animation end");
    eq(reassignCalls.length, 0, "member still never wrote Taya");

    // 5. If Host's DB save FAILS (no DB update arrives during spin), reconcile timer restores DB truth
    var domFail = makeDrumDom();
    globalThis.document = domFail.doc;
    state = makeRoomState({{ tayaId: null, myParticipantId: "p2", activeViewerId: "p2" }});
    lastSyncedRoomStep = "roulette";
    renderCalls = [];
    timers.clear();
    var dbFetchCount = 0;
    SessionStore.adapters.cloud.fetchRoom = function() {{
      dbFetchCount += 1;
      return Promise.resolve(makeRoomState({{ tayaId: null, currentStep: "roulette", roomStep: "roulette" }}));
    }};

    eq(handleIncomingRouletteSpinBroadcast({{ winnerId: "p2", payerIds: ["p1", "p2", "p3"], startIndex: 0 }}), true);
    // Run animation ticks only (stop once isSpinning flips false)
    var guard = 0;
    while (isSpinning && guard < 100) {{ runNextTimer(); guard += 1; }}
    eq(isSpinning, false);
    eq(domFail.map.drumName.textContent, "Sam", "drum landed visually on broadcast winner");
    eq(timers.size, 1, "reconcile timer armed when no DB update arrived during spin");
    // Fire reconcile timer -> fetches DB (tayaId: null) -> renders DB truth
    runNextTimer();
    await flushMicrotasks();
    eq(dbFetchCount, 1, "reconcile timer fetched DB");
    eq(state.tayaId, null, "member stays on DB truth (null) after Host save failure");
    eq(renderCalls.length, 1, "re-rendered back to DB state after reconcile");

    // Host save failure also re-renders Host back to DB state
    authUser = {{ id: "u_host", is_anonymous: false }};
    state = makeRoomState({{ myParticipantId: "p1", activeViewerId: "p1", tayaId: null }});
    renderCalls = [];
    testToasts = [];
    SessionStore.adapters.cloud.reassignTaya = function() {{
      return Promise.resolve({{ ok: false, reason: "payments_exist" }});
    }};
    crownTaya("p2", false, false);
    await flushMicrotasks();
    eq(renderCalls.length, 1, "Host re-renders back to DB truth when reassignTaya fails");

    // 6. Missed broadcast -> DB room update still updates member to DB truth
    authUser = {{ id: "u_mem2", is_anonymous: true }};
    state = makeRoomState({{ tayaId: null, myParticipantId: "p2", activeViewerId: "p2" }});
    renderCalls = [];
    timers.clear();
    SessionStore.adapters.cloud.fetchRoom = function() {{
      return Promise.resolve(makeRoomState({{ tayaId: "p2", tayaUid: "u_mem2", currentStep: "roulette", roomStep: "roulette" }}));
    }};
    await refreshLiveRoomSilently();
    eq(state.tayaId, "p2", "missed broadcast still converges to DB Taya");
    eq(renderCalls.length, 1);

    // 7. Ignore broadcast on other screens & ignore unknown/Libre/duplicate/malformed participant IDs
    timers.clear();
    ["lobby", "taya-entry", "claiming-settle"].forEach(function(step) {{
      state = makeRoomState({{ currentStep: step, roomStep: step, tayaId: step === "lobby" ? null : "p1" }});
      eq(handleIncomingRouletteSpinBroadcast({{ winnerId: "p2", payerIds: ["p1", "p2", "p3"] }}), false, "ignored on " + step);
      eq(isSpinning, false);
      eq(timers.size, 0);
    }});

    state = makeRoomState({{ currentStep: "roulette", roomStep: "roulette", tayaId: null }});
    [
      null,
      {{}},
      {{ winnerId: "p_unknown", payerIds: ["p1", "p2", "p3"] }},
      {{ winnerId: "p2", payerIds: ["p1", "p2", "p_unknown"] }},
      {{ winnerId: "p4", payerIds: ["p1", "p2", "p4"] }},
      {{ winnerId: "p2", payerIds: ["p1", "p2", "p4"] }},
      {{ winnerId: "p2", payerIds: ["p2", "p2"] }},
      {{ winnerId: "p3", payerIds: ["p1", "p2"] }},
      {{ winnerId: "p1", payerIds: ["p1"] }}
    ].forEach(function(badPayload, idx) {{
      eq(handleIncomingRouletteSpinBroadcast(badPayload), false, "rejects invalid/unknown payload #" + idx);
      eq(isSpinning, false);
      eq(timers.size, 0);
    }});

    // 8. Reduced motion ON -> skips animation straight to result, never writes Taya, reconciles on failed Host save
    var domReduced = makeDrumDom();
    globalThis.document = domReduced.doc;
    testReducedMotion = true;
    state = makeRoomState({{ currentStep: "roulette", roomStep: "roulette", tayaId: null }});
    reassignCalls = [];
    renderCalls = [];
    timers.clear();
    SessionStore.adapters.cloud.fetchRoom = function() {{
      return Promise.resolve(makeRoomState({{ tayaId: null, currentStep: "roulette", roomStep: "roulette" }}));
    }};
    eq(handleIncomingRouletteSpinBroadcast({{ winnerId: "p2", payerIds: ["p1", "p2", "p3"], startIndex: 0 }}), true);
    eq(isSpinning, false, "reduced motion skips spin animation");
    eq(spinTimer, null, "reduced motion starts no drum tick timer");
    eq(domReduced.map.drumName.textContent, "Sam", "reduced motion skips straight to winner display");
    eq(domReduced.map.drumCaption.textContent, "CROWNED TAYA");
    eq(state.tayaId, null, "reduced motion never writes Taya");
    eq(reassignCalls.length, 0);
    eq(timers.size, 1, "reduced motion arms DB reconcile timer");
    runNextTimer();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    eq(state.tayaId, null, "reconcile keeps DB truth if Host save failed");
    eq(renderCalls.length, 1);

    // 9. Pass-around (Offline) mode stays unchanged: local animation, zero broadcasts, sets local tayaId
    var domOff = makeDrumDom();
    globalThis.document = domOff.doc;
    testReducedMotion = false;
    authUser = null;
    broadcastSent = [];
    renderCalls = [];
    timers.clear();
    state = makeSession({{
      sessionMode: "local",
      liveRoomId: null,
      currentStep: "roulette",
      tayaId: null,
      activeViewerId: "p1",
      participants: [
        {{ id: "p1", name: "Alex", isLibre: false }},
        {{ id: "p2", name: "Sam", isLibre: false }}
      ]
    }});
    runRouletteSpin(false);
    eq(broadcastSent.length, 0, "pass-around mode never broadcasts");
    eq(isSpinning, true, "pass-around mode still animates locally");
    flushAllTimers();
    eq(isSpinning, false);
    ok(state.tayaId === "p1" || state.tayaId === "p2", "pass-around mode crowns local Taya");
    eq(renderCalls.length, 1);
  }} finally {{
    cancelRouletteSpin({{ discardPendingDb: true }});
    globalThis.setTimeout = prevSetTimeout;
    globalThis.clearTimeout = prevClearTimeout;
    testReducedMotion = prevReduced;
    state = prevState;
    authUser = prevAuth;
    liveConnectionStatus = prevConn;
    globalThis.document = prevDoc;
    testRenderSpy = prevSpy;
    SessionStore.adapters.cloud.fetchRoom = prevFetchRoom;
    SessionStore.adapters.cloud.reassignTaya = prevReassign;
    SessionStore.adapters.cloud.broadcastRouletteSpin = prevBroadcast;
    lastSyncedRoomStep = prevLastRoomStep;
    pendingJoinLookup = prevPending;
    liveRefreshInFlight = false;
    liveRefreshQueued = false;
    liveRenderDeferred = false;
    pendingAutoAdvanceStep = null;
    spinPendingFreshState = null;
    testToasts = [];
    testBroadcastSpinCalls = [];
    testReassignTayaCalls = [];
  }}
}}]);

(async () => {{
  for (const [name, fn] of asyncTests) {{
    await test(name, fn);
  }}
  _log("SUITE_SUMMARY passed=" + passed + " failed=" + failed);
  if (failures.length > 0) {{
    failures.forEach((f) => _log("FAIL: " + f));
    if (typeof process !== "undefined" && process.exit) process.exit(1);
    throw new Error("Suite had " + failed + " failure(s)");
  }}
}})().catch((e) => {{
  _log("FATAL: " + (e && e.message ? e.message : String(e)));
  if (typeof process !== "undefined" && process.exit) process.exit(1);
}});
"""

    with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False, encoding="utf-8") as tf:
        tf.write(suite_js)
        tf_path = pathlib.Path(tf.name)

    try:
        res = subprocess.run([runtime_bin, str(tf_path)], capture_output=True, text=True)
    finally:
        tf_path.unlink(missing_ok=True)

    out = res.stdout.strip()
    err = res.stderr.strip()
    m = re.search(r"SUITE_SUMMARY passed=(\d+) failed=(\d+)", out)
    if res.returncode != 0 or not m or int(m.group(2)) != 0 or "FATAL:" in out:
        raise AssertionError(f"JS suite failed ({runtime_kind}):\nSTDOUT:\n{out}\nSTDERR:\n{err}")

    js_passed = int(m.group(1))
    print(f"[PASS] Runtime JS suite ({js_passed}/{js_passed} tests via {runtime_kind})")
    return js_passed


def print_payload_report():
    files = ["index.html", "styles.css", "config.js", "qr-svg.js", "supabase-client.js", "app.js", "sw.js", "manifest.json"]
    total_raw = sum((ROOT / f).stat().st_size for f in files)
    total_gz = sum(len(gzip.compress((ROOT / f).read_bytes())) for f in files)
    print(f"[INFO] App shell payload: {total_raw / 1024:.1f} KB raw / {total_gz / 1024:.1f} KB gzipped")


def main() -> int:
    runtime_kind, runtime_bin = find_js_runtime()
    n_syntax = check_syntax(runtime_kind, runtime_bin)
    n_static = check_static_and_security()
    n_js = run_js_suite(runtime_kind, runtime_bin)
    if runtime_kind == "node":
        res = subprocess.run([runtime_bin, str(ROOT / "math.test.mjs")], capture_output=True, text=True)
        if res.returncode != 0:
            raise AssertionError(f"math.test.mjs failed:\n{res.stdout}\n{res.stderr}")
        print(f"[PASS] math.test.mjs (24/24 scenarios via node)")
        res_load = subprocess.run([runtime_bin, str(ROOT / "tests" / "load-test.mjs")], capture_output=True, text=True)
        if res_load.returncode != 0:
            raise AssertionError(f"tests/load-test.mjs failed:\n{res_load.stdout}\n{res_load.stderr}")
        print(f"[PASS] tests/load-test.mjs (5/5 concurrency & load scenarios via node)")
    print_payload_report()
    print(f"\nALL VERIFICATION CHECKS PASSED ({n_syntax} syntax, {n_static} static/security/WCAG, {n_js} runtime JS tests).")
    return 0


if __name__ == "__main__":
    sys.exit(main())

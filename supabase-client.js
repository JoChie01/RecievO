"use strict";

/* ==========================================================================
   ReceivO v2.1 — Lazy Supabase Client, Scoped QR Storage & Realtime Bridge
   Zero network cost in offline Pass-Around mode; loads @supabase/supabase-js
   on demand only when Go Live, ?room=XXXXXX, or an active auth session runs.
   ========================================================================== */

(function initReceivoCloud(global) {
  const DEFAULT_SDK_CDN = "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.49.4/dist/umd/supabase.min.js";
  const QR_BUCKET = "wallet-qrs";
  const MAX_QR_UPLOAD_BYTES = 3 * 1024 * 1024; // 3 MB strict cap matching Storage bucket
  const ALLOWED_QR_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);
  const REALTIME_DEBOUNCE_MS = 200;
  const SIGNED_URL_TTL_SEC = 60 * 60; // 1 hour signed URL window
  const SIGNED_URL_REFRESH_BUFFER_MS = 10 * 60 * 1000; // Refresh when < 10 min left

  let sdkLoadPromise = null;
  let clientInstance = null;

  // In-memory signed QR URL cache: storagePath -> { url: string, expiresAt: number }
  const signedUrlCache = new Map();

  function getConfig() {
    const cfg = (global.RECEIVO_CONFIG && typeof global.RECEIVO_CONFIG === "object")
      ? global.RECEIVO_CONFIG
      : {};
    return {
      url: typeof cfg.SUPABASE_URL === "string" ? cfg.SUPABASE_URL.trim().replace(/\/+$/, "") : "",
      key: typeof cfg.SUPABASE_PUBLISHABLE_KEY === "string" ? cfg.SUPABASE_PUBLISHABLE_KEY.trim() : "",
      sdkUrl: typeof cfg.SUPABASE_SDK_URL === "string" && cfg.SUPABASE_SDK_URL.trim()
        ? cfg.SUPABASE_SDK_URL.trim()
        : DEFAULT_SDK_CDN,
      sdkIntegrity: typeof cfg.SUPABASE_SDK_INTEGRITY === "string" ? cfg.SUPABASE_SDK_INTEGRITY.trim() : ""
    };
  }

  function isConfigured() {
    const { url, key } = getConfig();
    return Boolean(url && key);
  }

  function getSignedQrOriginPrefix() {
    const { url } = getConfig();
    return url ? `${url}/storage/v1/object/sign/${QR_BUCKET}/` : "";
  }

  function hasStoredAuthSession() {
    try {
      const { url } = getConfig();
      if (!url) return false;
      const ref = new URL(url).hostname.split(".")[0];
      return Boolean(localStorage.getItem(`sb-${ref}-auth-token`));
    } catch {
      return false;
    }
  }

  function hasStoredPermanentAuthSession() {
    try {
      const { url } = getConfig();
      if (!url) return false;
      const ref = new URL(url).hostname.split(".")[0];
      const raw = localStorage.getItem(`sb-${ref}-auth-token`);
      if (!raw) return false;
      const parsed = JSON.parse(raw);
      const user =
        (parsed && parsed.user) ||
        (parsed && parsed.currentSession && parsed.currentSession.user) ||
        null;
      if (!user) return false;
      if (user.is_anonymous === true) return false;
      return user.is_anonymous === false || Boolean(user.email);
    } catch {
      return false;
    }
  }

  function clearSignedUrlCache(prefix = "") {
    if (!prefix) {
      signedUrlCache.clear();
      return;
    }
    for (const key of signedUrlCache.keys()) {
      if (key.startsWith(prefix)) signedUrlCache.delete(key);
    }
  }

  function getCachedSignedUrl(storagePath) {
    if (!storagePath) return "";
    const entry = signedUrlCache.get(storagePath);
    if (!entry) return "";
    if (Date.now() < entry.expiresAt - SIGNED_URL_REFRESH_BUFFER_MS) {
      return entry.url;
    }
    signedUrlCache.delete(storagePath);
    return "";
  }

  function setCachedSignedUrl(storagePath, url) {
    if (!storagePath || !url) return;
    signedUrlCache.set(storagePath, {
      url,
      expiresAt: Date.now() + SIGNED_URL_TTL_SEC * 1000
    });
  }

  function loadSdkScript() {
    if (global.supabase && typeof global.supabase.createClient === "function") {
      return Promise.resolve(global.supabase);
    }
    if (sdkLoadPromise) return sdkLoadPromise;

    const { sdkUrl, sdkIntegrity } = getConfig();
    sdkLoadPromise = new Promise((resolve, reject) => {
      if (typeof document === "undefined") {
        reject(new Error("Browser DOM unavailable for Supabase SDK."));
        return;
      }
      const script = document.createElement("script");
      script.src = sdkUrl;
      script.async = true;
      script.crossOrigin = "anonymous";
      if (sdkIntegrity) {
        script.integrity = sdkIntegrity;
      }
      script.onload = () => {
        if (global.supabase && typeof global.supabase.createClient === "function") {
          resolve(global.supabase);
        } else {
          sdkLoadPromise = null;
          reject(new Error("Supabase SDK loaded without createClient."));
        }
      };
      script.onerror = () => {
        sdkLoadPromise = null;
        reject(new Error("Could not load Supabase SDK — check internet connection."));
      };
      document.head.appendChild(script);
    });

    return sdkLoadPromise;
  }

  async function getClient() {
    if (clientInstance) return clientInstance;
    const { url, key } = getConfig();
    if (!url || !key) {
      throw new Error("Supabase is not configured. Check config.js.");
    }
    const sdk = await loadSdkScript();
    clientInstance = sdk.createClient(url, key, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true
      }
    });
    return clientInstance;
  }

  async function getCurrentSession() {
    const client = await getClient();
    const { data, error } = await client.auth.getSession();
    if (error) throw error;
    return data.session || null;
  }

  async function getCurrentUser() {
    const session = await getCurrentSession();
    return session ? session.user : null;
  }

  function isPermanentUser(user) {
    return Boolean(user && user.is_anonymous === false);
  }

  function isAnonymousUser(user) {
    return Boolean(user && user.is_anonymous === true);
  }

  function getRedirectUrl(extraParams = {}) {
    const url = new URL(window.location.href);
    url.hash = "";
    Object.entries(extraParams).forEach(([k, v]) => {
      if (v === null || v === undefined || v === "") url.searchParams.delete(k);
      else url.searchParams.set(k, String(v));
    });
    return url.toString();
  }

  async function signInWithGoogle(redirectParams = {}) {
    const client = await getClient();
    const { data, error } = await client.auth.signInWithOAuth({
      provider: "google",
      options: { redirectTo: getRedirectUrl(redirectParams) }
    });
    if (error) throw error;
    return data;
  }

  async function signInWithMagicLink(email, redirectParams = {}) {
    const client = await getClient();
    const cleanEmail = String(email || "").trim().toLowerCase();
    const { data, error } = await client.auth.signInWithOtp({
      email: cleanEmail,
      options: { emailRedirectTo: getRedirectUrl(redirectParams) }
    });
    if (error) throw error;
    return data;
  }

  async function verifyEmailOtp(email, token) {
    const client = await getClient();
    const cleanEmail = String(email || "").trim().toLowerCase();
    const cleanToken = String(token || "").replace(/\s+/g, "").trim();
    const { data, error } = await client.auth.verifyOtp({
      email: cleanEmail,
      token: cleanToken,
      type: "email"
    });
    if (error) throw error;
    return data;
  }

  async function ensureAnonymousSession() {
    const client = await getClient();
    const { data: sessData } = await client.auth.getSession();
    if (sessData && sessData.session && sessData.session.user) {
      return sessData.session.user;
    }
    const { data, error } = await client.auth.signInAnonymously();
    if (error) throw error;
    return data.user;
  }

  async function linkGoogleIdentity(redirectParams = {}) {
    const client = await getClient();
    const { data, error } = await client.auth.linkIdentity({
      provider: "google",
      options: { redirectTo: getRedirectUrl(redirectParams) }
    });
    if (error) throw error;
    return data;
  }

  async function refreshSession() {
    const client = await getClient();
    const { data, error } = await client.auth.refreshSession();
    if (error) throw error;
    return data.session || null;
  }

  async function signOut() {
    clearSignedUrlCache();
    const client = await getClient();
    const { error } = await client.auth.signOut();
    if (error) throw error;
  }

  /* ------------------------------------------------------------------------
     Scoped QR Storage Helpers (Strict rooms/<roomId>/ vs. users/<uid>/ isolation)
     ------------------------------------------------------------------------ */

  function makeStorageFileId() {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
    return `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  }

  function extFromPathOrMime(pathOrMime) {
    const lower = String(pathOrMime || "").toLowerCase();
    if (lower.includes("png") || lower.endsWith(".png")) return "png";
    if (lower.includes("webp") || lower.endsWith(".webp")) return "webp";
    return "jpg";
  }

  async function dataUrlToBlob(dataUrl) {
    const res = await fetch(dataUrl);
    return await res.blob();
  }

  async function uploadQrDataUrl(scope, scopeId, dataUrl) {
    if (!dataUrl || !dataUrl.startsWith("data:image/")) return null;
    if (scope !== "rooms" && scope !== "users") {
      throw new Error("Invalid QR storage scope.");
    }
    const client = await getClient();
    const blob = await dataUrlToBlob(dataUrl);
    const mime = String(blob.type || "").toLowerCase();
    if (!ALLOWED_QR_MIMES.has(mime)) {
      throw new Error("Unsupported QR image format. Use PNG, JPEG, or WebP.");
    }
    if (blob.size > MAX_QR_UPLOAD_BYTES) {
      throw new Error("QR image exceeds the 3 MB limit.");
    }
    const ext = extFromPathOrMime(mime);
    const storagePath = `${scope}/${scopeId}/${makeStorageFileId()}.${ext}`;
    const { error } = await client.storage.from(QR_BUCKET).upload(storagePath, blob, {
      contentType: mime,
      upsert: false
    });
    if (error) throw error;
    return storagePath;
  }

  async function copyQrBetweenScopes(sourcePath, destScope, destScopeId) {
    if (!sourcePath) return null;
    const client = await getClient();
    const ext = extFromPathOrMime(sourcePath);
    const destPath = `${destScope}/${destScopeId}/${makeStorageFileId()}.${ext}`;

    // Attempt server-side bucket copy first (zero client bandwidth)
    const { error: copyErr } = await client.storage.from(QR_BUCKET).copy(sourcePath, destPath);
    if (!copyErr) return destPath;

    // Fallback: download source blob & upload to isolated destination scope
    const { data: blob, error: dlErr } = await client.storage.from(QR_BUCKET).download(sourcePath);
    if (dlErr || !blob) throw dlErr || new Error("Could not copy QR image.");
    const { error: upErr } = await client.storage.from(QR_BUCKET).upload(destPath, blob, {
      contentType: blob.type || (ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg"),
      upsert: false
    });
    if (upErr) throw upErr;
    return destPath;
  }

  async function removeScopedQrPaths(paths, requiredPrefix) {
    const safePaths = (Array.isArray(paths) ? paths : []).filter(
      (p) => typeof p === "string" && p.startsWith(requiredPrefix)
    );
    if (safePaths.length === 0) return;
    safePaths.forEach((p) => signedUrlCache.delete(p));
    try {
      const client = await getClient();
      await client.storage.from(QR_BUCKET).remove(safePaths);
    } catch {
      // Non-fatal: proceed even if blob was already removed.
    }
  }

  async function signQrPath(storagePath) {
    if (!storagePath) return "";
    const cached = getCachedSignedUrl(storagePath);
    if (cached) return cached;

    const client = await getClient();
    const { data, error } = await client.storage
      .from(QR_BUCKET)
      .createSignedUrl(storagePath, SIGNED_URL_TTL_SEC);
    if (error || !data || !data.signedUrl) return "";
    setCachedSignedUrl(storagePath, data.signedUrl);
    return data.signedUrl;
  }

  async function resignQrPath(storagePath) {
    if (!storagePath) return "";
    signedUrlCache.delete(storagePath);
    return signQrPath(storagePath);
  }

  async function signQrPathsBatch(storagePaths) {
    const result = new Map();
    const missing = [];

    for (const path of storagePaths) {
      if (!path) continue;
      const cached = getCachedSignedUrl(path);
      if (cached) {
        result.set(path, cached);
      } else if (!missing.includes(path)) {
        missing.push(path);
      }
    }

    if (missing.length === 0) return result;

    const client = await getClient();
    try {
      const { data, error } = await client.storage
        .from(QR_BUCKET)
        .createSignedUrls(missing, SIGNED_URL_TTL_SEC);
      if (!error && Array.isArray(data)) {
        data.forEach((item) => {
          if (item && item.path && item.signedUrl) {
            setCachedSignedUrl(item.path, item.signedUrl);
            result.set(item.path, item.signedUrl);
          }
        });
        return result;
      }
    } catch {
      // Fall through to individual signing below.
    }

    await Promise.all(
      missing.map(async (path) => {
        const signed = await signQrPath(path);
        if (signed) result.set(path, signed);
      })
    );
    return result;
  }

  /* ------------------------------------------------------------------------
     Atomic RPCs & Room CRUD
     ------------------------------------------------------------------------ */

  async function upgradeDraftToLive(localState, hostLocalParticipantId, hostDisplayName) {
    const client = await getClient();
    const payload = {
      title: localState.title,
      currentStep: localState.currentStep,
      taxPercent: localState.taxPercent,
      serviceChargePercent: localState.serviceChargePercent,
      flatFee: localState.flatFee || 0,
      discountType: localState.discountType,
      discountValue: localState.discountValue,
      hostParticipantLocalId: hostLocalParticipantId || null,
      hostDisplayName: hostDisplayName || "Host",
      tayaLocalId: localState.tayaId || null,
      selectedWalletLocalId: localState.selectedWalletId || null,
      participants: localState.participants || [],
      items: localState.items || [],
      tayaWallets: (localState.tayaWallets || []).map((w) => ({
        id: w.id,
        label: w.label,
        accountDetails: w.accountDetails,
        feeTag: w.feeTag || ""
      })),
      payments: (localState.payments || []).map((pay) => ({
        ...pay,
        kind: pay.kind === "refund" ? "refund" : "payment"
      }))
    };

    const { data, error } = await client.rpc("upgrade_local_draft_to_live", { p_payload: payload });
    if (error) throw error;

    // Upload or copy wallet QRs into isolated rooms/<roomId>/ storage using exact walletIdMap
    const failedQrUploads = [];
    if (data && data.roomId && Array.isArray(localState.tayaWallets)) {
      const idMap = (data.walletIdMap && typeof data.walletIdMap === "object") ? data.walletIdMap : {};
      for (const localW of localState.tayaWallets) {
        const liveWalletId = idMap[localW.id];
        if (!liveWalletId) continue;

        let roomQrPath = null;
        try {
          if (localW.qrDataUrl && localW.qrDataUrl.startsWith("data:image/")) {
            roomQrPath = await uploadQrDataUrl("rooms", data.roomId, localW.qrDataUrl);
          } else if (localW.qrDataUrl && localW.qrStoragePath && localW.qrStoragePath.startsWith("users/")) {
            roomQrPath = await copyQrBetweenScopes(localW.qrStoragePath, "rooms", data.roomId);
          }
          if (roomQrPath) {
            const { error: qrUpdateErr } = await client
              .from("room_wallets")
              .update({ qr_storage_path: roomQrPath })
              .eq("id", liveWalletId);
            if (qrUpdateErr) throw qrUpdateErr;
          }
        } catch {
          failedQrUploads.push(localW.label || "Wallet");
        }
      }
    }

    return { ...data, failedQrUploads };
  }

  async function lookupRoomByCode(roomCode) {
    const client = await getClient();
    const { data, error } = await client.rpc("lookup_room_by_code", { p_room_code: roomCode });
    if (error) throw error;
    return data;
  }

  async function claimRoomSeat(roomCode, participantId = null, newName = null) {
    const client = await getClient();
    const { data, error } = await client.rpc("claim_room_seat", {
      p_room_code: roomCode,
      p_participant_id: participantId || null,
      p_new_name: newName || null
    });
    if (error) throw error;
    return data;
  }

  async function claimQtySlot(itemId, participantId, delta) {
    const client = await getClient();
    const { data, error } = await client.rpc("claim_qty_slot", {
      p_item_id: itemId,
      p_participant_id: participantId,
      p_delta: delta
    });
    if (error) throw error;
    return data;
  }

  async function claimItemSlot(itemId, participantId, delta) {
    return claimQtySlot(itemId, participantId, delta);
  }

  async function toggleAllSharedClaims(roomId, participantId, join) {
    const client = await getClient();
    const { data, error } = await client.rpc("toggle_all_shared_claims", {
      p_room_id: roomId,
      p_participant_id: participantId,
      p_join: Boolean(join)
    });
    if (error) throw error;
    return data;
  }

  async function splitUnclaimedEvenly(roomId) {
    const client = await getClient();
    const { data, error } = await client.rpc("split_unclaimed_evenly", {
      p_room_id: roomId
    });
    if (error) throw error;
    return data;
  }

  async function deleteAccount() {
    const { url, key } = getConfig();
    if (!url || !key) throw new Error("Supabase is not configured.");
    const session = await getCurrentSession();
    if (!session || !session.access_token) {
      throw new Error("Sign in first to delete your account.");
    }
    const res = await fetch(`${url}/functions/v1/delete-account`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: key,
        Authorization: `Bearer ${session.access_token}`
      },
      body: "{}"
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok) {
      throw new Error(body.error || "Could not delete account.");
    }
    clearSignedUrlCache();
    try {
      const client = await getClient();
      await client.auth.signOut({ scope: "local" });
    } catch {
      // Session already invalidated server-side.
    }
    return body;
  }

  const ROOMS_SELECT_BASE = "id, room_code, host_uid, taya_participant_id, taya_uid, title, current_step, claims_locked, selected_wallet_id, tax_percent, service_charge_percent, flat_fee, discount_type, discount_value";
  const ROOMS_SELECT_WITH_CONFIRM = `${ROOMS_SELECT_BASE}, zero_share_confirmed_sig`;

  function isMissingZeroShareColumnError(err) {
    if (!err) return false;
    const code = String(err.code || "").trim();
    const msg = String(err.message || "");
    return code === "42703" || code === "PGRST204" || /zero_share_confirmed_sig/i.test(msg);
  }

  async function setClaimsLocked(roomId, locked) {
    const client = await getClient();
    const { error } = await client
      .from("rooms")
      .update({ claims_locked: Boolean(locked) })
      .eq("id", roomId);
    if (error) throw error;
  }

  async function setZeroShareConfirmedSig(roomId, sig) {
    const client = await getClient();
    const nextSig = typeof sig === "string" && sig.trim() ? sig.trim() : null;
    const { data, error } = await client
      .from("rooms")
      .update({ zero_share_confirmed_sig: nextSig })
      .eq("id", roomId)
      .select("id, zero_share_confirmed_sig")
      .single();
    if (error) {
      if (isMissingZeroShareColumnError(error)) {
        const err = new Error("Live room confirmation needs the v2.5 database migration first.");
        err.code = "ZERO_SHARE_MIGRATION_REQUIRED";
        err.isUserFriendly = true;
        throw err;
      }
      throw error;
    }
    return data;
  }

  async function deleteRoomAndWipeWallets(roomId) {
    const client = await getClient();
    const { data: wallets } = await client
      .from("room_wallets")
      .select("qr_storage_path")
      .eq("room_id", roomId);

    const paths = (wallets || []).map((w) => w.qr_storage_path).filter(Boolean);
    // Strictly wipe ONLY blobs inside rooms/<roomId>/ — never touch users/<uid>/
    await removeScopedQrPaths(paths, `rooms/${roomId}/`);

    const { error } = await client.from("rooms").delete().eq("id", roomId);
    if (error) throw error;
  }

  async function onAuthStateChange(callback) {
    const client = await getClient();
    const { data } = client.auth.onAuthStateChange((event, session) => {
      callback(event, session || null);
    });
    return () => {
      if (data && data.subscription) data.subscription.unsubscribe();
    };
  }

  async function updateRoomFields(roomId, patch) {
    const client = await getClient();
    const { error } = await client.from("rooms").update(patch).eq("id", roomId);
    if (error) throw error;
  }

  async function addParticipant(roomId, name) {
    const client = await getClient();
    const { data, error } = await client.rpc("host_add_participant", {
      p_room_id: roomId,
      p_name: String(name || "").trim()
    });
    if (error) throw error;
    return data;
  }

  async function hostAddParticipant(roomId, name) {
    return addParticipant(roomId, name);
  }

  async function hostRenameParticipant(roomId, participantId, newName) {
    const client = await getClient();
    const { data, error } = await client.rpc("host_rename_participant", {
      p_room_id: roomId,
      p_participant_id: participantId,
      p_new_name: String(newName || "").trim()
    });
    if (error) throw error;
    return data;
  }

  async function hostRemoveUnclaimedParticipant(roomId, participantId) {
    const client = await getClient();
    const { data, error } = await client.rpc("host_remove_unclaimed_participant", {
      p_room_id: roomId,
      p_participant_id: participantId
    });
    if (error) throw error;
    return data;
  }

  async function toggleParticipantLibre(roomId, participantId, isLibre, clearPayments = false) {
    const client = await getClient();
    const { data, error } = await client.rpc("toggle_participant_libre", {
      p_room_id: roomId,
      p_participant_id: participantId,
      p_is_libre: Boolean(isLibre),
      p_clear_payments: Boolean(clearPayments)
    });
    if (error) throw error;
    return data;
  }

  async function hostRemoveParticipant(roomId, participantId, clearPayments = false) {
    const client = await getClient();
    const { data, error } = await client.rpc("host_remove_participant", {
      p_room_id: roomId,
      p_participant_id: participantId,
      p_clear_payments: Boolean(clearPayments)
    });
    if (error) throw error;
    return data;
  }

  async function upsertItem(roomId, item, clearClaims = false) {
    const client = await getClient();
    const row = {
      room_id: roomId,
      name: item.name,
      qty: item.splitMode === "shared" ? 1 : Math.max(1, Math.floor(Number(item.qty) || 1)),
      price: Number(item.price) || 0,
      split_mode: item.splitMode === "shared" ? "shared" : "qty"
    };

    if (item.id && /^[0-9a-f-]{36}$/i.test(item.id)) {
      const { data, error } = await client.from("items").update(row).eq("id", item.id).select().single();
      if (error) throw error;
      if (clearClaims) {
        const { error: delErr } = await client.from("item_claims").delete().eq("item_id", item.id);
        if (delErr) throw delErr;
      }
      return data;
    }

    const { data, error } = await client.from("items").insert(row).select().single();
    if (error) throw error;
    return data;
  }

  async function deleteItem(itemId) {
    const client = await getClient();
    const { error } = await client.from("items").delete().eq("id", itemId);
    if (error) throw error;
  }

  async function replaceItemsWithEqualSplit(roomId, amount, payingParticipants) {
    const client = await getClient();
    const participantIds = Array.isArray(payingParticipants)
      ? payingParticipants.map((p) => p.id).filter(Boolean)
      : [];
    const { data, error } = await client.rpc("replace_items_with_equal_split", {
      p_room_id: roomId,
      p_amount: Number(amount.toFixed(2)),
      p_participant_ids: participantIds
    });
    if (error) throw error;
    if (!data || !data.ok) {
      throw new Error((data && data.reason) || "Could not apply equal split.");
    }
    return data;
  }

  async function upsertRoomWallet(roomId, wallet, previousQrPath = null) {
    const client = await getClient();
    const roomPrefix = `rooms/${roomId}/`;
    let qrPath = null;

    if (wallet.qrDataUrl && wallet.qrDataUrl.startsWith("data:image/")) {
      qrPath = await uploadQrDataUrl("rooms", roomId, wallet.qrDataUrl);
    } else if (wallet.qrDataUrl && wallet.qrStoragePath && wallet.qrStoragePath.startsWith(roomPrefix)) {
      qrPath = wallet.qrStoragePath;
    } else if (wallet.qrDataUrl && wallet.qrStoragePath && wallet.qrStoragePath.startsWith("users/")) {
      // Isolate room copy from Host's personal Saved Wallet QR so friends can read it & room wipe won't delete personal QR
      qrPath = await copyQrBetweenScopes(wallet.qrStoragePath, "rooms", roomId);
    }

    const row = {
      room_id: roomId,
      label: wallet.label,
      account_details: wallet.accountDetails,
      fee_tag: wallet.feeTag || "",
      qr_storage_path: qrPath
    };

    let saved;
    if (wallet.id && /^[0-9a-f-]{36}$/i.test(wallet.id)) {
      const { data, error } = await client.from("room_wallets").update(row).eq("id", wallet.id).select().single();
      if (error) {
        if (qrPath && qrPath !== previousQrPath) await removeScopedQrPaths([qrPath], roomPrefix);
        throw error;
      }
      saved = data;
    } else {
      const { data, error } = await client.from("room_wallets").insert(row).select().single();
      if (error) {
        if (qrPath) await removeScopedQrPaths([qrPath], roomPrefix);
        throw error;
      }
      saved = data;
    }

    // Garbage-collect replaced or removed room QR blob
    if (previousQrPath && previousQrPath !== qrPath) {
      await removeScopedQrPaths([previousQrPath], roomPrefix);
    }

    return saved;
  }

  async function deleteRoomWallet(roomId, walletId, qrStoragePath = null) {
    const client = await getClient();
    const { error } = await client.from("room_wallets").delete().eq("id", walletId);
    if (error) throw error;
    if (qrStoragePath && roomId) {
      await removeScopedQrPaths([qrStoragePath], `rooms/${roomId}/`);
    }
  }

  async function submitMemberPayment(roomId, fromParticipantId, amount, method, refNo = "", displayTime = "") {
    const client = await getClient();
    const { data, error } = await client.rpc("submit_member_payment", {
      p_room_id: roomId,
      p_from_participant_id: fromParticipantId,
      p_amount: Number(Number(amount).toFixed(2)),
      p_method: method,
      p_ref_no: refNo || "",
      p_display_time: displayTime || ""
    });
    if (error) throw error;
    return data;
  }

  async function logRefund(roomId, participantId, amount, method, refNo = "", displayTime = "") {
    const client = await getClient();
    const { data, error } = await client.rpc("log_refund", {
      p_room_id: roomId,
      p_participant_id: participantId,
      p_amount: Number(Number(amount).toFixed(2)),
      p_method: method,
      p_ref_no: refNo || "",
      p_display_time: displayTime || ""
    });
    if (error) throw error;
    return data;
  }

  // Used by Taya/Host to log direct verified Cash payments
  async function submitPayment(roomId, fromParticipantId, amount, method, refNo, status, displayTime, kind = "payment") {
    const client = await getClient();
    const user = await getCurrentUser();
    const { data, error } = await client
      .from("payments")
      .insert({
        room_id: roomId,
        from_participant_id: fromParticipantId,
        kind: kind === "refund" ? "refund" : "payment",
        amount: Number(Number(amount).toFixed(2)),
        method,
        ref_no: refNo || "",
        status,
        display_time: displayTime || "",
        submitted_by_user_id: user ? user.id : null,
        reviewed_by_user_id: status === "verified" && user ? user.id : null
      })
      .select()
      .single();
    if (error) throw error;
    return data;
  }

  async function updatePaymentStatus(paymentId, nextStatus) {
    const client = await getClient();
    const user = await getCurrentUser();
    const { error } = await client
      .from("payments")
      .update({
        status: nextStatus,
        reviewed_by_user_id: user ? user.id : null
      })
      .eq("id", paymentId);
    if (error) throw error;
  }

  async function releaseSeat(roomId, participantId) {
    const client = await getClient();
    const { data, error } = await client.rpc("host_release_seat", {
      p_room_id: roomId,
      p_participant_id: participantId
    });
    if (error) throw error;
    return data;
  }

  async function reassignTaya(roomId, participantId, clearPayments = false) {
    const client = await getClient();
    const { data, error } = await client.rpc("host_reassign_taya", {
      p_room_id: roomId,
      p_new_taya_participant_id: participantId,
      p_clear_payments: Boolean(clearPayments)
    });
    if (error) throw error;
    return data;
  }

  async function fetchFullRoom(roomId) {
    const client = await getClient();
    const user = await getCurrentUser();
    const uid = user ? user.id : null;

    const [roomResInit, partRes, itemRes, claimRes, walletRes, payRes] = await Promise.all([
      client
        .from("rooms")
        .select(ROOMS_SELECT_WITH_CONFIRM)
        .eq("id", roomId)
        .single(),
      client
        .from("participants")
        .select("id, name, is_libre, user_id")
        .eq("room_id", roomId)
        .order("joined_at", { ascending: true }),
      client
        .from("items")
        .select("id, name, qty, price, split_mode")
        .eq("room_id", roomId)
        .order("sort_order", { ascending: true })
        .order("created_at", { ascending: true }),
      client
        .from("item_claims")
        .select("item_id, participant_id, slots, claimed_by_user_id")
        .eq("room_id", roomId),
      client
        .from("room_wallets")
        .select("id, label, account_details, fee_tag, qr_storage_path")
        .eq("room_id", roomId)
        .order("sort_order", { ascending: true })
        .order("created_at", { ascending: true }),
      client
        .from("payments")
        .select("id, from_participant_id, kind, amount, method, ref_no, status, display_time, reviewed_by_user_id")
        .eq("room_id", roomId)
        .order("created_at", { ascending: true })
    ]);

    let roomRes = roomResInit;
    if (roomRes.error && isMissingZeroShareColumnError(roomRes.error)) {
      roomRes = await client
        .from("rooms")
        .select(ROOMS_SELECT_BASE)
        .eq("id", roomId)
        .single();
    }

    if (roomRes.error) throw roomRes.error;
    if (partRes.error) throw partRes.error;
    if (itemRes.error) throw itemRes.error;
    if (claimRes.error) throw claimRes.error;
    if (walletRes.error) throw walletRes.error;
    if (payRes.error) throw payRes.error;
    const room = roomRes.data;
    const participants = (partRes.data || []).map((p) => ({
      id: p.id,
      name: p.name,
      isLibre: Boolean(p.is_libre),
      userId: p.user_id || null
    }));

    const claimsByItem = new Map();
    (claimRes.data || []).forEach((c) => {
      if (!claimsByItem.has(c.item_id)) claimsByItem.set(c.item_id, []);
      claimsByItem.get(c.item_id).push({
        participantId: c.participant_id,
        slots: Number(c.slots) || 1,
        claimedByUserId: c.claimed_by_user_id || null
      });
    });

    const items = (itemRes.data || []).map((it) => ({
      id: it.id,
      name: it.name,
      qty: Number(it.qty) || 1,
      price: Number(it.price) || 0,
      splitMode: it.split_mode === "shared" ? "shared" : "qty",
      claims: claimsByItem.get(it.id) || []
    }));

    const rawWallets = walletRes.data || [];
    const signedMap = await signQrPathsBatch(rawWallets.map((w) => w.qr_storage_path).filter(Boolean));
    const tayaWallets = rawWallets.map((w) => ({
      id: w.id,
      label: w.label,
      accountDetails: w.account_details,
      feeTag: w.fee_tag || "",
      qrStoragePath: w.qr_storage_path || null,
      qrDataUrl: w.qr_storage_path ? (signedMap.get(w.qr_storage_path) || "") : ""
    }));

    const payments = (payRes.data || []).map((pay) => ({
      id: pay.id,
      fromParticipantId: pay.from_participant_id,
      kind: pay.kind === "refund" ? "refund" : "payment",
      amount: Number(pay.amount) || 0,
      method: pay.method,
      refNo: pay.ref_no || "",
      status: pay.status,
      timestamp: pay.display_time || "",
      reviewedByUserId: pay.reviewed_by_user_id || null
    }));

    const mySeat = uid ? participants.find((p) => p.userId === uid) : null;

    return {
      id: room.id,
      liveRoomId: room.id,
      roomCode: `RCV-${room.room_code}`,
      rawRoomCode: room.room_code,
      sessionMode: "cloud-room",
      ownerUserId: room.host_uid,
      hostUid: room.host_uid,
      tayaUid: room.taya_uid || null,
      myParticipantId: mySeat ? mySeat.id : null,
      title: room.title,
      currentStep: room.current_step,
      roomStep: room.current_step,
      claimsLocked: Boolean(room.claims_locked),
      zeroShareConfirmedSig: typeof room.zero_share_confirmed_sig === "string" && room.zero_share_confirmed_sig ? room.zero_share_confirmed_sig : null,
      tayaId: room.taya_participant_id || null,
      activeViewerId: mySeat ? mySeat.id : (room.taya_participant_id || participants[0]?.id || null),
      selectedWalletId: room.selected_wallet_id || tayaWallets[0]?.id || null,
      tayaWallets,
      taxPercent: Number(room.tax_percent) || 0,
      serviceChargePercent: Number(room.service_charge_percent) || 0,
      flatFee: Number(room.flat_fee) || 0,
      discountType: room.discount_type === "percent" ? "percent" : "fixed",
      discountValue: Number(room.discount_value) || 0,
      participants,
      items,
      payments
    };
  }

  const activeRoomChannels = new Map();

  async function subscribeToRoom(roomId, onChange, onStatusChange = null, onEvent = null, onBroadcast = null) {
    const client = await getClient();
    let debounceTimer = null;

    const triggerFullRefresh = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        if (typeof onChange === "function") onChange();
      }, REALTIME_DEBOUNCE_MS);
    };

    const handleTableEvent = (table) => (payload) => {
      if (typeof onEvent === "function") {
        const handled = onEvent({
          table,
          eventType: payload.eventType,
          newRow: payload.new || null,
          oldRow: payload.old || null
        });
        if (handled === true) return;
      }
      triggerFullRefresh();
    };

    const channel = client
      .channel(`receivo-room-${roomId}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "rooms", filter: `id=eq.${roomId}` }, handleTableEvent("rooms"))
      .on("postgres_changes", { event: "*", schema: "public", table: "participants", filter: `room_id=eq.${roomId}` }, handleTableEvent("participants"))
      .on("postgres_changes", { event: "*", schema: "public", table: "items", filter: `room_id=eq.${roomId}` }, handleTableEvent("items"))
      .on("postgres_changes", { event: "*", schema: "public", table: "item_claims", filter: `room_id=eq.${roomId}` }, handleTableEvent("item_claims"))
      .on("postgres_changes", { event: "*", schema: "public", table: "room_wallets", filter: `room_id=eq.${roomId}` }, handleTableEvent("room_wallets"))
      .on("postgres_changes", { event: "*", schema: "public", table: "payments", filter: `room_id=eq.${roomId}` }, handleTableEvent("payments"))
      .on("broadcast", { event: "roulette_spin" }, (message) => {
        if (typeof onBroadcast === "function") {
          onBroadcast(message && typeof message === "object" && "payload" in message ? message.payload : message);
        }
      })
      .subscribe((status) => {
        if (typeof onStatusChange === "function") onStatusChange(status);
      });

    activeRoomChannels.set(roomId, channel);

    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      if (activeRoomChannels.get(roomId) === channel) {
        activeRoomChannels.delete(roomId);
      }
      client.removeChannel(channel);
    };
  }

  async function broadcastRouletteSpin(roomId, payload) {
    const channel = activeRoomChannels.get(roomId);
    if (!channel || typeof channel.send !== "function") return false;
    try {
      const res = await channel.send({
        type: "broadcast",
        event: "roulette_spin",
        payload
      });
      return res === "ok";
    } catch {
      return false;
    }
  }

  /* ------------------------------------------------------------------------
     Permanent Host Perks: Saved Wallets & My Live Tabs
     ------------------------------------------------------------------------ */

  async function listSavedWallets() {
    const client = await getClient();
    const { data, error } = await client
      .from("saved_wallets")
      .select("id, label, account_details, fee_tag, qr_storage_path")
      .order("created_at", { ascending: true });
    if (error) throw error;

    const rawWallets = data || [];
    const signedMap = await signQrPathsBatch(rawWallets.map((w) => w.qr_storage_path).filter(Boolean));
    return rawWallets.map((w) => ({
      id: w.id,
      label: w.label,
      accountDetails: w.account_details,
      feeTag: w.fee_tag || "",
      qrStoragePath: w.qr_storage_path || null,
      qrDataUrl: w.qr_storage_path ? (signedMap.get(w.qr_storage_path) || "") : ""
    }));
  }

  async function savePersonalWallet(wallet, previousQrPath = null) {
    const client = await getClient();
    const user = await getCurrentUser();
    if (!isPermanentUser(user)) throw new Error("Sign in to save personal wallets.");

    const userPrefix = `users/${user.id}/`;
    let qrPath = null;
    if (wallet.qrDataUrl && wallet.qrDataUrl.startsWith("data:image/")) {
      qrPath = await uploadQrDataUrl("users", user.id, wallet.qrDataUrl);
    } else if (wallet.qrDataUrl && wallet.qrStoragePath && wallet.qrStoragePath.startsWith(userPrefix)) {
      qrPath = wallet.qrStoragePath;
    } else if (wallet.qrDataUrl && wallet.qrStoragePath && wallet.qrStoragePath.startsWith("rooms/")) {
      // Copy room QR into personal users/<uid>/ scope so deleting the room won't break the saved wallet
      qrPath = await copyQrBetweenScopes(wallet.qrStoragePath, "users", user.id);
    }

    const row = {
      user_id: user.id,
      label: wallet.label,
      account_details: wallet.accountDetails,
      fee_tag: wallet.feeTag || "",
      qr_storage_path: qrPath
    };

    let saved;
    if (wallet.savedWalletId) {
      const { data, error } = await client
        .from("saved_wallets")
        .update(row)
        .eq("id", wallet.savedWalletId)
        .select()
        .single();
      if (error) {
        if (qrPath && qrPath !== previousQrPath) await removeScopedQrPaths([qrPath], userPrefix);
        throw error;
      }
      saved = data;
    } else {
      const { data, error } = await client
        .from("saved_wallets")
        .insert(row)
        .select()
        .single();
      if (error) {
        if (qrPath) await removeScopedQrPaths([qrPath], userPrefix);
        throw error;
      }
      saved = data;
    }

    if (previousQrPath && previousQrPath !== qrPath) {
      await removeScopedQrPaths([previousQrPath], userPrefix);
    }

    return saved;
  }

  async function deletePersonalWallet(savedWalletId, qrStoragePath = null) {
    const client = await getClient();
    const user = await getCurrentUser();
    const { error } = await client.from("saved_wallets").delete().eq("id", savedWalletId);
    if (error) throw error;
    if (qrStoragePath && user) {
      await removeScopedQrPaths([qrStoragePath], `users/${user.id}/`);
    }
  }

  async function listMyTabs() {
    const client = await getClient();
    const { data, error } = await client
      .from("rooms")
      .select("id, room_code, title, current_step, host_uid, created_at, updated_at, expires_at")
      .gt("expires_at", new Date().toISOString())
      .order("updated_at", { ascending: false })
      .limit(25);
    if (error) throw error;
    return data || [];
  }

  global.ReceivoCloud = {
    QR_BUCKET,
    isConfigured,
    getSignedQrOriginPrefix,
    hasStoredAuthSession,
    hasStoredPermanentAuthSession,
    clearSignedUrlCache,
    getClient,
    getCurrentSession,
    getCurrentUser,
    isPermanentUser,
    isAnonymousUser,
    signInWithGoogle,
    signInWithMagicLink,
    verifyEmailOtp,
    ensureAnonymousSession,
    linkGoogleIdentity,
    refreshSession,
    signOut,
    uploadQrDataUrl,
    copyQrBetweenScopes,
    signQrPath,
    resignQrPath,
    signQrPathsBatch,
    upgradeDraftToLive,
    lookupRoomByCode,
    claimRoomSeat,
    claimQtySlot,
    claimItemSlot,
    toggleAllSharedClaims,
    splitUnclaimedEvenly,
    setClaimsLocked,
    setZeroShareConfirmedSig,
    deleteRoomAndWipeWallets,
    deleteAccount,
    onAuthStateChange,
    updateRoomFields,
    addParticipant,
    hostAddParticipant,
    hostRenameParticipant,
    hostRemoveUnclaimedParticipant,
    toggleParticipantLibre,
    hostRemoveParticipant,
    upsertItem,
    deleteItem,
    replaceItemsWithEqualSplit,
    upsertRoomWallet,
    deleteRoomWallet,
    submitMemberPayment,
    logRefund,
    submitPayment,
    updatePaymentStatus,
    releaseSeat,
    reassignTaya,
    fetchFullRoom,
    subscribeToRoom,
    broadcastRouletteSpin,
    listSavedWallets,
    savePersonalWallet,
    deletePersonalWallet,
    listMyTabs
  };
})(window);

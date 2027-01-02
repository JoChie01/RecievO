"use strict";

/* ==========================================================================
   ReceivO v1.4 — Complete Production App (Slices 1–6)
   ========================================================================== */

const STORAGE_KEY = "receivo_v1_4_session";
const LEGACY_STORAGE_KEY = "receivo_v1_2_session";
const RECENT_KEY = "receivo_v1_4_recent";
const ARCHIVE_KEY = "receivo_v1_4_archive";
const LEGACY_ARCHIVE_KEY = "receivo_v1_2_archive";
const MUTE_KEY = "receivo_muted";
const SPLASH_SEEN_KEY = "receivo_splash_seen";
const ONBOARDED_KEY = "receivo_onboarded";
const RELEASE_RESET_KEY = "receivo_release_v";
const CURRENT_RELEASE = "2.2";
const PENDING_GOLIVE_KEY = "receivo_pending_golive";
const MAX_QR_FILE_BYTES = 3 * 1024 * 1024;
const ALLOWED_QR_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
const STAGES = ["lobby", "roulette", "taya-entry", "claiming-settle"];
const PAYMENT_METHODS = ["GCash", "Maya", "Bank Transfer", "Cash"];
const WALLET_PRESETS = [
  { label: "GCash", feeTag: "0 FEE" },
  { label: "Maya", feeTag: "0 FEE" },
  { label: "SeaBank", feeTag: "INSTAPAY" },
  { label: "GoTyme", feeTag: "FREE" },
  { label: "BPI", feeTag: "INSTAPAY" }
];

/* --------------------------------------------------------------------------
   1. Pure State, Math & Security-Hardened Storage Layer
   -------------------------------------------------------------------------- */

function generateRoomCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let suffix = "";
  for (let i = 0; i < 4; i += 1) {
    suffix += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return `RCV-${suffix}`;
}

function sanitizeDataImageUrl(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (SAFE_DATA_IMAGE_RE.test(trimmed)) return trimmed;
  if (
    typeof window !== "undefined" &&
    window.ReceivoCloud &&
    typeof window.ReceivoCloud.getSignedQrOriginPrefix === "function"
  ) {
    const prefix = window.ReceivoCloud.getSignedQrOriginPrefix();
    if (
      prefix &&
      prefix.startsWith("https://") &&
      trimmed.startsWith(prefix) &&
      !/[\s"'<>`]/.test(trimmed)
    ) {
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol === "https:" && `${parsed.origin}${parsed.pathname}`.startsWith(prefix)) {
          return parsed.href;
        }
      } catch {
        return "";
      }
    }
  }
  return "";
}

function createBlankSession(options = {}) {
  return {
    id: makeId("bill"),
    liveRoomId: null,
    roomCode: options.roomCode || generateRoomCode(),
    rawRoomCode: null,
    sessionMode: "pass-around",
    ownerUserId: null,
    hostUid: null,
    tayaUid: null,
    myParticipantId: null,
    title: "Barkada Receipt",
    currentStep: "lobby",
    claimsLocked: false,
    zeroShareConfirmedSig: null,
    tayaId: null,
    activeViewerId: null,
    selectedWalletId: null,
    tayaWallets: [],
    taxPercent: 0,
    serviceChargePercent: 0,
    flatFee: 0,
    discountType: "fixed",
    discountValue: 0,
    participants: [],
    items: [],
    payments: []
  };
}

function readRoomParamFromUrl() {
  try {
    const params = new URLSearchParams(window.location.search);
    const raw = (params.get("room") || "").trim().toUpperCase();
    if (/^RCV-[A-Z0-9]{3,8}$/.test(raw)) return raw;
    if (/^[A-Z0-9]{6}$/.test(raw)) return `RCV-${raw}`;
    return "";
  } catch {
    return "";
  }
}

function readLiveRoomCodeFromUrl() {
  try {
    const params = new URLSearchParams(window.location.search);
    const raw = (params.get("room") || "").trim().toUpperCase();
    const stripped = raw.replace(/^RCV-/, "");
    return /^[A-Z0-9]{6}$/.test(stripped) ? stripped : "";
  } catch {
    return "";
  }
}

function syncUrlRoomCode(roomCode) {
  try {
    if (!window.history || typeof window.history.replaceState !== "function") return;
    if (window.location.protocol !== "http:" && window.location.protocol !== "https:") return;
    const url = new URL(window.location.href);
    if (SessionStore.isLive(state) && state.rawRoomCode) {
      url.searchParams.set("room", state.rawRoomCode);
    } else if (roomCode) {
      url.searchParams.set("room", roomCode);
    } else {
      url.searchParams.delete("room");
    }
    url.searchParams.delete("golive");
    window.history.replaceState(null, "", url.toString());
  } catch {
    // Ignore history API restrictions.
  }
}

function cleanupLegacyRecentKey() {
  try {
    localStorage.removeItem(RECENT_KEY);
  } catch {
    // Ignore storage restrictions.
  }
}

function dedupeAndSortArchive(entries) {
  if (!Array.isArray(entries)) return [];
  const sorted = entries
    .filter((e) => e && typeof e === "object" && e.id)
    .slice()
    .sort((a, b) => {
      const ta = Date.parse(a.savedAt || "") || 0;
      const tb = Date.parse(b.savedAt || "") || 0;
      return tb - ta;
    });
  const seenIds = new Set();
  const seenCodes = new Set();
  const out = [];
  for (const entry of sorted) {
    const codeKey = entry.roomCode ? String(entry.roomCode).trim().toUpperCase() : "";
    if (seenIds.has(entry.id)) continue;
    if (codeKey && seenCodes.has(codeKey)) continue;
    seenIds.add(entry.id);
    if (codeKey) seenCodes.add(codeKey);
    out.push(entry);
    if (out.length >= 20) break;
  }
  return out;
}

const localStorageAdapter = {
  kind: "local",
  loadArchive() {
    try {
      const raw = localStorage.getItem(ARCHIVE_KEY) || localStorage.getItem(LEGACY_ARCHIVE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return dedupeAndSortArchive(parsed);
    } catch {
      return [];
    }
  },
  saveArchive(entries) {
    try {
      const cleaned = dedupeAndSortArchive(entries);
      localStorage.setItem(ARCHIVE_KEY, JSON.stringify(cleaned));
      cleanupLegacyRecentKey();
      return true;
    } catch {
      return false;
    }
  },
  loadRecent() {
    return localStorageAdapter.loadArchive().slice(0, 3);
  },
  archiveRecent(session) {
    if (!session || (session.participants.length === 0 && session.items.length === 0)) {
      return false;
    }
    try {
      const stripped = typeof stripLiveMetadataForOffline === "function"
        ? stripLiveMetadataForOffline(session)
        : JSON.parse(JSON.stringify(session));
      if (Array.isArray(stripped.tayaWallets)) {
        stripped.tayaWallets = stripped.tayaWallets.map((w) => ({ ...w, qrDataUrl: "" }));
      }
      const calc = calculateShares(stripped);
      const entry = {
        id: stripped.id || makeId("bill"),
        title: stripped.title || "Barkada Receipt",
        roomCode: stripped.roomCode || generateRoomCode(),
        savedAt: new Date().toISOString(),
        participantCount: stripped.participants.length,
        grandTotal: calc.totals.grandTotal,
        autoSaved: true,
        session: stripped
      };
      const existing = localStorageAdapter.loadArchive().filter(
        (e) => e.id !== entry.id && (!entry.roomCode || e.roomCode !== entry.roomCode)
      );
      return localStorageAdapter.saveArchive([entry, ...existing]);
    } catch {
      return false;
    }
  },
  load(options = {}) {
    const urlRoom = options && options.ignoreUrlRoom ? "" : readRoomParamFromUrl();
    try {
      const raw = localStorage.getItem(STORAGE_KEY) || localStorage.getItem(LEGACY_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          const merged = { ...createBlankSession({ roomCode: parsed.roomCode }), ...parsed };
          if (urlRoom && merged.roomCode !== urlRoom) {
            const archived = localStorageAdapter.loadArchive().find((e) => e.session && e.session.roomCode === urlRoom);
            if (archived) {
              return { ...createBlankSession({ roomCode: urlRoom }), ...archived.session };
            }
          }
          return merged;
        }
      }
    } catch {
      // Fall back cleanly below.
    }
    if (urlRoom) {
      const archived = localStorageAdapter.loadArchive().find((e) => e.session && e.session.roomCode === urlRoom);
      if (archived) {
        return { ...createBlankSession({ roomCode: urlRoom }), ...archived.session };
      }
      return createBlankSession({ roomCode: urlRoom });
    }
    return createBlankSession();
  },
  save(nextState) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(nextState));
      return true;
    } catch {
      return false;
    }
  }
};

const cloudStorageAdapter = {
  kind: "cloud",
  get client() {
    return (typeof window !== "undefined" && window.ReceivoCloud) ? window.ReceivoCloud : null;
  },
  isConfigured() {
    return Boolean(this.client && this.client.isConfigured());
  },
  async fetchRoom(roomId) {
    return this.client.fetchFullRoom(roomId);
  },
  async upgradeDraft(localState, hostLocalParticipantId, hostDisplayName) {
    return this.client.upgradeDraftToLive(localState, hostLocalParticipantId, hostDisplayName);
  },
  async lookupRoom(roomCode) {
    return this.client.lookupRoomByCode(roomCode);
  },
  async claimSeat(roomCode, participantId = null, newName = null) {
    return this.client.claimRoomSeat(roomCode, participantId, newName);
  },
  async claimQtySlot(itemId, participantId, delta) {
    return this.client.claimQtySlot(itemId, participantId, delta);
  },
  async setClaimsLocked(roomId, locked) {
    return this.client.setClaimsLocked(roomId, locked);
  },
  async releaseSeat(roomId, participantId) {
    return this.client.releaseSeat(roomId, participantId);
  },
  async reassignTaya(roomId, participantId, clearPayments = false) {
    return this.client.reassignTaya(roomId, participantId, clearPayments);
  },
  async deleteRoomAndWipe(roomId) {
    return this.client.deleteRoomAndWipeWallets(roomId);
  },
  async broadcastRouletteSpin(roomId, payload) {
    return this.client.broadcastRouletteSpin(roomId, payload);
  },
  async subscribe(roomId, onChange, onStatusChange, onEvent, onBroadcast) {
    return this.client.subscribeToRoom(roomId, onChange, onStatusChange, onEvent, onBroadcast);
  },
  async listSavedWallets() {
    return this.client.listSavedWallets();
  },
  async savePersonalWallet(wallet, previousQrPath = null) {
    return this.client.savePersonalWallet(wallet, previousQrPath);
  },
  async deletePersonalWallet(savedWalletId, qrStoragePath = null) {
    return this.client.deletePersonalWallet(savedWalletId, qrStoragePath);
  },
  async listMyTabs() {
    return this.client.listMyTabs();
  },
  save() {
    // Live rooms persist directly via Supabase table writes & atomic RPCs.
    return true;
  }
};

const SessionStore = {
  adapters: {
    local: localStorageAdapter,
    cloud: cloudStorageAdapter
  },
  isLive(session) {
    return Boolean(session && session.sessionMode === "cloud-room" && session.liveRoomId);
  },
  getAdapter(session) {
    return SessionStore.isLive(session) ? cloudStorageAdapter : localStorageAdapter;
  },
  isCloudConfigured() {
    return cloudStorageAdapter.isConfigured();
  },
  loadArchive() { return localStorageAdapter.loadArchive(); },
  saveArchive(entries) { return localStorageAdapter.saveArchive(entries); },
  loadRecent() { return localStorageAdapter.loadRecent(); },
  archiveRecent(session) { return localStorageAdapter.archiveRecent(session); },
  load() { return localStorageAdapter.load(); },
  save(nextState) {
    return SessionStore.getAdapter(nextState).save(nextState);
  },
  loadMuted() {
    try {
      return localStorage.getItem(MUTE_KEY) === "true";
    } catch {
      return false;
    }
  },
  saveMuted(muted) {
    try {
      localStorage.setItem(MUTE_KEY, String(Boolean(muted)));
    } catch {
      // Ignore storage errors.
    }
  },
  getSplashSeen() {
    try {
      return sessionStorage.getItem(SPLASH_SEEN_KEY) === "1";
    } catch {
      return false;
    }
  },
  setSplashSeen() {
    try {
      sessionStorage.setItem(SPLASH_SEEN_KEY, "1");
    } catch {
      // Ignore sessionStorage restrictions.
    }
  }
};

function loadArchive() { return SessionStore.loadArchive(); }
function saveArchive(entries) { return SessionStore.saveArchive(entries); }
function loadSession() { return SessionStore.load(); }
function saveSession(nextState) { return SessionStore.save(nextState); }
function loadMuted() { return SessionStore.loadMuted(); }
function saveMuted(muted) { SessionStore.saveMuted(muted); }

function makeId(prefix) {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

// Option B Centavo-Up Rounding (never shorts Taya, never bumps exact amounts)
function roundUpCentavo(n) {
  if (!Number.isFinite(n) || n <= 0) return 0;
  const rounded = Math.ceil((n - 1e-9) * 100) / 100;
  return rounded <= 0 ? 0 : Number(rounded.toFixed(2));
}

function sha256HexSync(str) {
  const bytes = [];
  for (let i = 0; i < str.length; i += 1) {
    let code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      );
    }
  }

  const bitLenHi = Math.floor((bytes.length * 8) / 0x100000000);
  const bitLenLo = (bytes.length * 8) >>> 0;
  bytes.push(0x80);
  while ((bytes.length % 64) !== 56) bytes.push(0);
  bytes.push(
    (bitLenHi >>> 24) & 0xff, (bitLenHi >>> 16) & 0xff, (bitLenHi >>> 8) & 0xff, bitLenHi & 0xff,
    (bitLenLo >>> 24) & 0xff, (bitLenLo >>> 16) & 0xff, (bitLenLo >>> 8) & 0xff, bitLenLo & 0xff
  );

  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const W = new Uint32Array(64);

  for (let offset = 0; offset < bytes.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      const j = offset + i * 4;
      W[i] = ((bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((W[i - 15] >>> 7) | (W[i - 15] << 25)) ^ ((W[i - 15] >>> 18) | (W[i - 15] << 14)) ^ (W[i - 15] >>> 3);
      const s1 = ((W[i - 2] >>> 17) | (W[i - 2] << 15)) ^ ((W[i - 2] >>> 19) | (W[i - 2] << 13)) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + W[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => n.toString(16).padStart(8, "0"))
    .join("");
}

function computeClaimsSignature(session) {
  const parts = (Array.isArray(session.participants) ? session.participants : [])
    .map((p) => `${p.id}:${p.isLibre ? "L" : "P"}:${p.id === session.tayaId ? "T" : "M"}`)
    .sort()
    .join(",");
  const items = (Array.isArray(session.items) ? session.items : [])
    .map((item) => {
      const claims = (Array.isArray(item.claims) ? item.claims : [])
        .filter((c) => c && Number(c.slots) > 0)
        .map((c) => `${c.participantId}=${Math.floor(Number(c.slots) || 0)}`)
        .sort()
        .join("+");
      return `${item.id}:${item.splitMode === "shared" ? "S" : "Q"}${Math.max(1, Math.floor(Number(item.qty) || 1))}:${claims}`;
    })
    .sort()
    .join("|");
  return `v1:${sha256HexSync(`${parts}||${items}`)}`;
}

function formatZeroSharePrompt(members) {
  const names = (Array.isArray(members) ? members : []).map((m) => m && m.name).filter(Boolean);
  if (names.length === 0) return "";
  if (names.length === 1) return `${names[0]} has no items. Is that right?`;
  if (names.length === 2) return `${names[0]} and ${names[1]} have no items. Is that right?`;
  return `${names.slice(0, -1).join(", ")}, and ${names[names.length - 1]} have no items. Is that right?`;
}

function computeBillTotals(session) {
  const billSubtotal = session.items.reduce(
    (sum, item) => sum + Math.max(0, Number(item.price) || 0),
    0
  );
  const taxPercent = Math.max(0, Number(session.taxPercent) || 0);
  const serviceChargePercent = Math.max(0, Number(session.serviceChargePercent) || 0);
  const flatFee = Math.max(0, Number(session.flatFee) || 0);
  const totalTax = billSubtotal * (taxPercent / 100);
  const totalService = billSubtotal * (serviceChargePercent / 100);

  const rawDiscount = Math.max(0, Number(session.discountValue) || 0);
  const discountAmount = session.discountType === "percent"
    ? Math.min(billSubtotal, billSubtotal * (Math.min(100, rawDiscount) / 100))
    : Math.min(billSubtotal, rawDiscount);

  const grandTotal = Math.max(0, billSubtotal + totalTax + totalService + flatFee - discountAmount);

  return {
    billSubtotal,
    taxPercent,
    serviceChargePercent,
    flatFee,
    totalTax,
    totalService,
    discountAmount,
    grandTotal
  };
}

function calculateShares(session) {
  const totals = computeBillTotals(session);
  const byId = new Map();

  session.participants.forEach((p) => {
    byId.set(p.id, {
      id: p.id,
      name: p.name,
      isLibre: Boolean(p.isLibre),
      isTaya: p.id === session.tayaId,
      rawSubtotal: 0,
      taxShare: 0,
      serviceShare: 0,
      discountShare: 0,
      rawOwed: 0,
      libreAdjustment: 0,
      flatFeeShare: 0,
      totalOwed: 0,
      verifiedPaid: 0,
      pendingPaid: 0,
      remaining: 0,
      overpaid: 0,
      status: "unpaid"
    });
  });

  let totalUnclaimedSlots = 0;
  const itemBreakdown = new Map();

  // Pass 1: Per-item allocation (qty slots & zero-division-safe shared platters)
  session.items.forEach((item) => {
    const validClaims = (Array.isArray(item.claims) ? item.claims : []).filter(
      (c) => byId.has(c.participantId) && Number(c.slots) > 0
    );

    if (item.splitMode === "shared") {
      const activeClaimersCount = validClaims.length;
      if (activeClaimersCount > 0) {
        const splitCost = item.price / activeClaimersCount;
        validClaims.forEach((c) => {
          byId.get(c.participantId).rawSubtotal += splitCost;
        });
        itemBreakdown.set(item.id, {
          splitMode: "shared",
          claimedCount: activeClaimersCount,
          remainingSlots: 0,
          unitCost: splitCost,
          isFull: true,
          validClaims
        });
      } else {
        totalUnclaimedSlots += 1;
        itemBreakdown.set(item.id, {
          splitMode: "shared",
          claimedCount: 0,
          remainingSlots: 1,
          unitCost: null,
          isFull: false,
          validClaims: []
        });
      }
      return;
    }

    const qty = Math.max(1, Math.floor(Number(item.qty) || 1));
    const slotCost = item.price / qty;
    let claimedSlots = 0;

    validClaims.forEach((c) => {
      const slots = Math.max(0, Math.floor(Number(c.slots) || 0));
      claimedSlots += slots;
      byId.get(c.participantId).rawSubtotal += slots * slotCost;
    });

    const remainingSlots = Math.max(0, qty - claimedSlots);
    totalUnclaimedSlots += remainingSlots;

    itemBreakdown.set(item.id, {
      splitMode: "qty",
      claimedCount: claimedSlots,
      remainingSlots,
      unitCost: slotCost,
      isFull: remainingSlots === 0,
      validClaims
    });
  });

  // Pass 2: Proportional VAT, Service Charge & Promo Discount
  let librePool = 0;
  let payingMemberCount = 0;

  byId.forEach((entry) => {
    const shareRatio = totals.billSubtotal > 0 ? entry.rawSubtotal / totals.billSubtotal : 0;
    entry.taxShare = totals.totalTax * shareRatio;
    entry.serviceShare = totals.totalService * shareRatio;
    entry.discountShare = totals.discountAmount * shareRatio;
    entry.rawOwed = Math.max(
      0,
      entry.rawSubtotal + entry.taxShare + entry.serviceShare - entry.discountShare
    );

    if (entry.isLibre) {
      librePool += entry.rawOwed;
    } else {
      payingMemberCount += 1;
    }
  });

  // Pass 3: Birthday / Libre Redistribution, Equal Flat Fee & Option B Centavo-Up Rounding
  const safePayingCount = Math.max(1, payingMemberCount);
  const libreSplitPerPayer = payingMemberCount > 0 ? librePool / safePayingCount : 0;
  const flatFeePerPayer = payingMemberCount > 0 ? totals.flatFee / safePayingCount : 0;

  byId.forEach((entry) => {
    if (entry.isLibre) {
      entry.libreAdjustment = -entry.rawOwed;
      entry.flatFeeShare = 0;
      entry.totalOwed = 0;
    } else {
      entry.libreAdjustment = libreSplitPerPayer;
      entry.flatFeeShare = flatFeePerPayer;
      entry.totalOwed = roundUpCentavo(entry.rawOwed + libreSplitPerPayer + flatFeePerPayer);
    }
  });

  // Pass 4: Payments & Refunds (order-independent; ignoring voided/declined)
  const paidInById = new Map();
  const refundedById = new Map();
  session.payments.forEach((pay) => {
    if (pay.status === "voided" || pay.status === "declined") return;
    const entry = byId.get(pay.fromParticipantId);
    if (!entry) return;
    const amt = Math.max(0, Number(pay.amount) || 0);
    if (pay.kind === "refund") {
      if (pay.status === "verified") {
        refundedById.set(entry.id, (refundedById.get(entry.id) || 0) + amt);
      }
      return;
    }
    if (pay.status === "verified") {
      paidInById.set(entry.id, (paidInById.get(entry.id) || 0) + amt);
    } else if (pay.status === "pending") {
      entry.pendingPaid = Number((entry.pendingPaid + amt).toFixed(2));
    }
  });
  byId.forEach((entry) => {
    const net = (paidInById.get(entry.id) || 0) - (refundedById.get(entry.id) || 0);
    entry.verifiedPaid = Number(Math.max(0, net).toFixed(2));
  });

  const shares = [];
  const zeroShareMembers = [];
  let payingNonTayaCount = 0;
  let settledCount = 0;
  let tayaLeftToCollect = 0;
  let tayaTotalExpected = 0;
  let tayaVerifiedCollected = 0;
  let tayaRefundOwed = 0;

  session.participants.forEach((p) => {
    const entry = byId.get(p.id);
    if (entry.isTaya || entry.isLibre) {
      entry.remaining = 0;
      entry.overpaid = 0;
    } else {
      const diff = Number((entry.totalOwed - entry.verifiedPaid).toFixed(2));
      entry.remaining = diff > 0 ? diff : 0;
      entry.overpaid = diff < -0.005 ? Number((-diff).toFixed(2)) : 0;
    }

    if (entry.isTaya) {
      entry.status = "host";
    } else if (entry.isLibre) {
      entry.status = "libre";
    } else if (entry.totalOwed < 0.01 && entry.verifiedPaid < 0.01 && entry.pendingPaid < 0.01) {
      entry.status = "muted";
    } else if (entry.overpaid >= 0.01) {
      entry.status = "overpaid";
    } else if (entry.remaining < 0.01 && entry.pendingPaid < 0.01) {
      entry.status = "settled";
    } else if (entry.pendingPaid >= 0.01) {
      entry.status = "pending";
    } else if (entry.verifiedPaid >= 0.01) {
      entry.status = "partial";
    } else {
      entry.status = "unpaid";
    }

    if (!entry.isTaya && !entry.isLibre) {
      payingNonTayaCount += 1;
      tayaTotalExpected += entry.totalOwed;
      tayaLeftToCollect += entry.remaining;
      tayaVerifiedCollected += Math.min(entry.totalOwed, entry.verifiedPaid);
      tayaRefundOwed += entry.overpaid;
      if (entry.status === "muted") {
        zeroShareMembers.push({ id: entry.id, name: entry.name });
      }
      if (entry.status === "settled" || entry.status === "muted") {
        settledCount += 1;
      }
    }

    shares.push(entry);
  });

  const squadSharesTotal = Number(
    shares.reduce((sum, entry) => sum + (entry.isLibre ? 0 : entry.totalOwed), 0).toFixed(2)
  );
  const roundingSurplus = totals.grandTotal > 0.004
    ? Number(Math.max(0, squadSharesTotal - totals.grandTotal).toFixed(2))
    : 0;
  const pendingApprovalCount = session.payments.filter((p) => p.status === "pending").length;
  const coveredByPromo =
    session.items.length > 0 &&
    totals.grandTotal < 0.005 &&
    totals.discountAmount > 0 &&
    tayaRefundOwed < 0.01 &&
    pendingApprovalCount === 0;
  const hostCovered =
    session.items.length > 0 &&
    !coveredByPromo &&
    totalUnclaimedSlots === 0 &&
    payingNonTayaCount === 0;
  const allSettled =
    coveredByPromo ||
    (session.items.length > 0 &&
      totalUnclaimedSlots === 0 &&
      tayaRefundOwed < 0.01 &&
      payingNonTayaCount > 0 &&
      settledCount === payingNonTayaCount);
  const claimsSignature = computeClaimsSignature(session);
  const hasZeroShareConfirmation =
    typeof session.zeroShareConfirmedSig === "string" &&
    session.zeroShareConfirmedSig.length > 0 &&
    session.zeroShareConfirmedSig === claimsSignature;
  const needsZeroShareConfirm = Boolean(
    !coveredByPromo &&
    allSettled &&
    zeroShareMembers.length > 0 &&
    !hasZeroShareConfirmation
  );
  const settledReady = Boolean(hostCovered || (allSettled && !needsZeroShareConfirm));

  return {
    totals,
    shares,
    sharesById: byId,
    itemBreakdown,
    totalUnclaimedSlots,
    librePool,
    libreSplitPerPayer,
    flatFeePerPayer,
    payingMemberCount,
    payingNonTayaCount,
    settledCount,
    pendingApprovalCount,
    squadSharesTotal,
    roundingSurplus,
    coveredByPromo,
    zeroShareMembers,
    claimsSignature,
    needsZeroShareConfirm,
    settledReady,
    tayaLeftToCollect: Number(tayaLeftToCollect.toFixed(2)),
    tayaTotalExpected: Number(tayaTotalExpected.toFixed(2)),
    tayaVerifiedCollected: Number(tayaVerifiedCollected.toFixed(2)),
    tayaRefundOwed: Number(tayaRefundOwed.toFixed(2)),
    hostCovered,
    allSettled
  };
}

function canEnterStage(session, stage) {
  if (stage === "lobby") return true;
  if (stage === "roulette") return session.participants.length >= 2;
  if (stage === "taya-entry") {
    return session.participants.length >= 2 && Boolean(session.tayaId);
  }
  if (stage === "claiming-settle") {
    return (
      session.participants.length >= 2 &&
      Boolean(session.tayaId) &&
      session.items.length >= 1
    );
  }
  return false;
}

function clampStageToValid(session, stage) {
  let target = STAGES.includes(stage) ? stage : "lobby";
  while (target !== "lobby" && !canEnterStage(session, target)) {
    const idx = STAGES.indexOf(target);
    target = STAGES[Math.max(0, idx - 1)];
  }
  return target;
}

function resolveLiveRoomStepTransition({
  previousLocalStep,
  previousRoomStep,
  freshSession,
  rawRoomStep
}) {
  const effectiveRoomStep = clampStageToValid(freshSession, rawRoomStep);
  const prevLocal = STAGES.includes(previousLocalStep) ? previousLocalStep : "lobby";
  const prevRoom = STAGES.includes(previousRoomStep) ? previousRoomStep : prevLocal;
  const prevLocalValid = canEnterStage(freshSession, prevLocal);

  const prevRoomIdx = STAGES.indexOf(prevRoom);
  const nextRoomIdx = STAGES.indexOf(effectiveRoomStep);
  const advancedToRoulette =
    effectiveRoomStep === "roulette" &&
    prevRoom !== "roulette" &&
    prevRoomIdx !== -1 &&
    nextRoomIdx > prevRoomIdx &&
    !freshSession.tayaId &&
    canEnterStage(freshSession, "roulette");

  if (advancedToRoulette) {
    return {
      nextLocalStep: "roulette",
      effectiveRoomStep,
      autoMovedToRoulette: prevLocal !== "roulette",
      forcedFallbackFrom: null,
      fallbackReason: ""
    };
  }

  if (prevLocalValid) {
    return {
      nextLocalStep: prevLocal,
      effectiveRoomStep,
      autoMovedToRoulette: false,
      forcedFallbackFrom: null,
      fallbackReason: ""
    };
  }

  const fallbackStep = clampStageToValid(freshSession, prevLocal);
  let fallbackReason = "Moved to the current valid step.";
  if (!Array.isArray(freshSession.participants) || freshSession.participants.length < 2) {
    fallbackReason = "Returned to Lobby \u2014 need at least 2 friends.";
  } else if (!freshSession.tayaId) {
    fallbackReason = "Returned to Roulette \u2014 Taya needs to be picked again.";
  } else if (prevLocal === "claiming-settle" && (!Array.isArray(freshSession.items) || freshSession.items.length === 0)) {
    fallbackReason = "Returned to Encode \u2014 receipt items were cleared.";
  }

  return {
    nextLocalStep: fallbackStep,
    effectiveRoomStep,
    autoMovedToRoulette: false,
    forcedFallbackFrom: prevLocal,
    fallbackReason
  };
}

function getLiveRoomStepBannerInfo(session = state) {
  if (!session || !isLiveMode(session) || pendingJoinLookup) return null;
  const targetStep = session.roomStep;
  if (!targetStep || !STAGES.includes(targetStep)) return null;
  if (targetStep === session.currentStep) return null;
  if (!canEnterStage(session, targetStep)) return null;

  if (targetStep === "lobby") {
    return { text: "The squad list is being updated", actionLabel: "Go to Lobby", targetStep };
  }
  if (targetStep === "roulette") {
    return { text: "Taya Roulette is open", actionLabel: "Go to Roulette", targetStep };
  }
  if (targetStep === "taya-entry") {
    return { text: "The receipt is being edited", actionLabel: "Go to Encode", targetStep };
  }
  if (targetStep === "claiming-settle") {
    return { text: "Bill is ready to claim & settle", actionLabel: "Go to Settle", targetStep };
  }
  return null;
}

const MAX_ITEM_PRICE = 1000000;
const MAX_ITEM_QTY = 1000;

function normalize(session) {
  if (!Array.isArray(session.participants)) session.participants = [];
  if (!Array.isArray(session.items)) session.items = [];
  if (!Array.isArray(session.payments)) session.payments = [];
  if (!Array.isArray(session.tayaWallets)) session.tayaWallets = [];

  if (typeof session.title !== "string" || !session.title.trim()) {
    session.title = "Barkada Receipt";
  }
  if (typeof session.roomCode !== "string" || !session.roomCode.trim()) {
    session.roomCode = generateRoomCode();
  }
  if (session.sessionMode !== "pass-around" && session.sessionMode !== "cloud-room") {
    session.sessionMode = "pass-around";
  }
  if (session.liveRoomId === undefined) session.liveRoomId = null;
  if (session.rawRoomCode === undefined) session.rawRoomCode = null;
  if (session.ownerUserId === undefined) session.ownerUserId = null;
  if (session.hostUid === undefined) session.hostUid = session.ownerUserId || null;
  if (session.tayaUid === undefined) session.tayaUid = null;
  if (session.myParticipantId === undefined) session.myParticipantId = null;
  session.claimsLocked = Boolean(session.claimsLocked);
  if (typeof session.zeroShareConfirmedSig !== "string" || !session.zeroShareConfirmedSig) {
    session.zeroShareConfirmedSig = null;
  }

  session.participants.forEach((p) => {
    if (p.userId === undefined) p.userId = null;
  });

  session.tayaWallets.forEach((w) => {
    w.qrDataUrl = sanitizeDataImageUrl(w.qrDataUrl);
  });

  session.payments.forEach((pay) => {
    pay.kind = pay.kind === "refund" ? "refund" : "payment";
    if (typeof pay.refNo !== "string") pay.refNo = "";
    if (pay.reviewedByUserId === undefined) pay.reviewedByUserId = null;
  });

  session.taxPercent = Math.max(0, Math.min(100, Number(session.taxPercent) || 0));
  session.serviceChargePercent = Math.max(0, Math.min(100, Number(session.serviceChargePercent) || 0));
  session.flatFee = Math.max(0, Math.min(MAX_ITEM_PRICE, Number(session.flatFee) || 0));
  if (session.discountType !== "fixed" && session.discountType !== "percent") {
    session.discountType = "fixed";
  }
  session.discountValue = Math.max(0, Number(session.discountValue) || 0);
  if (session.discountType === "percent") {
    session.discountValue = Math.min(100, session.discountValue);
  } else {
    session.discountValue = Math.min(MAX_ITEM_PRICE, session.discountValue);
  }

  if (session.participants.length > 0) {
    const payers = session.participants.filter((p) => !p.isLibre);
    if (payers.length === 0) {
      session.participants[0].isLibre = false;
    }
  }

  const validIds = new Set(session.participants.map((p) => p.id));

  session.items.forEach((item) => {
    item.splitMode = item.splitMode === "shared" ? "shared" : "qty";
    item.qty = item.splitMode === "shared" ? 1 : Math.max(1, Math.min(MAX_ITEM_QTY, Math.floor(Number(item.qty) || 1)));
    item.price = Math.max(0, Math.min(MAX_ITEM_PRICE, Number(item.price) || 0));
    if (!Array.isArray(item.claims)) {
      item.claims = [];
    } else {
      const seenClaimers = new Set();
      let remainingQty = item.qty;
      const cleanClaims = [];
      for (const c of item.claims) {
        if (!c || !validIds.has(c.participantId) || seenClaimers.has(c.participantId)) continue;
        const rawSlots = Math.floor(Number(c.slots) || 0);
        if (rawSlots <= 0) continue;
        seenClaimers.add(c.participantId);
        if (item.splitMode === "shared") {
          cleanClaims.push({ ...c, slots: 1 });
        } else if (remainingQty > 0) {
          const clampedSlots = Math.min(rawSlots, remainingQty);
          remainingQty -= clampedSlots;
          cleanClaims.push({ ...c, slots: clampedSlots });
        }
      }
      item.claims = cleanClaims;
    }
  });
  session.payments = session.payments.filter((pay) => validIds.has(pay.fromParticipantId));

  if (session.tayaId) {
    const taya = session.participants.find((p) => p.id === session.tayaId);
    if (!taya || taya.isLibre) {
      session.tayaId = null;
    }
  }

  const payingMembers = session.participants.filter((p) => !p.isLibre);
  if (session.currentStep === "roulette" && !session.tayaId && payingMembers.length === 1) {
    session.tayaId = payingMembers[0].id;
    session.activeViewerId = payingMembers[0].id;
  }

  if (!session.activeViewerId || !validIds.has(session.activeViewerId)) {
    session.activeViewerId = session.tayaId || (session.participants[0]?.id ?? null);
  }

  if (
    !session.selectedWalletId ||
    !session.tayaWallets.some((w) => w.id === session.selectedWalletId)
  ) {
    session.selectedWalletId = session.tayaWallets[0]?.id ?? null;
  }

  session.currentStep = clampStageToValid(session, session.currentStep);
  if (session.sessionMode === "cloud-room") {
    session.roomStep = clampStageToValid(session, session.roomStep || session.currentStep);
  } else {
    session.roomStep = null;
  }

  if (session.zeroShareConfirmedSig && session.zeroShareConfirmedSig !== computeClaimsSignature(session)) {
    session.zeroShareConfirmedSig = null;
  }

  return session;
}

/* --------------------------------------------------------------------------
   2. One-Time Beta Reset, App Runtime State & Non-Blocking Two-Tap Confirm
   -------------------------------------------------------------------------- */

function runOneTimeReleaseReset() {
  try {
    if (localStorage.getItem(RELEASE_RESET_KEY) === CURRENT_RELEASE) return false;
    const keysToRemove = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key) continue;
      if (
        key === STORAGE_KEY ||
        key === LEGACY_STORAGE_KEY ||
        key === ARCHIVE_KEY ||
        key === LEGACY_ARCHIVE_KEY ||
        key === RECENT_KEY ||
        key === ONBOARDED_KEY ||
        key === SPLASH_SEEN_KEY ||
        key === "receivo_landing_seen_v1" ||
        key.startsWith("receivo_v1_")
      ) {
        keysToRemove.push(key);
      }
    }
    keysToRemove.forEach((key) => {
      try {
        localStorage.removeItem(key);
      } catch {
        // Ignore individual key removal errors.
      }
    });
    localStorage.setItem(RELEASE_RESET_KEY, CURRENT_RELEASE);
    return true;
  } catch {
    return false;
  }
}

runOneTimeReleaseReset();
cleanupLegacyRecentKey();

let state = normalize(loadSession());
let isMuted = loadMuted();
let isGliding = false;
let lastDockActionLabel = "";
let lastStampKey = "";
let summaryCopiedTimer = null;
let isSummaryCopiedStamp = false;

// Transient UI state for Stage 1 (Lobby) & Manage Squad Modal
let memberDraft = "";
let memberFormError = "";
let squadAddDraft = "";
let squadAddError = "";
let renamingParticipantId = null;
let renameDraft = "";
let renameError = "";

// Transient UI state for Stage 2 (Roulette)
const SPIN_RECONCILE_DELAY_MS = 1200;
let isSpinning = false;
let isBroadcastSpin = false;
let spinTimer = null;
let spinReconcileTimer = null;
let spinPendingFreshState = null;
let tayaRerollUnlocked = false;

// Transient UI state for Stage 3 (Taya Item Entry & In-Place Edit)
let editingItemId = null;
let itemDraft = createBlankItemDraft();
let itemFormError = "";
let qtyValidationNote = "";
let taxValidationNote = "";
let serviceValidationNote = "";
let flatFeeValidationNote = "";
let discountValidationNote = "";
let quickEqualDraft = "";

// Transient UI state for Stage 4B (Multi-Wallet CRUD & Member Repayment)
let isWalletFormOpen = false;
let editingWalletId = null;
let walletDraft = createBlankWalletDraft();
let walletFormError = "";
let isCompressingQr = false;

let payDraftViewerId = null;
let payAmountDraft = "";
let payAmountManuallyEdited = false;
let payMethodDraft = "";
let payRefDraft = "";
let payFormError = "";

// Transient UI state for v2.0 Hybrid Live Rooms, Auth & Hardening (Slices 8-10)
let authUser = null;
let savedWalletsCache = [];
let myTabsCache = [];
let liveConnectionStatus = "connected"; // "connected" | "reconnecting" | "offline"
let liveUnsubscribe = null;
let liveRefreshInFlight = false;
let liveRefreshQueued = false;
let liveRenderDeferred = false;
let liveDeferredPopStamp = false;
let deferredBlurTarget = null;
let lastSyncedRoomStep = null;
let pendingAutoAdvanceStep = null;
let localNavEpoch = 0;
let pendingStepWrites = 0;
let hostEmergencyEditMode = false;
let pendingJoinLookup = null;
let pendingJoinLoading = false;
let pendingJoinError = "";
let joinNameDraft = "";
let selectedHostSeatLocalId = "";
let hostFallbackNameDraft = "";
let authEmailDraft = "";
let authOtpSent = false;
let authOtpDraft = "";
let authSheetBusy = false;
let authSheetNote = "";
let saveWalletToProfile = false;
let roomFieldSyncTimer = null;
let liveReconnectTimer = null;
let lastLiveRefreshCompletedAt = 0;
let storageQuotaWarned = false;
const inFlightActions = new Set();

function runLockedAction(key, fn, triggerEl = null) {
  if (inFlightActions.has(key)) return Promise.resolve();
  inFlightActions.add(key);
  const el = (typeof HTMLElement !== "undefined" && triggerEl instanceof HTMLElement) ? triggerEl : null;
  if (el) {
    el.setAttribute("aria-busy", "true");
    if ("disabled" in el) el.disabled = true;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      inFlightActions.delete(key);
      if (el && el.isConnected) {
        el.removeAttribute("aria-busy");
        if ("disabled" in el) el.disabled = false;
      }
    });
}

function flashButtonCopied(btn, feedbackText = "Copied \u2713") {
  if (!(btn instanceof HTMLElement)) return;
  if (!btn.dataset.origHtml) {
    btn.dataset.origHtml = btn.innerHTML;
  }
  btn.classList.add("is-copied-feedback");
  btn.textContent = feedbackText;
  if (btn._copiedTimer) clearTimeout(btn._copiedTimer);
  btn._copiedTimer = setTimeout(() => {
    if (!btn.isConnected) return;
    btn.classList.remove("is-copied-feedback");
    if (btn.dataset.origHtml) {
      btn.innerHTML = btn.dataset.origHtml;
      delete btn.dataset.origHtml;
    }
  }, 1400);
}

function commitState(mutator, renderOptions = {}) {
  mutator(state);
  render(renderOptions);
}

function createBlankItemDraft(mode = "qty") {
  return { name: "", qty: "1", price: "", splitMode: mode };
}

function createBlankWalletDraft() {
  return { label: "", accountDetails: "", feeTag: "0 FEE", qrDataUrl: "", qrStoragePath: null };
}

const pendingConfirms = new Map();
let toastTimer = null;
let toastHideTimer = null;

function dismissToast() {
  const el = document.getElementById("toast");
  const region = document.getElementById("toastRegion");
  if (!el || el.hidden) return;
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  el.classList.add("is-leaving");
  if (toastHideTimer) clearTimeout(toastHideTimer);
  toastHideTimer = setTimeout(() => {
    el.hidden = true;
    el.classList.remove("is-leaving");
    if (region && typeof region.hidePopover === "function") {
      try {
        if (region.matches(":popover-open")) region.hidePopover();
      } catch {
        // Ignore if popover is already closed.
      }
    }
    toastHideTimer = null;
  }, 160);
}

function showToast(message, tone = "default", durationMs = 2800) {
  const el = document.getElementById("toast");
  const region = document.getElementById("toastRegion");
  if (!el) return;
  if (toastTimer) clearTimeout(toastTimer);
  if (toastHideTimer) {
    clearTimeout(toastHideTimer);
    toastHideTimer = null;
  }
  el.classList.remove("is-leaving");
  el.textContent = message;
  el.dataset.tone = tone;
  el.hidden = false;

  // Promote toast container to the top of the Top Layer so it renders above open <dialog> modals
  if (region && typeof region.showPopover === "function") {
    try {
      if (region.matches(":popover-open")) region.hidePopover();
      region.showPopover();
    } catch {
      // Fallback to fixed z-index positioning.
    }
  }

  toastTimer = setTimeout(() => {
    dismissToast();
  }, durationMs);
}

function restoreArmedButton(btn) {
  if (!(btn instanceof HTMLElement)) return;
  btn.classList.remove("is-confirm-armed");
  if (btn.dataset.origConfirmHtml !== undefined) {
    if (btn.isConnected) btn.innerHTML = btn.dataset.origConfirmHtml;
    delete btn.dataset.origConfirmHtml;
  }
}

function confirmTap(key, message, onConfirm, triggerEl = null, armedLabel = "") {
  const existing = pendingConfirms.get(key);
  if (existing && Date.now() < existing.expiresAt) {
    clearTimeout(existing.timer);
    restoreArmedButton(existing.triggerEl);
    pendingConfirms.delete(key);
    onConfirm();
    return true;
  }

  if (existing) {
    clearTimeout(existing.timer);
    restoreArmedButton(existing.triggerEl);
  }

  const btn = (typeof HTMLElement !== "undefined" && triggerEl instanceof HTMLElement) ? triggerEl : null;
  if (btn) {
    if (btn.dataset.origConfirmHtml === undefined) {
      btn.dataset.origConfirmHtml = btn.innerHTML;
    }
    btn.classList.add("is-confirm-armed");
    if (armedLabel) btn.textContent = armedLabel;
  }

  const timer = setTimeout(() => {
    restoreArmedButton(btn);
    pendingConfirms.delete(key);
  }, 4000);

  pendingConfirms.set(key, {
    expiresAt: Date.now() + 4000,
    timer,
    triggerEl: btn
  });

  showToast(message || "Tap again to confirm.", "warn", 4000);
  return false;
}

/* --------------------------------------------------------------------------
   3. Helpers, Formatters, Clipboard & QR Compression
   -------------------------------------------------------------------------- */

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function makeFriendlyError(message) {
  const err = new Error(message);
  err.isUserFriendly = true;
  return err;
}

function formatFriendlyError(err, fallback = "Something went wrong. Please try again.") {
  if (!err) return fallback;
  if (err.isUserFriendly && typeof err.message === "string" && err.message.trim()) {
    return err.message.trim();
  }
  const code = String(err.code || "").trim();
  const status = Number(err.status || err.statusCode || 0);
  const raw = String(err.message || "").trim();

  if (code === "23505" || /duplicate key/i.test(raw)) {
    return "That entry already exists.";
  }
  if (code === "42501" || status === 403 || /row-level security|permission denied|\bforbidden\b/i.test(raw)) {
    return "You don\u2019t have permission for this action.";
  }
  if (code === "22P02" || code === "23514" || /check constraint|invalid input syntax/i.test(raw)) {
    return "Invalid input \u2014 check your values and try again.";
  }
  if (code === "P0001" && /^(?:Maximum of \d+|Room is full|Only signed-in permanent hosts)/i.test(raw)) {
    return raw;
  }
  if (status === 429 || /rate limit|too many requests/i.test(raw)) {
    return "Too many attempts \u2014 wait a moment and try again.";
  }
  if (status === 401 || /jwt|invalid refresh token|session expired/i.test(raw)) {
    return "Your session expired \u2014 please sign in again.";
  }
  if (/failed to fetch|networkerror|load failed|network request failed|timed out|offline/i.test(raw)) {
    return "Connection issue \u2014 check your internet and try again.";
  }
  if (/invalid otp|token has expired|otp/i.test(raw)) {
    return "Invalid or expired code. Tap Resend to get a new one.";
  }
  return fallback;
}

function formatPeso(amount) {
  const safe = Number.isFinite(amount) ? amount : 0;
  return `\u20B1${safe.toLocaleString("en-PH", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;
}

function formatPesoHeadlineHtml(amount) {
  const safe = Number.isFinite(amount) ? Math.max(0, amount) : 0;
  const [whole, cents] = safe.toLocaleString("en-PH", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  }).split(".");
  return `\u20B1${whole}<small>.${cents}</small>`;
}

function formatNumberInput(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n === 0) return "0";
  return String(Number(n.toFixed(2)));
}

function formatTimeHHMM() {
  const now = new Date();
  return `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
}

function getInitials(name) {
  const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function getParticipant(id) {
  return state.participants.find((p) => p.id === id) || null;
}

function getPayingMembers(session = state) {
  return session.participants.filter((p) => !p.isLibre);
}

function isLiveMode(session = state) {
  return SessionStore.isLive(session);
}

function isLiveHost(session = state) {
  return Boolean(isLiveMode(session) && authUser && session.hostUid === authUser.id);
}

function canManageSquad(session = state) {
  return !isLiveMode(session) || isLiveHost(session);
}

function canManageRoulette(session = state) {
  return !isLiveMode(session) || isLiveHost(session);
}

function getParticipantRemovalGuard(participant, session = state) {
  if (!participant) return { canRemove: false, reason: "missing", label: "Unavailable" };
  if (session.tayaId && participant.id === session.tayaId) {
    return { canRemove: false, reason: "is_taya", label: "Taya" };
  }
  if (isLiveMode(session) && authUser && participant.userId === authUser.id) {
    return { canRemove: false, reason: "is_host", label: "Host" };
  }
  const hasClaims = Array.isArray(session.items) && session.items.some(
    (it) => Array.isArray(it.claims) && it.claims.some(
      (c) => c.participantId === participant.id && (Number(c.slots) || 0) > 0
    )
  );
  if (hasClaims) {
    return { canRemove: false, reason: "has_claims", label: "Has claims" };
  }
  const activePays = Array.isArray(session.payments)
    ? session.payments.filter(
        (pay) => pay.fromParticipantId === participant.id && (pay.status === "pending" || pay.status === "verified")
      )
    : [];
  if (activePays.length > 0) {
    const hasVerified = activePays.some((pay) => pay.status === "verified");
    return { canRemove: false, reason: "has_payments", label: hasVerified ? "Paid" : "Pending" };
  }
  const otherPayers = (session.participants || []).filter((p) => !p.isLibre && p.id !== participant.id).length;
  if (!participant.isLibre && otherPayers < 1) {
    return { canRemove: false, reason: "min_one_payer", label: "Sole payer" };
  }
  return { canRemove: true, reason: null, label: "" };
}

function isActualTaya(session = state) {
  if (!isLiveMode(session)) {
    return Boolean(session.tayaId && session.activeViewerId === session.tayaId);
  }
  return Boolean(
    (session.tayaId && session.myParticipantId && session.tayaId === session.myParticipantId) ||
    (authUser && session.tayaUid && session.tayaUid === authUser.id)
  );
}

function isViewerTaya(session = state) {
  if (!isLiveMode(session)) {
    return Boolean(session.tayaId && session.activeViewerId === session.tayaId);
  }
  return Boolean(
    isActualTaya(session) ||
    (isLiveHost(session) && (!session.tayaUid || hostEmergencyEditMode))
  );
}

function isLiveWriteBlocked(session = state) {
  return Boolean(isLiveMode(session) && liveConnectionStatus !== "connected");
}

function isClaimsLockedForViewer() {
  return Boolean(isLiveMode() && state.claimsLocked && !isViewerTaya());
}

function detectInAppWebView() {
  try {
    return /(FBAN|FBAV|FB_IAB|Instagram|Viber|Line|BytedanceWebview|Musical_ly|MicroMessenger|Twitter|Discord)/i.test(navigator.userAgent || "");
  } catch {
    return false;
  }
}

function getLiveInviteUrl(rawCode = state.rawRoomCode) {
  try {
    const clean = String(rawCode || "").replace(/^RCV-/i, "").trim().toUpperCase();
    const url = new URL(window.location.href);
    url.hash = "";
    url.search = clean ? `?room=${clean}` : "";
    return url.toString();
  } catch {
    return `?room=${rawCode || ""}`;
  }
}

function scheduleLiveRoomFieldsSync(patch, immediate = false) {
  if (!isLiveMode() || !window.ReceivoCloud) return;
  if (isLiveWriteBlocked()) {
    showToast("Reconnecting\u2026 wait before saving changes.", "warn");
    return;
  }
  const run = async () => {
    try {
      await window.ReceivoCloud.updateRoomFields(state.liveRoomId, patch);
    } catch (err) {
      showToast(formatFriendlyError(err, "Could not sync room update."), "warn");
    }
  };
  if (immediate) {
    if (roomFieldSyncTimer) {
      clearTimeout(roomFieldSyncTimer);
      roomFieldSyncTimer = null;
    }
    return run();
  }
  if (roomFieldSyncTimer) clearTimeout(roomFieldSyncTimer);
  roomFieldSyncTimer = setTimeout(() => {
    roomFieldSyncTimer = null;
    run();
  }, 360);
}

function formatReceiptDate() {
  const now = new Date();
  return now.toLocaleDateString("en-PH", {
    month: "short",
    day: "2-digit",
    year: "numeric"
  }).toUpperCase();
}

function prefersReducedMotion() {
  return window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function getStatusBadgeMeta(status) {
  switch (status) {
    case "host":
      return { label: "Taya", tone: "taya" };
    case "libre":
      return { label: "Libre", tone: "libre" };
    case "overpaid":
      return { label: "Refund Due", tone: "refund" };
    case "settled":
      return { label: "Settled", tone: "libre" };
    case "pending":
      return { label: "Pending", tone: "amber" };
    case "partial":
      return { label: "Partial", tone: "amber" };
    case "muted":
      return { label: "No Share", tone: "neutral" };
    default:
      return { label: "Unpaid", tone: "danger" };
  }
}

function openCopyFallbackDialog(text) {
  const dlg = document.getElementById("copyFallbackDialog");
  const ta = document.getElementById("copyFallbackTextarea");
  if (!dlg || !ta) return false;
  ta.value = text;
  if (!dlg.open && typeof dlg.showModal === "function") {
    dlg.showModal();
  }
  requestAnimationFrame(() => {
    ta.focus();
    ta.select();
  });
  return true;
}

async function copyTextToClipboard(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      return "copied";
    } catch {
      // Fall through to execCommand fallback.
    }
  }

  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "-9999px";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    if (ok) return "copied";
  } catch {
    // Fall through to manual copy dialog.
  }

  return openCopyFallbackDialog(text) ? "fallback" : "failed";
}

// Hardened Canvas QR image compression: strict PNG/JPEG/WebP, <= 3MB, max 400px, JPEG 0.75 (strips EXIF & blocks SVG/polyglots)
function compressQrImageFile(file) {
  return new Promise((resolve, reject) => {
    const mime = file && typeof file.type === "string" ? file.type.toLowerCase() : "";
    if (!file || !ALLOWED_QR_MIME_TYPES.has(mime)) {
      reject(makeFriendlyError("Please select a PNG, JPEG, or WebP image."));
      return;
    }
    if (file.size > MAX_QR_FILE_BYTES) {
      reject(makeFriendlyError("Image is too large (max 3 MB)."));
      return;
    }

    const reader = new FileReader();
    reader.onerror = () => reject(makeFriendlyError("Could not read image file."));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(makeFriendlyError("Invalid or unsupported image."));
      img.onload = () => {
        const maxSide = 400;
        let width = img.naturalWidth || img.width;
        let height = img.naturalHeight || img.height;

        if (width > maxSide || height > maxSide) {
          const scale = maxSide / Math.max(width, height);
          width = Math.max(1, Math.round(width * scale));
          height = Math.max(1, Math.round(height * scale));
        }

        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          reject(makeFriendlyError("Canvas compression unavailable."));
          return;
        }

        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);

        const safeUrl = sanitizeDataImageUrl(canvas.toDataURL("image/jpeg", 0.75));
        if (!safeUrl) {
          reject(makeFriendlyError("Could not sanitize compressed image."));
          return;
        }
        resolve(safeUrl);
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

function getDefaultPayMethodForWallet() {
  const activeWallet = state.tayaWallets.find((w) => w.id === state.selectedWalletId);
  if (!activeWallet) return "GCash";
  const label = activeWallet.label.toLowerCase();
  if (label.includes("gcash")) return "GCash";
  if (label.includes("maya") || label.includes("paymaya")) return "Maya";
  if (label.includes("cash")) return "Cash";
  return "Bank Transfer";
}

function buildNudgeMessage(share) {
  const taya = getParticipant(state.tayaId);
  const wallet = state.tayaWallets.find((w) => w.id === state.selectedWalletId) || state.tayaWallets[0];
  const channelLine = wallet
    ? ` You can send via ${wallet.label} (${wallet.accountDetails}).`
    : taya
      ? ` Please coordinate with ${taya.name} to settle.`
      : "";
  const paidNote = share.verifiedPaid > 0.005
    ? ` (${formatPeso(share.verifiedPaid)} already verified out of ${formatPeso(share.totalOwed)})`
    : "";

  return `Hi ${share.name}! Friendly reminder for ${state.title} (#${state.roomCode}): your remaining share is ${formatPeso(share.remaining)}${paidNote}.${channelLine} Thank you!`;
}

function buildGroupChatSummary(session, calc) {
  const taya = session.participants.find((p) => p.id === session.tayaId);
  const isBillDone = Boolean(calc.settledReady);
  const lines = [];

  lines.push(`RECEIVO · ${session.title} (#${session.roomCode})`);
  if (taya) lines.push(`Taya: ${taya.name}`);
  if (calc.coveredByPromo) {
    lines.push("STATUS: COVERED BY PROMO (₱0.00 due)");
  } else if (calc.hostCovered) {
    lines.push("STATUS: HOST COVERED (100% treated)");
  } else if (calc.needsZeroShareConfirm) {
    lines.push(`STATUS: PENDING CONFIRMATION (${formatZeroSharePrompt(calc.zeroShareMembers)})`);
  } else if (calc.settledReady) {
    lines.push("STATUS: ALL SETTLED");
  } else {
    lines.push(`STATUS: PENDING COLLECTION (${formatPeso(calc.tayaLeftToCollect)} left)`);
  }
  lines.push("--------------------------------");

  session.items.forEach((item) => {
    const modeTag = item.splitMode === "shared" ? "Shared" : `${item.qty}x`;
    lines.push(`- ${item.name} (${modeTag}): ${formatPeso(item.price)}`);
  });

  lines.push("--------------------------------");
  lines.push(`Subtotal: ${formatPeso(calc.totals.billSubtotal)}`);
  if (calc.totals.taxPercent > 0) {
    lines.push(`VAT (${formatNumberInput(calc.totals.taxPercent)}%): +${formatPeso(calc.totals.totalTax)}`);
  }
  if (calc.totals.serviceChargePercent > 0) {
    lines.push(`Service (${formatNumberInput(calc.totals.serviceChargePercent)}%): +${formatPeso(calc.totals.totalService)}`);
  }
  if (calc.totals.flatFee > 0) {
    lines.push(`Flat Fee (equal split): +${formatPeso(calc.totals.flatFee)}`);
  }
  if (calc.totals.discountAmount > 0) {
    lines.push(`Promo: -${formatPeso(calc.totals.discountAmount)}`);
  }
  lines.push(`GRAND TOTAL: ${formatPeso(calc.totals.grandTotal)}`);
  if (calc.roundingSurplus >= 0.01) {
    lines.push(`Rounding surplus (centavo-up): +${formatPeso(calc.roundingSurplus)} (Shares total: ${formatPeso(calc.squadSharesTotal)})`);
  }
  lines.push("");
  lines.push("SQUAD SHARES:");

  calc.shares.forEach((s) => {
    const statusLabel = getStatusBadgeMeta(s.status).label.toUpperCase();
    if (s.isTaya) {
      lines.push(`- ${s.name}: ${formatPeso(s.totalOwed)} [TAYA]`);
    } else if (s.isLibre) {
      lines.push(`- ${s.name}: ${formatPeso(0)} [LIBRE · treated ${formatPeso(s.rawOwed)}]`);
    } else if (s.overpaid >= 0.01) {
      lines.push(`- ${s.name}: ${formatPeso(s.totalOwed)} (Paid ${formatPeso(s.verifiedPaid)} · Refund ${formatPeso(s.overpaid)}) [${statusLabel}]`);
    } else if (s.remaining > 0.005) {
      lines.push(`- ${s.name}: ${formatPeso(s.totalOwed)} (Bal ${formatPeso(s.remaining)}) [${statusLabel}]`);
    } else {
      lines.push(`- ${s.name}: ${formatPeso(s.totalOwed)} [${statusLabel}]`);
    }
  });

  if (!isBillDone && calc.totalUnclaimedSlots > 0) {
    lines.push("");
    lines.push("UNCLAIMED ITEMS:");
    session.items.forEach((item) => {
      const info = calc.itemBreakdown.get(item.id);
      if (!info || info.isFull) return;
      if (item.splitMode === "shared") {
        lines.push(`- ${item.name} (Shared · nobody joined yet)`);
      } else {
        lines.push(`- ${item.name} (${info.remainingSlots} slot${info.remainingSlots === 1 ? "" : "s"} unclaimed)`);
      }
    });
  }

  if (session.tayaWallets.length > 0) {
    lines.push("");
    lines.push("PAYMENT CHANNELS:");
    session.tayaWallets.forEach((w) => {
      const fee = w.feeTag ? ` [${w.feeTag}]` : "";
      lines.push(`- ${w.label}${fee}: ${w.accountDetails}`);
    });
  }

  return lines.join("\n");
}

/* --------------------------------------------------------------------------
   4. Stage 1 Actions: Lobby Roster & Libre Mode
   -------------------------------------------------------------------------- */

function handleAddMember(rawName) {
  const trimmed = String(rawName || "").trim();

  if (!trimmed) {
    memberDraft = rawName || "";
    memberFormError = "Enter a friend's name first.";
    render({ focusId: "memberNameInput" });
    return;
  }

  const duplicate = state.participants.some(
    (p) => p.name.toLowerCase() === trimmed.toLowerCase()
  );
  if (duplicate) {
    memberDraft = rawName;
    memberFormError = `"${trimmed}" is already in the squad.`;
    render({ focusId: "memberNameInput", selectAll: true });
    return;
  }

  if (isLiveMode()) {
    if (isLiveWriteBlocked()) {
      showToast("Reconnecting\u2026 please wait.", "warn");
      return;
    }
    if (!isLiveHost()) {
      showToast("Only the Host can add members in Live mode.", "warn");
      return;
    }
    memberDraft = "";
    memberFormError = "";
    runLockedAction("add-member", () =>
      window.ReceivoCloud.hostAddParticipant(state.liveRoomId, trimmed)
        .then((res) => {
          if (res && res.ok === false) {
            const msgMap = {
              forbidden: "Only the Host can add members.",
              duplicate_name: `"${trimmed}" is already in the squad.`,
              room_full: "This live room has reached the 40-member limit.",
              invalid_name: "Enter a valid name (1–28 characters)."
            };
            showToast(msgMap[res.reason] || "Could not add member.", "warn");
            return;
          }
          showToast(`${trimmed} added to the live lobby.`);
          return refreshLiveRoomSilently();
        })
        .catch((err) => {
          showToast(formatFriendlyError(err, "Could not add member."), "warn");
        })
    );
    return;
  }

  state.participants.push({
    id: makeId("p"),
    name: trimmed,
    isLibre: false
  });
  memberDraft = "";
  memberFormError = "";

  showToast(`${trimmed} joined the lobby.`);
  render({ focusId: "memberNameInput" });
}

function handleToggleLibre(participantId) {
  const target = getParticipant(participantId);
  if (!target) return;

  if (isLiveMode()) {
    if (isLiveWriteBlocked()) {
      showToast("Reconnecting\u2026 please wait.", "warn");
      return;
    }
    if (!isViewerTaya() && !isLiveHost()) {
      showToast("Only Host or Taya can toggle Libre.", "warn");
      return;
    }
  }

  if (target.isLibre) {
    if (isLiveMode()) {
      runLockedAction(`libre-${target.id}`, () =>
        window.ReceivoCloud.toggleParticipantLibre(state.liveRoomId, target.id, false, false)
          .then((res) => {
            if (!res || !res.ok) {
              showToast("Could not update Libre.", "warn");
              return;
            }
            showToast(`${target.name} is back in the paying squad.`);
            return refreshLiveRoomSilently();
          })
          .catch((err) => showToast(formatFriendlyError(err, "Could not update Libre."), "warn"))
      );
      return;
    }
    target.isLibre = false;
    showToast(`${target.name} is back in the paying squad.`);
    render();
    return;
  }

  const payers = getPayingMembers();
  if (payers.length <= 1) {
    showToast("At least 1 paying member is required.", "warn");
    return;
  }

  const nextPayingCount = payers.length - 1;
  const isLibreAll = state.participants.length >= 3 && nextPayingCount === 1;
  const isCurrentTaya = target.id === state.tayaId;
  const hasPayments = state.payments.some((p) => p.status === "pending" || p.status === "verified");
  const soleRemainingPayer = payers.find((p) => p.id !== target.id);

  const applyLibre = () => {
    if (isLiveMode()) {
      runLockedAction(`libre-${target.id}`, async () => {
        try {
          const res = await window.ReceivoCloud.toggleParticipantLibre(
            state.liveRoomId,
            target.id,
            true,
            Boolean(isCurrentTaya && hasPayments)
          );
          if (!res || !res.ok) {
            const msg = res && res.reason === "min_one_payer"
              ? "At least 1 paying member is required."
              : res && res.reason === "payments_exist"
                ? "Active payments exist. Tap again to clear payments and mark Libre."
                : "Could not update Libre.";
            showToast(msg, "warn");
            return;
          }
          showToast(
            isLibreAll && soleRemainingPayer
              ? `${target.name} is Libre — ${soleRemainingPayer.name} covers everyone.`
              : `${target.name} marked as Birthday / Libre.`
          );
          await refreshLiveRoomSilently();
        } catch (err) {
          showToast(formatFriendlyError(err, "Could not update Libre."), "warn");
        }
      });
      return;
    }

    target.isLibre = true;
    if (isCurrentTaya) {
      state.tayaId = null;
      if (hasPayments) state.payments = [];
    }
    showToast(
      isLibreAll && soleRemainingPayer
        ? `${target.name} is Libre — ${soleRemainingPayer.name} covers everyone.`
        : `${target.name} marked as Birthday / Libre.`
    );
    render();
  };

  if (isCurrentTaya || isLibreAll) {
    let warning = "";
    if (isCurrentTaya && isLibreAll && soleRemainingPayer) {
      warning = `${target.name} is Taya and ${soleRemainingPayer.name} will cover everyone.${hasPayments ? " Existing payments will clear." : ""} Tap again to confirm.`;
    } else if (isCurrentTaya) {
      warning = `${target.name} is currently Taya. Marking Libre clears Taya${hasPayments ? " and existing payments" : ""}. Tap again to confirm.`;
    } else if (soleRemainingPayer) {
      warning = `${soleRemainingPayer.name} will be the only payer (Libre All). Tap again to confirm.`;
    }
    confirmTap(`libre-${target.id}`, warning, applyLibre);
    return;
  }

  applyLibre();
}

function handleRemoveParticipant(participantId) {
  const target = getParticipant(participantId);
  if (!target) return;

  if (isLiveMode()) {
    if (isLiveWriteBlocked()) {
      showToast("Reconnecting\u2026 please wait.", "warn");
      return;
    }
    if (!isLiveHost()) {
      showToast("Only the Host can remove members in Live mode.", "warn");
      return;
    }
    if (authUser && target.userId === authUser.id) {
      showToast("Host cannot remove their own seat.", "warn");
      return;
    }
  }

  const wasTayaTarget = target.id === state.tayaId;
  const hasActivePayments = state.payments.some((p) => p.status === "pending" || p.status === "verified");
  confirmTap(
    `remove-${target.id}`,
    `Remove ${target.name}? Their claims${wasTayaTarget && hasActivePayments ? " and all room payments" : " and payments"} will be cleared. Tap again to confirm.`,
    () => {
      if (isLiveMode()) {
        runLockedAction(`remove-participant-${target.id}`, () =>
          window.ReceivoCloud.hostRemoveParticipant(
            state.liveRoomId,
            target.id,
            Boolean(wasTayaTarget && hasActivePayments)
          )
            .then((res) => {
              if (!res || !res.ok) {
                const msg = res && res.reason === "cannot_remove_host_seat"
                  ? "Host cannot remove their own seat."
                  : res && res.reason === "min_one_payer"
                    ? "At least 1 paying member is required."
                    : res && res.reason === "payments_exist"
                      ? "Active payments exist — confirm again to clear payments."
                      : "Could not remove member.";
                showToast(msg, "warn");
                return;
              }
              showToast(`${target.name} removed from the live room.`);
              return refreshLiveRoomSilently();
            })
            .catch((err) => showToast(formatFriendlyError(err, "Could not remove member."), "warn"))
        );
        return;
      }
      const wasTaya = target.id === state.tayaId;
      state.participants = state.participants.filter((p) => p.id !== target.id);
      state.items.forEach((item) => {
        if (Array.isArray(item.claims)) {
          item.claims = item.claims.filter((c) => c.participantId !== target.id);
        }
      });
      state.payments = wasTaya
        ? []
        : state.payments.filter((pay) => pay.fromParticipantId !== target.id);

      if (wasTaya) state.tayaId = null;

      showToast(`${target.name} removed from the squad.`);
      render();
    }
  );
}

/* --------------------------------------------------------------------------
   5. Stage 2 Actions: Payment-Safe Taya Roulette
   -------------------------------------------------------------------------- */

function cancelRouletteSpin(options = {}) {
  if (spinTimer) {
    clearTimeout(spinTimer);
    spinTimer = null;
  }
  if (spinReconcileTimer) {
    clearTimeout(spinReconcileTimer);
    spinReconcileTimer = null;
  }
  isSpinning = false;
  isBroadcastSpin = false;
  if (options.discardPendingDb) {
    spinPendingFreshState = null;
  } else if (options.discardPendingDb !== false && spinPendingFreshState) {
    const hadPendingRoomId = spinPendingFreshState.roomId;
    spinPendingFreshState = null;
    if (isLiveMode() && state.liveRoomId === hadPendingRoomId) {
      setTimeout(() => {
        if (isLiveMode() && state.liveRoomId === hadPendingRoomId && !isSpinning) {
          refreshLiveRoomSilently();
        }
      }, 0);
    }
  }
}

function crownTaya(participantId, silent = false, clearPayments = false) {
  const winner = getParticipant(participantId);
  if (!winner || winner.isLibre) return;

  tayaRerollUnlocked = false;

  if (isLiveMode()) {
    if (!isLiveHost()) {
      showToast("Only the Host can pick Taya in Live mode.", "warn");
      return;
    }
    if (isLiveWriteBlocked()) {
      showToast("Reconnecting\u2026 please wait.", "warn");
      return;
    }
    runLockedAction("crown-taya", () =>
      SessionStore.adapters.cloud
        .reassignTaya(state.liveRoomId, winner.id, clearPayments)
        .then((res) => {
          if (!res || !res.ok) {
            const msg = res && res.reason === "payments_exist"
              ? "Active payments exist. Clear payments to switch to a different Taya."
              : res && res.reason === "libre_cannot_be_taya"
                ? "A Libre member cannot be assigned as Taya."
                : "Could not assign Taya in live room.";
            showToast(msg, "warn");
            render();
            return;
          }
          if (!silent) {
            SoundFX.playWinChime();
            showToast(`${winner.name} is now Taya!`);
          }
          return refreshLiveRoomSilently(true);
        })
        .catch((err) => {
          showToast(formatFriendlyError(err, "Could not assign Taya."), "warn");
          render();
        })
    );
    return;
  }

  state.tayaId = winner.id;
  state.activeViewerId = winner.id;
  if (!silent) {
    SoundFX.playWinChime();
    showToast(`${winner.name} is Taya! Viewing as ${winner.name}.`);
  }
  render({ popStamp: true });
}

function updateDrumVisual(candidate, caption, isCrowned = false) {
  const windowEl = document.getElementById("drumWindow");
  const candidateEl = document.getElementById("drumCandidate");
  let avatarEl = document.getElementById("drumAvatar");
  const nameEl = document.getElementById("drumName");
  const captionEl = document.getElementById("drumCaption");
  const dockStatusEl = document.getElementById("dockStatus");

  if (!windowEl || !candidateEl || !nameEl || !captionEl) return;

  if (!avatarEl && typeof document.createElement === "function" && typeof candidateEl.insertBefore === "function") {
    avatarEl = document.createElement("span");
    avatarEl.className = "avatar-chip";
    avatarEl.id = "drumAvatar";
    avatarEl.setAttribute("aria-hidden", "true");
    candidateEl.insertBefore(avatarEl, nameEl);
  }

  windowEl.classList.toggle("is-crowned", isCrowned);
  if (avatarEl) {
    avatarEl.textContent = getInitials(candidate.name);
    avatarEl.dataset.variant = isCrowned ? "taya" : "default";
  }
  nameEl.textContent = candidate.name;
  captionEl.textContent = caption;

  candidateEl.classList.remove("is-ticking");
  void candidateEl.offsetWidth;
  candidateEl.classList.add("is-ticking");

  if (dockStatusEl) {
    dockStatusEl.textContent = isCrowned ? `${candidate.name} is Taya` : `Spinning... ${candidate.name}`;
  }
}

function computeRouletteSpinPlan(payers, winnerId, startIdx = 0) {
  if (!Array.isArray(payers) || payers.length < 2) return null;
  const winnerIndex = payers.findIndex((p) => p && p.id === winnerId);
  if (winnerIndex === -1) return null;
  const safeStart = Number.isInteger(startIdx) && startIdx >= 0 && startIdx < payers.length ? startIdx : 0;
  const fullLoops = payers.length <= 3 ? 5 : 4;
  const offsetToWinner = (winnerIndex - safeStart + payers.length) % payers.length;
  const totalSteps = fullLoops * payers.length + (offsetToWinner === 0 ? payers.length : offsetToWinner);
  let estimatedDurationMs = 0;
  for (let s = 1; s < totalSteps; s += 1) {
    estimatedDurationMs += Math.round(48 + Math.pow(s / totalSteps, 2.75) * 310);
  }
  return { winnerIndex, winner: payers[winnerIndex], startIdx: safeStart, totalSteps, estimatedDurationMs };
}

function resolveBroadcastRouletteSpin(payload, session = state) {
  if (!session || !isLiveMode(session) || pendingJoinLookup) return null;
  if (isLiveHost(session)) return null;
  if (session.currentStep !== "roulette") return null;
  if (!payload || typeof payload !== "object") return null;

  const winnerId = typeof payload.winnerId === "string" ? payload.winnerId.trim() : "";
  if (!winnerId || !Array.isArray(payload.payerIds) || payload.payerIds.length < 2) return null;

  const participants = Array.isArray(session.participants) ? session.participants : [];
  const byId = new Map(participants.map((p) => [p.id, p]));
  const seen = new Set();
  const orderedPayers = [];
  for (const rawId of payload.payerIds) {
    if (typeof rawId !== "string" || !rawId || seen.has(rawId)) return null;
    const member = byId.get(rawId);
    if (!member || member.isLibre) return null;
    seen.add(rawId);
    orderedPayers.push(member);
  }

  const winner = byId.get(winnerId);
  if (!winner || winner.isLibre || !seen.has(winnerId)) return null;

  const fallbackStart = Math.max(0, orderedPayers.findIndex((p) => p.id === session.tayaId));
  const requestedStart = Number.isInteger(payload.startIndex) && payload.startIndex >= 0 && payload.startIndex < orderedPayers.length
    ? payload.startIndex
    : fallbackStart;

  const plan = computeRouletteSpinPlan(orderedPayers, winnerId, requestedStart);
  if (!plan) return null;
  return { orderedPayers, plan };
}

function scheduleSpinReconcile(delayMs = SPIN_RECONCILE_DELAY_MS) {
  if (spinReconcileTimer) {
    clearTimeout(spinReconcileTimer);
    spinReconcileTimer = null;
  }
  const roomIdAtStart = state.liveRoomId;
  spinReconcileTimer = setTimeout(() => {
    spinReconcileTimer = null;
    if (isLiveMode() && state.liveRoomId === roomIdAtStart && !isSpinning) {
      refreshLiveRoomSilently(true);
    }
  }, delayMs);
}

function applyDeferredSpinDbUpdate() {
  const pending = spinPendingFreshState;
  spinPendingFreshState = null;
  if (!pending || !isLiveMode() || state.liveRoomId !== pending.roomId) return false;

  const prevLocal = state.currentStep;
  const prevRoom = lastSyncedRoomStep || state.roomStep || prevLocal;
  const nav = resolveLiveRoomStepTransition({
    previousLocalStep: prevLocal,
    previousRoomStep: prevRoom,
    freshSession: pending.fresh,
    rawRoomStep: pending.fresh.roomStep || pending.fresh.currentStep
  });
  lastSyncedRoomStep = nav.effectiveRoomStep;
  pending.fresh.roomStep = nav.effectiveRoomStep;
  pending.fresh.currentStep = nav.nextLocalStep;
  state = normalize(pending.fresh);
  if (state.tayaId && state.currentStep === "roulette") {
    SoundFX.playWinChime();
  }
  render({ popStamp: true, ...(pending.renderOpts || {}) });
  const invDlg = typeof document !== "undefined" ? document.getElementById("inviteDialog") : null;
  if (invDlg && invDlg.open) renderInviteDialogBody();
  const sqDlg = typeof document !== "undefined" ? document.getElementById("squadDialog") : null;
  if (sqDlg && sqDlg.open && !renamingParticipantId) renderSquadDialogBody();
  return true;
}

function handleIncomingRouletteSpinBroadcast(payload) {
  const resolved = resolveBroadcastRouletteSpin(payload, state);
  if (!resolved) return false;

  const { orderedPayers, plan } = resolved;
  const preSpinTayaId = state.tayaId;

  if (prefersReducedMotion()) {
    cancelRouletteSpin({ discardPendingDb: false });
    const applied = applyDeferredSpinDbUpdate();
    if (!applied) {
      updateDrumVisual(plan.winner, "CROWNED TAYA", true);
      scheduleSpinReconcile(plan.estimatedDurationMs + SPIN_RECONCILE_DELAY_MS);
    } else if (state.tayaId === preSpinTayaId && state.tayaId !== plan.winner.id) {
      scheduleSpinReconcile(plan.estimatedDurationMs + SPIN_RECONCILE_DELAY_MS);
    }
    return true;
  }

  cancelRouletteSpin({ discardPendingDb: true });
  isSpinning = true;
  isBroadcastSpin = true;
  renderDock();

  let step = 0;

  const tick = () => {
    if (!isSpinning || !isBroadcastSpin || state.currentStep !== "roulette") {
      cancelRouletteSpin();
      return;
    }

    step += 1;
    const currentIdx = (plan.startIdx + step) % orderedPayers.length;
    const candidate = orderedPayers[currentIdx];
    const progress = step / plan.totalSteps;
    const isFinal = step >= plan.totalSteps;

    updateDrumVisual(candidate, isFinal ? "CROWNED TAYA" : "ROLLING...", isFinal);
    if (!isFinal) {
      SoundFX.playRouletteTick(progress);
    }

    if (isFinal) {
      isSpinning = false;
      isBroadcastSpin = false;
      spinTimer = null;
      const applied = applyDeferredSpinDbUpdate();
      if (!applied) {
        renderDock();
        scheduleSpinReconcile(SPIN_RECONCILE_DELAY_MS);
      } else if (state.tayaId === preSpinTayaId && state.tayaId !== plan.winner.id) {
        scheduleSpinReconcile(SPIN_RECONCILE_DELAY_MS);
      }
      return;
    }

    const delayMs = Math.round(48 + Math.pow(progress, 2.75) * 310);
    spinTimer = setTimeout(tick, delayMs);
  };

  tick();
  return true;
}

function runRouletteSpin(clearPayments = false) {
  const payers = getPayingMembers();
  if (payers.length === 0) return;

  if (payers.length === 1) {
    crownTaya(payers[0].id, false, clearPayments);
    return;
  }

  cancelRouletteSpin({ discardPendingDb: true });

  const winnerIndex = Math.floor(Math.random() * payers.length);
  const winner = payers[winnerIndex];
  const startIdx = Math.max(0, payers.findIndex((p) => p.id === state.tayaId));
  const plan = computeRouletteSpinPlan(payers, winner.id, startIdx);
  if (!plan) return;

  if (isLiveMode() && isLiveHost() && !isLiveWriteBlocked()) {
    Promise.resolve(
      SessionStore.adapters.cloud.broadcastRouletteSpin(state.liveRoomId, {
        winnerId: winner.id,
        payerIds: payers.map((p) => p.id),
        startIndex: plan.startIdx
      })
    ).catch(() => {});
  }

  if (prefersReducedMotion()) {
    crownTaya(winner.id, false, clearPayments);
    return;
  }

  isSpinning = true;
  isBroadcastSpin = false;
  renderDock();

  const spinBtn = document.getElementById("spinDrumBtn");
  if (spinBtn) {
    spinBtn.disabled = true;
    spinBtn.textContent = "Spinning...";
  }
  document.querySelectorAll(".pick-btn").forEach((btn) => {
    btn.disabled = true;
  });

  let step = 0;

  const tick = () => {
    if (!isSpinning || state.currentStep !== "roulette") {
      cancelRouletteSpin();
      return;
    }

    step += 1;
    const currentIdx = (plan.startIdx + step) % payers.length;
    const candidate = payers[currentIdx];
    const progress = step / plan.totalSteps;
    const isFinal = step >= plan.totalSteps;

    updateDrumVisual(candidate, isFinal ? "CROWNED TAYA" : "ROLLING...", isFinal);
    if (!isFinal) {
      SoundFX.playRouletteTick(progress);
    }

    if (isFinal) {
      isSpinning = false;
      isBroadcastSpin = false;
      spinTimer = null;
      spinPendingFreshState = null;
      crownTaya(winner.id, false, clearPayments);
      return;
    }

    const delayMs = Math.round(48 + Math.pow(progress, 2.75) * 310);
    spinTimer = setTimeout(tick, delayMs);
  };

  tick();
}

function hasActivePayments(session = state) {
  return Boolean(
    session &&
    Array.isArray(session.payments) &&
    session.payments.some((p) => p.status === "pending" || p.status === "verified")
  );
}

function isTayaPickerLocked(session = state) {
  if (!session || !session.tayaId) return false;
  const hasClaims = Array.isArray(session.items) && session.items.some(
    (it) => Array.isArray(it.claims) && it.claims.some((c) => (Number(c.slots) || 0) > 0)
  );
  return hasClaims || hasActivePayments(session);
}

function isTayaRerollBlocked(session = state) {
  return isTayaPickerLocked(session) && !tayaRerollUnlocked && !hostEmergencyEditMode;
}

function requestRouletteSpin() {
  if (isSpinning) return;
  if (!canManageRoulette(state)) {
    showToast("Only the Host can spin Roulette in Live mode.", "warn");
    return;
  }
  if (isLiveWriteBlocked()) {
    showToast("Reconnecting\u2026 please wait.", "warn");
    return;
  }
  if (isSessionSettled(state)) {
    showToast("Bill is settled — Taya is finalized.", "warn");
    return;
  }
  if (isTayaRerollBlocked(state)) {
    showToast("Taya is locked while settling — tap Unlock Reroll first.", "warn");
    return;
  }
  const payers = getPayingMembers();
  if (payers.length < 2) {
    if (payers.length === 1) crownTaya(payers[0].id);
    return;
  }

  if (hasActivePayments(state)) {
    confirmTap(
      "switch-taya-spin",
      "Changing Taya will clear existing payments. Tap again to spin.",
      () => {
        if (!isLiveMode()) state.payments = [];
        runRouletteSpin(true);
      }
    );
    return;
  }

  runRouletteSpin(false);
}

function requestDirectPickTaya(participantId) {
  if (isSpinning) return;
  if (!canManageRoulette(state)) {
    showToast("Only the Host can pick Taya in Live mode.", "warn");
    return;
  }
  if (isLiveWriteBlocked()) {
    showToast("Reconnecting\u2026 please wait.", "warn");
    return;
  }
  if (isSessionSettled(state)) {
    showToast("Bill is settled — Taya is finalized.", "warn");
    return;
  }
  if (isTayaRerollBlocked(state)) {
    showToast("Taya is locked while settling — tap Unlock Reroll first.", "warn");
    return;
  }
  const target = getParticipant(participantId);
  if (!target || target.isLibre) return;

  if (target.id === state.tayaId) {
    showToast(`${target.name} is already the Taya.`);
    return;
  }

  if (hasActivePayments(state)) {
    confirmTap(
      `switch-taya-${target.id}`,
      "Changing Taya will clear existing payments. Tap again.",
      () => {
        if (!isLiveMode()) state.payments = [];
        crownTaya(target.id, false, true);
      }
    );
    return;
  }

  crownTaya(target.id, false, false);
}

/* --------------------------------------------------------------------------
   6. Stage 3 Actions: Taya Item Entry, In-Place Edit & Clamped Charges
   -------------------------------------------------------------------------- */

function clearItemEditing(keepMode = false) {
  const mode = keepMode ? itemDraft.splitMode : "qty";
  editingItemId = null;
  itemDraft = createBlankItemDraft(mode);
  itemFormError = "";
  qtyValidationNote = "";
}

function handleStartEditItem(itemId) {
  if (!isViewerTaya()) return;
  const item = state.items.find((it) => it.id === itemId);
  if (!item) return;

  editingItemId = item.id;
  itemDraft = {
    name: item.name,
    qty: String(item.qty),
    price: String(item.price),
    splitMode: item.splitMode
  };
  itemFormError = "";
  qtyValidationNote = "";

  render({ focusId: "itemNameInput", selectAll: true });

  const formCard = document.getElementById("itemForm");
  if (formCard) {
    formCard.scrollIntoView({
      behavior: prefersReducedMotion() ? "auto" : "smooth",
      block: "nearest"
    });
  }
}

function handleCancelEditItem() {
  clearItemEditing(false);
  render({ focusId: "itemNameInput" });
}

function handleSaveItem() {
  if (!isViewerTaya()) return;

  const trimmedName = String(itemDraft.name || "").trim();
  const mode = itemDraft.splitMode === "shared" ? "shared" : "qty";
  const rawQtyStr = String(itemDraft.qty ?? "").trim();
  const rawQtyNum = Number(rawQtyStr);
  const parsedQty = mode === "shared" ? 1 : Math.floor(rawQtyNum);
  const parsedPrice = Number(itemDraft.price);

  if (!trimmedName) {
    itemFormError = "Enter an item or platter name.";
    render({ focusId: "itemNameInput" });
    return;
  }

  if (mode === "qty" && rawQtyStr !== "" && Number.isFinite(rawQtyNum) && rawQtyNum >= 1 && (/\./.test(rawQtyStr) || !Number.isInteger(rawQtyNum))) {
    itemDraft.qty = String(Math.min(MAX_ITEM_QTY, Math.max(1, Math.floor(rawQtyNum))));
    qtyValidationNote = "Whole numbers only \u2014 use Shared Platter for split dishes.";
    render({ focusId: "itemQtyInput", selectAll: true });
    return;
  }

  if (mode === "qty" && (!Number.isFinite(parsedQty) || parsedQty < 1)) {
    itemDraft.qty = "1";
    qtyValidationNote = "Quantity must be at least 1.";
    render({ focusId: "itemQtyInput", selectAll: true });
    return;
  }

  if (mode === "qty" && parsedQty > MAX_ITEM_QTY) {
    itemDraft.qty = String(MAX_ITEM_QTY);
    qtyValidationNote = `Max quantity is ${MAX_ITEM_QTY.toLocaleString("en-PH")}.`;
    render({ focusId: "itemQtyInput", selectAll: true });
    return;
  }

  qtyValidationNote = "";

  if (!Number.isFinite(parsedPrice) || parsedPrice <= 0) {
    itemFormError = "Enter a valid price greater than \u20B10.";
    render({ focusId: "itemPriceInput", selectAll: true });
    return;
  }

  if (parsedPrice > MAX_ITEM_PRICE) {
    itemFormError = `Max item price is ${formatPeso(MAX_ITEM_PRICE)}.`;
    render({ focusId: "itemPriceInput", selectAll: true });
    return;
  }

  const roundedPrice = Number(parsedPrice.toFixed(2));

  if (isLiveMode()) {
    if (isLiveWriteBlocked()) {
      showToast("Reconnecting\u2026 please wait.", "warn");
      return;
    }
    const existing = editingItemId ? state.items.find((it) => it.id === editingItemId) : null;
    let shouldClearClaims = false;
    let notice = existing ? `"${trimmedName}" updated.` : `Added "${trimmedName}" to the live receipt.`;

    if (existing) {
      const modeChanged = existing.splitMode !== mode;
      const totalClaimedSlots = (existing.claims || []).reduce((sum, c) => sum + (Number(c.slots) || 0), 0);
      const qtyDroppedBelowClaimed = mode === "qty" && parsedQty < totalClaimedSlots;
      const hadClaims = (existing.claims || []).length > 0;
      if (hadClaims && (modeChanged || qtyDroppedBelowClaimed)) {
        shouldClearClaims = true;
        notice = modeChanged
          ? `"${trimmedName}" updated — claims reset due to split mode change.`
          : `"${trimmedName}" updated — claims reset because qty dropped below claimed slots.`;
      }
    }

    const payload = {
      id: existing ? existing.id : null,
      name: trimmedName,
      qty: parsedQty,
      price: roundedPrice,
      splitMode: mode
    };
    clearItemEditing(true);
    runLockedAction("save-item", () =>
      window.ReceivoCloud.upsertItem(state.liveRoomId, payload, shouldClearClaims)
        .then(() => {
          showToast(notice);
          return refreshLiveRoomSilently(false, { focusId: "itemNameInput" });
        })
        .catch((err) => showToast(formatFriendlyError(err, "Could not save item."), "warn"))
    );
    return;
  }

  if (editingItemId) {
    const existing = state.items.find((it) => it.id === editingItemId);
    if (existing) {
      const modeChanged = existing.splitMode !== mode;
      const totalClaimedSlots = (existing.claims || []).reduce(
        (sum, c) => sum + (Number(c.slots) || 0),
        0
      );
      const qtyDroppedBelowClaimed = mode === "qty" && parsedQty < totalClaimedSlots;
      const hadClaims = (existing.claims || []).length > 0;

      existing.name = trimmedName;
      existing.splitMode = mode;
      existing.qty = parsedQty;
      existing.price = roundedPrice;

      let notice = `"${trimmedName}" updated.`;
      if (hadClaims && (modeChanged || qtyDroppedBelowClaimed)) {
        existing.claims = [];
        notice = modeChanged
          ? `"${trimmedName}" updated — claims reset due to split mode change.`
          : `"${trimmedName}" updated — claims reset because qty dropped below claimed slots.`;
      }

      clearItemEditing(true);
      showToast(notice);
      render({ focusId: "itemNameInput" });
      return;
    }
  }

  state.items.push({
    id: makeId("i"),
    name: trimmedName,
    qty: parsedQty,
    price: roundedPrice,
    splitMode: mode,
    claims: []
  });

  clearItemEditing(true);
  showToast(`Added "${trimmedName}" to the receipt.`);
  render({ focusId: "itemNameInput" });
}

function handleDeleteItem(itemId) {
  if (!isViewerTaya()) return;
  const target = state.items.find((it) => it.id === itemId);
  if (!target) return;

  const hasActivePayments = state.payments.some((p) => p.status === "pending" || p.status === "verified");
  const isLastItem = state.items.length === 1;
  const delMsg = `Delete "${target.name}"?${isLastItem ? " This is the last item on the receipt." : ""}${hasActivePayments ? " Existing payments will remain and may become overpaid." : " Any claims on it will be cleared."} Tap again to confirm.`;
  confirmTap(
    `delete-item-${target.id}`,
    delMsg,
    () => {
      if (isLiveMode()) {
        if (isLiveWriteBlocked()) {
          showToast("Reconnecting\u2026 please wait.", "warn");
          return;
        }
        runLockedAction(`delete-item-${target.id}`, () =>
          window.ReceivoCloud.deleteItem(target.id)
            .then(() => {
              if (editingItemId === target.id) clearItemEditing(false);
              showToast(`Deleted "${target.name}".`);
              return refreshLiveRoomSilently();
            })
            .catch((err) => showToast(formatFriendlyError(err, "Could not delete item."), "warn"))
        );
        return;
      }
      state.items = state.items.filter((it) => it.id !== target.id);
      if (editingItemId === target.id) {
        clearItemEditing(false);
      }
      showToast(`Deleted "${target.name}".`);
      render();
    }
  );
}

function handleSwitchDiscountType(nextType) {
  if (!isViewerTaya()) return;
  if (nextType !== "fixed" && nextType !== "percent") return;
  if (state.discountType === nextType) return;

  state.discountType = nextType;
  discountValidationNote = "";
  if (nextType === "percent") {
    const prev = Math.max(0, Number(state.discountValue) || 0);
    state.discountValue = Math.min(100, prev);
    if (prev > 100) {
      discountValidationNote = "0%\u2013100% max.";
    }
  } else {
    const subtotal = computeBillTotals(state).billSubtotal;
    const prev = Math.max(0, Number(state.discountValue) || 0);
    if (subtotal > 0 && prev > subtotal) {
      state.discountValue = Number(subtotal.toFixed(2));
      discountValidationNote = "Capped at bill subtotal.";
    }
  }
  if (isLiveMode()) {
    scheduleLiveRoomFieldsSync(
      { discount_type: state.discountType, discount_value: state.discountValue },
      true
    );
  }
  render();
}

function handleQuickEqualSplit(rawAmount) {
  if (!isViewerTaya()) return;
  const amount = Number(rawAmount);
  if (!Number.isFinite(amount) || amount <= 0) {
    showToast("Enter a bill total greater than \u20B10.", "warn");
    const inp = document.getElementById("quickEqualInput");
    if (inp) inp.focus();
    return;
  }
  if (amount > MAX_ITEM_PRICE) {
    showToast(`Max bill total is ${formatPeso(MAX_ITEM_PRICE)}.`, "warn");
    const inp = document.getElementById("quickEqualInput");
    if (inp) inp.focus();
    return;
  }

  const paying = getPayingMembers();
  if (paying.length === 0) return;

  const applyEqual = () => {
    if (isLiveMode()) {
      if (isLiveWriteBlocked()) {
        showToast("Reconnecting\u2026 please wait.", "warn");
        return;
      }
      runLockedAction("quick-equal", () =>
        window.ReceivoCloud.replaceItemsWithEqualSplit(state.liveRoomId, amount, paying)
          .then(() => {
            quickEqualDraft = "";
            clearItemEditing(false);
            SoundFX.playWinChime();
            showToast(`Split ${formatPeso(amount)} equally across ${paying.length} paying members!`);
            return refreshLiveRoomSilently();
          })
          .catch((err) => showToast(formatFriendlyError(err, "Could not apply equal split."), "warn"))
      );
      return;
    }
    commitState((draft) => {
      draft.items = [
        {
          id: makeId("i"),
          name: "Group Bill (Equal Split)",
          qty: 1,
          price: Number(amount.toFixed(2)),
          splitMode: "shared",
          claims: paying.map((p) => ({
            participantId: p.id,
            slots: 1,
            claimedByUserId: p.userId || null
          }))
        }
      ];
    });
    quickEqualDraft = "";
    clearItemEditing(false);
    SoundFX.playWinChime();
    showToast(`Split ${formatPeso(amount)} equally across ${paying.length} paying members!`);
  };

  const hasActivePayments = state.payments.some((p) => p.status === "pending" || p.status === "verified");
  if (state.items.length > 0 || hasActivePayments) {
    confirmTap(
      "quick-equal-replace",
      `Replace ${state.items.length} existing item(s) with a single equal split?${hasActivePayments ? " Existing payments will recalculate." : ""} Tap again.`,
      applyEqual
    );
    return;
  }

  applyEqual();
}

function renderTotalsLedgerHtml(totals) {
  const discountLabel = state.discountType === "percent"
    ? `Promo (-${formatNumberInput(state.discountValue)}%)`
    : "Promo discount";

  return `
    <div class="ledger-line">
      <span>Subtotal (${state.items.length} item${state.items.length === 1 ? "" : "s"})</span>
      <span>${formatPeso(totals.billSubtotal)}</span>
    </div>
    ${totals.taxPercent > 0 ? `
      <div class="ledger-line">
        <span>VAT / Tax (${formatNumberInput(totals.taxPercent)}%)</span>
        <span>+${formatPeso(totals.totalTax)}</span>
      </div>
    ` : ""}
    ${totals.serviceChargePercent > 0 ? `
      <div class="ledger-line">
        <span>Service Charge (${formatNumberInput(totals.serviceChargePercent)}%)</span>
        <span>+${formatPeso(totals.totalService)}</span>
      </div>
    ` : ""}
    ${totals.flatFee > 0 ? `
      <div class="ledger-line">
        <span>Flat Fee (equal split)</span>
        <span>+${formatPeso(totals.flatFee)}</span>
      </div>
    ` : ""}
    ${totals.discountAmount > 0 ? `
      <div class="ledger-line is-discount">
        <span>${escapeHtml(discountLabel)}</span>
        <span>-${formatPeso(totals.discountAmount)}</span>
      </div>
    ` : ""}
    <hr class="ledger-divider">
    <div class="ledger-total">
      <span>Grand Total</span>
      <span>${formatPeso(totals.grandTotal)}</span>
    </div>
  `;
}

function updateEncodeTotalsUI() {
  const ledger = document.getElementById("encodeTotalsLedger");
  if (!ledger) return;
  ledger.innerHTML = renderTotalsLedgerHtml(computeBillTotals(state));
}

function updateSlotPriceHintUI() {
  const hint = document.getElementById("itemSlotHint");
  if (!hint) return;
  if (itemDraft.splitMode === "shared") {
    hint.textContent = "Split equally among everyone who joins.";
    return;
  }
  const qty = Math.max(1, Math.floor(Number(itemDraft.qty) || 1));
  const price = Number(itemDraft.price);
  if (Number.isFinite(price) && price > 0) {
    hint.textContent = `${qty} slot${qty === 1 ? "" : "s"} \u00B7 ${formatPeso(roundUpCentavo(price / qty))} / slot`;
  } else {
    hint.textContent = "Total line price for all slots.";
  }
}

/* --------------------------------------------------------------------------
   7. Stage 4A & 4B Actions: Claims, Multi-Wallets, Payments, Nudges & Export
   -------------------------------------------------------------------------- */

function guardLateClaimChange(confirmKey, onProceed) {
  const hasActivePayments = state.payments.some(
    (p) => p.status === "pending" || p.status === "verified"
  );
  if (!hasActivePayments) {
    onProceed();
    return;
  }
  confirmTap(
    confirmKey,
    "Payments are already logged. Changing claims will update balances\u2014tap again.",
    onProceed
  );
}

function handleToggleSingleQtyClaim(itemId, triggerEl = null) {
  const viewerId = state.activeViewerId;
  if (!viewerId) return;
  const item = state.items.find((it) => it.id === itemId);
  if (!item || item.splitMode !== "qty") return;

  if (isLiveMode()) {
    if (isLiveWriteBlocked()) {
      showToast("Reconnecting\u2026 claims paused until online.", "warn");
      return;
    }
    if (isClaimsLockedForViewer()) {
      showToast("Claims are currently locked by Taya.", "warn");
      return;
    }
  }

  const claims = Array.isArray(item.claims) ? item.claims : [];
  const existing = claims.find((c) => c.participantId === viewerId);
  const mySlots = existing ? Number(existing.slots) || 0 : 0;

  if (mySlots <= 0) {
    handleStepQtyClaim(itemId, 1);
    return;
  }

  const unlockKey = `unlock-single-claim-${item.id}`;
  const isArmed = pendingConfirms.has(unlockKey);
  if (!isArmed && triggerEl instanceof HTMLElement) {
    triggerEl.classList.add("is-unlocking");
    const labelSpan = triggerEl.querySelector("[data-claim-label]");
    if (labelSpan) labelSpan.textContent = "Tap to Unclaim";
    setTimeout(() => {
      if (triggerEl.isConnected && !pendingConfirms.has(unlockKey)) {
        triggerEl.classList.remove("is-unlocking");
        if (labelSpan) labelSpan.textContent = "Claimed";
      }
    }, 4100);
  }

  confirmTap(
    unlockKey,
    `Claim locked — tap again to unlock & unclaim "${item.name}".`,
    () => handleStepQtyClaim(itemId, -1)
  );
}

function handleStepQtyClaim(itemId, delta) {
  const viewerId = state.activeViewerId;
  if (!viewerId) return;

  const item = state.items.find((it) => it.id === itemId);
  if (!item || item.splitMode !== "qty") return;

  const claims = Array.isArray(item.claims) ? item.claims : (item.claims = []);
  const totalClaimed = claims.reduce((sum, c) => sum + (Number(c.slots) || 0), 0);
  const existing = claims.find((c) => c.participantId === viewerId);
  const currentSlots = existing ? existing.slots : 0;

  if (isLiveMode()) {
    if (isLiveWriteBlocked()) {
      showToast("Reconnecting\u2026 claims paused until online.", "warn");
      return;
    }
    if (isClaimsLockedForViewer()) {
      showToast("Claims are currently locked by Taya.", "warn");
      return;
    }
  }

  if (delta > 0 && totalClaimed >= item.qty) return;
  if (delta < 0 && currentSlots <= 0) return;

  guardLateClaimChange(`late-claim-qty-${itemId}-${delta > 0 ? "add" : "sub"}`, () => {
    if (isLiveMode()) {
      runLockedAction(`claim-qty-${item.id}`, () =>
        SessionStore.adapters.cloud
          .claimQtySlot(item.id, viewerId, delta)
          .then((res) => {
            if (!res || !res.ok) {
              const msg = res && res.reason === "item_full"
                ? "That dish is already fully claimed!"
                : res && res.reason === "claims_locked"
                  ? "Claims are locked by Taya."
                  : "Could not update claim.";
              showToast(msg, "warn");
            } else {
              SoundFX.playClick();
              payDraftViewerId = null;
            }
            return refreshLiveRoomSilently();
          })
          .catch((err) => showToast(formatFriendlyError(err, "Could not update claim."), "warn"))
      );
      return;
    }

    const freshClaims = Array.isArray(item.claims) ? item.claims : (item.claims = []);
    const freshExisting = freshClaims.find((c) => c.participantId === viewerId);
    const freshTotal = freshClaims.reduce((sum, c) => sum + (Number(c.slots) || 0), 0);

    if (delta > 0) {
      if (freshTotal >= item.qty) return;
      if (freshExisting) {
        freshExisting.slots += 1;
      } else {
        freshClaims.push({ participantId: viewerId, slots: 1 });
      }
    } else if (delta < 0 && freshExisting && freshExisting.slots > 0) {
      if (freshExisting.slots <= 1) {
        item.claims = freshClaims.filter((c) => c.participantId !== viewerId);
      } else {
        freshExisting.slots -= 1;
      }
    }
    SoundFX.playClick();
    payDraftViewerId = null;
    render();
  });
}

function handleToggleSharedClaim(itemId) {
  const viewerId = state.activeViewerId;
  if (!viewerId) return;

  const item = state.items.find((it) => it.id === itemId);
  if (!item || item.splitMode !== "shared") return;

  if (isLiveMode()) {
    if (isLiveWriteBlocked()) {
      showToast("Reconnecting\u2026 claims paused until online.", "warn");
      return;
    }
    if (isClaimsLockedForViewer()) {
      showToast("Claims are currently locked by Taya.", "warn");
      return;
    }
  }

  guardLateClaimChange(`late-claim-shared-${itemId}`, () => {
    const claims = Array.isArray(item.claims) ? item.claims : (item.claims = []);
    const isJoined = claims.some((c) => c.participantId === viewerId);

    if (isLiveMode()) {
      runLockedAction(`claim-shared-${item.id}`, () =>
        SessionStore.adapters.cloud
          .claimQtySlot(item.id, viewerId, isJoined ? -1 : 1)
          .then((res) => {
            if (!res || !res.ok) {
              showToast(res && res.reason === "claims_locked" ? "Claims are locked by Taya." : "Could not update split.", "warn");
            } else {
              SoundFX.playClick();
              payDraftViewerId = null;
            }
            return refreshLiveRoomSilently();
          })
          .catch((err) => showToast(formatFriendlyError(err, "Could not update split."), "warn"))
      );
      return;
    }

    if (isJoined) {
      item.claims = claims.filter((c) => c.participantId !== viewerId);
    } else {
      claims.push({ participantId: viewerId, slots: 1, claimedByUserId: null });
    }
    SoundFX.playClick();
    payDraftViewerId = null;
    render();
  });
}

function handleJoinAllShared(triggerEl = null) {
  const viewerId = state.activeViewerId;
  if (!viewerId) return;
  const sharedItems = state.items.filter((it) => it.splitMode === "shared");
  if (sharedItems.length === 0) return;

  if (isLiveMode()) {
    if (isLiveWriteBlocked()) {
      showToast("Reconnecting\u2026 claims paused until online.", "warn");
      return;
    }
    if (isClaimsLockedForViewer()) {
      showToast("Claims are currently locked by Taya.", "warn");
      return;
    }
  }

  guardLateClaimChange("late-claim-join-all", () => {
    const allAlreadyJoined = sharedItems.every(
      (it) => Array.isArray(it.claims) && it.claims.some((c) => c.participantId === viewerId && c.slots > 0)
    );

    if (isLiveMode()) {
      runLockedAction("join-all-shared", () =>
        window.ReceivoCloud.toggleAllSharedClaims(state.liveRoomId, viewerId, !allAlreadyJoined)
          .then((res) => {
            if (!res || !res.ok) {
              showToast(res && res.reason === "claims_locked" ? "Claims are locked by Taya." : "Could not update shared items.", "warn");
              return;
            }
            payDraftViewerId = null;
            const viewer = getParticipant(viewerId);
            SoundFX.playClick();
            showToast(
              allAlreadyJoined
                ? `${viewer ? viewer.name : "Viewer"} left all shared platters.`
                : `${viewer ? viewer.name : "Viewer"} joined all ${sharedItems.length} shared platters.`
            );
            return refreshLiveRoomSilently();
          })
          .catch((err) => showToast(formatFriendlyError(err, "Could not update shared items."), "warn")),
        triggerEl
      );
      return;
    }

    commitState((draft) => {
      draft.items.forEach((it) => {
        if (it.splitMode !== "shared") return;
        it.claims = Array.isArray(it.claims) ? it.claims : [];
        if (allAlreadyJoined) {
          it.claims = it.claims.filter((c) => c.participantId !== viewerId);
        } else if (!it.claims.some((c) => c.participantId === viewerId)) {
          it.claims.push({ participantId: viewerId, slots: 1, claimedByUserId: null });
        }
      });
      payDraftViewerId = null;
    });

    const viewer = getParticipant(viewerId);
    SoundFX.playClick();
    showToast(
      allAlreadyJoined
        ? `${viewer ? viewer.name : "Viewer"} left all shared platters.`
        : `${viewer ? viewer.name : "Viewer"} joined all ${sharedItems.length} shared platters.`
    );
  });
}

function handleSplitUnclaimedEvenly(triggerEl = null) {
  if (!isViewerTaya()) return;
  const payers = getPayingMembers();
  if (payers.length === 0) return;

  guardLateClaimChange("late-claim-split-unclaimed", () => {
    if (isLiveMode()) {
      if (isLiveWriteBlocked()) {
        showToast("Reconnecting\u2026 please wait.", "warn");
        return;
      }
      runLockedAction("split-unclaimed", async () => {
        try {
          const res = await window.ReceivoCloud.splitUnclaimedEvenly(state.liveRoomId);
          if (!res || !res.ok) {
            showToast("Could not distribute unclaimed items.", "warn");
            return;
          }
          payDraftViewerId = null;
          SoundFX.playClick();
          showToast(
            res.updatedLines > 0
              ? `Distributed unclaimed items across ${res.payerCount || payers.length} paying members.`
              : "All items are already fully claimed."
          );
          await refreshLiveRoomSilently();
        } catch (err) {
          showToast(formatFriendlyError(err, "Could not distribute unclaimed items."), "warn");
        }
      }, triggerEl);
      return;
    }

    let updatedLines = 0;
    commitState((draft) => {
      let cursor = 0;
      draft.items.forEach((it) => {
        it.claims = Array.isArray(it.claims) ? it.claims : [];
        if (it.splitMode === "shared") {
          if (it.claims.length === 0) {
            it.claims = payers.map((p) => ({
              participantId: p.id,
              slots: 1,
              claimedByUserId: p.userId || null
            }));
            updatedLines += 1;
          }
          return;
        }

        const claimed = it.claims.reduce((sum, c) => sum + (Number(c.slots) || 0), 0);
        let rem = Math.max(0, it.qty - claimed);
        if (rem > 0) updatedLines += 1;
        while (rem > 0) {
          const target = payers[cursor % payers.length];
          const existing = it.claims.find((c) => c.participantId === target.id);
          if (existing) {
            existing.slots += 1;
          } else {
            it.claims.push({ participantId: target.id, slots: 1, claimedByUserId: target.userId || null });
          }
          cursor += 1;
          rem -= 1;
        }
      });
      payDraftViewerId = null;
    });

    SoundFX.playClick();
    showToast(
      updatedLines > 0
        ? `Distributed unclaimed items across ${payers.length} paying members.`
        : "All items are already fully claimed."
    );
  });
}

/* --- Multi-Wallet CRUD (Taya) --- */

function closeWalletForm() {
  isWalletFormOpen = false;
  editingWalletId = null;
  walletDraft = createBlankWalletDraft();
  walletFormError = "";
  saveWalletToProfile = false;
}

function handleOpenAddWallet() {
  if (!isViewerTaya()) return;
  isWalletFormOpen = true;
  editingWalletId = null;
  walletDraft = createBlankWalletDraft();
  walletFormError = "";
  render({ focusId: "walletLabelInput" });
}

function handleOpenEditWallet(walletId) {
  if (!isViewerTaya()) return;
  const target = state.tayaWallets.find((w) => w.id === walletId);
  if (!target) return;

  isWalletFormOpen = true;
  editingWalletId = target.id;
  walletDraft = {
    label: target.label || "",
    accountDetails: target.accountDetails || "",
    feeTag: target.feeTag || "",
    qrDataUrl: target.qrDataUrl || "",
    qrStoragePath: target.qrStoragePath || null
  };
  walletFormError = "";
  render({ focusId: "walletLabelInput", selectAll: true });
}

function handleSaveWallet() {
  if (!isViewerTaya()) return;
  const label = String(walletDraft.label || "").trim();
  const details = String(walletDraft.accountDetails || "").trim();
  const feeTag = String(walletDraft.feeTag || "").trim().toUpperCase();
  const qrDataUrl = walletDraft.qrDataUrl || "";
  const qrStoragePath = walletDraft.qrStoragePath || null;

  if (!label) {
    walletFormError = "Enter a channel name (e.g. GCash, Maya, SeaBank).";
    render({ focusId: "walletLabelInput" });
    return;
  }

  if (!details) {
    walletFormError = "Enter account name or number so friends can pay you.";
    render({ focusId: "walletDetailsInput" });
    return;
  }

  const shouldSaveProfile = Boolean(
    saveWalletToProfile && authUser && window.ReceivoCloud && window.ReceivoCloud.isPermanentUser(authUser)
  );

  if (isLiveMode()) {
    if (isLiveWriteBlocked()) {
      showToast("Reconnecting\u2026 please wait.", "warn");
      return;
    }
    const targetId = editingWalletId || null;
    const existingWallet = targetId ? state.tayaWallets.find((w) => w.id === targetId) : null;
    const previousQrPath = existingWallet ? (existingWallet.qrStoragePath || null) : null;
    closeWalletForm();
    runLockedAction("save-wallet", async () => {
      try {
        const saved = await window.ReceivoCloud.upsertRoomWallet(
          state.liveRoomId,
          {
            id: targetId,
            label,
            accountDetails: details,
            feeTag,
            qrDataUrl,
            qrStoragePath
          },
          previousQrPath
        );
        if (saved && saved.id) {
          await window.ReceivoCloud.updateRoomFields(state.liveRoomId, { selected_wallet_id: saved.id });
        }
        if (shouldSaveProfile) {
          await SessionStore.adapters.cloud.savePersonalWallet({
            label,
            accountDetails: details,
            feeTag,
            qrDataUrl,
            qrStoragePath: saved ? saved.qr_storage_path : qrStoragePath
          });
          await loadHostPerks();
        }
        showToast(targetId ? `${label} updated.` : `${label} added to live channels.`);
        await refreshLiveRoomSilently();
      } catch (err) {
        showToast(formatFriendlyError(err, "Could not save wallet."), "warn");
      }
    });
    return;
  }

  if (shouldSaveProfile) {
    SessionStore.adapters.cloud
      .savePersonalWallet({ label, accountDetails: details, feeTag, qrDataUrl, qrStoragePath })
      .then(() => loadHostPerks())
      .catch(() => {});
  }

  if (editingWalletId) {
    const existing = state.tayaWallets.find((w) => w.id === editingWalletId);
    if (existing) {
      existing.label = label;
      existing.accountDetails = details;
      existing.feeTag = feeTag;
      existing.qrDataUrl = qrDataUrl;
      state.selectedWalletId = existing.id;
      closeWalletForm();
      const saved = saveSession(state);
      showToast(saved ? `${label} updated.` : `${label} updated (storage full — consider smaller QR).`, saved ? "default" : "warn");
      render();
      return;
    }
  }

  const created = {
    id: makeId("w"),
    label,
    accountDetails: details,
    feeTag,
    qrDataUrl
  };
  state.tayaWallets.push(created);
  state.selectedWalletId = created.id;
  closeWalletForm();
  const saved = saveSession(state);
  showToast(saved ? `${label} added to payment channels.` : `${label} added (storage quota reached).`, saved ? "default" : "warn");
  render();
}

function handleDeleteWallet(walletId) {
  if (!isViewerTaya()) return;
  const target = state.tayaWallets.find((w) => w.id === walletId);
  if (!target) return;

  confirmTap(
    `delete-wallet-${target.id}`,
    `Delete ${target.label} payment channel? Tap again to confirm.`,
    () => {
      if (isLiveMode()) {
        if (isLiveWriteBlocked()) {
          showToast("Reconnecting\u2026 please wait.", "warn");
          return;
        }
        runLockedAction(`delete-wallet-${target.id}`, () =>
          window.ReceivoCloud.deleteRoomWallet(state.liveRoomId, target.id, target.qrStoragePath || null)
            .then(() => {
              if (editingWalletId === target.id) closeWalletForm();
              showToast(`${target.label} channel deleted.`);
              return refreshLiveRoomSilently();
            })
            .catch((err) => showToast(formatFriendlyError(err, "Could not delete channel."), "warn"))
        );
        return;
      }
      state.tayaWallets = state.tayaWallets.filter((w) => w.id !== target.id);
      if (editingWalletId === target.id) {
        closeWalletForm();
      }
      showToast(`${target.label} channel deleted.`);
      render();
    }
  );
}

/* --- Member Repayment & Taya Verification --- */

function handleSubmitRepayment(triggerEl = null) {
  if (isLiveMode() && isLiveWriteBlocked()) {
    showToast("Reconnecting\u2026 payment paused until online.", "warn");
    return;
  }
  const viewer = getParticipant(state.activeViewerId);
  if (!viewer || viewer.id === state.tayaId || viewer.isLibre) return;

  const calc = calculateShares(state);
  const share = calc.sharesById.get(viewer.id);
  if (!share) return;

  const unsubmittedMax = Math.max(0, Number((share.remaining - share.pendingPaid).toFixed(2)));
  const parsed = Number(payAmountDraft);

  if (!Number.isFinite(parsed) || parsed <= 0) {
    payFormError = "Enter a payment amount greater than \u20B10.00.";
    render({ focusId: "payAmountInput", selectAll: true });
    return;
  }

  // Exact SPEC Sub-₱1 & Overpayment Guard (rejects > remaining unsubmitted by > 0.005)
  if (parsed > unsubmittedMax + 0.005) {
    payFormError = `Amount cannot exceed your unsubmitted balance (${formatPeso(unsubmittedMax)}).`;
    render({ focusId: "payAmountInput", selectAll: true });
    return;
  }

  const cleanAmount = Number(Math.min(parsed, unsubmittedMax).toFixed(2));
  if (cleanAmount < 0.01) {
    payFormError = "Minimum payment amount is \u20B10.01.";
    render({ focusId: "payAmountInput", selectAll: true });
    return;
  }

  const method = PAYMENT_METHODS.includes(payMethodDraft) ? payMethodDraft : "GCash";
  const refNo = String(payRefDraft || "").trim().slice(0, 24);
  const displayTime = formatTimeHHMM();

  if (isLiveMode()) {
    if (inFlightActions.has("submit-repayment")) return;
    payDraftViewerId = null;
    payAmountDraft = "";
    payAmountManuallyEdited = false;
    payRefDraft = "";
    payFormError = "";
    runLockedAction("submit-repayment", () =>
      window.ReceivoCloud.submitMemberPayment(
        state.liveRoomId,
        viewer.id,
        cleanAmount,
        method,
        refNo,
        displayTime
      )
        .then((res) => {
          if (!res || !res.ok) {
            const reasonMap = {
              too_many_pending: "Too many pending payments (max 10). Wait for Taya to review.",
              not_a_payer: "Libre members and Taya cannot submit repayments.",
              invalid_amount: "Enter a valid payment amount.",
              forbidden: "You can only submit payments for your own seat."
            };
            showToast(reasonMap[res && res.reason] || "Could not submit payment.", "warn");
            return;
          }
          const taya = getParticipant(state.tayaId);
          showToast(`Submitted ${formatPeso(cleanAmount)} via ${method} — waiting for ${taya ? taya.name : "Taya"}.`);
          return refreshLiveRoomSilently();
        })
        .catch((err) => showToast(formatFriendlyError(err, "Could not submit payment."), "warn")),
      triggerEl
    );
    return;
  }

  state.payments.push({
    id: makeId("pay"),
    fromParticipantId: viewer.id,
    amount: cleanAmount,
    method,
    refNo,
    status: "pending",
    timestamp: displayTime,
    reviewedByUserId: null
  });

  payDraftViewerId = null;
  payAmountDraft = "";
  payAmountManuallyEdited = false;
  payRefDraft = "";
  payFormError = "";

  const taya = getParticipant(state.tayaId);
  showToast(`Submitted ${formatPeso(cleanAmount)} via ${method} — waiting for ${taya ? taya.name : "Taya"}.`);
  render();
}

function handleResolvePayment(paymentId, nextStatus, triggerEl = null) {
  if (!isViewerTaya()) return;
  if (isLiveMode() && isLiveWriteBlocked()) {
    showToast("Reconnecting\u2026 please wait.", "warn");
    return;
  }
  const pay = state.payments.find((p) => p.id === paymentId);
  if (!pay || pay.status !== "pending") return;

  const sender = getParticipant(pay.fromParticipantId);
  if (isLiveMode()) {
    runLockedAction(`resolve-pay-${pay.id}`, () =>
      window.ReceivoCloud.updatePaymentStatus(pay.id, nextStatus)
        .then(() => {
          if (nextStatus === "verified") {
            SoundFX.playWinChime();
            showToast(`Confirmed ${formatPeso(pay.amount)} from ${sender ? sender.name : "member"}.`);
          } else {
            SoundFX.playClick();
            showToast(`Declined ${formatPeso(pay.amount)} from ${sender ? sender.name : "member"}.`, "warn");
          }
          return refreshLiveRoomSilently(true);
        })
        .catch((err) => showToast(formatFriendlyError(err, "Could not update payment."), "warn")),
      triggerEl
    );
    return;
  }

  pay.status = nextStatus;

  const afterCalc = calculateShares(state);
  if (nextStatus === "verified") {
    SoundFX.playWinChime();
    showToast(
      afterCalc.settledReady
        ? `Confirmed ${formatPeso(pay.amount)} from ${sender ? sender.name : "member"} — everyone settled!`
        : `Confirmed ${formatPeso(pay.amount)} from ${sender ? sender.name : "member"}.`
    );
  } else {
    SoundFX.playClick();
    showToast(`Declined ${formatPeso(pay.amount)} from ${sender ? sender.name : "member"}.`, "warn");
  }
  render({ popStamp: afterCalc.settledReady });
}

function handleRevertPayment(paymentId) {
  if (!isViewerTaya()) return;
  if (isLiveMode() && isLiveWriteBlocked()) {
    showToast("Reconnecting\u2026 please wait.", "warn");
    return;
  }
  const pay = state.payments.find((p) => p.id === paymentId);
  if (!pay || pay.kind === "refund" || pay.status === "pending" || pay.status === "voided") return;

  const sender = getParticipant(pay.fromParticipantId);
  confirmTap(
    `revert-pay-${pay.id}`,
    `Move ${sender ? sender.name : "member"}'s ${formatPeso(pay.amount)} back to pending? Tap again.`,
    () => {
      if (isLiveMode()) {
        runLockedAction(`revert-pay-${pay.id}`, () =>
          window.ReceivoCloud.updatePaymentStatus(pay.id, "pending")
            .then(() => {
              payDraftViewerId = null;
              SoundFX.playClick();
              showToast("Payment moved back to Pending Approvals.");
              return refreshLiveRoomSilently(true);
            })
            .catch((err) => showToast(formatFriendlyError(err, "Could not revert payment."), "warn"))
        );
        return;
      }
      pay.status = "pending";
      payDraftViewerId = null;
      SoundFX.playClick();
      showToast("Payment moved back to Pending Approvals.");
      render({ popStamp: true });
    }
  );
}

function handleVoidPayment(paymentId) {
  if (!isViewerTaya()) return;
  if (isLiveMode() && isLiveWriteBlocked()) {
    showToast("Reconnecting\u2026 please wait.", "warn");
    return;
  }
  const pay = state.payments.find((p) => p.id === paymentId);
  if (!pay || pay.status === "voided") return;

  const sender = getParticipant(pay.fromParticipantId);
  confirmTap(
    `void-pay-${pay.id}`,
    `Void ${sender ? sender.name : "member"}'s ${formatPeso(pay.amount)} payment? It will be excluded from totals. Tap again.`,
    () => {
      if (isLiveMode()) {
        runLockedAction(`void-pay-${pay.id}`, () =>
          window.ReceivoCloud.updatePaymentStatus(pay.id, "voided")
            .then(() => {
              payDraftViewerId = null;
              SoundFX.playClick();
              showToast(`Voided ${formatPeso(pay.amount)} payment.`);
              return refreshLiveRoomSilently(true);
            })
            .catch((err) => showToast(formatFriendlyError(err, "Could not void payment."), "warn"))
        );
        return;
      }
      pay.status = "voided";
      payDraftViewerId = null;
      SoundFX.playClick();
      showToast(`Voided ${formatPeso(pay.amount)} payment.`);
      render({ popStamp: true });
    }
  );
}

/* --- Saved Receipts Archive, QR Lightbox & PNG Thermal Export (Batch B) --- */

function stripLiveMetadataForOffline(rawSession) {
  const snapshot = JSON.parse(JSON.stringify(rawSession));
  snapshot.sessionMode = "pass-around";
  snapshot.liveRoomId = null;
  snapshot.rawRoomCode = null;
  snapshot.ownerUserId = null;
  snapshot.hostUid = null;
  snapshot.tayaUid = null;
  snapshot.myParticipantId = null;
  snapshot.claimsLocked = false;
  snapshot.roomStep = null;
  if (Array.isArray(snapshot.participants)) {
    snapshot.participants = snapshot.participants.map((p) => ({
      id: p.id,
      name: p.name,
      isLibre: Boolean(p.isLibre),
      userId: null
    }));
  }
  if (Array.isArray(snapshot.tayaWallets)) {
    snapshot.tayaWallets = snapshot.tayaWallets.map((w) => ({
      id: w.id,
      label: w.label,
      accountDetails: w.accountDetails,
      feeTag: w.feeTag || "",
      qrStoragePath: null,
      qrDataUrl: ""
    }));
  }
  return snapshot;
}

function resetLiveRuntimeState() {
  unsubscribeLiveRoom();
  pendingJoinLookup = null;
  pendingJoinLoading = false;
  pendingJoinError = "";
  hostEmergencyEditMode = false;
  tayaRerollUnlocked = false;
  payAmountManuallyEdited = false;
  liveConnectionStatus = "connected";
  liveRefreshQueued = false;
  liveRenderDeferred = false;
  liveDeferredPopStamp = false;
  deferredBlurTarget = null;
  lastSyncedRoomStep = null;
  pendingAutoAdvanceStep = null;
}

function archiveCurrentSession(silent = false) {
  if (state.participants.length === 0 && state.items.length === 0) {
    if (!silent) showToast("Add friends or items first before saving.", "warn");
    return false;
  }

  const calc = calculateShares(state);
  const snapshot = stripLiveMetadataForOffline(state);
  const archive = loadArchive().filter(
    (entry) => entry.id !== state.id && (!state.roomCode || entry.roomCode !== state.roomCode)
  );
  archive.unshift({
    id: state.id,
    savedAt: new Date().toISOString(),
    title: state.title,
    roomCode: state.roomCode,
    grandTotal: calc.totals.grandTotal,
    participantCount: state.participants.length,
    autoSaved: Boolean(silent),
    session: snapshot
  });

  const saved = saveArchive(archive);
  if (!silent) {
    showToast(saved ? `Saved "${state.title}" (#${state.roomCode}).` : "Storage full — could not archive.", saved ? "default" : "warn");
  }
  return saved;
}

function handleNewBillKeepSquad(options = {}) {
  const wasLive = isLiveMode();
  if (!wasLive) {
    archiveCurrentSession(true);
  }
  markOnboarded();
  const idMap = new Map();
  const keptParticipants = state.participants.map((p) => {
    const nextId = wasLive ? makeId("p") : p.id;
    idMap.set(p.id, nextId);
    return {
      id: nextId,
      name: p.name,
      isLibre: false,
      userId: null
    };
  });
  const mappedTayaId = state.tayaId ? idMap.get(state.tayaId) : null;
  const keptTayaId = keptParticipants.some((p) => p.id === mappedTayaId) ? mappedTayaId : null;
  const keptWallets = (state.tayaWallets || []).map((w) => ({
    id: wasLive ? makeId("w") : w.id,
    label: w.label,
    accountDetails: w.accountDetails,
    feeTag: w.feeTag || "",
    qrStoragePath: null,
    qrDataUrl: (w.qrDataUrl && w.qrDataUrl.startsWith("data:image/")) ? w.qrDataUrl : ""
  }));

  resetLiveRuntimeState();
  cancelRouletteSpin();
  cleanupActiveTear();
  memberDraft = "";
  memberFormError = "";
  quickEqualDraft = "";
  clearItemEditing(false);
  closeWalletForm();
  payDraftViewerId = null;
  payAmountDraft = "";
  payAmountManuallyEdited = false;
  payRefDraft = "";
  payFormError = "";

  const fresh = createBlankSession();
  fresh.participants = keptParticipants;
  fresh.tayaId = keptTayaId;
  fresh.activeViewerId = keptTayaId || (keptParticipants[0]?.id ?? null);
  fresh.tayaWallets = keptWallets;
  fresh.selectedWalletId = keptWallets[0]?.id ?? null;
  fresh.currentStep = options.openInLobby ? "lobby" : (keptTayaId ? "taya-entry" : "lobby");

  state = normalize(fresh);
  // Clear ?room= when disconnecting from a Live Room; keep room code clean in offline mode
  syncUrlRoomCode(wasLive ? null : state.roomCode);
  closeDialogById("billsDialog");
  SoundFX.playClick();
  showToast(
    options.openInLobby
      ? `Next round ready with ${keptParticipants.length} squad members.`
      : `Started new bill #${state.roomCode} with ${keptParticipants.length} squad members.`
  );
  render({ popStamp: true });
}

function handleSettledBackToLobby() {
  const wasLive = isLiveMode();
  const wasHost = isLiveHost();
  if (!wasLive) {
    archiveCurrentSession(true);
  }
  markOnboarded();
  resetLiveRuntimeState();
  cancelRouletteSpin();
  cleanupActiveTear();
  memberDraft = "";
  memberFormError = "";
  quickEqualDraft = "";
  clearItemEditing(false);
  closeWalletForm();
  payDraftViewerId = null;
  payAmountDraft = "";
  payAmountManuallyEdited = false;
  payRefDraft = "";
  payFormError = "";

  state = normalize(createBlankSession());
  // Explicitly strip ?room= via history.replaceState when leaving a Live Room
  syncUrlRoomCode(wasLive ? null : state.roomCode);
  closeDialogById("billsDialog");
  closeDialogById("inviteDialog");
  SoundFX.playClick();
  showToast(
    wasLive
      ? (wasHost ? "Back in Lobby · your Live Room stays saved in Live Tabs." : "Back in Lobby · you can still reopen that Live Room anytime.")
      : "Saved to Saved Receipts · fresh Lobby ready."
  );
  render({ popStamp: true });
}

function handleNewBlankBill() {
  archiveCurrentSession(true);
  resetLiveRuntimeState();
  cancelRouletteSpin();
  cleanupActiveTear();
  memberDraft = "";
  memberFormError = "";
  clearItemEditing(false);
  closeWalletForm();
  payDraftViewerId = null;
  payAmountDraft = "";
  payRefDraft = "";
  payFormError = "";

  state = normalize(createBlankSession());
  syncUrlRoomCode(state.roomCode);
  closeDialogById("billsDialog");
  SoundFX.playClick();
  showToast(`Started fresh blank bill #${state.roomCode}.`);
  render({ popStamp: true });
}

function handleRestoreArchivedBill(archiveId) {
  const entry = loadArchive().find((e) => e.id === archiveId);
  if (!entry || !entry.session) return;

  if (state.id !== entry.id && (state.participants.length > 0 || state.items.length > 0)) {
    archiveCurrentSession(true);
  }

  resetLiveRuntimeState();
  cancelRouletteSpin();
  cleanupActiveTear();
  clearItemEditing(false);
  closeWalletForm();
  payDraftViewerId = null;
  payAmountDraft = "";
  payRefDraft = "";
  payFormError = "";

  const offlineRestored = stripLiveMetadataForOffline(entry.session);
  state = normalize({ ...createBlankSession(), ...offlineRestored });
  syncUrlRoomCode(state.roomCode);
  closeDialogById("billsDialog");
  SoundFX.playClick();
  showToast(`Opened "${state.title}" (#${state.roomCode}).`);
  render({ popStamp: true });
}

function handleDeleteArchivedBill(archiveId, triggerEl = null) {
  confirmTap(`del-arch-${archiveId}`, "Delete saved receipt from history? Tap again.", () => {
    const next = loadArchive().filter((e) => e.id !== archiveId);
    saveArchive(next);
    const billsDlg = document.getElementById("billsDialog");
    if (billsDlg && billsDlg.open) {
      renderBillsDialogBody();
    }
    render();
    showToast("Removed receipt from history.");
  }, triggerEl, "Del?");
}

function handleExportJsonBackup() {
  const payload = {
    exportedAt: new Date().toISOString(),
    activeSession: state,
    savedReceipts: loadArchive()
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `receivo-backup-${state.roomCode.toLowerCase()}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  showToast("Downloaded JSON backup.");
}

function closeDialogById(id) {
  const dlg = document.getElementById(id);
  if (dlg && dlg.open) dlg.close();
}

function renderBillsDialogBody() {
  const body = document.getElementById("billsDialogBody");
  if (!body) return;
  const archive = loadArchive();
  const isPerm = Boolean(authUser && window.ReceivoCloud && window.ReceivoCloud.isPermanentUser(authUser));
  const isAnon = Boolean(authUser && window.ReceivoCloud && window.ReceivoCloud.isAnonymousUser(authUser));

  let cloudSectionHtml = "";
  if (isPerm) {
    const tabsListHtml = myTabsCache.length === 0
      ? `<p class="dialog-sub">No live tabs yet. Tap <strong>Go Live</strong> to create a shareable barkada room.</p>`
      : `
        <ul class="saved-bills-list">
          ${myTabsCache.map((tab) => {
            const isCurrent = isLiveMode() && state.liveRoomId === tab.id;
            const isOwnedByMe = Boolean(authUser && tab.host_uid === authUser.id);
            const dateStr = new Date(tab.updated_at || tab.created_at).toLocaleDateString("en-PH", { month: "short", day: "numeric" });
            const daysLeft = tab.expires_at
              ? Math.max(0, Math.ceil((new Date(tab.expires_at).getTime() - Date.now()) / 86400000))
              : null;
            const expLabel = daysLeft !== null ? ` · ${daysLeft === 0 ? "Expires today" : `${daysLeft}d left`}` : "";
            return `
              <li class="saved-bill-row ${isCurrent ? "is-current" : ""}">
                <div class="saved-bill-meta">
                  <span class="saved-bill-title">${escapeHtml(tab.title || "Live Receipt")}</span>
                  <span class="saved-bill-sub">#RCV-${escapeHtml(tab.room_code)} &middot; ${escapeHtml(dateStr)}${escapeHtml(expLabel)}</span>
                </div>
                <div class="saved-bill-actions">
                  <button type="button" class="btn-ghost btn-micro" data-live-tab-id="${escapeHtml(tab.id)}">${isCurrent ? "Active" : "Open"}</button>
                  ${isOwnedByMe ? `<button type="button" class="btn-ghost btn-micro btn-danger-ghost" data-delete-live-tab-id="${escapeHtml(tab.id)}" data-delete-live-tab-title="${escapeHtml(tab.title || "Live Receipt")}" aria-label="Delete live room ${escapeHtml(tab.title || tab.room_code)}">&times;</button>` : ""}
                </div>
              </li>
            `;
          }).join("")}
        </ul>
      `;

    cloudSectionHtml = `
      <div class="squad-meta-row">
        <span>My Live Tabs (${myTabsCache.length})</span>
        <span>${escapeHtml(authUser.email || "Signed in")}</span>
      </div>
      ${tabsListHtml}
      <div class="dialog-footer-links">
        <span class="saved-bill-sub">Saved wallets: ${savedWalletsCache.length}</span>
        <div class="saved-bill-actions">
          <button type="button" id="signOutAccountBtn" class="btn-ghost btn-micro">Sign Out</button>
          <button type="button" id="deleteAccountBtn" class="btn-ghost btn-micro btn-danger-ghost">Delete Account</button>
        </div>
      </div>
      <hr class="receipt-rule">
    `;
  } else if (isAnon) {
    cloudSectionHtml = `
      <div class="go-live-banner">
        <div class="go-live-banner-text">
          <span class="go-live-banner-title">Save your tabs &amp; wallets</span>
          <span class="go-live-banner-sub">Same guest seat, zero lost claims.</span>
        </div>
        <button type="button" id="upgradeGuestDialogBtn" class="btn-primary btn-accent btn-micro">Save with Google</button>
      </div>
      <hr class="receipt-rule">
    `;
  } else if (SessionStore.isCloudConfigured()) {
    cloudSectionHtml = `
      <div class="go-live-banner">
        <div class="go-live-banner-text">
          <span class="go-live-banner-title">My Live Tabs &amp; Saved Wallets</span>
          <span class="go-live-banner-sub">Optional Host sign-in for live rooms.</span>
        </div>
        <button type="button" id="openAuthFromTabsBtn" class="btn-ghost btn-micro">Sign In</button>
      </div>
      <hr class="receipt-rule">
    `;
  }

  const savedListHtml = archive.length === 0
    ? `<p class="dialog-sub">No local saved bills yet. Save the current receipt above or start a second round.</p>`
    : `
      <ul class="saved-bills-list">
        ${archive.map((entry) => {
          const isCurrent = !isLiveMode() && entry.id === state.id;
          const dateStr = new Date(entry.savedAt).toLocaleDateString("en-PH", { month: "short", day: "numeric" });
          return `
            <li class="saved-bill-row ${isCurrent ? "is-current" : ""}">
              <div class="saved-bill-meta">
                <span class="saved-bill-title">${escapeHtml(entry.title || "Untitled Receipt")}</span>
                <span class="saved-bill-sub">#${escapeHtml(entry.roomCode || "RCV")} &middot; ${entry.participantCount || 0} pax &middot; ${formatPeso(entry.grandTotal || 0)} &middot; ${escapeHtml(dateStr)}</span>
              </div>
              <div class="saved-bill-actions">
                <button type="button" class="btn-ghost btn-micro" data-bill-action="open" data-id="${escapeHtml(entry.id)}">${isCurrent ? "Reload" : "Open"}</button>
                <button type="button" class="btn-ghost btn-micro btn-danger-ghost" data-bill-action="delete" data-id="${escapeHtml(entry.id)}" aria-label="Delete saved receipt">&times;</button>
              </div>
            </li>
          `;
        }).join("")}
      </ul>
    `;

  const joinByCodeHtml = SessionStore.isCloudConfigured()
    ? `
      <form id="billsJoinRoomForm" class="bills-join-form" novalidate>
        <label class="field-label" for="billsJoinCodeInput">Join a friend&apos;s Live Room by code</label>
        <div class="member-input-row">
          <input
            id="billsJoinCodeInput"
            class="text-input bills-join-code-input"
            type="text"
            maxlength="10"
            autocomplete="off"
            autocapitalize="characters"
            placeholder="e.g. 8CK7U2"
          >
          <button type="submit" class="btn-primary">Join</button>
        </div>
        <p id="billsJoinError" class="field-error" role="alert" hidden></p>
      </form>
      <hr class="receipt-rule">
    `
    : "";

  const currentRoomControlsHtml = isLiveMode()
    ? `
      <div class="dialog-action-grid">
        <button type="button" id="newKeepSquadBtn" class="btn-primary btn-accent" ${state.participants.length === 0 ? "disabled" : ""}>New Bill (Keep Squad)</button>
        <button type="button" id="leaveLiveToOfflineBtn" class="btn-ghost">Switch to Offline</button>
      </div>
      ${isLiveHost() ? `
        <button type="button" id="deleteLiveRoomBillsBtn" class="btn-ghost btn-danger-ghost">Delete Current Room &amp; Start Fresh</button>
      ` : ""}
    `
    : `
      <div class="dialog-action-grid">
        <button type="button" id="saveCurrentBillBtn" class="btn-primary">Save Current</button>
        <button type="button" id="newKeepSquadBtn" class="btn-primary btn-accent" ${state.participants.length === 0 ? "disabled" : ""}>New Bill (Keep Squad)</button>
      </div>
      <button type="button" id="newBlankBillBtn" class="btn-ghost">Start Fresh Blank Bill</button>
    `;

  body.innerHTML = `
    ${cloudSectionHtml}
    ${currentRoomControlsHtml}
    <hr class="receipt-rule">
    ${joinByCodeHtml}
    <div class="squad-meta-row">
      <span>Local history (${archive.length}/20)</span>
      <span>Offline storage</span>
    </div>
    ${savedListHtml}
    <div class="dialog-footer-links">
      <button type="button" id="howItWorksBtn" class="btn-ghost btn-micro">How it works</button>
      <button type="button" id="exportJsonBtn" class="btn-ghost btn-micro">Export JSON Backup</button>
      <button type="button" id="replaySplashBtn" class="btn-ghost btn-micro">Replay Intro Splash</button>
    </div>
  `;
}

function openBillsDialog() {
  const dlg = document.getElementById("billsDialog");
  if (!dlg) return;
  renderBillsDialogBody();
  if (!dlg.open && typeof dlg.showModal === "function") {
    dlg.showModal();
    if (typeof dlg.focus === "function") {
      dlg.focus({ preventScroll: true });
    }
  }
  if (authUser && window.ReceivoCloud && window.ReceivoCloud.isPermanentUser(authUser)) {
    loadHostPerks().then(() => renderBillsDialogBody()).catch(() => {});
  }
}

const GUIDE_STEP_COUNT = 5;
let guideStepIndex = 0;

function setGuideStep(nextIndex, options = {}) {
  const clamped = ((Number(nextIndex) || 0) % GUIDE_STEP_COUNT + GUIDE_STEP_COUNT) % GUIDE_STEP_COUNT;
  guideStepIndex = clamped;

  for (let i = 0; i < GUIDE_STEP_COUNT; i += 1) {
    const tab = document.getElementById(`guideTab-${i}`);
    const panel = document.getElementById(`guidePanel-${i}`);
    const active = i === clamped;
    if (tab) {
      tab.setAttribute("aria-selected", active ? "true" : "false");
      tab.tabIndex = active ? 0 : -1;
      if (active && options.focusTab && typeof tab.focus === "function") {
        tab.focus({ preventScroll: true });
      }
    }
    if (panel) {
      panel.hidden = !active;
    }
  }

  const backBtn = document.getElementById("guideBackBtn");
  const nextBtn = document.getElementById("guideNextBtn");
  const progressEl = document.getElementById("guideStepProgress");

  if (backBtn) {
    const isFirst = clamped === 0;
    backBtn.disabled = isFirst;
    backBtn.setAttribute("aria-hidden", isFirst ? "true" : "false");
    if (backBtn.classList) backBtn.classList.toggle("is-hidden-step", isFirst);
  }
  if (progressEl) progressEl.textContent = `${clamped + 1} / ${GUIDE_STEP_COUNT}`;
  if (nextBtn) {
    nextBtn.textContent = clamped === GUIDE_STEP_COUNT - 1 ? "Got it" : "Next \u2192";
  }
  return clamped;
}

function openGuideDialog() {
  const dlg = document.getElementById("guideDialog");
  if (!dlg) return;
  setGuideStep(0);
  if (!dlg.open && typeof dlg.showModal === "function") {
    dlg.showModal();
    if (typeof dlg.focus === "function") {
      dlg.focus({ preventScroll: true });
    }
  }
}

/* --- Scoped Add / Manage Squad Modal (Stages 3 & 4) --- */

function resetSquadModalTransientState() {
  squadAddDraft = "";
  squadAddError = "";
  renamingParticipantId = null;
  renameDraft = "";
  renameError = "";
}

function renderSquadDialogBody() {
  const body = document.getElementById("squadDialogBody");
  if (!body) return;
  if (!canManageSquad()) {
    closeDialogById("squadDialog");
    return;
  }

  const live = isLiveMode();
  const writeDisabled = isLiveWriteBlocked();
  const titleEl = document.getElementById("squadDialogTitle");
  if (titleEl) {
    titleEl.textContent = `Edit Squad (${state.participants.length})`;
  }

  const rowsHtml = state.participants.map((p) => {
    const isTaya = p.id === state.tayaId;
    const isMeLive = live && authUser && p.userId === authUser.id;
    const variant = isTaya ? "taya" : p.isLibre ? "libre" : "default";
    const guard = getParticipantRemovalGuard(p, state);
    const isRenaming = renamingParticipantId === p.id;

    if (isRenaming) {
      return `
        <li class="squad-manage-row">
          <form class="squad-rename-form" data-squad-rename-id="${escapeHtml(p.id)}" novalidate>
            <label class="field-label" for="squadRenameInput">Rename ${escapeHtml(p.name)}</label>
            <div class="squad-rename-row">
              <input
                id="squadRenameInput"
                class="text-input squad-rename-input"
                type="text"
                autocomplete="off"
                maxlength="28"
                value="${escapeHtml(renameDraft)}"
                placeholder="Friend's name"
                aria-invalid="${renameError ? "true" : "false"}"
                ${renameError ? 'aria-describedby="squadRenameError"' : ""}
              >
              <button type="submit" class="btn-primary btn-accent btn-micro" ${writeDisabled ? "disabled" : ""}>Save</button>
              <button type="button" class="btn-ghost btn-micro" data-squad-action="cancel-rename">Cancel</button>
            </div>
            ${renameError ? `<p id="squadRenameError" class="field-error" role="alert">${escapeHtml(renameError)}</p>` : ""}
          </form>
        </li>
      `;
    }

    return `
      <li class="squad-manage-row">
        <div class="squad-manage-main">
          <div class="squad-manage-person">
            <span class="avatar-chip" data-variant="${variant}" aria-hidden="true">${escapeHtml(getInitials(p.name))}</span>
            <div class="squad-manage-meta">
              <span class="squad-manage-name">${escapeHtml(p.name)}${isMeLive ? " (You)" : ""}</span>
              <div class="squad-manage-tags">
                ${isTaya ? `<span class="pill-tag" data-tone="taya">Taya</span>` : ""}
                ${p.isLibre ? `<span class="pill-tag" data-tone="libre">Libre</span>` : ""}
                ${live ? `<span class="pill-tag" data-tone="${p.userId ? "libre" : "neutral"}">${p.userId ? "Joined" : "Open Seat"}</span>` : ""}
              </div>
            </div>
          </div>
          <div class="squad-manage-actions">
            <button
              type="button"
              class="btn-ghost btn-micro"
              data-squad-action="start-rename"
              data-id="${escapeHtml(p.id)}"
              ${writeDisabled ? "disabled" : ""}
            >Rename</button>
            ${guard.canRemove
              ? `<button type="button" class="btn-ghost btn-micro btn-danger-ghost" data-squad-action="remove" data-id="${escapeHtml(p.id)}" aria-label="Remove ${escapeHtml(p.name)}" ${writeDisabled ? "disabled" : ""}>Remove</button>`
              : `<button type="button" class="squad-lock-btn" disabled aria-label="Cannot remove ${escapeHtml(p.name)}: ${escapeHtml(guard.label)}" title="Cannot remove: ${escapeHtml(guard.label)}">${escapeHtml(guard.label)}</button>`
            }
          </div>
        </div>
      </li>
    `;
  }).join("");

  body.innerHTML = `
    <form id="squadAddForm" class="squad-manage-form" novalidate>
      <label class="field-label" for="squadAddNameInput">+ Add latecomer</label>
      <div class="member-input-row">
        <input
          id="squadAddNameInput"
          class="text-input"
          type="text"
          autocomplete="off"
          maxlength="28"
          value="${escapeHtml(squadAddDraft)}"
          placeholder="Latecomer's name (e.g. Kai)"
          aria-invalid="${squadAddError ? "true" : "false"}"
          ${squadAddError ? 'aria-describedby="squadAddError"' : ""}
        >
        <button type="submit" class="btn-primary btn-accent" ${writeDisabled ? "disabled" : ""}>+ Add</button>
      </div>
      ${squadAddError ? `<p id="squadAddError" class="field-error" role="alert">${escapeHtml(squadAddError)}</p>` : ""}
    </form>

    <div class="squad-meta-row">
      <span>Squad (${state.participants.length}/40)</span>
      <span>${live ? "New seats appear in Claim Your Seat" : "Added with \u20B10.00 until claimed"}</span>
    </div>

    <ul class="squad-manage-list" id="squadManageList">${rowsHtml}</ul>
  `;
}

function openSquadDialog() {
  if (!canManageSquad()) return;
  const dlg = document.getElementById("squadDialog");
  if (!dlg) return;
  resetSquadModalTransientState();
  renderSquadDialogBody();
  if (!dlg.open && typeof dlg.showModal === "function") {
    dlg.showModal();
  }
  const inp = document.getElementById("squadAddNameInput");
  if (inp) inp.focus();
}

function handleSquadAddLatecomer(rawName) {
  if (!canManageSquad()) return;
  const trimmed = String(rawName || "").trim();
  if (!trimmed) {
    squadAddDraft = rawName || "";
    squadAddError = "Enter a friend's name first.";
    renderSquadDialogBody();
    const inp = document.getElementById("squadAddNameInput");
    if (inp) inp.focus();
    return;
  }
  if (trimmed.length > 28) {
    squadAddDraft = rawName;
    squadAddError = "Name must be 28 characters or fewer.";
    renderSquadDialogBody();
    return;
  }
  if (state.participants.length >= 40) {
    squadAddDraft = rawName;
    squadAddError = "Squad limit reached (max 40 members).";
    renderSquadDialogBody();
    return;
  }
  const duplicate = state.participants.some(
    (p) => p.name.toLowerCase() === trimmed.toLowerCase()
  );
  if (duplicate) {
    squadAddDraft = rawName;
    squadAddError = `"${trimmed}" is already in the squad.`;
    renderSquadDialogBody();
    const inp = document.getElementById("squadAddNameInput");
    if (inp) {
      inp.focus();
      inp.select();
    }
    return;
  }

  if (isLiveMode()) {
    if (isLiveWriteBlocked()) {
      showToast("Reconnecting\u2026 please wait.", "warn");
      return;
    }
    squadAddDraft = "";
    squadAddError = "";
    runLockedAction("squad-add-latecomer", () =>
      window.ReceivoCloud.hostAddParticipant(state.liveRoomId, trimmed)
        .then((res) => {
          if (!res || !res.ok) {
            const msgMap = {
              forbidden: "Only the Host can add squad members.",
              duplicate_name: `"${trimmed}" is already in the squad.`,
              room_full: "This live room has reached the 40-member limit.",
              invalid_name: "Enter a valid name (1–28 characters)."
            };
            squadAddError = msgMap[res && res.reason] || "Could not add latecomer.";
            renderSquadDialogBody();
            return;
          }
          SoundFX.playClick();
          showToast(`${trimmed} added — open seat is live in Claim Your Seat.`);
          return refreshLiveRoomSilently().then(() => {
            renderSquadDialogBody();
            const inp = document.getElementById("squadAddNameInput");
            if (inp) inp.focus();
          });
        })
        .catch((err) => {
          squadAddError = formatFriendlyError(err, "Could not add latecomer.");
          renderSquadDialogBody();
        })
    );
    return;
  }

  state.participants.push({
    id: makeId("p"),
    name: trimmed,
    isLibre: false,
    userId: null
  });
  squadAddDraft = "";
  squadAddError = "";
  SoundFX.playClick();
  showToast(`${trimmed} added to the squad.`);
  render();
  renderSquadDialogBody();
  const inp = document.getElementById("squadAddNameInput");
  if (inp) inp.focus();
}

function handleSquadStartRename(participantId) {
  if (!canManageSquad()) return;
  const target = getParticipant(participantId);
  if (!target) return;
  renamingParticipantId = target.id;
  renameDraft = target.name;
  renameError = "";
  renderSquadDialogBody();
  const inp = document.getElementById("squadRenameInput");
  if (inp) {
    inp.focus();
    inp.select();
  }
}

function handleSquadSaveRename(participantId, rawName) {
  if (!canManageSquad()) return;
  const target = getParticipant(participantId);
  if (!target) return;

  const trimmed = String(rawName || "").trim();
  if (!trimmed) {
    renameDraft = rawName || "";
    renameError = "Name cannot be empty.";
    renderSquadDialogBody();
    const inp = document.getElementById("squadRenameInput");
    if (inp) inp.focus();
    return;
  }
  if (trimmed.length > 28) {
    renameDraft = rawName;
    renameError = "Name must be 28 characters or fewer.";
    renderSquadDialogBody();
    return;
  }
  const duplicate = state.participants.some(
    (p) => p.id !== target.id && p.name.toLowerCase() === trimmed.toLowerCase()
  );
  if (duplicate) {
    renameDraft = rawName;
    renameError = `"${trimmed}" is already in the squad.`;
    renderSquadDialogBody();
    const inp = document.getElementById("squadRenameInput");
    if (inp) {
      inp.focus();
      inp.select();
    }
    return;
  }

  if (trimmed === target.name) {
    renamingParticipantId = null;
    renameDraft = "";
    renameError = "";
    renderSquadDialogBody();
    return;
  }

  if (isLiveMode()) {
    if (isLiveWriteBlocked()) {
      showToast("Reconnecting\u2026 please wait.", "warn");
      return;
    }
    runLockedAction(`squad-rename-${target.id}`, () =>
      window.ReceivoCloud.hostRenameParticipant(state.liveRoomId, target.id, trimmed)
        .then((res) => {
          if (!res || !res.ok) {
            const msgMap = {
              forbidden: "Only the Host can rename squad members.",
              duplicate_name: `"${trimmed}" is already in the squad.`,
              invalid_name: "Enter a valid name (1–28 characters)."
            };
            renameError = msgMap[res && res.reason] || "Could not rename member.";
            renderSquadDialogBody();
            return;
          }
          renamingParticipantId = null;
          renameDraft = "";
          renameError = "";
          SoundFX.playClick();
          showToast(`Renamed to ${trimmed}.`);
          return refreshLiveRoomSilently().then(() => renderSquadDialogBody());
        })
        .catch((err) => {
          renameError = formatFriendlyError(err, "Could not rename member.");
          renderSquadDialogBody();
        })
    );
    return;
  }

  target.name = trimmed;
  renamingParticipantId = null;
  renameDraft = "";
  renameError = "";
  SoundFX.playClick();
  showToast(`Renamed to ${trimmed}.`);
  render();
  renderSquadDialogBody();
}

function handleSquadRemoveLatecomer(participantId, triggerEl = null) {
  if (!canManageSquad()) return;
  const target = getParticipant(participantId);
  if (!target) return;

  const guard = getParticipantRemovalGuard(target, state);
  if (!guard.canRemove) {
    showToast(`Cannot remove ${target.name} (${guard.label}).`, "warn");
    renderSquadDialogBody();
    return;
  }

  confirmTap(
    `squad-remove-${target.id}`,
    `Remove ${target.name} from this receipt? Tap again to confirm.`,
    () => {
      if (isLiveMode()) {
        if (isLiveWriteBlocked()) {
          showToast("Reconnecting\u2026 please wait.", "warn");
          return;
        }
        runLockedAction(`squad-remove-${target.id}`, () =>
          window.ReceivoCloud.hostRemoveUnclaimedParticipant(state.liveRoomId, target.id)
            .then((res) => {
              if (!res || !res.ok) {
                const msgMap = {
                  forbidden: "Only the Host can remove members.",
                  is_taya: "Cannot remove the Taya.",
                  has_claims: `${target.name} already claimed items.`,
                  has_payments: `${target.name} already has recorded payments.`,
                  cannot_remove_host_seat: "Host cannot remove their own seat.",
                  min_one_payer: "At least 1 paying member is required."
                };
                showToast(msgMap[res && res.reason] || "Could not remove member.", "warn");
                return refreshLiveRoomSilently().then(() => renderSquadDialogBody());
              }
              SoundFX.playClick();
              showToast(`${target.name} removed from the squad.`);
              return refreshLiveRoomSilently().then(() => renderSquadDialogBody());
            })
            .catch((err) => {
              showToast(formatFriendlyError(err, "Could not remove member."), "warn");
            })
        );
        return;
      }

      state.participants = state.participants.filter((p) => p.id !== target.id);
      state.payments = state.payments.filter((pay) => pay.fromParticipantId !== target.id);
      SoundFX.playClick();
      showToast(`${target.name} removed from the squad.`);
      render();
      if (state.participants.length < 2) {
        closeDialogById("squadDialog");
      } else {
        renderSquadDialogBody();
      }
    },
    triggerEl,
    "Del?"
  );
}

/* --------------------------------------------------------------------------
   7B. v2.0 Hybrid Live Rooms, Auth Sheet, Invite Ticket & Silent Guest Join
   -------------------------------------------------------------------------- */

function setPendingGoLiveFlag(flag) {
  try {
    if (flag) sessionStorage.setItem(PENDING_GOLIVE_KEY, "1");
    else sessionStorage.removeItem(PENDING_GOLIVE_KEY);
  } catch {}
}

function hasPendingGoLiveFlag() {
  try {
    return sessionStorage.getItem(PENDING_GOLIVE_KEY) === "1";
  } catch {
    return false;
  }
}

async function loadHostPerks() {
  if (!authUser || !window.ReceivoCloud || !window.ReceivoCloud.isPermanentUser(authUser)) {
    savedWalletsCache = [];
    myTabsCache = [];
    return;
  }
  try {
    const [wallets, tabs] = await Promise.all([
      SessionStore.adapters.cloud.listSavedWallets(),
      SessionStore.adapters.cloud.listMyTabs()
    ]);
    savedWalletsCache = Array.isArray(wallets) ? wallets : [];
    myTabsCache = Array.isArray(tabs) ? tabs : [];
  } catch {
    // Keep last cache on transient network issue.
  }
}

function unsubscribeLiveRoom() {
  if (liveReconnectTimer) {
    clearTimeout(liveReconnectTimer);
    liveReconnectTimer = null;
  }
  if (typeof liveUnsubscribe === "function") {
    try { liveUnsubscribe(); } catch {}
    liveUnsubscribe = null;
  }
}

async function subscribeCurrentLiveRoom(roomId) {
  unsubscribeLiveRoom();
  liveUnsubscribe = await SessionStore.adapters.cloud.subscribe(
    roomId,
    () => {
      if (Date.now() - lastLiveRefreshCompletedAt < 280) return;
      refreshLiveRoomSilently();
    },
    (status) => {
      const next = status === "SUBSCRIBED" ? "connected" : "reconnecting";
      if (next !== liveConnectionStatus) {
        liveConnectionStatus = next;
        renderChrome();
      }
      if (status === "SUBSCRIBED" && liveReconnectTimer) {
        clearTimeout(liveReconnectTimer);
        liveReconnectTimer = null;
      } else if (
        (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") &&
        isLiveMode() &&
        state.liveRoomId === roomId &&
        navigator.onLine !== false &&
        !liveReconnectTimer
      ) {
        liveReconnectTimer = setTimeout(() => {
          liveReconnectTimer = null;
          if (isLiveMode() && state.liveRoomId === roomId && document.visibilityState !== "hidden") {
            subscribeCurrentLiveRoom(roomId)
              .then(() => refreshLiveRoomSilently())
              .catch(() => {});
          }
        }, 3000);
      }
    },
    null,
    (payload) => {
      if (isLiveMode() && state.liveRoomId === roomId) {
        handleIncomingRouletteSpinBroadcast(payload);
      }
    }
  );
}

function leaveLiveRoomToPassAround(toastMessage = "Switched back to offline Pass-Around mode.", options = {}) {
  unsubscribeLiveRoom();
  pendingJoinLookup = null;
  pendingJoinLoading = false;
  pendingJoinError = "";
  hostEmergencyEditMode = false;
  tayaRerollUnlocked = false;
  payAmountManuallyEdited = false;
  liveConnectionStatus = "connected";
  liveRefreshQueued = false;
  liveRenderDeferred = false;
  liveDeferredPopStamp = false;
  deferredBlurTarget = null;
  lastSyncedRoomStep = null;
  pendingAutoAdvanceStep = null;
  closeDialogById("inviteDialog");
  closeDialogById("billsDialog");
  cancelRouletteSpin({ discardPendingDb: true });
  cleanupActiveTear();
  clearItemEditing(false);
  closeWalletForm();
  payDraftViewerId = null;
  payAmountDraft = "";
  payRefDraft = "";
  payFormError = "";

  if (options.startBlank) {
    const prevLocal = SessionStore.adapters.local.load({ ignoreUrlRoom: true });
    if (prevLocal && ((prevLocal.participants && prevLocal.participants.length > 0) || (prevLocal.items && prevLocal.items.length > 0))) {
      SessionStore.archiveRecent(prevLocal);
    }
    memberDraft = "";
    memberFormError = "";
    quickEqualDraft = "";
    state = normalize(createBlankSession());
  } else {
    state = normalize(SessionStore.adapters.local.load({ ignoreUrlRoom: true }));
  }
  syncUrlRoomCode(state.roomCode);
  showToast(toastMessage);
  render({ popStamp: true });
}

function handlePayMethodSelectChange(selectEl) {
  if (!selectEl) return;
  payMethodDraft = selectEl.value;
  if (typeof selectEl.blur === "function") selectEl.blur();
}

function isFormInputElement(el) {
  const tag = el && el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function deferLiveRenderUntilBlur(el, popStamp = false) {
  liveRenderDeferred = true;
  liveDeferredPopStamp = liveDeferredPopStamp || Boolean(popStamp);
  if (!el || deferredBlurTarget === el) return;
  deferredBlurTarget = el;
  el.addEventListener("blur", (evt) => {
    if (deferredBlurTarget === el) deferredBlurTarget = null;
    const nextTarget = evt && evt.relatedTarget;
    if (isFormInputElement(nextTarget)) {
      if (liveRenderDeferred) deferLiveRenderUntilBlur(nextTarget, liveDeferredPopStamp);
      return;
    }
    const clickedSameForm = Boolean(
      nextTarget &&
      (
        nextTarget.id === "liveStepBannerBtn" ||
        (
          typeof nextTarget.closest === "function" &&
          typeof el.closest === "function" &&
          el.closest("form") &&
          nextTarget.closest("form") === el.closest("form")
        )
      )
    );
    setTimeout(() => {
      if (!liveRenderDeferred) return;
      const cur = typeof document !== "undefined" ? document.activeElement : null;
      if (isFormInputElement(cur)) {
        deferLiveRenderUntilBlur(cur, liveDeferredPopStamp);
        return;
      }
      const shouldPop = liveDeferredPopStamp;
      liveRenderDeferred = false;
      liveDeferredPopStamp = false;
      if (
        pendingAutoAdvanceStep === "roulette" &&
        state.roomStep === "roulette" &&
        state.currentStep !== "roulette" &&
        !state.tayaId &&
        canEnterStage(state, "roulette")
      ) {
        pendingAutoAdvanceStep = null;
        cancelRouletteSpin();
        state.currentStep = "roulette";
        showToast("Time to pick the Taya!");
        render({ popStamp: true });
        if (typeof window !== "undefined" && typeof window.scrollTo === "function") {
          window.scrollTo({ top: 0, behavior: "auto" });
        }
        return;
      }
      pendingAutoAdvanceStep = null;
      render({ popStamp: shouldPop, preserveScrollAnchor: true });
    }, clickedSameForm ? 180 : 0);
  }, { once: true });
}

async function refreshLiveRoomSilently(popStamp = false, renderOpts = {}) {
  if (!isLiveMode()) return;
  if (liveRefreshInFlight) {
    liveRefreshQueued = true;
    return;
  }
  const targetRoomId = state.liveRoomId;
  const previousLocalStep = state.currentStep;
  const previousRoomStep = lastSyncedRoomStep || state.roomStep || previousLocalStep;
  const navEpochAtStart = localNavEpoch;
  liveRefreshInFlight = true;
  try {
    const fresh = await SessionStore.adapters.cloud.fetchRoom(targetRoomId);
    if (!isLiveMode() || state.liveRoomId !== targetRoomId) return;
    if (pendingStepWrites > 0) return;
    if (navEpochAtStart !== localNavEpoch) {
      liveRefreshQueued = true;
      return;
    }
    if (spinReconcileTimer) {
      clearTimeout(spinReconcileTimer);
      spinReconcileTimer = null;
    }
    const nav = resolveLiveRoomStepTransition({
      previousLocalStep,
      previousRoomStep,
      freshSession: fresh,
      rawRoomStep: fresh.roomStep || fresh.currentStep
    });

    const activeEl = document.activeElement;
    const isTypingInForm = isFormInputElement(activeEl);

    if (nav.forcedFallbackFrom) {
      cancelRouletteSpin({ discardPendingDb: true });
      lastSyncedRoomStep = nav.effectiveRoomStep;
      fresh.roomStep = nav.effectiveRoomStep;
      fresh.currentStep = nav.nextLocalStep;
      pendingAutoAdvanceStep = null;
      liveRenderDeferred = false;
      liveDeferredPopStamp = false;
      deferredBlurTarget = null;
      state = normalize(fresh);
      showToast(nav.fallbackReason, "warn", 4200);
      render({ popStamp: true, ...renderOpts });
      if (typeof window !== "undefined" && typeof window.scrollTo === "function") {
        window.scrollTo({ top: 0, behavior: "auto" });
      }
    } else if (isSpinning && state.currentStep === "roulette") {
      spinPendingFreshState = {
        roomId: targetRoomId,
        fresh,
        popStamp: Boolean(popStamp),
        renderOpts
      };
      if (liveConnectionStatus !== "connected") {
        liveConnectionStatus = "connected";
      }
      return;
    } else if (isTypingInForm && !renderOpts.focusId) {
      lastSyncedRoomStep = nav.effectiveRoomStep;
      fresh.roomStep = nav.effectiveRoomStep;
      fresh.currentStep = previousLocalStep;
      if (nav.autoMovedToRoulette) {
        pendingAutoAdvanceStep = "roulette";
      } else if (nav.effectiveRoomStep !== "roulette" || Boolean(fresh.tayaId)) {
        pendingAutoAdvanceStep = null;
      }
      state = normalize(fresh);
      deferLiveRenderUntilBlur(activeEl, popStamp);
      renderChrome(state.currentStep === "claiming-settle" ? calculateShares(state) : null, { popStamp });
    } else {
      lastSyncedRoomStep = nav.effectiveRoomStep;
      fresh.roomStep = nav.effectiveRoomStep;
      fresh.currentStep = nav.nextLocalStep;
      pendingAutoAdvanceStep = null;
      liveRenderDeferred = false;
      liveDeferredPopStamp = false;
      deferredBlurTarget = null;
      state = normalize(fresh);
      if (nav.autoMovedToRoulette) {
        cancelRouletteSpin({ discardPendingDb: true });
        showToast("Time to pick the Taya!");
        render({ popStamp: true, ...renderOpts });
        if (typeof window !== "undefined" && typeof window.scrollTo === "function") {
          window.scrollTo({ top: 0, behavior: "auto" });
        }
      } else {
        render({ popStamp, preserveScrollAnchor: true, ...renderOpts });
      }
    }
    const invDlg = document.getElementById("inviteDialog");
    if (invDlg && invDlg.open) renderInviteDialogBody();
    const sqDlg = document.getElementById("squadDialog");
    if (sqDlg && sqDlg.open && !renamingParticipantId) renderSquadDialogBody();
    lastLiveRefreshCompletedAt = Date.now();
    if (liveConnectionStatus !== "connected") {
      liveConnectionStatus = "connected";
      renderChrome();
    }
  } catch (err) {
    const isGoneOrRevoked = Boolean(
      err && (
        err.code === "PGRST116" ||
        err.status === 404 ||
        err.status === 406 ||
        /multiple \(or no\) rows/i.test(String(err.message || ""))
      )
    );
    if (isGoneOrRevoked && state.rawRoomCode && window.ReceivoCloud) {
      try {
        const check = await window.ReceivoCloud.lookupRoomByCode(state.rawRoomCode);
        if (check && check.roomId === targetRoomId && !check.myParticipantId && !check.isHost) {
          unsubscribeLiveRoom();
          pendingJoinLookup = check;
          pendingJoinLoading = false;
          pendingJoinError = "";
          state = normalize(SessionStore.adapters.local.load({ ignoreUrlRoom: true }));
          showToast("Your seat was released — pick your seat below to rejoin.", "warn", 4500);
          render({ popStamp: true });
          return;
        }
        if (!check) {
          leaveLiveRoomToPassAround("This live room was closed or expired.");
          return;
        }
      } catch {
        // Network error during fallback check — fall through to reconnecting state.
      }
    }
    liveConnectionStatus = "reconnecting";
    renderChrome();
  } finally {
    liveRefreshInFlight = false;
    if (liveRefreshQueued) {
      liveRefreshQueued = false;
      refreshLiveRoomSilently();
    }
  }
}

async function enterLiveRoom(roomId, options = {}) {
  unsubscribeLiveRoom();
  pendingJoinLookup = null;
  pendingJoinLoading = false;
  pendingJoinError = "";
  hostEmergencyEditMode = false;
  tayaRerollUnlocked = false;
  payAmountManuallyEdited = false;
  liveConnectionStatus = "connected";
  liveRefreshQueued = false;
  liveRenderDeferred = false;
  liveDeferredPopStamp = false;
  deferredBlurTarget = null;
  pendingAutoAdvanceStep = null;
  cancelRouletteSpin({ discardPendingDb: true });

  const liveState = await SessionStore.adapters.cloud.fetchRoom(roomId);
  const validRoomStep = clampStageToValid(liveState, liveState.roomStep || liveState.currentStep);
  liveState.roomStep = validRoomStep;
  liveState.currentStep = validRoomStep;
  lastSyncedRoomStep = validRoomStep;
  lastLiveRefreshCompletedAt = Date.now();
  state = normalize(liveState);
  syncUrlRoomCode(state.roomCode);

  await subscribeCurrentLiveRoom(roomId);

  render({ popStamp: true });
  if (options.openInvite) {
    openInviteDialog();
  }
}

function renderWebViewBanner() {
  const mount = document.getElementById("webviewBannerMount");
  if (!mount) return;
  const shouldShow = (isLiveMode() || Boolean(pendingJoinLookup)) && detectInAppWebView();
  if (!shouldShow) {
    mount.innerHTML = "";
    return;
  }
  mount.innerHTML = `
    <div class="webview-banner" role="alert">
      <span><strong>In-app browser detected.</strong> Open in Chrome or Safari so you don&apos;t lose your seat.</span>
      <button type="button" id="copyWebViewLinkBtn" class="btn-ghost btn-micro">Copy Link</button>
    </div>
  `;
  const btn = document.getElementById("copyWebViewLinkBtn");
  if (btn) {
    btn.addEventListener("click", async () => {
      const code = pendingJoinLookup ? pendingJoinLookup.roomCode : state.rawRoomCode;
      const res = await copyTextToClipboard(getLiveInviteUrl(code));
      if (res === "copied") showToast("Copied room link — paste in Chrome or Safari!");
    });
  }
}

function renderAuthDialogBody() {
  const body = document.getElementById("authDialogBody");
  const titleEl = document.getElementById("authDialogTitle");
  const subEl = document.getElementById("authDialogSub");
  if (!body) return;

  const isPerm = Boolean(authUser && window.ReceivoCloud && window.ReceivoCloud.isPermanentUser(authUser));
  if (!isPerm) {
    if (titleEl) titleEl.textContent = "Go Live as Host";
    if (subEl) subEl.textContent = "Only the Host signs in. Friends scan your QR with zero login.";

    body.innerHTML = `
      <button type="button" id="authGoogleBtn" class="btn-primary btn-accent auth-provider-btn" ${authSheetBusy ? "disabled" : ""}>
        <svg viewBox="0 0 18 18" fill="none" aria-hidden="true">
          <path d="M16.5 9.2c0-.6-.1-1.1-.2-1.6H9v3.1h4.2c-.2 1-.8 1.9-1.7 2.5v2h2.7c1.6-1.5 2.3-3.6 2.3-6z" fill="currentColor"/>
          <path d="M9 16.8c2.2 0 4.1-.7 5.4-2l-2.7-2c-.7.5-1.6.8-2.7.8-2.1 0-3.9-1.4-4.5-3.3H1.7v2.1C3.1 15.1 5.8 16.8 9 16.8z" fill="currentColor" opacity="0.82"/>
          <path d="M4.5 10.3c-.2-.5-.3-1-.3-1.5s.1-1 .3-1.5V5.2H1.7C1.1 6.3.8 7.5.8 8.8s.3 2.5.9 3.6l2.8-2.1z" fill="currentColor" opacity="0.68"/>
          <path d="M9 3.9c1.2 0 2.3.4 3.1 1.2l2.3-2.3C13 1.5 11.2.8 9 .8 5.8.8 3.1 2.5 1.7 5.2l2.8 2.1C5.1 5.3 6.9 3.9 9 3.9z" fill="currentColor" opacity="0.9"/>
        </svg>
        <span>${authSheetBusy ? "Connecting\u2026" : "Continue with Google"}</span>
      </button>

      <div class="auth-divider"><span>or email code / magic link</span></div>

      <form id="authMagicForm" class="field-group" novalidate>
        <label class="field-label" for="authEmailInput">Email address (no password)</label>
        <div class="member-input-row">
          <input
            id="authEmailInput"
            class="text-input"
            type="email"
            autocomplete="email"
            value="${escapeHtml(authEmailDraft)}"
            placeholder="you@example.com"
            ${authSheetBusy ? "disabled" : ""}
          >
          <button type="submit" class="btn-primary" ${authSheetBusy ? "disabled" : ""}>${authOtpSent ? "Resend" : "Send Code"}</button>
        </div>
      </form>

      ${authOtpSent ? `
        <form id="authOtpForm" class="field-group" novalidate>
          <label class="field-label" for="authOtpInput">6-digit code from email (keeps your draft in this tab)</label>
          <div class="member-input-row">
            <input
              id="authOtpInput"
              class="text-input num"
              type="text"
              inputmode="numeric"
              autocomplete="one-time-code"
              maxlength="8"
              value="${escapeHtml(authOtpDraft)}"
              placeholder="123456"
              ${authSheetBusy ? "disabled" : ""}
            >
            <button type="submit" class="btn-primary btn-accent" ${authSheetBusy ? "disabled" : ""}>Verify</button>
          </div>
        </form>
      ` : ""}

      ${authSheetNote ? `<p class="auth-status-note" role="status">${escapeHtml(authSheetNote)}</p>` : ""}
      <p class="dialog-sub" style="text-align:center;margin-top:4px;">
        By continuing you agree to our <a href="./terms.html" target="_blank" rel="noopener">Terms</a> &amp; <a href="./privacy.html" target="_blank" rel="noopener">Privacy Policy</a>. Live rooms auto-delete after 30 days.
      </p>
    `;
    return;
  }

  if (titleEl) titleEl.textContent = "Launch Live Room";
  if (subEl) subEl.textContent = `Signed in as ${authUser.email || "Host"}. Pick which seat is yours.`;

  const defaultName = hostFallbackNameDraft || (authUser.user_metadata && authUser.user_metadata.full_name) || (authUser.email ? authUser.email.split("@")[0] : "Host");
  if (!selectedHostSeatLocalId && state.participants.length > 0) {
    selectedHostSeatLocalId = state.activeViewerId || state.participants[0].id;
  }

  const seatsHtml = state.participants.length > 0
    ? `
      <div class="field-group">
        <span class="field-label">Which seat is yours? (Others stay open to claim)</span>
        <ul class="seat-choice-list">
          ${state.participants.map((p) => `
            <li>
              <button type="button" class="seat-choice-btn" data-pick-host-seat="${escapeHtml(p.id)}" aria-pressed="${selectedHostSeatLocalId === p.id ? "true" : "false"}">
                <span>${escapeHtml(p.name)}</span>
                <span class="pill-tag" data-tone="${selectedHostSeatLocalId === p.id ? "taya" : "neutral"}">${selectedHostSeatLocalId === p.id ? "Host Seat" : "Open Seat"}</span>
              </button>
            </li>
          `).join("")}
        </ul>
      </div>
    `
    : `
      <div class="field-group">
        <label class="field-label" for="hostFallbackNameInput">Your display name</label>
        <input id="hostFallbackNameInput" class="text-input" type="text" maxlength="28" value="${escapeHtml(defaultName)}" placeholder="Your name (e.g. Alex)">
      </div>
    `;

  body.innerHTML = `
    ${seatsHtml}
    ${authSheetNote ? `<p class="auth-status-note" role="status">${escapeHtml(authSheetNote)}</p>` : ""}
    <button type="button" id="confirmGoLiveBtn" class="btn-primary btn-accent" ${authSheetBusy ? "disabled" : ""}>
      ${authSheetBusy ? "Creating Live Room\u2026" : "Create Live Room & Get QR"}
    </button>
  `;
}

async function openAuthDialog() {
  if (!SessionStore.isCloudConfigured()) {
    showToast("Supabase live mode is not configured.", "warn");
    return;
  }
  const dlg = document.getElementById("authDialog");
  if (!dlg) return;
  authSheetNote = "";
  authSheetBusy = false;

  try {
    authUser = await window.ReceivoCloud.getCurrentUser();
  } catch {
    authUser = null;
  }
  renderAuthDialogBody();
  if (!dlg.open && typeof dlg.showModal === "function") {
    dlg.showModal();
    if (typeof dlg.focus === "function") {
      dlg.focus({ preventScroll: true });
    }
  }
}

async function handleUpgradeToLiveRoom() {
  if (authSheetBusy) return;
  authSheetBusy = true;
  authSheetNote = "";
  renderAuthDialogBody();

  try {
    const fallbackName = (hostFallbackNameDraft || (authUser && authUser.email ? authUser.email.split("@")[0] : "Host")).trim() || "Host";
    const res = await SessionStore.adapters.cloud.upgradeDraft(
      state,
      selectedHostSeatLocalId || null,
      fallbackName
    );
    if (!res || !res.ok || !res.roomId) {
      throw new Error("Could not upgrade draft to live room.");
    }
    setPendingGoLiveFlag(false);
    closeDialogById("authDialog");
    SoundFX.playWinChime();
    await loadHostPerks();
    await enterLiveRoom(res.roomId, { openInvite: true });
    if (Array.isArray(res.failedQrUploads) && res.failedQrUploads.length > 0) {
      showToast(`Live Room #RCV-${res.roomCode} ready, but QR upload failed for: ${res.failedQrUploads.join(", ")}.`, "warn", 4500);
    } else {
      showToast(`Live Room #RCV-${res.roomCode} is ready!`);
    }
  } catch (err) {
    authSheetNote = formatFriendlyError(err, "Could not create live room. Check your connection.");
  } finally {
    authSheetBusy = false;
    const dlg = document.getElementById("authDialog");
    if (dlg && dlg.open) renderAuthDialogBody();
  }
}

function renderInviteDialogBody() {
  const body = document.getElementById("inviteDialogBody");
  if (!body || !isLiveMode()) return;

  const inviteUrl = getLiveInviteUrl(state.rawRoomCode);
  let qrSvg = "";
  try {
    qrSvg = window.ReceivoQR ? window.ReceivoQR.toSvg(inviteUrl) : "";
  } catch {
    qrSvg = "";
  }

  const hostMode = isLiveHost();
  const designatedTaya = state.tayaId ? getParticipant(state.tayaId) : null;
  const needsTayaHandoff = Boolean(
    hostMode && designatedTaya && designatedTaya.userId && state.tayaUid !== designatedTaya.userId
  );
  const seatsHtml = state.participants.map((p) => {
    const isMe = authUser && p.userId === authUser.id;
    const isClaimed = Boolean(p.userId);
    const isTaya = p.id === state.tayaId;
    const canRelease = hostMode && isClaimed && !isMe;

    return `
      <li class="saved-bill-row">
        <div class="saved-bill-meta">
          <span class="saved-bill-title">${escapeHtml(p.name)}${isMe ? " (You)" : ""}${isTaya ? " · Taya" : ""}</span>
          <span class="saved-bill-sub">${isClaimed ? "Joined on phone" : "Unclaimed seat"}</span>
        </div>
        <div class="saved-bill-actions">
          <span class="pill-tag" data-tone="${isClaimed ? "libre" : "amber"}">${isClaimed ? "Joined" : "Waiting"}</span>
          ${canRelease ? `<button type="button" class="btn-ghost btn-micro btn-danger-ghost" data-release-seat="${escapeHtml(p.id)}">Release</button>` : ""}
        </div>
      </li>
    `;
  }).join("");

  body.innerHTML = `
    <div class="invite-ticket-box">
      ${qrSvg}
      <div class="invite-room-code">#${escapeHtml(state.roomCode)}</div>
      <span class="invite-link-preview">${escapeHtml(inviteUrl)}</span>
      <button type="button" id="copyInviteLinkBtn" class="btn-primary btn-accent">Copy Invite Link</button>
    </div>

    <div class="squad-meta-row">
      <span>Squad seats (${state.participants.length})</span>
      <span>${state.participants.filter((p) => p.userId).length} joined</span>
    </div>
    <ul class="saved-bills-list">${seatsHtml}</ul>

    ${hostMode ? `
      <div class="danger-zone-box">
        <span class="field-label">Host controls</span>
        ${needsTayaHandoff ? `
          <button type="button" id="confirmTayaHandoffBtn" class="btn-primary btn-accent">
            Confirm Taya Handoff to ${escapeHtml(designatedTaya.name)}
          </button>
        ` : ""}
        <button type="button" id="hostToggleOverrideBtn" class="btn-ghost">
          ${hostEmergencyEditMode ? "Exit Host Override Mode" : "Enable Host Override (Edit / Verify)"}
        </button>
        <button type="button" id="deleteRoomWipeBtn" class="btn-ghost btn-danger-ghost">Delete Room &amp; Wipe Wallets</button>
      </div>
    ` : ""}
  `;
}

function openInviteDialog() {
  if (!isLiveMode()) return;
  const dlg = document.getElementById("inviteDialog");
  if (!dlg) return;
  renderInviteDialogBody();
  if (!dlg.open && typeof dlg.showModal === "function") {
    dlg.showModal();
    if (typeof dlg.focus === "function") {
      dlg.focus({ preventScroll: true });
    }
  }
}

function handleHostReleaseSeat(participantId) {
  if (!isLiveHost()) return;
  const target = getParticipant(participantId);
  if (!target) return;
  confirmTap(
    `release-seat-${target.id}`,
    `Release ${target.name}'s seat so they can re-claim on another phone? Tap again.`,
    () => {
      runLockedAction(`release-seat-${target.id}`, async () => {
        try {
          const res = await SessionStore.adapters.cloud.releaseSeat(state.liveRoomId, target.id);
          if (!res || !res.ok) throw new Error("Could not release seat.");
          SoundFX.playClick();
          showToast(`Released ${target.name}'s seat.`);
          await refreshLiveRoomSilently();
        } catch (err) {
          showToast(formatFriendlyError(err, "Could not release seat."), "warn");
        }
      });
    }
  );
}

function handleDeleteLiveRoomAndWipe(targetRoomId = null, targetTitle = "", triggerEl = null, armedLabel = "Tap again to delete") {
  const isActiveRoom = !targetRoomId || (isLiveMode() && state.liveRoomId === targetRoomId);
  const roomId = isActiveRoom ? state.liveRoomId : targetRoomId;
  if (!roomId) return;
  if (isActiveRoom && !isLiveHost()) return;
  if (!isActiveRoom) {
    const ownedTab = myTabsCache.find((t) => t.id === roomId && authUser && t.host_uid === authUser.id);
    if (!ownedTab) return;
  }

  const label = targetTitle || (isActiveRoom ? state.title : "this live room");
  confirmTap(
    `delete-live-room-${roomId}`,
    `Delete "${label}" and wipe its QR images? Tap again to confirm.`,
    () => {
      runLockedAction(`delete-live-room-${roomId}`, async () => {
        try {
          await SessionStore.adapters.cloud.deleteRoomAndWipe(roomId);
          myTabsCache = myTabsCache.filter((t) => t.id !== roomId);
          await loadHostPerks();
          SoundFX.playClick();
          if (isActiveRoom) {
            leaveLiveRoomToPassAround("Live room deleted — ready for a fresh bill.", { startBlank: true });
          } else {
            renderBillsDialogBody();
            showToast(`Deleted live room "${label}".`);
          }
        } catch (err) {
          showToast(formatFriendlyError(err, "Could not delete room."), "warn");
        }
      });
    },
    triggerEl,
    armedLabel
  );
}

function handleToggleClaimsLocked() {
  if (!isLiveMode() || !isViewerTaya()) return;
  if (isLiveWriteBlocked()) {
    showToast("Reconnecting\u2026 please wait.", "warn");
    return;
  }
  const nextLocked = !state.claimsLocked;
  runLockedAction("toggle-claims-locked", async () => {
    try {
      await SessionStore.adapters.cloud.setClaimsLocked(state.liveRoomId, nextLocked);
      state.claimsLocked = nextLocked;
      SoundFX.playClick();
      showToast(nextLocked ? "Claims locked — friends can no longer change items." : "Claims unlocked.");
      render();
    } catch (err) {
      showToast(formatFriendlyError(err, "Could not toggle claim lock."), "warn");
    }
  });
}

async function handleGuestSaveWithGoogle() {
  if (!window.ReceivoCloud) return;
  try {
    showToast("Redirecting to Google to keep your seat\u2026");
    await window.ReceivoCloud.linkGoogleIdentity({ room: state.rawRoomCode || "" });
  } catch (err) {
    showToast(formatFriendlyError(err, "Google account linking is unavailable right now."), "warn");
  }
}

async function openLiveRoomByCode(rawCode) {
  if (!SessionStore.isCloudConfigured()) return;
  pendingJoinLoading = true;
  pendingJoinError = "";
  pendingJoinLookup = { roomCode: rawCode, title: "Connecting to Live Room\u2026", seats: [] };
  render();

  try {
    authUser = await window.ReceivoCloud.ensureAnonymousSession();
    const info = await window.ReceivoCloud.lookupRoomByCode(rawCode);
    if (!info) {
      pendingJoinLookup = null;
      pendingJoinLoading = false;
      showToast(`Live room #RCV-${rawCode} not found or expired.`, "warn");
      render();
      return;
    }

    if (info.myParticipantId || info.isHost) {
      await enterLiveRoom(info.roomId);
      return;
    }

    pendingJoinLookup = info;
    pendingJoinLoading = false;
    render();
  } catch (err) {
    pendingJoinLoading = false;
    pendingJoinError = formatFriendlyError(err, "Could not connect to live room. Check your internet connection.");
    render();
  }
}

async function handleClaimSeat(participantId = null, newName = null) {
  if (!pendingJoinLookup) return;
  pendingJoinLoading = true;
  pendingJoinError = "";
  render();

  try {
    authUser = await window.ReceivoCloud.ensureAnonymousSession();
    const res = await window.ReceivoCloud.claimRoomSeat(
      pendingJoinLookup.roomCode,
      participantId,
      newName
    );
    if (!res || !res.ok) {
      const reasonMap = {
        seat_already_taken: "That seat was just claimed by someone else. Pick another or type your name.",
        duplicate_name: "That name is already on the receipt — tap your seat above instead.",
        invalid_name: "Enter your name (1–40 characters).",
        room_full: "This live room has reached the 40-member limit.",
        room_not_found: "This room is no longer available."
      };
      pendingJoinError = reasonMap[res && res.reason] || "Could not join room.";
      pendingJoinLoading = false;
      const refreshed = await window.ReceivoCloud.lookupRoomByCode(pendingJoinLookup.roomCode);
      if (refreshed) pendingJoinLookup = refreshed;
      render();
      return;
    }

    joinNameDraft = "";
    SoundFX.playWinChime();
    const joinedCode = pendingJoinLookup ? pendingJoinLookup.roomCode : "";
    await enterLiveRoom(res.roomId);
    if (res.needsTayaConfirm) {
      showToast(`Joined #RCV-${joinedCode || state.rawRoomCode}! Ask the Host to confirm Taya handoff.`, "default", 4200);
    } else {
      showToast(`Joined #RCV-${joinedCode || state.rawRoomCode}!`);
    }
  } catch (err) {
    pendingJoinLoading = false;
    pendingJoinError = formatFriendlyError(err, "Could not claim seat.");
    render();
  }
}

function renderClaimSeatStage() {
  const info = pendingJoinLookup;
  if (!info) return "";
  const seats = Array.isArray(info.seats) ? info.seats : [];

  const seatButtonsHtml = seats.length === 0
    ? ""
    : `
      <div class="field-group">
        <span class="field-label">Tap your name to claim your seat</span>
        <ul class="seat-choice-list" id="claimSeatList">
          ${seats.map((seat) => `
            <li>
              <button
                type="button"
                class="seat-choice-btn"
                data-claim-seat-id="${escapeHtml(seat.id)}"
                ${seat.isClaimed || pendingJoinLoading ? "disabled" : ""}
              >
                <span>${seat.isClaimed ? escapeHtml(seat.name) : `I'm ${escapeHtml(seat.name)}`}</span>
                <span class="pill-tag" data-tone="${seat.isClaimed ? "neutral" : seat.isTaya ? "taya" : "libre"}">
                  ${seat.isClaimed ? "Joined" : seat.isTaya ? "Taya Seat" : "Claim"}
                </span>
              </button>
            </li>
          `).join("")}
        </ul>
      </div>
    `;

  return `
    <div class="claim-seat-card">
      <div class="claim-seat-header">
        <span class="stage-eyebrow">LIVE ROOM</span>
        <h1 class="stage-heading">Claim Your Seat</h1>
        <p class="stage-subcopy">Joining <strong class="subcopy-anchor">${escapeHtml(info.title || "Barkada Receipt")}</strong> &middot; no login needed.</p>
      </div>

      ${pendingJoinLoading ? `
        <div class="skeleton-stack" role="status" aria-label="Connecting to live receipt">
          <div class="skeleton-row"></div>
          <div class="skeleton-row"></div>
          <div class="skeleton-row"></div>
        </div>
      ` : seatButtonsHtml}

      <form id="joinNewNameForm" class="field-group" novalidate>
        <label class="field-label" for="joinNewNameInput">Not on the list? Join with your name</label>
        <div class="member-input-row">
          <input
            id="joinNewNameInput"
            class="text-input"
            type="text"
            maxlength="28"
            value="${escapeHtml(joinNameDraft)}"
            placeholder="Your name (e.g. Sam)"
            ${pendingJoinLoading ? "disabled" : ""}
          >
          <button type="submit" class="btn-primary btn-accent" ${pendingJoinLoading ? "disabled" : ""}>Join</button>
        </div>
      </form>

      ${pendingJoinError ? `<p class="field-error" role="alert">${escapeHtml(pendingJoinError)}</p>` : ""}

      <button type="button" id="cancelJoinOfflineBtn" class="btn-ghost">Use Offline Pass-Around Instead</button>
    </div>
  `;
}

function bindClaimSeatEvents() {
  const list = document.getElementById("claimSeatList");
  if (list) {
    list.addEventListener("click", (event) => {
      const btn = event.target.closest("button[data-claim-seat-id]");
      if (!btn || btn.disabled) return;
      handleClaimSeat(btn.dataset.claimSeatId, null);
    });
  }

  const form = document.getElementById("joinNewNameForm");
  const input = document.getElementById("joinNewNameInput");
  if (input) {
    input.addEventListener("input", (e) => { joinNameDraft = e.target.value; });
  }
  if (form) {
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      handleClaimSeat(null, input ? input.value : joinNameDraft);
    });
  }

  const cancelBtn = document.getElementById("cancelJoinOfflineBtn");
  if (cancelBtn) {
    cancelBtn.addEventListener("click", () => leaveLiveRoomToPassAround("Back in offline Pass-Around mode."));
  }
}

function openQrZoomDialog(walletId) {
  const wallet = state.tayaWallets.find((w) => w.id === walletId);
  const safeQr = wallet ? sanitizeDataImageUrl(wallet.qrDataUrl) : "";
  if (!wallet || !safeQr) return;

  const dlg = document.getElementById("qrDialog");
  const titleEl = document.getElementById("qrDialogTitle");
  const subEl = document.getElementById("qrDialogSub");
  const bodyEl = document.getElementById("qrDialogBody");
  if (!dlg || !titleEl || !subEl || !bodyEl) return;

  titleEl.textContent = `Pay via ${wallet.label}`;
  subEl.textContent = wallet.feeTag ? `${wallet.feeTag} · Tap details to copy` : "Show across table to scan";
  bodyEl.innerHTML = `
    <div class="qr-zoom-frame">
      <img class="qr-zoom-img" src="${escapeHtml(safeQr)}" data-qr-storage-path="${escapeHtml(wallet.qrStoragePath || "")}" alt="${escapeHtml(wallet.label)} payment QR code">
      <span class="qr-zoom-details">${escapeHtml(wallet.accountDetails)}</span>
    </div>
    <button type="button" class="btn-primary btn-accent" data-qr-copy="${escapeHtml(wallet.id)}">Copy Account Details</button>
  `;

  if (!dlg.open && typeof dlg.showModal === "function") {
    dlg.showModal();
    if (typeof dlg.focus === "function") {
      dlg.focus({ preventScroll: true });
    }
  }
}

function buildReceiptPngCanvas(calc = calculateShares(state)) {
  const taya = getParticipant(state.tayaId);
  const isBillDone = Boolean(calc.settledReady);
  const unclaimedItems = !isBillDone
    ? state.items.filter((it) => {
        const info = calc.itemBreakdown.get(it.id);
        return info && !info.isFull;
      })
    : [];
  const hasRoundingLine = calc.roundingSurplus >= 0.01;
  const width = 440;
  const lineH = 22;
  const chargeLines =
    1 +
    (calc.totals.taxPercent > 0 ? 1 : 0) +
    (calc.totals.serviceChargePercent > 0 ? 1 : 0) +
    (calc.totals.flatFee > 0 ? 1 : 0) +
    (calc.totals.discountAmount > 0 ? 1 : 0) +
    (hasRoundingLine ? 2 : 0);
  const ruleCount = 4 + (unclaimedItems.length > 0 ? 1 : 0) + (state.tayaWallets.length > 0 ? 1 : 0);
  const totalLines =
    state.items.length +
    chargeLines +
    1 +
    calc.shares.length +
    (unclaimedItems.length > 0 ? 1 + unclaimedItems.length : 0) +
    (state.tayaWallets.length > 0 ? 1 + state.tayaWallets.length : 0);
  const height = Math.max(480, 172 + ruleCount * 32 + totalLines * lineH + 56);
  const dpr = 2;

  const canvas = document.createElement("canvas");
  canvas.width = width * dpr;
  canvas.height = height * dpr;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  ctx.scale(dpr, dpr);
  ctx.fillStyle = "#f8f6f1";
  ctx.fillRect(0, 0, width, height);

  // Top dark & orange accent bars
  ctx.fillStyle = "#151514";
  ctx.fillRect(0, 0, width, 8);
  ctx.fillStyle = "#ea4c1f";
  ctx.fillRect(width - 68, 0, 68, 8);

  let y = 38;
  const padX = 24;
  const rightX = width - padX;

  ctx.fillStyle = "#151514";
  ctx.font = "bold 20px 'Space Grotesk', sans-serif";
  ctx.fillText("RECEIVO", padX, y);
  ctx.font = "600 12px 'IBM Plex Mono', monospace";
  ctx.textAlign = "right";
  ctx.fillText(`#${state.roomCode}`, rightX, y);
  ctx.textAlign = "left";

  y += 22;
  ctx.fillStyle = "#58554e";
  ctx.font = "500 12px 'IBM Plex Mono', monospace";
  ctx.fillText(`${state.title.slice(0, 34)}`, padX, y);
  if (taya) {
    ctx.textAlign = "right";
    ctx.fillText(`TAYA: ${taya.name.toUpperCase()}`, rightX, y);
    ctx.textAlign = "left";
  }

  // Status banner (differentiates pending collection from settled bills)
  y += 14;
  const statusBannerLabel = calc.coveredByPromo
    ? "COVERED BY PROMO \u00B7 \u20B10.00 DUE"
    : calc.hostCovered
      ? "HOST COVERED \u00B7 100% TREATED"
      : calc.needsZeroShareConfirm
        ? `CONFIRM SPLIT \u00B7 ${calc.zeroShareMembers.length} ${calc.zeroShareMembers.length === 1 ? "HAS" : "HAVE"} NO ITEMS`
        : calc.settledReady
          ? "PAID \u2605 THANK YOU \u2605 ALL SETTLED"
          : `PENDING COLLECTION \u00B7 ${formatPeso(calc.tayaLeftToCollect)} LEFT`;
  ctx.fillStyle = isBillDone ? "#e6f5ed" : "#fff1e8";
  ctx.strokeStyle = isBillDone ? "#146c42" : "#b63a10";
  ctx.lineWidth = 1.25;
  ctx.fillRect(padX, y, width - padX * 2, 28);
  ctx.strokeRect(padX, y, width - padX * 2, 28);
  ctx.fillStyle = isBillDone ? "#146c42" : "#9f300c";
  ctx.font = "700 11px 'IBM Plex Mono', monospace";
  ctx.textAlign = "center";
  ctx.fillText(statusBannerLabel, width / 2, y + 18);
  ctx.textAlign = "left";
  y += 28;

  const drawDashedRule = () => {
    y += 14;
    ctx.save();
    ctx.strokeStyle = "rgba(21, 21, 20, 0.25)";
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(padX, y);
    ctx.lineTo(rightX, y);
    ctx.stroke();
    ctx.restore();
    y += 18;
  };

  drawDashedRule();
  ctx.fillStyle = "#151514";
  ctx.font = "600 12px 'IBM Plex Mono', monospace";

  state.items.forEach((item) => {
    const tag = item.splitMode === "shared" ? "[SHRD]" : `[${item.qty}x]`;
    ctx.fillText(`${tag} ${item.name}`.slice(0, 30), padX, y);
    ctx.textAlign = "right";
    ctx.fillText(formatPeso(item.price), rightX, y);
    ctx.textAlign = "left";
    y += lineH;
  });

  drawDashedRule();
  const drawTotalLine = (label, value, color = "#58554e") => {
    ctx.fillStyle = color;
    ctx.fillText(label, padX, y);
    ctx.textAlign = "right";
    ctx.fillText(value, rightX, y);
    ctx.textAlign = "left";
    y += lineH;
  };

  drawTotalLine("SUBTOTAL", formatPeso(calc.totals.billSubtotal));
  if (calc.totals.taxPercent > 0) {
    drawTotalLine(`VAT (${formatNumberInput(calc.totals.taxPercent)}%)`, `+${formatPeso(calc.totals.totalTax)}`);
  }
  if (calc.totals.serviceChargePercent > 0) {
    drawTotalLine(`SERVICE (${formatNumberInput(calc.totals.serviceChargePercent)}%)`, `+${formatPeso(calc.totals.totalService)}`);
  }
  if (calc.totals.flatFee > 0) {
    drawTotalLine("FLAT FEE (EQUAL)", `+${formatPeso(calc.totals.flatFee)}`);
  }
  if (calc.totals.discountAmount > 0) {
    drawTotalLine("PROMO DISCOUNT", `-${formatPeso(calc.totals.discountAmount)}`, "#1d8f58");
  }

  y += 4;
  ctx.fillStyle = "#151514";
  ctx.font = "bold 16px 'IBM Plex Mono', monospace";
  ctx.fillText("GRAND TOTAL", padX, y);
  ctx.textAlign = "right";
  ctx.fillText(formatPeso(calc.totals.grandTotal), rightX, y);
  ctx.textAlign = "left";
  ctx.font = "600 12px 'IBM Plex Mono', monospace";
  if (hasRoundingLine) {
    y += lineH;
    drawTotalLine("ROUNDING SURPLUS", `+${formatPeso(calc.roundingSurplus)}`, "#57534a");
    drawTotalLine("SQUAD SHARES TOTAL", formatPeso(calc.squadSharesTotal), "#151514");
  }

  drawDashedRule();
  ctx.font = "600 12px 'IBM Plex Mono', monospace";
  ctx.fillStyle = "#151514";
  ctx.fillText("SQUAD SHARES", padX, y);
  y += lineH;

  calc.shares.forEach((s) => {
    const badge = getStatusBadgeMeta(s.status).label.toUpperCase();
    const labelSuffix = s.overpaid >= 0.01
      ? `REFUND ${formatPeso(s.overpaid)}`
      : !s.isTaya && !s.isLibre && s.remaining >= 0.01
        ? `${badge} · BAL ${formatPeso(s.remaining)}`
        : badge;
    const amt = s.overpaid >= 0.01 ? `-${formatPeso(s.overpaid)}` : formatPeso(s.totalOwed);
    ctx.fillStyle = s.isTaya ? "#b63a10" : s.status === "settled" || s.isLibre ? "#146c42" : "#151514";
    ctx.fillText(`${s.name} (${labelSuffix})`.slice(0, 34), padX, y);
    ctx.textAlign = "right";
    ctx.fillText(amt, rightX, y);
    ctx.textAlign = "left";
    y += lineH;
  });

  if (unclaimedItems.length > 0) {
    drawDashedRule();
    ctx.fillStyle = "#9f300c";
    ctx.fillText("UNCLAIMED ITEMS", padX, y);
    y += lineH;
    ctx.fillStyle = "#151514";
    unclaimedItems.forEach((item) => {
      const info = calc.itemBreakdown.get(item.id);
      const detail = item.splitMode === "shared"
        ? "Shared (none)"
        : `${info.remainingSlots} slot${info.remainingSlots === 1 ? "" : "s"} left`;
      ctx.fillText(`- ${item.name}`.slice(0, 28), padX, y);
      ctx.textAlign = "right";
      ctx.fillText(detail, rightX, y);
      ctx.textAlign = "left";
      y += lineH;
    });
  }

  if (state.tayaWallets.length > 0) {
    drawDashedRule();
    ctx.fillStyle = "#58554e";
    ctx.fillText("PAYMENT CHANNELS", padX, y);
    y += lineH;
    ctx.fillStyle = "#151514";
    state.tayaWallets.forEach((w) => {
      ctx.fillText(`${w.label}: ${w.accountDetails}`.slice(0, 44), padX, y);
      y += lineH;
    });
  }

  drawDashedRule();
  ctx.fillStyle = isBillDone ? "#146c42" : "#9f300c";
  ctx.font = "700 11px 'IBM Plex Mono', monospace";
  ctx.textAlign = "center";
  ctx.fillText(
    isBillDone
      ? (calc.coveredByPromo
          ? `COVERED BY PROMO · #${state.roomCode}`
          : calc.hostCovered
            ? `HOST COVERED · #${state.roomCode}`
            : `PAID \u2605 THANK YOU \u2605 ALL SETTLED`)
      : `IN PROGRESS \u00B7 #${state.roomCode}`,
    width / 2,
    y + 6
  );
  return canvas;
}

function canvasToPngBlob(canvas) {
  return new Promise((resolve) => {
    if (!canvas || typeof canvas.toBlob !== "function") {
      resolve(null);
      return;
    }
    canvas.toBlob((blob) => resolve(blob || null), "image/png");
  });
}

function canUseNativeShare() {
  return typeof navigator !== "undefined" && typeof navigator.share === "function";
}

async function handleShareSettledReceipt(triggerEl = null) {
  if (!canUseNativeShare()) {
    handleCopyGroupChatSummary(triggerEl);
    return;
  }
  return runLockedAction("share-receipt", async () => {
    const calc = calculateShares(state);
    const shareTitle = `${state.title} (#${state.roomCode})`;
    const isBillDone = Boolean(calc.settledReady);
    const statusSnippet = calc.coveredByPromo
      ? "Covered by promo (\u20B10.00 due)"
      : calc.hostCovered
        ? "Host covered"
        : calc.needsZeroShareConfirm
          ? "Pending zero-share confirmation"
          : isBillDone
            ? "All settled"
            : `Pending collection (${formatPeso(calc.tayaLeftToCollect)} left)`;
    const shortText = `${state.title} (#${state.roomCode}) · Total ${formatPeso(calc.totals.grandTotal)} · ${statusSnippet} via ReceivO`;
    const fullSummary = buildGroupChatSummary(state, calc);
    const filename = `receivo-${state.roomCode.toLowerCase()}.png`;

    try {
      const canvas = buildReceiptPngCanvas(calc);
      const blob = await canvasToPngBlob(canvas);
      if (blob && typeof File === "function" && typeof navigator.canShare === "function") {
        const file = new File([blob], filename, { type: "image/png" });
        if (navigator.canShare({ files: [file] })) {
          await navigator.share({
            files: [file],
            title: shareTitle,
            text: shortText
          });
          SoundFX.playClick();
          showToast("Shared receipt!");
          return;
        }
      }

      await navigator.share({
        title: shareTitle,
        text: fullSummary
      });
      SoundFX.playClick();
      showToast("Shared receipt summary!");
    } catch (err) {
      if (err && err.name === "AbortError") return;
      showToast("Could not open share sheet — use Copy Text or Save PNG.", "warn");
    }
  }, triggerEl);
}

function handleDownloadReceiptPng(triggerEl = null) {
  return runLockedAction("export-png", async () => {
    const calc = calculateShares(state);
    const canvas = buildReceiptPngCanvas(calc);
    if (!canvas) {
      showToast("Canvas export unavailable.", "warn");
      return;
    }

    const filename = `receivo-${state.roomCode.toLowerCase()}.png`;
    const triggerBlobDownload = (blob) => {
      const objUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = objUrl;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(() => URL.revokeObjectURL(objUrl), 5000);
      SoundFX.playClick();
      showToast("Saved thermal receipt image (PNG)!");
    };

    if (typeof canvas.toBlob === "function") {
      const blob = await canvasToPngBlob(canvas);
      if (!blob) {
        showToast("Could not generate receipt PNG.", "warn");
        return;
      }
      triggerBlobDownload(blob);
      return;
    }

    const link = document.createElement("a");
    link.href = canvas.toDataURL("image/png");
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    SoundFX.playClick();
    showToast("Saved thermal receipt image (PNG)!");
  }, triggerEl);
}

function handleQuickCash(participantId) {
  if (!isViewerTaya()) return;
  const calc = calculateShares(state);
  const share = calc.sharesById.get(participantId);
  if (!share || share.isTaya || share.isLibre) return;

  const cashToLog = Math.max(0, Number((share.remaining - share.pendingPaid).toFixed(2)));
  if (cashToLog < 0.01) {
    showToast(`${share.name} has pending payment(s) awaiting review above.`, "warn");
    return;
  }

  if (isLiveMode()) {
    if (isLiveWriteBlocked()) {
      showToast("Reconnecting\u2026 please wait.", "warn");
      return;
    }
    runLockedAction(`quick-cash-${share.id}`, () =>
      window.ReceivoCloud.submitPayment(
        state.liveRoomId,
        share.id,
        cashToLog,
        "Cash",
        "",
        "verified",
        formatTimeHHMM()
      )
        .then(() => {
          SoundFX.playWinChime();
          showToast(`Logged ${formatPeso(cashToLog)} verified cash from ${share.name}.`);
          return refreshLiveRoomSilently(true);
        })
        .catch((err) => showToast(formatFriendlyError(err, "Could not log cash payment."), "warn"))
    );
    return;
  }

  state.payments.push({
    id: makeId("pay"),
    fromParticipantId: share.id,
    amount: cashToLog,
    method: "Cash",
    status: "verified",
    timestamp: formatTimeHHMM()
  });

  const afterCalc = calculateShares(state);
  SoundFX.playWinChime();
  showToast(`Logged ${formatPeso(cashToLog)} verified cash from ${share.name}.`);
  render({ popStamp: afterCalc.settledReady });
}

function handleLogRefund(participantId) {
  if (!isViewerTaya()) return;
  const calc = calculateShares(state);
  const share = calc.sharesById.get(participantId);
  if (!share || share.isTaya || share.isLibre || share.overpaid < 0.01) return;

  const refundAmt = share.overpaid;
  confirmTap(
    `log-refund-${share.id}`,
    `Log ${formatPeso(refundAmt)} refund back to ${share.name}? Tap again to confirm.`,
    () => {
      if (isLiveMode()) {
        if (isLiveWriteBlocked()) {
          showToast("Reconnecting\u2026 please wait.", "warn");
          return;
        }
        runLockedAction(`log-refund-${share.id}`, () =>
          window.ReceivoCloud.logRefund(
            state.liveRoomId,
            share.id,
            refundAmt,
            "Cash",
            "",
            formatTimeHHMM()
          )
            .then((res) => {
              if (!res || !res.ok) {
                showToast("Could not log refund.", "warn");
                return;
              }
              SoundFX.playWinChime();
              showToast(`Logged ${formatPeso(refundAmt)} refund to ${share.name}.`);
              return refreshLiveRoomSilently(true);
            })
            .catch((err) => showToast(formatFriendlyError(err, "Could not log refund."), "warn"))
        );
        return;
      }

      state.payments.push({
        id: makeId("pay"),
        fromParticipantId: share.id,
        kind: "refund",
        amount: refundAmt,
        method: "Cash",
        refNo: "",
        status: "verified",
        timestamp: formatTimeHHMM(),
        reviewedByUserId: null
      });
      const afterCalc = calculateShares(state);
      SoundFX.playWinChime();
      showToast(`Logged ${formatPeso(refundAmt)} refund to ${share.name}.`);
      render({ popStamp: afterCalc.settledReady });
    }
  );
}

async function handleCopyWalletDetails(walletId, triggerEl = null) {
  const wallet = state.tayaWallets.find((w) => w.id === walletId);
  if (!wallet) return;
  const result = await copyTextToClipboard(wallet.accountDetails);
  if (result === "copied") {
    flashButtonCopied(triggerEl, "Copied \u2713");
    showToast(`Copied ${wallet.label} details.`);
  } else if (result === "fallback") {
    showToast("Clipboard blocked — copy from the box.", "warn");
  } else {
    showToast("Could not access clipboard — select and copy manually.", "warn");
  }
}

async function handleCopyNudge(participantId, triggerEl = null) {
  const calc = calculateShares(state);
  const share = calc.sharesById.get(participantId);
  if (!share) return;
  const msg = buildNudgeMessage(share);
  const result = await copyTextToClipboard(msg);
  if (result === "copied") {
    flashButtonCopied(triggerEl, "Copied \u2713");
    showToast(`Copied polite nudge for ${share.name}.`);
  } else if (result === "fallback") {
    showToast("Clipboard blocked — copy nudge from the box.", "warn");
  } else {
    showToast("Clipboard unavailable.", "warn");
  }
}

async function handleCopyGroupChatSummary(triggerEl = null) {
  const calc = calculateShares(state);
  const summaryText = buildGroupChatSummary(state, calc);
  const result = await copyTextToClipboard(summaryText);

  if (result === "fallback") {
    showToast("Clipboard blocked — copy summary from the box.", "warn");
    return;
  }
  if (result !== "copied") {
    showToast("Clipboard unavailable on this browser.", "warn");
    return;
  }

  flashButtonCopied(triggerEl, "Copied \u2713");
  isSummaryCopiedStamp = true;
  if (summaryCopiedTimer) clearTimeout(summaryCopiedTimer);
  renderStamp(true, calc);
  showToast("Group chat summary copied to clipboard!");

  summaryCopiedTimer = setTimeout(() => {
    isSummaryCopiedStamp = false;
    summaryCopiedTimer = null;
    renderStamp(false);
  }, 2600);
}

/* --------------------------------------------------------------------------
   8. Context-Aware Rubber Stamp & Dock Copy
   -------------------------------------------------------------------------- */

function getStampInfo(session, calc = null) {
  const taya = session.participants.find((p) => p.id === session.tayaId);

  if (session.currentStep === "lobby") {
    if (session.participants.length < 2) {
      return { text: "NEED SQUAD", sub: "ADD 2+ FRIENDS", tone: "amber" };
    }
    return { text: "LOBBY READY", sub: `${session.participants.length} IN SQUAD`, tone: "cyan" };
  }

  if (session.currentStep === "roulette") {
    if (taya) {
      return { text: `${taya.name.toUpperCase()} IS TAYA`, sub: "DESIGNATED PAYER", tone: "orange" };
    }
    return {
      text: "PICK TAYA",
      sub: canManageRoulette(session) ? "SPIN OR DIRECT PICK" : "WAITING FOR HOST",
      tone: "amber"
    };
  }

  if (session.currentStep === "taya-entry") {
    return {
      text: "ENCODING BILL",
      sub: session.items.length > 0 ? `${session.items.length} LINE${session.items.length === 1 ? "" : "S"}` : "ADD FIRST ITEM",
      tone: "cyan"
    };
  }

  if (isSummaryCopiedStamp) {
    return { text: "SUMMARY COPIED", sub: "READY TO PASTE", tone: "green" };
  }

  const summary = calc || calculateShares(session);
  if (summary.tayaRefundOwed >= 0.01) {
    return { text: "REFUND DUE", sub: `OWE ${formatPeso(summary.tayaRefundOwed)} BACK`, tone: "cyan" };
  }
  if (summary.coveredByPromo) {
    return { text: "COVERED BY PROMO", sub: "\u20B10.00 DUE", tone: "green" };
  }
  if (summary.hostCovered) {
    return { text: "HOST COVERED", sub: "100% TREATED", tone: "green" };
  }
  if (summary.needsZeroShareConfirm) {
    const n = summary.zeroShareMembers.length;
    return { text: "CONFIRM SPLIT", sub: `${n} ${n === 1 ? "HAS" : "HAVE"} NO ITEMS`, tone: "amber" };
  }
  if (summary.settledReady) {
    return { text: "PAID \u2605 THANK YOU \u2605", sub: "ALL SETTLED", tone: "green" };
  }
  if (summary.totalUnclaimedSlots > 0) {
    return {
      text: `NEEDS ${summary.totalUnclaimedSlots} MORE`,
      sub: summary.totalUnclaimedSlots === 1 ? "UNCLAIMED SERVING" : "UNCLAIMED SERVINGS",
      tone: "amber"
    };
  }
  if (summary.pendingApprovalCount > 0) {
    return { text: `${summary.pendingApprovalCount} PENDING`, sub: "AWAITING TAYA", tone: "amber" };
  }
  return { text: "SETTLING UP", sub: `${summary.settledCount} OF ${summary.payingNonTayaCount} PAID`, tone: "green" };
}

function getDockConfig(session, calc = null) {
  const taya = session.participants.find((p) => p.id === session.tayaId);
  const payers = getPayingMembers(session);

  if (session.currentStep === "lobby") {
    const count = session.participants.length;
    const ready = canEnterStage(session, "roulette");
    return {
      status: count === 0
        ? "Step 1 · Add 2+ friends"
        : count === 1
          ? "Step 1 · Add 1 more friend"
          : `${count} in squad · ${payers.length} paying`,
      actionLabel: ready ? "Pick Taya \u2192" : "Add 2+",
      actionEnabled: ready,
      onAction: () => goToStage("roulette")
    };
  }

  if (session.currentStep === "roulette") {
    if (isSpinning) {
      return {
        status: "Spinning Taya drum...",
        actionLabel: "Spin",
        actionEnabled: false,
        onAction: () => {}
      };
    }

    const ready = canEnterStage(session, "taya-entry");
    if (taya) {
      return {
        status: payers.length === 1
          ? `${taya.name} auto-assigned (sole payer)`
          : `${taya.name} is Taya · ready to encode`,
        actionLabel: "Next \u2192",
        actionEnabled: ready,
        onAction: () => goToStage("taya-entry")
      };
    }

    const canSpin = canManageRoulette(session);
    return {
      status: canSpin
        ? `${payers.length} eligible · spin or direct pick`
        : "Waiting for Host to spin",
      actionLabel: "Spin",
      actionEnabled: canSpin && payers.length >= 2 && !isLiveWriteBlocked(session),
      onAction: () => requestRouletteSpin()
    };
  }

  if (session.currentStep === "taya-entry") {
    const ready = canEnterStage(session, "claiming-settle");
    const totals = computeBillTotals(session);
    return {
      status: session.items.length > 0
        ? `${session.items.length} item${session.items.length === 1 ? "" : "s"} · ${formatPeso(totals.grandTotal)}`
        : "Add at least 1 item to split",
      actionLabel: "Next \u2192",
      actionEnabled: ready,
      onAction: () => goToStage("claiming-settle")
    };
  }

  const summary = calc || calculateShares(session);
  const isBillDone = Boolean(summary.settledReady);
  let settleStatus = `${formatPeso(summary.tayaLeftToCollect)} left to collect`;
  if (summary.tayaRefundOwed >= 0.01) {
    settleStatus = `Owe ${formatPeso(summary.tayaRefundOwed)} refund back`;
  } else if (summary.coveredByPromo) {
    settleStatus = "\u20B10.00 due \u00B7 covered by promo/discount";
  } else if (summary.hostCovered) {
    settleStatus = "Host covered \u00B7 100% treated";
  } else if (summary.needsZeroShareConfirm) {
    const n = summary.zeroShareMembers.length;
    settleStatus = n === 1
      ? `${summary.zeroShareMembers[0].name} has no items`
      : `${n} friends have no items`;
  } else if (summary.settledReady) {
    settleStatus = "Everyone settled \u00B7 receipt ready!";
  } else if (summary.totalUnclaimedSlots > 0) {
    settleStatus = `${summary.totalUnclaimedSlots} unclaimed serving${summary.totalUnclaimedSlots === 1 ? "" : "s"}`;
  } else if (summary.pendingApprovalCount > 0) {
    settleStatus = `${summary.pendingApprovalCount} payment${summary.pendingApprovalCount === 1 ? "" : "s"} pending approval`;
  }

  if (isBillDone) {
    return {
      status: settleStatus,
      actionLabel: "Save PNG",
      actionEnabled: true,
      onAction: () => handleDownloadReceiptPng()
    };
  }

  if (summary.needsZeroShareConfirm) {
    return {
      status: settleStatus,
      actionLabel: "Review Split",
      actionEnabled: true,
      onAction: () => {
        const el = document.getElementById("zeroShareConfirmCard");
        if (el) el.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "start" });
      }
    };
  }

  const viewerShare = summary.sharesById.get(session.activeViewerId);
  if (summary.totalUnclaimedSlots > 0) {
    return {
      status: settleStatus,
      actionLabel: "Claim Items",
      actionEnabled: true,
      onAction: () => {
        const el = document.getElementById("claimItemsList");
        if (el) el.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "start" });
      }
    };
  }

  if (isViewerTaya() && summary.pendingApprovalCount > 0) {
    return {
      status: settleStatus,
      actionLabel: `Review (${summary.pendingApprovalCount})`,
      actionEnabled: true,
      onAction: () => {
        const el = document.getElementById("pendingApprovalsSection");
        if (el) el.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "start" });
      }
    };
  }

  if (viewerShare && !viewerShare.isTaya && !viewerShare.isLibre && viewerShare.remaining >= 0.01) {
    return {
      status: settleStatus,
      actionLabel: "Pay Now",
      actionEnabled: true,
      onAction: () => {
        const el = document.getElementById("repayForm") || document.getElementById("walletsSection");
        if (el) el.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "start" });
      }
    };
  }

  return {
    status: settleStatus,
    actionLabel: "Settling\u2026",
    actionEnabled: false,
    onAction: () => {}
  };
}

/* --------------------------------------------------------------------------
   9. Rendering (Role Bar, Stamp, Stages 1-4B, Gliding Dock)
   -------------------------------------------------------------------------- */

function isSessionSettled(session = state, calc = null) {
  if (!session || !Array.isArray(session.items) || session.items.length === 0) return false;
  const summary = calc || calculateShares(session);
  return Boolean(summary && summary.settledReady);
}

function renderRoleBar(calc = null) {
  const roleBar = document.getElementById("roleBar");
  const roleLabel = document.getElementById("roleLabel");
  const selectWrap = document.getElementById("roleSelectWrap");
  const select = document.getElementById("viewerSelect");
  const liveSeatBadge = document.getElementById("liveSeatBadge");
  const liveStatusPill = document.getElementById("liveStatusPill");
  const liveStatusText = document.getElementById("liveStatusText");
  const goLiveTopBtn = document.getElementById("goLiveTopBtn");
  const inviteRoomBtn = document.getElementById("inviteRoomBtn");
  const muteBtn = document.getElementById("muteBtn");

  const viewer = getParticipant(state.activeViewerId);
  const live = isLiveMode();
  const isSettledOffline = !live && !pendingJoinLookup && isSessionSettled(state, calc);
  const hideViewerSelector = live || state.currentStep === "lobby" || state.participants.length === 0;
  if (roleBar) {
    roleBar.classList.toggle("is-settled-offline", isSettledOffline);
    roleBar.classList.toggle("is-viewer-hidden", !live && hideViewerSelector);
  }
  if (roleLabel) roleLabel.hidden = hideViewerSelector;
  if (selectWrap) selectWrap.hidden = hideViewerSelector;
  if (liveSeatBadge) {
    liveSeatBadge.hidden = !live;
    if (live) {
      const suffix = viewer && viewer.id === state.tayaId ? " (Taya)" : viewer && viewer.isLibre ? " (Libre)" : "";
      liveSeatBadge.textContent = viewer ? `${viewer.name}${suffix}` : "Live Guest";
    }
  }
  if (liveStatusPill && liveStatusText) {
    liveStatusPill.hidden = !live;
    liveStatusPill.dataset.state = liveConnectionStatus;
    liveStatusText.textContent = liveConnectionStatus === "connected" ? "Live" : "Reconnecting\u2026";
  }
  if (goLiveTopBtn) {
    goLiveTopBtn.hidden = live || isSettledOffline || Boolean(pendingJoinLookup) || !SessionStore.isCloudConfigured();
  }
  if (inviteRoomBtn) {
    inviteRoomBtn.hidden = !live;
  }

  if (!live) {
    if (state.participants.length === 0) {
      select.innerHTML = `<option value="">No squad yet</option>`;
      select.disabled = true;
    } else {
      select.disabled = false;
      select.innerHTML = state.participants
        .map((p) => {
          const suffix = p.id === state.tayaId ? " (Taya)" : p.isLibre ? " (Libre)" : "";
          const selected = p.id === state.activeViewerId ? " selected" : "";
          return `<option value="${escapeHtml(p.id)}"${selected}>${escapeHtml(p.name + suffix)}</option>`;
        })
        .join("");
    }
  }

  muteBtn.setAttribute("aria-pressed", String(isMuted));
  muteBtn.setAttribute("aria-label", isMuted ? "Unmute sound effects" : "Mute sound effects");
}

function renderStamp(forcePop = false, calc = null) {
  const stampEl = document.getElementById("rubberStamp");
  const textEl = document.getElementById("rubberStampText");
  const subEl = document.getElementById("rubberStampSub");
  const info = getStampInfo(state, calc);
  const stampKey = `${info.tone}:${info.text}:${info.sub}`;

  stampEl.classList.remove("is-receding");
  stampEl.dataset.tone = info.tone;
  textEl.textContent = info.text;
  if (subEl) subEl.textContent = info.sub || "";

  if (forcePop || (lastStampKey && lastStampKey !== stampKey)) {
    stampEl.classList.remove("is-popping");
    void stampEl.offsetWidth;
    stampEl.classList.add("is-popping");
  }
  lastStampKey = stampKey;
}

function updateDockPillGeometry() {
  const nav = document.getElementById("dockNav");
  if (!nav) return;

  const activeIndex = Math.max(0, STAGES.indexOf(state.currentStep));
  const styles = getComputedStyle(nav);
  const padLeft = parseFloat(styles.paddingLeft) || 4;
  const padRight = parseFloat(styles.paddingRight) || 4;
  const gap = parseFloat(styles.gap) || 4;
  const innerWidth = Math.max(0, nav.clientWidth - padLeft - padRight);
  const count = STAGES.length;
  const activeGrow = window.matchMedia("(max-width: 373px)").matches ? 1.4 : 2.4;

  const totalGrow = activeGrow + (count - 1);
  const available = Math.max(0, innerWidth - gap * (count - 1));
  const inactiveW = available / totalGrow;
  const activeW = inactiveW * activeGrow;
  const x = padLeft + activeIndex * (inactiveW + gap);

  nav.style.setProperty("--pill-x", `${x.toFixed(2)}px`);
  nav.style.setProperty("--pill-w", `${activeW.toFixed(2)}px`);
}

function renderDock(calc = null) {
  const statusEl = document.getElementById("dockStatus");
  const actionBtn = document.getElementById("dockActionBtn");
  const actionLabelEl = document.getElementById("dockActionLabel");
  const dockConfig = getDockConfig(state, calc);

  statusEl.textContent = dockConfig.status;
  actionBtn.disabled = !dockConfig.actionEnabled;
  actionBtn.onclick = dockConfig.onAction;

  if (dockConfig.actionLabel !== lastDockActionLabel) {
    actionLabelEl.textContent = dockConfig.actionLabel;
    actionLabelEl.classList.remove("flow-in");
    void actionLabelEl.offsetWidth;
    actionLabelEl.classList.add("flow-in");
    lastDockActionLabel = dockConfig.actionLabel;
  }

  const tabs = document.querySelectorAll("#dockNav .dock-tab");
  tabs.forEach((tab) => {
    const stage = tab.dataset.stage;
    const isActive = stage === state.currentStep;
    const unlocked = canEnterStage(state, stage);
    tab.setAttribute("aria-selected", String(isActive));
    tab.disabled = !unlocked;
    tab.tabIndex = isActive ? 0 : -1;
  });

  updateDockPillGeometry();
}

function renderLobbyStage() {
  const payers = getPayingMembers();
  const libreCount = state.participants.length - payers.length;
  const live = isLiveMode();
  const canEditLobby = !live || isLiveHost() || isViewerTaya();
  const canAddInLobby = !live || isLiveHost();

  const modeBannerHtml = live
    ? `
      <div class="live-room-bar">
        <div class="go-live-banner-text">
          <span class="go-live-banner-title">Live Room &middot; #${escapeHtml(state.roomCode)}</span>
          <span class="go-live-banner-sub">${state.participants.filter((p) => p.userId).length}/${state.participants.length} joined on phones</span>
        </div>
        <div class="live-room-bar-actions">
          <button type="button" id="openInviteLobbyBtn" class="btn-primary btn-accent btn-micro">Invite QR</button>
          ${isLiveHost() ? `<button type="button" id="deleteLiveLobbyBtn" class="btn-ghost btn-micro btn-danger-ghost" aria-label="Delete Live Room and restart" ${isLiveWriteBlocked() ? "disabled" : ""}>Delete</button>` : ""}
        </div>
      </div>
    `
    : "";

  const quietLiveHintHtml = (!live && SessionStore.isCloudConfigured())
    ? `<p class="lobby-live-hint">Everyone on their own phone? <button type="button" id="goLiveLobbyBtn" class="lobby-live-link">Go Live &rarr;</button></p>`
    : "";

  const lobbySubcopy = state.participants.length === 0
    ? "Add 2+ friends, then tap who paid (Taya)."
    : state.participants.length === 1
      ? "Add 1 more friend to pick who paid (Taya)."
      : "Squad ready. Tag Libre or pick who paid (Taya).";
  const needsMoreFriends = state.participants.length < 2;

  const titleAndForm = `
    <header class="stage-header">
      <div class="stage-header-row">
        <div class="stage-title-stack">
          <span class="stage-eyebrow">01 &middot; SQUAD</span>
          <h1 class="stage-heading">Lobby</h1>
        </div>
        <div class="stage-header-actions">
          <button type="button" id="lobbyHowItWorksBtn" class="how-it-works-pill" aria-label="How ReceivO works">
            <span>How it works</span>
            <span class="how-it-works-mark" aria-hidden="true">?</span>
          </button>
        </div>
      </div>
      <p class="stage-subcopy">${lobbySubcopy}</p>
    </header>
    ${modeBannerHtml}
    <div class="session-title-group">
      <label class="field-label" for="receiptTitleInput">Receipt title</label>
      <input
        id="receiptTitleInput"
        class="title-input"
        type="text"
        maxlength="48"
        value="${state.title === "Barkada Receipt" ? "" : escapeHtml(state.title)}"
        aria-label="Receipt title"
        placeholder="Barkada Receipt"
        ${!canEditLobby ? "readonly" : ""}
      >
    </div>

    ${canAddInLobby ? `
      <form id="addMemberForm" class="member-form" novalidate>
        <label class="field-label" for="memberNameInput">Add a friend</label>
        <div class="member-input-row">
          <input
            id="memberNameInput"
            class="text-input"
            type="text"
            autocomplete="off"
            maxlength="28"
            value="${escapeHtml(memberDraft)}"
            placeholder="Type a friend's name (e.g. Carlo)"
            aria-invalid="${memberFormError ? "true" : "false"}"
            ${memberFormError ? 'aria-describedby="memberFormError"' : ""}
          >
          <button type="submit" id="addMemberBtn" class="btn-primary${needsMoreFriends ? " btn-accent" : ""}" ${isLiveWriteBlocked() ? "disabled" : ""}>+ Add</button>
        </div>
        ${memberFormError ? `<p id="memberFormError" class="field-error" role="alert">${escapeHtml(memberFormError)}</p>` : ""}
      </form>
    ` : ""}
  `;

  if (state.participants.length === 0) {
    const recentList = SessionStore.loadRecent();
    const recentHtml = recentList.length > 0
      ? `
        <div class="recent-receipts-box">
          <div class="squad-meta-row">
            <span>Recent receipts (${recentList.length})</span>
            <span>Auto-saved</span>
          </div>
          <ul class="recent-receipts-list" id="recentReceiptsList">
            ${recentList.map((entry) => `
              <li class="recent-receipt-row">
                <div class="recent-receipt-meta">
                  <span class="recent-receipt-title">${escapeHtml(entry.title || "Barkada Receipt")}</span>
                  <span class="recent-receipt-sub">#${escapeHtml(entry.roomCode || "RCV")} &middot; ${entry.participantCount || 0} pax &middot; ${formatPeso(entry.grandTotal || 0)}</span>
                </div>
                <div class="recent-receipt-actions">
                  <button type="button" class="btn-ghost btn-micro" data-recent-id="${escapeHtml(entry.id)}">Restore</button>
                  <button type="button" class="btn-ghost btn-micro btn-danger-ghost recent-receipt-del" data-recent-delete-id="${escapeHtml(entry.id)}" aria-label="Delete saved receipt">&times;</button>
                </div>
              </li>
            `).join("")}
          </ul>
        </div>
      `
      : "";

    return `
      ${titleAndForm}
      <div class="empty-slip is-compact">
        <h2>No friends added yet</h2>
        <p>Type a name above and tap <strong>+ Add</strong>.</p>
        ${recentHtml}
      </div>
      ${quietLiveHintHtml}
    `;
  }

  const rows = state.participants
    .map((p) => {
      const isTaya = p.id === state.tayaId;
      const variant = isTaya ? "taya" : p.isLibre ? "libre" : "default";
      const isMeLive = live && authUser && p.userId === authUser.id;
      const canReleaseLive = live && isLiveHost() && Boolean(p.userId) && !isMeLive;
      const canRemoveRow = !live || (isLiveHost() && !isMeLive);

      return `
        <li class="roster-row">
          <div class="roster-person">
            <span class="avatar-chip" data-variant="${variant}" aria-hidden="true">${escapeHtml(getInitials(p.name))}</span>
            <span class="roster-name">${escapeHtml(p.name)}${isMeLive ? " (You)" : ""}</span>
            ${isTaya ? `<span class="pill-tag" data-tone="taya">Taya</span>` : ""}
            ${live ? `<span class="pill-tag" data-tone="${p.userId ? "libre" : "neutral"}">${p.userId ? "Joined" : "Open"}</span>` : ""}
          </div>
          <div class="roster-actions">
            ${canReleaseLive ? `<button type="button" class="btn-ghost btn-micro" data-action="release-seat" data-id="${escapeHtml(p.id)}" title="Release seat so friend can re-claim">Release</button>` : ""}
            ${canEditLobby ? `
              <button
                type="button"
                class="libre-toggle"
                data-action="toggle-libre"
                data-id="${escapeHtml(p.id)}"
                aria-pressed="${p.isLibre ? "true" : "false"}"
                aria-label="${p.isLibre ? `Remove Libre status from ${escapeHtml(p.name)}` : `Mark ${escapeHtml(p.name)} as Birthday or Libre`}"
                title="Birthday / Libre: their share is split by the paying squad"
                ${isLiveWriteBlocked() ? "disabled" : ""}
              >
                <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path d="M8 2.2L9.45 5.45L13 5.85L10.35 8.2L11.1 11.7L8 9.9L4.9 11.7L5.65 8.2L3 5.85L6.55 5.45L8 2.2Z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" ${p.isLibre ? 'fill="currentColor"' : ""}/>
                </svg>
                <span>Libre</span>
              </button>
            ` : ""}
            ${canRemoveRow ? `
              <button
                type="button"
                class="remove-member-btn"
                data-action="remove-member"
                data-id="${escapeHtml(p.id)}"
                aria-label="Remove ${escapeHtml(p.name)}"
                title="Remove ${escapeHtml(p.name)}"
                ${isLiveWriteBlocked() ? "disabled" : ""}
              >
                <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path d="M4.5 4.5L11.5 11.5M11.5 4.5L4.5 11.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
                </svg>
              </button>
            ` : ""}
          </div>
        </li>
      `;
    })
    .join("");

  const metaSummary = state.participants.length < 2
    ? `<span>1 member · add 1 more</span><span>Min 2 required</span>`
    : `<span>${state.participants.length} in squad</span><span>${payers.length} paying${libreCount > 0 ? ` · ${libreCount} libre` : ""}</span>`;

  return `
    ${titleAndForm}
    <div class="squad-meta-row">${metaSummary}</div>
    <ul class="roster-list" id="lobbyRoster">${rows}</ul>
    ${quietLiveHintHtml}
  `;
}

function renderRouletteStage() {
  const payers = getPayingMembers();
  const libreMembers = state.participants.filter((p) => p.isLibre);
  const currentTaya = getParticipant(state.tayaId);

  const libreNoteHtml = libreMembers.length > 0
    ? `
      <div class="libre-exempt-note">
        <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M8 2.2L9.45 5.45L13 5.85L10.35 8.2L11.1 11.7L8 9.9L4.9 11.7L5.65 8.2L3 5.85L6.55 5.45L8 2.2Z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" fill="currentColor"/>
        </svg>
        <span>Libre (exempt from Taya): <strong>${escapeHtml(libreMembers.map((m) => m.name).join(", "))}</strong></span>
      </div>
    `
    : "";

  if (payers.length === 1) {
    const sole = payers[0];
    return `
      <header class="stage-header">
        <div class="stage-header-row">
          <div class="stage-title-stack">
            <span class="stage-eyebrow">02 &middot; TAYA</span>
            <h1 class="stage-heading">Taya Assigned</h1>
          </div>
        </div>
        <p class="stage-subcopy">Only 1 payer &mdash; auto-assigned as Taya.</p>
      </header>

      <div class="roulette-drum">
        <div class="drum-window is-crowned" id="drumWindow">
          <svg class="drum-notch drum-notch-left" viewBox="0 0 10 12" fill="currentColor" aria-hidden="true"><path d="M0 0L10 6L0 12Z"/></svg>
          <svg class="drum-notch drum-notch-right" viewBox="0 0 10 12" fill="currentColor" aria-hidden="true"><path d="M10 0L0 6L10 12Z"/></svg>
          <div class="drum-candidate" id="drumCandidate">
            <span class="avatar-chip" id="drumAvatar" data-variant="taya" aria-hidden="true">${escapeHtml(getInitials(sole.name))}</span>
            <span class="drum-name" id="drumName">${escapeHtml(sole.name)}</span>
          </div>
          <span class="drum-caption" id="drumCaption">SOLE PAYER · AUTO-ASSIGNED TAYA</span>
        </div>
        <button type="button" id="goToEncodeBtn" class="btn-primary btn-accent drum-spin-btn">Encode Receipt &rarr;</button>
      </div>

      ${libreNoteHtml}
    `;
  }

  const displayCandidate = currentTaya || payers[0];
  const isCrowned = Boolean(currentTaya);
  const tayaAutoLocked = isTayaPickerLocked(state);
  const isBillSettled = isSessionSettled(state);
  const tayaBlocked = isBillSettled || isTayaRerollBlocked(state);
  const isRouletteController = canManageRoulette(state);
  const canManageTaya = isRouletteController && !isLiveWriteBlocked();
  const drumCaption = isBillSettled
    ? "BILL SETTLED · TAYA FINALIZED"
    : tayaBlocked
      ? "TAYA LOCKED · SETTLING IN PROGRESS"
      : tayaAutoLocked
        ? "REROLL UNLOCKED · READY TO SPIN"
        : isCrowned
          ? "CROWNED TAYA"
          : `${payers.length} ELIGIBLE PAYERS · READY`;

  const canOperateRoulette = !tayaBlocked && canManageTaya;
  const canDirectPick = !tayaBlocked && canManageTaya;
  const directPickButtons = isRouletteController
    ? payers
        .map((p) => {
          const selected = p.id === state.tayaId;
          return `
            <button
              type="button"
              class="pick-btn"
              data-action="direct-pick"
              data-id="${escapeHtml(p.id)}"
              aria-pressed="${selected ? "true" : "false"}"
              ${!canDirectPick ? "disabled" : ""}
            >
              <span class="avatar-chip" data-variant="${selected ? "taya" : "default"}" aria-hidden="true">${escapeHtml(getInitials(p.name))}</span>
              <span class="pick-btn-name">${escapeHtml(p.name)}</span>
              ${selected ? `<span class="pill-tag" data-tone="taya">Taya</span>` : ""}
            </button>
          `;
        })
        .join("")
    : "";

  const lockBannerHtml = tayaAutoLocked || isBillSettled
    ? `
      <div class="taya-locked-banner ${!tayaBlocked ? "is-unlocked" : ""}" role="status">
        <div class="taya-locked-info">
          <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <rect x="3.2" y="7.2" width="9.6" height="6.6" rx="1.5" stroke="currentColor" stroke-width="1.45"/>
            <path d="${tayaBlocked ? "M5.4 7.2V5.3a2.6 2.6 0 0 1 5.2 0v1.9" : "M5.4 7.2V5.3a2.6 2.6 0 0 1 4.9-1.2"}" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"/>
          </svg>
          <span>${isBillSettled
            ? `<strong>${escapeHtml(displayCandidate.name)}</strong> is finalized as Taya (bill settled).`
            : tayaBlocked
              ? `<strong>${escapeHtml(displayCandidate.name)}</strong> is locked while settling.`
              : hasActivePayments(state)
                ? `Reroll unlocked — changing Taya clears existing payments.`
                : `Reroll unlocked — spin or pick a new Taya.`
          }</span>
        </div>
        ${!isBillSettled && canManageTaya ? `
          <button type="button" id="toggleTayaRerollLockBtn" class="btn-ghost btn-micro">
            ${tayaBlocked ? "Unlock Reroll" : "Re-Lock"}
          </button>
        ` : ""}
      </div>
    `
    : "";

  const subcopyHtml = isBillSettled
    ? "Bill settled &mdash; Taya is finalized."
    : tayaBlocked
      ? (isRouletteController ? "Locked while settling. Tap Unlock Reroll to switch." : "Locked while settling.")
      : !isRouletteController
        ? (isCrowned ? `${escapeHtml(currentTaya.name)} is the Taya.` : "Waiting for Host to spin.")
        : isLiveWriteBlocked()
          ? "Reconnecting&hellip; please wait."
          : "Spin or tap who fronted the bill.";

  const showUnpickedPlaceholder = !isRouletteController && !isCrowned;
  const drumCandidateHtml = showUnpickedPlaceholder
    ? `<span class="drum-name" id="drumName">Not picked yet</span>`
    : `
      <span class="avatar-chip" id="drumAvatar" data-variant="${isCrowned ? "taya" : "default"}" aria-hidden="true">${escapeHtml(getInitials(displayCandidate.name))}</span>
      <span class="drum-name" id="drumName">${escapeHtml(displayCandidate.name)}</span>
    `;

  const spinButtonHtml = isRouletteController
    ? `
      <button type="button" id="spinDrumBtn" class="btn-primary btn-accent drum-spin-btn" ${!canOperateRoulette ? "disabled" : ""}>
        ${tayaBlocked ? "Taya Locked" : isCrowned ? "Spin Again" : "Spin the Drum"}
      </button>
    `
    : "";

  const directPickSectionHtml = isRouletteController
    ? `
      <div class="direct-pick-section">
        <span class="field-label">${tayaBlocked ? "Squad payers (locked while settling)" : "Or 1-tap direct pick"}</span>
        <div class="direct-pick-grid" id="directPickGrid">
          ${directPickButtons}
        </div>
      </div>
    `
    : "";

  return `
    <header class="stage-header">
      <div class="stage-header-row">
        <div class="stage-title-stack">
          <span class="stage-eyebrow">02 &middot; TAYA</span>
          <h1 class="stage-heading">${tayaBlocked ? "Taya Locked" : "Pick the Taya"}</h1>
        </div>
      </div>
      <p class="stage-subcopy">${subcopyHtml}</p>
    </header>

    ${lockBannerHtml}

    <div class="roulette-drum">
      <div class="drum-window ${isCrowned ? "is-crowned" : ""}" id="drumWindow">
        <svg class="drum-notch drum-notch-left" viewBox="0 0 10 12" fill="currentColor" aria-hidden="true"><path d="M0 0L10 6L0 12Z"/></svg>
        <svg class="drum-notch drum-notch-right" viewBox="0 0 10 12" fill="currentColor" aria-hidden="true"><path d="M10 0L0 6L10 12Z"/></svg>
        <div class="drum-candidate" id="drumCandidate">
          ${drumCandidateHtml}
        </div>
        <span class="drum-caption" id="drumCaption">${escapeHtml(drumCaption)}</span>
      </div>

      ${spinButtonHtml}
    </div>

    ${directPickSectionHtml}

    ${libreNoteHtml}
  `;
}

function renderPendingTayaHandoffBannerHtml() {
  if (!isLiveMode() || !isLiveHost() || !state.tayaId) return "";
  const designatedTaya = getParticipant(state.tayaId);
  if (!designatedTaya || !designatedTaya.userId || state.tayaUid === designatedTaya.userId) return "";
  return `
    <div class="taya-handoff-banner" role="status">
      <div class="go-live-banner-text">
        <span class="go-live-banner-title">${escapeHtml(designatedTaya.name)} joined as Taya</span>
        <span class="go-live-banner-sub">Tap to hand over encoding &amp; payment approvals.</span>
      </div>
      <button type="button" id="inlineTayaHandoffBtn" class="btn-primary btn-accent btn-micro" ${isLiveWriteBlocked() ? "disabled" : ""}>Confirm Handoff</button>
    </div>
  `;
}

function renderEditSquadButtonHtml(variant = "encode") {
  const count = state.participants.length;
  const usersSvg = `<svg class="squad-trigger-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>`;
  const disabledAttr = isLiveWriteBlocked() ? "disabled" : "";
  if (variant === "settle") {
    const pencilSvg = `<svg class="squad-trigger-pencil" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 3a2.85 2.85 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>`;
    return `<button type="button" id="openSquadModalBtn" class="btn-ghost btn-micro squad-trigger-btn squad-trigger-compact" aria-label="Edit or add squad participants (${count})" ${disabledAttr}>${usersSvg}<span>Squad (<span class="tabular-count">${count}</span>)</span>${pencilSvg}</button>`;
  }
  return `<button type="button" id="openSquadModalBtn" class="btn-ghost btn-micro squad-trigger-btn" aria-label="Edit or add squad participants (${count})" ${disabledAttr}>${usersSvg}<span>Edit Squad (<span class="tabular-count">${count}</span>)</span></button>`;
}

function renderTayaEntryStage() {
  const taya = getParticipant(state.tayaId);
  const tayaName = taya ? taya.name : "Taya";
  const canEdit = isViewerTaya();
  const showManageSquad = canManageSquad();
  const totals = computeBillTotals(state);
  const handoffBannerHtml = renderPendingTayaHandoffBannerHtml();
  const squadBtnHtml = showManageSquad ? renderEditSquadButtonHtml("encode") : "";

  const itemsListHtml = state.items.length === 0
    ? `
      <div class="empty-slip">
        <div class="empty-slip-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none">
            <path d="M5 4H19V20L16.2 18.2L13.4 20L10.6 18.2L7.8 20L5 18.2V4Z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/>
            <path d="M12 8.5V14.5M9 11.5H15" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>
          </svg>
        </div>
        <h2>No items encoded yet</h2>
        <p>${canEdit ? "Add dishes above to unlock Claim &amp; Settle." : `Waiting for ${escapeHtml(tayaName)} to add items.`}</p>
      </div>
    `
    : `
      <div class="encoded-section">
        <div class="squad-meta-row">
          <span>Encoded lines (${state.items.length})</span>
          <span>${formatPeso(totals.billSubtotal)}</span>
        </div>
        <ul class="encoded-list" id="encodedItemsList">
          ${state.items.map((item) => {
            const isShared = item.splitMode === "shared";
            const beingEdited = canEdit && editingItemId === item.id;
            const submeta = isShared
              ? "Shared platter \u00B7 split equally"
              : `${item.qty} slot${item.qty === 1 ? "" : "s"} \u00B7 ${formatPeso(roundUpCentavo(item.price / Math.max(1, item.qty)))} / slot`;

            return `
              <li class="encoded-row ${beingEdited ? "is-being-edited" : ""}">
                <div class="encoded-main">
                  <div class="encoded-name-line">
                    <span class="encoded-name">${escapeHtml(item.name)}</span>
                    <span class="pill-tag" data-tone="${isShared ? "libre" : "neutral"}">${isShared ? "Shared" : `${item.qty}x Qty`}</span>
                  </div>
                  <span class="encoded-submeta">${escapeHtml(submeta)}</span>
                </div>
                <div class="encoded-right">
                  <span class="encoded-price">${formatPeso(item.price)}</span>
                  ${canEdit ? `
                    <div class="encoded-actions">
                      <button type="button" class="btn-ghost" data-action="edit-item" data-id="${escapeHtml(item.id)}">Edit</button>
                      <button type="button" class="btn-ghost btn-danger-ghost" data-action="delete-item" data-id="${escapeHtml(item.id)}" aria-label="Delete ${escapeHtml(item.name)}">Delete</button>
                    </div>
                  ` : ""}
                </div>
              </li>
            `;
          }).join("")}
        </ul>
      </div>
    `;

  if (!canEdit) {
    const waitingCopy = isLiveMode()
      ? (state.tayaId && state.myParticipantId === state.tayaId && authUser && state.tayaUid !== authUser.id)
        ? `You were picked as Taya! Ask the Host to tap <strong>Confirm Handoff</strong> so you can encode items.`
        : `Waiting for <strong>${escapeHtml(tayaName)}</strong> to finish encoding&hellip; Items appear here live as they&apos;re added.`
      : `Waiting for <strong>${escapeHtml(tayaName)}</strong> to finish encoding... Switch <strong>Viewing as</strong> above if you are ${escapeHtml(tayaName)}.`;

    return `
      <header class="stage-header">
        <div class="stage-header-row">
          <div class="stage-title-stack">
            <span class="stage-eyebrow">03 &middot; ENCODE</span>
            <h1 class="stage-heading">Receipt Preview</h1>
          </div>
          ${squadBtnHtml ? `<div class="stage-header-actions">${squadBtnHtml}</div>` : ""}
        </div>
        <p class="stage-subcopy">Only Taya can edit items and charges.</p>
      </header>

      ${handoffBannerHtml}

      <div class="waiting-banner" role="status">
        <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <circle cx="10" cy="10" r="7.2" stroke="currentColor" stroke-width="1.6"/>
          <path d="M10 6.2V10.3L12.7 11.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
        <span>${waitingCopy}</span>
      </div>

      ${itemsListHtml}

      ${state.items.length > 0 ? `
        <div class="totals-ledger" id="encodeTotalsLedger">
          ${renderTotalsLedgerHtml(totals)}
        </div>
      ` : ""}
    `;
  }

  const isEditing = Boolean(editingItemId);
  const isSharedDraft = itemDraft.splitMode === "shared";
  const isPercentDiscount = state.discountType === "percent";

  const slotHintText = isSharedDraft
    ? "Split equally among everyone who joins."
    : Number(itemDraft.price) > 0
      ? `${Math.max(1, Math.floor(Number(itemDraft.qty) || 1))} slot${Math.max(1, Math.floor(Number(itemDraft.qty) || 1)) === 1 ? "" : "s"} \u00B7 ${formatPeso(roundUpCentavo(Number(itemDraft.price) / Math.max(1, Math.floor(Number(itemDraft.qty) || 1))))} / slot`
      : "Total line price for all slots.";

  return `
    <header class="stage-header">
      <div class="stage-header-row">
        <div class="stage-title-stack">
          <span class="stage-eyebrow">03 &middot; ENCODE</span>
          <h1 class="stage-heading">Encode Receipt</h1>
        </div>
        ${squadBtnHtml ? `<div class="stage-header-actions">${squadBtnHtml}</div>` : ""}
      </div>
      <p class="stage-subcopy">Add dishes, then optional fees or promos.</p>
    </header>

    ${handoffBannerHtml}

    <form id="itemForm" class="encode-card ${isEditing ? "is-editing" : ""}" novalidate>
      <div class="encode-card-header">
        <h2 class="encode-card-title">${isEditing ? "Edit encoded item" : "Add receipt item"}</h2>
        ${isEditing ? `<span class="pill-tag" data-tone="taya">Editing</span>` : ""}
      </div>

      <div class="segmented-control" role="group" aria-label="Split mode">
        <button
          type="button"
          class="segmented-btn"
          data-mode="qty"
          aria-pressed="${!isSharedDraft ? "true" : "false"}"
        >
          <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <rect x="2.2" y="2.2" width="4.8" height="4.8" rx="1" stroke="currentColor" stroke-width="1.4"/>
            <rect x="9" y="2.2" width="4.8" height="4.8" rx="1" stroke="currentColor" stroke-width="1.4"/>
            <rect x="2.2" y="9" width="4.8" height="4.8" rx="1" stroke="currentColor" stroke-width="1.4"/>
            <rect x="9" y="9" width="4.8" height="4.8" rx="1" stroke="currentColor" stroke-width="1.4"/>
          </svg>
          <span>Qty Slots</span>
        </button>
        <button
          type="button"
          class="segmented-btn"
          data-mode="shared"
          aria-pressed="${isSharedDraft ? "true" : "false"}"
        >
          <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <circle cx="8" cy="8" r="5.6" stroke="currentColor" stroke-width="1.4"/>
            <path d="M8 2.4V13.6M2.4 8H13.6" stroke="currentColor" stroke-width="1.3"/>
          </svg>
          <span>Shared Platter</span>
        </button>
      </div>

      <div class="field-group">
        <label class="field-label" for="itemNameInput">Item name</label>
        <input
          id="itemNameInput"
          class="text-input"
          type="text"
          autocomplete="off"
          maxlength="48"
          value="${escapeHtml(itemDraft.name)}"
          placeholder="${isSharedDraft ? "e.g. Crispy Pata Platter" : "e.g. Sizzling Pork Sisig"}"
          aria-invalid="${itemFormError ? "true" : "false"}"
          ${itemFormError ? 'aria-describedby="itemFormError"' : ""}
        >
      </div>

      <div class="${isSharedDraft ? "field-group" : "field-row-split"}">
        ${!isSharedDraft ? `
          <div class="field-group">
            <label class="field-label" for="itemQtyInput">Qty</label>
            <input
              id="itemQtyInput"
              class="text-input num"
              type="number"
              min="1"
              max="${MAX_ITEM_QTY}"
              step="1"
              inputmode="numeric"
              value="${escapeHtml(itemDraft.qty)}"
            >
            ${qtyValidationNote ? `<p id="qtyValidationNote" class="field-note" role="status">${escapeHtml(qtyValidationNote)}</p>` : ""}
          </div>
        ` : ""}
        <div class="field-group">
          <label class="field-label" for="itemPriceInput">${isSharedDraft ? "Platter price" : "Line total"}</label>
          <div class="input-with-unit has-prefix">
            <span class="input-unit input-unit-prefix" aria-hidden="true">\u20B1</span>
            <input
              id="itemPriceInput"
              class="text-input"
              type="number"
              min="0.01"
              max="${MAX_ITEM_PRICE}"
              step="0.01"
              inputmode="decimal"
              value="${escapeHtml(itemDraft.price)}"
              placeholder="0.00"
            >
          </div>
        </div>
      </div>

      <p class="field-hint" id="itemSlotHint">${escapeHtml(slotHintText)}</p>
      ${itemFormError ? `<p id="itemFormError" class="field-error" role="alert">${escapeHtml(itemFormError)}</p>` : ""}

      <div class="form-actions">
        <button type="submit" class="btn-primary ${isEditing ? "btn-accent" : ""}">
          ${isEditing ? "Save Changes" : "Add Item"}
        </button>
        ${isEditing ? `<button type="button" id="cancelEditBtn" class="btn-ghost">Cancel</button>` : ""}
      </div>
    </form>

    ${itemsListHtml}

    <section class="charges-panel" aria-label="Tax, service charge, and promo">
      <div class="field-row-even">
        <div class="field-group">
          <label class="field-label" for="taxPercentInput">VAT / Tax</label>
          <div class="input-with-unit has-suffix">
            <input
              id="taxPercentInput"
              class="text-input"
              type="number"
              min="0"
              max="100"
              step="0.1"
              inputmode="decimal"
              value="${escapeHtml(formatNumberInput(state.taxPercent))}"
            >
            <span class="input-unit input-unit-suffix" aria-hidden="true">%</span>
          </div>
          <p class="field-hint">0% if menu is VAT-inclusive.</p>
          ${taxValidationNote ? `<p id="taxValidationNote" class="field-note" role="status">${escapeHtml(taxValidationNote)}</p>` : ""}
        </div>

        <div class="field-group">
          <label class="field-label" for="servicePercentInput">Service Charge</label>
          <div class="input-with-unit has-suffix">
            <input
              id="servicePercentInput"
              class="text-input"
              type="number"
              min="0"
              max="100"
              step="0.1"
              inputmode="decimal"
              value="${escapeHtml(formatNumberInput(state.serviceChargePercent))}"
            >
            <span class="input-unit input-unit-suffix" aria-hidden="true">%</span>
          </div>
          ${serviceValidationNote ? `<p id="serviceValidationNote" class="field-note" role="status">${escapeHtml(serviceValidationNote)}</p>` : ""}
        </div>
      </div>

      <div class="field-group">
        <label class="field-label" for="flatFeeInput">Flat Fee (Delivery / Tip)</label>
        <div class="input-with-unit has-prefix">
          <span class="input-unit input-unit-prefix" aria-hidden="true">\u20B1</span>
          <input
            id="flatFeeInput"
            class="text-input"
            type="number"
            min="0"
            max="${MAX_ITEM_PRICE}"
            step="0.01"
            inputmode="decimal"
            value="${escapeHtml(formatNumberInput(state.flatFee))}"
            placeholder="0.00"
          >
        </div>
        <p class="field-hint">Split among paying members only.</p>
        ${flatFeeValidationNote ? `<p id="flatFeeValidationNote" class="field-note" role="status">${escapeHtml(flatFeeValidationNote)}</p>` : ""}
      </div>

      <div class="field-group">
        <label class="field-label" for="discountValueInput">Promo / Discount</label>
        <div class="promo-row">
          <div class="input-with-unit ${isPercentDiscount ? "has-suffix" : "has-prefix"}">
            ${!isPercentDiscount ? `<span class="input-unit input-unit-prefix" aria-hidden="true">\u20B1</span>` : ""}
            <input
              id="discountValueInput"
              class="text-input"
              type="number"
              min="0"
              max="${isPercentDiscount ? "100" : MAX_ITEM_PRICE}"
              step="0.01"
              inputmode="decimal"
              value="${escapeHtml(formatNumberInput(state.discountValue))}"
            >
            ${isPercentDiscount ? `<span class="input-unit input-unit-suffix" aria-hidden="true">%</span>` : ""}
          </div>

          <div class="segmented-control promo-type-toggle" role="group" aria-label="Discount type">
            <button
              type="button"
              class="segmented-btn"
              data-discount-type="fixed"
              aria-pressed="${!isPercentDiscount ? "true" : "false"}"
              aria-label="Fixed peso discount"
            >\u20B1</button>
            <button
              type="button"
              class="segmented-btn"
              data-discount-type="percent"
              aria-pressed="${isPercentDiscount ? "true" : "false"}"
              aria-label="Percentage discount"
            >%</button>
          </div>
        </div>
        ${discountValidationNote ? `<p id="discountValidationNote" class="field-note" role="status">${escapeHtml(discountValidationNote)}</p>` : ""}
      </div>
    </section>

    <div class="totals-ledger" id="encodeTotalsLedger">
      ${renderTotalsLedgerHtml(totals)}
    </div>

    <form id="quickEqualForm" class="quick-split-card" novalidate>
      <label class="field-label" for="quickEqualInput">Quick Equal Split</label>
      <div class="quick-split-row">
        <div class="input-with-unit has-prefix">
          <span class="input-unit input-unit-prefix" aria-hidden="true">\u20B1</span>
          <input
            id="quickEqualInput"
            class="text-input"
            type="number"
            min="0.01"
            max="${MAX_ITEM_PRICE}"
            step="0.01"
            inputmode="decimal"
            value="${escapeHtml(quickEqualDraft)}"
            placeholder="0.00"
          >
        </div>
        <button type="submit" class="btn-ghost">Split Equally</button>
      </div>
    </form>
  `;
}

function renderGuestUpgradeStripHtml() {
  if (!isLiveMode() || !authUser || !window.ReceivoCloud || !window.ReceivoCloud.isAnonymousUser(authUser)) {
    return "";
  }
  return `
    <div class="guest-upgrade-strip">
      <span class="guest-upgrade-copy">Save this receipt &amp; your wallets — keeps your exact seat.</span>
      <button type="button" id="guestUpgradeCardBtn" class="btn-save-google">Save with Google</button>
    </div>
  `;
}

function renderPersonalShareCard(calc) {
  const viewerShare = calc.sharesById.get(state.activeViewerId);
  if (!viewerShare) return "";

  const taya = getParticipant(state.tayaId);
  const tayaName = taya ? taya.name : "Taya";

  if (viewerShare.isTaya) {
    const pillTone = calc.settledReady
      ? "settled"
      : calc.needsZeroShareConfirm || calc.totalUnclaimedSlots > 0
        ? "amber"
        : "taya";
    const pillText = calc.coveredByPromo
      ? "Promo Covered"
      : calc.hostCovered
        ? "Host Covered"
        : calc.needsZeroShareConfirm
          ? "Confirm Split"
          : calc.settledReady
            ? "All Settled"
            : calc.totalUnclaimedSlots > 0
              ? `Needs ${calc.totalUnclaimedSlots}`
              : "Taya Host";

    const expectedTotal = calc.tayaTotalExpected;
    const verifiedPct = expectedTotal > 0
      ? Math.min(100, Math.round((calc.tayaVerifiedCollected / expectedTotal) * 100))
      : calc.hostCovered ? 100 : 0;
    const pendingSum = calc.shares
      .filter((s) => !s.isTaya && !s.isLibre)
      .reduce((sum, s) => sum + Math.min(s.remaining, s.pendingPaid), 0);
    const pendingPct = expectedTotal > 0
      ? Math.min(100 - verifiedPct, Math.round((pendingSum / expectedTotal) * 100))
      : 0;
    const progressBarHtml = expectedTotal > 0
      ? `
        <div class="settlement-progress">
          <div class="settlement-progress-track" role="progressbar" aria-valuenow="${verifiedPct}" aria-valuemin="0" aria-valuemax="100" aria-label="Squad collection progress">
            <div class="settlement-progress-verified" style="width:${verifiedPct}%"></div>
            ${pendingPct > 0 ? `<div class="settlement-progress-pending" style="width:${pendingPct}%"></div>` : ""}
          </div>
          <div class="settlement-progress-meta">
            <span>${verifiedPct}% collected${pendingPct > 0 ? ` · +${pendingPct}% pending` : ""}</span>
            <span>${calc.settledCount}/${calc.payingNonTayaCount} settled</span>
          </div>
        </div>
      `
      : "";

    return `
      <section id="personalShareCard" class="summary-card" aria-label="Taya collection summary">
        <div class="summary-card-top">
          <span class="summary-card-label">Left to collect (${escapeHtml(viewerShare.name)})</span>
          <span class="summary-card-pill" data-tone="${pillTone}">${escapeHtml(pillText)}</span>
        </div>
        <p class="summary-card-amount">${formatPesoHeadlineHtml(calc.tayaLeftToCollect)}</p>
        ${progressBarHtml}
        <hr class="summary-card-rule">
        <div class="summary-breakdown">
          <div class="summary-breakdown-row">
            <span>Receipt grand total</span>
            <strong>${formatPeso(calc.totals.grandTotal)}</strong>
          </div>
          <div class="summary-breakdown-row">
            <span>Your own share${viewerShare.libreAdjustment > 0.005 ? " (incl. Libre)" : ""}</span>
            <strong>${formatPeso(viewerShare.totalOwed)}</strong>
          </div>
          <div class="summary-breakdown-row is-positive">
            <span>Verified collected</span>
            <strong>${formatPeso(calc.tayaVerifiedCollected)} / ${formatPeso(calc.tayaTotalExpected)}</strong>
          </div>
          ${calc.pendingApprovalCount > 0 ? `
            <div class="summary-breakdown-row is-warn">
              <span>Pending approvals</span>
              <strong>${calc.pendingApprovalCount} waiting</strong>
            </div>
          ` : ""}
          ${calc.tayaRefundOwed >= 0.01 ? `
            <div class="summary-breakdown-row is-warn">
              <span>Refunds owed to squad</span>
              <strong>-${formatPeso(calc.tayaRefundOwed)}</strong>
            </div>
          ` : ""}
        </div>
        ${renderGuestUpgradeStripHtml()}
      </section>
    `;
  }

  if (viewerShare.isLibre) {
    return `
      <section id="personalShareCard" class="summary-card" aria-label="Personal share summary">
        <div class="summary-card-top">
          <span class="summary-card-label">${escapeHtml(viewerShare.name)}'s balance</span>
          <span class="summary-card-pill" data-tone="libre">Birthday / Libre</span>
        </div>
        <p class="summary-card-amount">${formatPesoHeadlineHtml(0)}</p>
        <hr class="summary-card-rule">
        <p class="summary-card-note">
          You claimed <strong>${formatPeso(viewerShare.rawOwed)}</strong> (incl. proportional charges). The paying squad is splitting your treat evenly!
        </p>
        ${renderGuestUpgradeStripHtml()}
      </section>
    `;
  }

  const statusMeta = calc.coveredByPromo
    ? { label: "Promo Covered", tone: "libre" }
    : getStatusBadgeMeta(viewerShare.status);
  const pillTone = calc.coveredByPromo || viewerShare.status === "settled"
    ? "settled"
    : viewerShare.status === "overpaid"
      ? "refund"
      : viewerShare.status === "pending" || viewerShare.status === "partial"
        ? "amber"
        : "taya";
  const taxAndSc = viewerShare.taxShare + viewerShare.serviceShare;
  const isOverpaid = viewerShare.overpaid >= 0.01;
  const headlineLabel = isOverpaid
    ? `${escapeHtml(tayaName)} owes ${escapeHtml(viewerShare.name)} refund`
    : `${escapeHtml(viewerShare.name)} owes ${escapeHtml(tayaName)}`;
  const headlineAmount = isOverpaid ? viewerShare.overpaid : viewerShare.remaining;

  return `
    <section id="personalShareCard" class="summary-card" aria-label="Personal share summary">
      <div class="summary-card-top">
        <span class="summary-card-label">${headlineLabel}</span>
        <span class="summary-card-pill" data-tone="${pillTone}">${escapeHtml(statusMeta.label)}</span>
      </div>
      <p class="summary-card-amount">${formatPesoHeadlineHtml(headlineAmount)}</p>
      <hr class="summary-card-rule">
      <div class="summary-breakdown">
        <div class="summary-breakdown-row">
          <span>Claimed items</span>
          <strong>${formatPeso(viewerShare.rawSubtotal)}</strong>
        </div>
        ${taxAndSc > 0.001 ? `
          <div class="summary-breakdown-row">
            <span>VAT + Service Charge</span>
            <strong>+${formatPeso(taxAndSc)}</strong>
          </div>
        ` : ""}
        ${viewerShare.discountShare > 0.001 ? `
          <div class="summary-breakdown-row is-positive">
            <span>Promo share</span>
            <strong>-${formatPeso(viewerShare.discountShare)}</strong>
          </div>
        ` : ""}
        ${viewerShare.libreAdjustment > 0.001 ? `
          <div class="summary-breakdown-row">
            <span>Libre treat split</span>
            <strong>+${formatPeso(viewerShare.libreAdjustment)}</strong>
          </div>
        ` : ""}
        ${viewerShare.flatFeeShare > 0.001 ? `
          <div class="summary-breakdown-row">
            <span>Flat fee split</span>
            <strong>+${formatPeso(viewerShare.flatFeeShare)}</strong>
          </div>
        ` : ""}
        <div class="summary-breakdown-row">
          <span>Total share (rounded up)</span>
          <strong>${formatPeso(viewerShare.totalOwed)}</strong>
        </div>
        ${viewerShare.verifiedPaid > 0.001 ? `
          <div class="summary-breakdown-row is-positive">
            <span>Verified paid</span>
            <strong>-${formatPeso(viewerShare.verifiedPaid)}</strong>
          </div>
        ` : ""}
        ${viewerShare.pendingPaid > 0.001 ? `
          <div class="summary-breakdown-row is-warn">
            <span>Pending Taya approval</span>
            <strong>${formatPeso(viewerShare.pendingPaid)}</strong>
          </div>
        ` : ""}
      </div>
      ${renderGuestUpgradeStripHtml()}
    </section>
  `;
}

function renderWalletsSection() {
  const canManage = isViewerTaya();
  const isPermUser = Boolean(authUser && window.ReceivoCloud && window.ReceivoCloud.isPermanentUser(authUser));
  const taya = getParticipant(state.tayaId);
  const tayaName = taya ? taya.name : "Taya";
  const activeWallet = state.tayaWallets.find((w) => w.id === state.selectedWalletId) || state.tayaWallets[0] || null;

  const savedWalletChipsHtml = isPermUser && savedWalletsCache.length > 0
    ? `
      <div class="field-group">
        <span class="field-label">Auto-fill from your Saved Wallets</span>
        <div class="saved-wallet-chips">
          ${savedWalletsCache.map((sw) => `<button type="button" class="preset-chip" data-saved-wallet-id="${escapeHtml(sw.id)}">${escapeHtml(sw.label)} &middot; ${escapeHtml(sw.accountDetails.slice(0, 14))}</button>`).join("")}
        </div>
      </div>
    `
    : "";

  const walletFormHtml = canManage && isWalletFormOpen
    ? `
      <form id="walletForm" class="encode-card ${editingWalletId ? "is-editing" : ""}" novalidate>
        <div class="encode-card-header">
          <h3 class="encode-card-title">${editingWalletId ? "Edit payment channel" : "Add payment channel"}</h3>
          ${editingWalletId ? `<span class="pill-tag" data-tone="taya">Editing</span>` : ""}
        </div>

        ${savedWalletChipsHtml}

        <div class="wallet-presets" role="group" aria-label="Quick channel presets">
          ${WALLET_PRESETS.map((p) => `<button type="button" class="preset-chip" data-preset-label="${escapeHtml(p.label)}" data-preset-fee="${escapeHtml(p.feeTag)}">${escapeHtml(p.label)}</button>`).join("")}
        </div>

        <div class="field-row-even">
          <div class="field-group">
            <label class="field-label" for="walletLabelInput">Channel</label>
            <input
              id="walletLabelInput"
              class="text-input"
              type="text"
              maxlength="24"
              value="${escapeHtml(walletDraft.label)}"
              placeholder="e.g. GCash, Maya"
            >
          </div>
          <div class="field-group">
            <label class="field-label" for="walletFeeTagInput">Fee tag</label>
            <input
              id="walletFeeTagInput"
              class="text-input"
              type="text"
              maxlength="16"
              value="${escapeHtml(walletDraft.feeTag)}"
              placeholder="0 FEE"
            >
          </div>
        </div>

        <div class="field-group">
          <label class="field-label" for="walletDetailsInput">Account name &amp; number</label>
          <input
            id="walletDetailsInput"
            class="text-input"
            type="text"
            maxlength="64"
            value="${escapeHtml(walletDraft.accountDetails)}"
            placeholder="e.g. Alex M. · 0917-123-4567"
          >
        </div>

        <div class="field-group">
          <span class="field-label">Optional QR code (PNG / JPEG / WebP, max 3 MB)</span>
          <div class="qr-upload-row">
            <input id="walletQrInput" class="qr-file-input" type="file" accept="image/png,image/jpeg,image/webp" ${isCompressingQr ? "disabled" : ""}>
            <label class="qr-upload-label" for="walletQrInput">
              <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M8 11V3.5M5 6.2L8 3.2L11 6.2M2.8 12.8H13.2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
              <span>${isCompressingQr ? "Compressing QR\u2026" : walletDraft.qrDataUrl ? "Replace QR image" : "Upload QR image"}</span>
            </label>
            ${walletDraft.qrDataUrl ? `<button type="button" id="removeWalletQrBtn" class="btn-ghost btn-danger-ghost" ${isCompressingQr ? "disabled" : ""}>Remove QR</button>` : ""}
          </div>
          ${sanitizeDataImageUrl(walletDraft.qrDataUrl) ? `
            <div class="wallet-qr-box">
              <img class="wallet-qr-img" src="${escapeHtml(sanitizeDataImageUrl(walletDraft.qrDataUrl))}" alt="Uploaded payment QR preview">
            </div>
          ` : ""}
        </div>

        ${isPermUser ? `
          <label class="checkbox-row" for="saveWalletProfileCheck">
            <input id="saveWalletProfileCheck" type="checkbox" ${saveWalletToProfile ? "checked" : ""}>
            <span>Save to my account for future dinners</span>
          </label>
        ` : ""}

        ${walletFormError ? `<p id="walletFormError" class="field-error" role="alert">${escapeHtml(walletFormError)}</p>` : ""}

        <div class="form-actions">
          <button type="submit" class="btn-primary btn-accent" ${isLiveWriteBlocked() || isCompressingQr ? "disabled" : ""}>${isCompressingQr ? "Processing QR\u2026" : editingWalletId ? "Save Channel" : "Add Channel"}</button>
          <button type="button" id="cancelWalletBtn" class="btn-ghost" ${isCompressingQr ? "disabled" : ""}>Cancel</button>
        </div>
      </form>
    `
    : "";

  let bodyHtml = "";
  if (state.tayaWallets.length === 0) {
    bodyHtml = `
      <div class="wallet-card">
        <p class="wallet-details-text">
          ${canManage
            ? "Add your GCash, Maya, or bank details so friends can copy or scan to pay."
            : `${escapeHtml(tayaName)} hasn't listed e-wallet details yet. You can still log a Cash or transfer payment below.`}
        </p>
      </div>
    `;
  } else {
    const tabsHtml = state.tayaWallets.map((w) => {
      const selected = activeWallet && w.id === activeWallet.id;
      return `
        <button
          type="button"
          class="wallet-tab"
          data-action="select-wallet"
          data-id="${escapeHtml(w.id)}"
          aria-pressed="${selected ? "true" : "false"}"
        >
          <span>${escapeHtml(w.label)}</span>
          ${w.feeTag ? `<span class="wallet-tab-fee">${escapeHtml(w.feeTag)}</span>` : ""}
        </button>
      `;
    }).join("");

    const activeQrUrl = activeWallet ? sanitizeDataImageUrl(activeWallet.qrDataUrl) : "";
    const activeCardHtml = activeWallet
      ? `
        <div class="wallet-card wallet-card-compact">
          <div class="wallet-card-top">
            <div class="wallet-card-info">
              <div class="wallet-title-line">
                <span class="wallet-card-name">${escapeHtml(activeWallet.label)}</span>
                ${activeWallet.feeTag ? `<span class="pill-tag" data-tone="libre">${escapeHtml(activeWallet.feeTag)}</span>` : ""}
              </div>
              <p class="wallet-details-text">${escapeHtml(activeWallet.accountDetails)}</p>
            </div>
            ${activeQrUrl ? `
              <button type="button" class="wallet-qr-thumb-btn" data-action="zoom-qr" data-id="${escapeHtml(activeWallet.id)}" aria-label="Show ${escapeHtml(activeWallet.label)} QR code">
                <img class="wallet-qr-thumb-img" src="${escapeHtml(activeQrUrl)}" data-qr-storage-path="${escapeHtml(activeWallet.qrStoragePath || "")}" alt="${escapeHtml(activeWallet.label)} QR code">
              </button>
            ` : ""}
          </div>
          <div class="wallet-card-actions">
            ${activeQrUrl ? `
              <button type="button" class="btn-primary btn-accent wallet-action-primary" data-action="zoom-qr" data-id="${escapeHtml(activeWallet.id)}">
                <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <rect x="2" y="2" width="4.5" height="4.5" rx="0.7" stroke="currentColor" stroke-width="1.45"/>
                  <rect x="9.5" y="2" width="4.5" height="4.5" rx="0.7" stroke="currentColor" stroke-width="1.45"/>
                  <rect x="2" y="9.5" width="4.5" height="4.5" rx="0.7" stroke="currentColor" stroke-width="1.45"/>
                  <path d="M9.5 10H11.5V12H9.5M12 12H14V14H12" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"/>
                </svg>
                <span>Show QR</span>
              </button>
            ` : ""}
            <button type="button" class="btn-ghost" data-action="copy-wallet" data-id="${escapeHtml(activeWallet.id)}">Copy Details</button>
            ${canManage ? `
              <button type="button" class="btn-ghost" data-action="edit-wallet" data-id="${escapeHtml(activeWallet.id)}">Edit</button>
              <button type="button" class="btn-ghost btn-danger-ghost" data-action="delete-wallet" data-id="${escapeHtml(activeWallet.id)}">Delete</button>
            ` : ""}
          </div>
        </div>
      `
      : "";

    bodyHtml = `
      <div class="wallet-tabs" role="group" aria-label="Payment channels">${tabsHtml}</div>
      ${activeCardHtml}
    `;
  }

  return `
    <section class="wallet-section" id="walletsSection" aria-label="Taya payment channels">
      <div class="section-header-row">
        <h2 class="section-title">Pay ${escapeHtml(tayaName)} via</h2>
        ${canManage && !isWalletFormOpen ? `<button type="button" id="openAddWalletBtn" class="btn-ghost">+ Add Channel</button>` : ""}
      </div>
      ${walletFormHtml}
      ${bodyHtml}
    </section>
  `;
}

function renderMemberRepaymentSection(calc) {
  const viewerShare = calc.sharesById.get(state.activeViewerId);
  if (!viewerShare || viewerShare.isTaya || viewerShare.isLibre) return "";
  if (viewerShare.remaining < 0.01) return "";

  const taya = getParticipant(state.tayaId);
  const tayaName = taya ? taya.name : "Taya";
  const unsubmittedMax = Math.max(0, Number((viewerShare.remaining - viewerShare.pendingPaid).toFixed(2)));

  if (unsubmittedMax < 0.01) {
    return `
      <div class="waiting-banner" role="status">
        <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <circle cx="10" cy="10" r="7.2" stroke="currentColor" stroke-width="1.6"/>
          <path d="M10 6.2V10.3L12.7 11.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
        <span>You submitted <strong>${formatPeso(viewerShare.pendingPaid)}</strong> covering your remaining balance — waiting for <strong>${escapeHtml(tayaName)}</strong> to confirm.</span>
      </div>
    `;
  }

  // Keep repayment input synced to live balance unless the user manually typed a partial amount
  if (payDraftViewerId !== viewerShare.id) {
    payDraftViewerId = viewerShare.id;
    payAmountDraft = unsubmittedMax.toFixed(2);
    payAmountManuallyEdited = false;
    payMethodDraft = getDefaultPayMethodForWallet();
    payRefDraft = "";
    payFormError = "";
  } else if (!payAmountManuallyEdited) {
    payAmountDraft = unsubmittedMax.toFixed(2);
  }

  const maxAttr = Math.max(0.01, unsubmittedMax).toFixed(2);
  const showEditingNotice = Boolean(isLiveMode() && !pendingJoinLookup && state.roomStep === "taya-entry");

  return `
    <form id="repayForm" class="payment-card" novalidate>
      <div class="section-header-row">
        <h2 class="section-title">Submit your payment</h2>
        <span class="pill-tag" data-tone="neutral">Max ${formatPeso(unsubmittedMax)}</span>
      </div>
      <p id="repayEditingNotice" class="repay-editing-notice" role="status"${showEditingNotice ? "" : " hidden"}>Bill is being edited. Amounts may change.</p>

      <div class="field-row-even">
        <div class="field-group">
          <label class="field-label" for="payAmountInput">Amount</label>
          <div class="input-with-unit has-prefix">
            <span class="input-unit input-unit-prefix" aria-hidden="true">\u20B1</span>
            <input
              id="payAmountInput"
              class="text-input"
              type="number"
              min="0.01"
              max="${escapeHtml(maxAttr)}"
              step="0.01"
              inputmode="decimal"
              value="${escapeHtml(payAmountDraft)}"
              aria-invalid="${payFormError ? "true" : "false"}"
              ${payFormError ? 'aria-describedby="payFormError"' : ""}
            >
          </div>
        </div>

        <div class="field-group">
          <label class="field-label" for="payMethodSelect">Method</label>
          <select id="payMethodSelect" class="select-input">
            ${PAYMENT_METHODS.map((m) => `<option value="${escapeHtml(m)}"${m === payMethodDraft ? " selected" : ""}>${escapeHtml(m)}</option>`).join("")}
          </select>
        </div>
      </div>

      <div class="field-group">
        <label class="field-label" for="payRefInput">Ref # / Note (optional)</label>
        <input
          id="payRefInput"
          class="text-input"
          type="text"
          maxlength="24"
          value="${escapeHtml(payRefDraft)}"
          placeholder="e.g. Last 4 digits of Ref #"
        >
      </div>

      ${payFormError ? `<p id="payFormError" class="field-error" role="alert">${escapeHtml(payFormError)}</p>` : ""}

      <button type="submit" class="btn-primary btn-accent" ${isLiveWriteBlocked() ? "disabled" : ""}>I've Paid ${escapeHtml(tayaName)}</button>
    </form>
  `;
}

function renderPendingApprovalsSection() {
  if (!isViewerTaya()) return "";
  const pending = state.payments.filter((p) => p.status === "pending");
  if (pending.length === 0) return "";

  const rows = pending.map((pay) => {
    const sender = getParticipant(pay.fromParticipantId);
    const senderName = sender ? sender.name : "Member";

    return `
      <li class="approval-row">
        <div class="approval-top">
          <div class="roster-person">
            <span class="avatar-chip" aria-hidden="true">${escapeHtml(getInitials(senderName))}</span>
            <div class="encoded-main">
              <span class="roster-name">${escapeHtml(senderName)}</span>
              <span class="squad-share-sub">${escapeHtml(pay.method)} \u00B7 ${escapeHtml(pay.timestamp || "--:--")}${pay.refNo ? ` \u00B7 Ref ${escapeHtml(pay.refNo)}` : ""}</span>
            </div>
          </div>
          <span class="approval-amount">${formatPeso(pay.amount)}</span>
        </div>
        <div class="approval-actions">
          <button type="button" class="btn-primary btn-confirm-paid" data-action="confirm-payment" data-id="${escapeHtml(pay.id)}" ${isLiveWriteBlocked() ? "disabled" : ""}>Confirm Paid</button>
          <button type="button" class="btn-ghost btn-danger-ghost" data-action="decline-payment" data-id="${escapeHtml(pay.id)}" ${isLiveWriteBlocked() ? "disabled" : ""}>Decline</button>
        </div>
      </li>
    `;
  }).join("");

  return `
    <section class="approvals-panel" id="pendingApprovalsSection" aria-label="Pending payment approvals">
      <div class="section-header-row">
        <h2 class="section-title">Pending Approvals</h2>
        <span class="pill-tag" data-tone="amber">${pending.length} waiting</span>
      </div>
      <ul class="approvals-list">${rows}</ul>
    </section>
  `;
}

function renderPaymentLogSection() {
  if (state.payments.length === 0) return "";
  const canManage = isViewerTaya();

  const rows = [...state.payments].reverse().map((pay) => {
    const sender = getParticipant(pay.fromParticipantId);
    const senderName = sender ? sender.name : "Member";
    const isRefund = pay.kind === "refund";
    const isVoided = pay.status === "voided";
    const tone = isVoided
      ? "neutral"
      : isRefund
        ? "refund"
        : pay.status === "verified"
          ? "libre"
          : pay.status === "pending"
            ? "amber"
            : "danger";
    const label = isVoided
      ? "Voided"
      : isRefund
        ? "Refund"
        : pay.status === "verified"
          ? "Verified"
          : pay.status === "pending"
            ? "Pending"
            : "Declined";
    const showRevert = canManage && !isRefund && (pay.status === "verified" || pay.status === "declined");
    const showVoid = canManage && !isVoided;
    const rowTitle = isRefund
      ? `Refund \u2192 ${escapeHtml(senderName)} \u00B7 ${escapeHtml(pay.method)}`
      : `${escapeHtml(senderName)} \u00B7 ${escapeHtml(pay.method)}`;
    const amountLabel = isRefund ? `-${formatPeso(pay.amount)}` : formatPeso(pay.amount);

    return `
      <li class="payment-log-row ${isVoided ? "is-voided" : ""}">
        <div class="payment-log-left">
          <span class="payment-log-title">${rowTitle}</span>
          <span class="payment-log-meta">${escapeHtml(pay.timestamp || "--:--")}${pay.refNo ? ` \u00B7 Ref ${escapeHtml(pay.refNo)}` : ""}</span>
        </div>
        <div class="payment-log-right">
          <span class="squad-share-amount">${amountLabel}</span>
          <div class="payment-log-actions">
            <span class="pill-tag" data-tone="${tone}">${label}</span>
            ${showRevert ? `<button type="button" class="btn-ghost btn-micro" data-action="revert-payment" data-id="${escapeHtml(pay.id)}" ${isLiveWriteBlocked() ? "disabled" : ""}>Revert</button>` : ""}
            ${showVoid ? `<button type="button" class="btn-ghost btn-micro btn-danger-ghost" data-action="void-payment" data-id="${escapeHtml(pay.id)}" ${isLiveWriteBlocked() ? "disabled" : ""}>Void</button>` : ""}
          </div>
        </div>
      </li>
    `;
  }).join("");

  return `
    <section class="claim-section" id="paymentLogSection" aria-label="Payment log">
      <div class="squad-meta-row">
        <span>Payment log (${state.payments.length})</span>
        <span>Newest first</span>
      </div>
      <ul class="payment-log-list">${rows}</ul>
    </section>
  `;
}

function shouldPrioritizeClaiming(calc) {
  return Boolean(calc && !calc.settledReady && calc.totalUnclaimedSlots > 0);
}

function renderClaimSettleStage(calc) {
  const viewer = getParticipant(state.activeViewerId);
  const viewerName = viewer ? viewer.name : "Member";
  const canEditBill = isViewerTaya();
  const live = isLiveMode();
  const claimsDisabled = isLiveWriteBlocked() || isClaimsLockedForViewer();

  const claimItemsHtml = state.items.map((item) => {
    const info = calc.itemBreakdown.get(item.id);
    const isShared = item.splitMode === "shared";
    const isUnclaimed = !info.isFull;
    const myClaim = info.validClaims.find((c) => c.participantId === state.activeViewerId);
    const mySlots = myClaim ? myClaim.slots : 0;

    const statusTag = isShared
      ? info.claimedCount === 0
        ? `<span class="pill-tag" data-tone="amber">Unclaimed</span>`
        : `<span class="pill-tag" data-tone="libre">${info.claimedCount} Sharing</span>`
      : info.remainingSlots > 0
        ? `<span class="pill-tag" data-tone="amber">Needs ${info.remainingSlots}</span>`
        : `<span class="pill-tag" data-tone="libre">Full</span>`;

    const metaLine = isShared
      ? info.claimedCount > 0
        ? `${formatPeso(roundUpCentavo(info.unitCost))} each \u00B7 shared platter`
        : "Shared platter \u00B7 tap Join Split to claim"
      : `${info.claimedCount}/${item.qty} claimed \u00B7 ${formatPeso(roundUpCentavo(info.unitCost))} / slot`;

    const claimerChipsHtml = info.validClaims.length > 0
      ? info.validClaims.map((c) => {
          const person = getParticipant(c.participantId);
          if (!person) return "";
          const isMe = person.id === state.activeViewerId;
          const label = isShared ? person.name : `${person.name} \u00D7${c.slots}`;
          return `
            <span class="claimer-chip ${isMe ? "is-viewer" : ""}">
              <span class="claimer-dot" aria-hidden="true">${escapeHtml(getInitials(person.name))}</span>
              <span>${escapeHtml(label)}</span>
            </span>
          `;
        }).join("")
      : `<span class="claimer-empty">${isShared ? "Nobody joined yet" : "No slots claimed yet"}</span>`;

    const isSingleQty = !isShared && item.qty === 1;
    const isTakenByOther = isSingleQty && mySlots === 0 && info.remainingSlots <= 0;
    const isUnlockArmed = isSingleQty && mySlots > 0 && pendingConfirms.has(`unlock-single-claim-${item.id}`);

    const controlHtml = isShared
      ? `
        <button
          type="button"
          class="share-toggle-btn"
          data-action="toggle-shared"
          data-id="${escapeHtml(item.id)}"
          aria-pressed="${mySlots > 0 ? "true" : "false"}"
          ${claimsDisabled ? "disabled" : ""}
        >
          ${mySlots > 0
            ? `<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3.5 8.2L6.5 11.2L12.5 4.8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg><span>Sharing</span>`
            : `<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 3.5V12.5M3.5 8H12.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg><span>Join Split</span>`
          }
        </button>
      `
      : isSingleQty
        ? `
          <button
            type="button"
            class="claim-one-btn ${mySlots > 0 ? "is-claimed-locked" : ""}${isUnlockArmed ? " is-unlocking" : ""}${isTakenByOther ? " is-taken" : ""}"
            data-action="toggle-single-qty"
            data-id="${escapeHtml(item.id)}"
            aria-pressed="${mySlots > 0 ? "true" : "false"}"
            aria-label="${mySlots > 0 ? `Unlock and unclaim ${escapeHtml(item.name)}` : isTakenByOther ? `${escapeHtml(item.name)} already claimed` : `Claim ${escapeHtml(item.name)}`}"
            ${isTakenByOther || claimsDisabled ? "disabled" : ""}
          >
            ${mySlots > 0
              ? `<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="3.5" y="7.2" width="9" height="6.2" rx="1.4" stroke="currentColor" stroke-width="1.5"/><path d="M5.5 7.2V5.4a2.5 2.5 0 0 1 5 0v1.8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg><span data-claim-label>${isUnlockArmed ? "Tap to Unclaim" : "Claimed"}</span>`
              : isTakenByOther
                ? `<span>Claimed</span>`
                : `<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3.5 8.3L6.6 11.3L12.5 4.9" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg><span data-claim-label>Claim</span>`
            }
          </button>
        `
        : `
          <div class="slot-stepper" role="group" aria-label="Claim slots for ${escapeHtml(item.name)}">
            <button
              type="button"
              class="stepper-btn"
              data-action="step-qty"
              data-id="${escapeHtml(item.id)}"
              data-delta="-1"
              aria-label="Remove 1 slot of ${escapeHtml(item.name)}"
              ${mySlots <= 0 || claimsDisabled ? "disabled" : ""}
            >
              <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M3.5 8H12.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>
              </svg>
            </button>
            <span class="stepper-val" aria-live="polite">${mySlots}</span>
            <button
              type="button"
              class="stepper-btn"
              data-action="step-qty"
              data-id="${escapeHtml(item.id)}"
              data-delta="1"
              aria-label="Claim 1 slot of ${escapeHtml(item.name)}"
              ${info.remainingSlots <= 0 || claimsDisabled ? "disabled" : ""}
            >
              <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M8 3.5V12.5M3.5 8H12.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>
              </svg>
            </button>
          </div>
        `;

    return `
      <li class="claim-item ${isUnclaimed ? "is-unclaimed" : ""}" data-item-id="${escapeHtml(item.id)}">
        <div class="claim-item-top">
          <div class="claim-item-info">
            <div class="claim-item-title-row">
              <span class="claim-item-name">${escapeHtml(item.name)}</span>
              ${statusTag}
            </div>
            <span class="claim-item-meta">${escapeHtml(metaLine)}</span>
          </div>
          <span class="claim-item-price">${formatPeso(item.price)}</span>
        </div>
        <div class="claim-item-bottom">
          <div class="claimer-chips">${claimerChipsHtml}</div>
          ${controlHtml}
        </div>
      </li>
    `;
  }).join("");

  const squadRowsHtml = calc.shares.map((s) => {
    const badge = getStatusBadgeMeta(s.status);
    const variant = s.isTaya ? "taya" : s.isLibre ? "libre" : "default";
    const isMe = s.id === state.activeViewerId;
    const subNote = s.isLibre
      ? `Treated (${formatPeso(s.rawOwed)})`
      : s.isTaya
        ? "Fronted bill"
        : s.overpaid >= 0.01
          ? `Paid ${formatPeso(s.verifiedPaid)} \u00B7 Refund ${formatPeso(s.overpaid)}`
          : s.verifiedPaid > 0
            ? `Paid ${formatPeso(s.verifiedPaid)} \u00B7 Bal ${formatPeso(s.remaining)}`
            : s.pendingPaid > 0
              ? `${formatPeso(s.pendingPaid)} pending`
              : "Exact centavo-up share";

    const canNudge = s.status === "unpaid" || s.status === "partial";
    const unsubmittedBal = Math.max(0, Number((s.remaining - s.pendingPaid).toFixed(2)));
    const canLogCash = canEditBill && !s.isTaya && !s.isLibre && unsubmittedBal >= 0.01;
    const canLogRefund = canEditBill && !s.isTaya && !s.isLibre && s.overpaid >= 0.01;
    const showActionBar = canLogCash || canLogRefund || (canEditBill && canNudge);

    return `
      <li class="squad-share-card ${isMe ? "is-viewer" : ""}">
        <div class="squad-share-main">
          <div class="roster-person">
            <span class="avatar-chip" data-variant="${variant}" aria-hidden="true">${escapeHtml(getInitials(s.name))}</span>
            <div class="encoded-main">
              <span class="roster-name">${escapeHtml(s.name)}${isMe ? " (You)" : ""}</span>
              <span class="squad-share-sub">${escapeHtml(subNote)}</span>
            </div>
          </div>
          <div class="squad-share-right">
            <span class="squad-share-amount">${formatPeso(s.totalOwed)}</span>
            <span class="pill-tag" data-tone="${badge.tone}">${escapeHtml(badge.label)}</span>
          </div>
        </div>
        ${showActionBar ? `
          <div class="squad-row-actions">
            ${canNudge ? `<button type="button" class="btn-ghost" data-action="nudge-member" data-id="${escapeHtml(s.id)}">Nudge</button>` : ""}
            ${canLogCash ? `<button type="button" class="btn-ghost" data-action="quick-cash" data-id="${escapeHtml(s.id)}" ${isLiveWriteBlocked() ? "disabled" : ""}>+ Cash (${formatPeso(unsubmittedBal)})</button>` : ""}
            ${canLogRefund ? `<button type="button" class="btn-ghost" data-action="log-refund" data-id="${escapeHtml(s.id)}" ${isLiveWriteBlocked() ? "disabled" : ""}>Log Refund (${formatPeso(s.overpaid)})</button>` : ""}
          </div>
        ` : ""}
      </li>
    `;
  }).join("");

  const sharedCount = state.items.filter((it) => it.splitMode === "shared").length;
  const allSharedJoined = sharedCount > 0 && state.items.every(
    (it) => it.splitMode !== "shared" || (Array.isArray(it.claims) && it.claims.some((c) => c.participantId === state.activeViewerId && c.slots > 0))
  );
  const showBulkBar = sharedCount > 0 || (canEditBill && calc.totalUnclaimedSlots > 0);

  const liveGuardBarHtml = live
    ? isLiveWriteBlocked()
      ? `
        <div class="live-guard-bar is-locked" role="status">
          <span class="live-guard-label">Reconnecting\u2026 claims and payments paused</span>
          <span class="pill-tag" data-tone="amber">Offline</span>
        </div>
      `
      : canEditBill
        ? `
          <div class="live-guard-bar ${state.claimsLocked ? "is-locked" : ""}">
            <span class="live-guard-label">${state.claimsLocked ? "Claims locked for squad" : "Claims open for squad"}</span>
            <button type="button" id="toggleLockClaimsBtn" class="btn-ghost btn-micro">${state.claimsLocked ? "Unlock Claims" : "Lock Claims"}</button>
          </div>
        `
        : state.claimsLocked
          ? `
            <div class="live-guard-bar is-locked" role="status">
              <span class="live-guard-label">Claims locked by Taya</span>
              <span class="pill-tag" data-tone="amber">Locked</span>
            </div>
          `
          : ""
    : "";

  const isBillDone = Boolean(calc.settledReady);
  const canConfirmZeroShare = !live || isViewerTaya() || isLiveHost();
  const viewerIsZeroShare = Boolean(
    calc.needsZeroShareConfirm &&
    calc.zeroShareMembers.some((m) => m.id === state.activeViewerId)
  );
  const tayaPerson = getParticipant(state.tayaId);
  const tayaDisplayName = tayaPerson ? tayaPerson.name : "Taya";
  const zeroSharePromptText = formatZeroSharePrompt(calc.zeroShareMembers);
  const zeroShareConfirmHtml = calc.needsZeroShareConfirm
    ? `
      <section id="zeroShareConfirmCard" class="zero-share-confirm-card" role="status" aria-label="Confirm members with no items">
        <div class="zero-share-confirm-head">
          <span class="zero-share-confirm-title">Check before settling</span>
          <span class="pill-tag" data-tone="amber">${calc.zeroShareMembers.length} with \u20B10</span>
        </div>
        <p class="zero-share-confirm-copy">${
          canConfirmZeroShare
            ? escapeHtml(zeroSharePromptText)
            : viewerIsZeroShare
              ? `You haven&apos;t claimed any items yet &mdash; tap what you ate below, or let ${escapeHtml(tayaDisplayName)} know if you&apos;re sitting this out.`
              : `${escapeHtml(zeroSharePromptText)} Waiting for claims or ${escapeHtml(tayaDisplayName)} to confirm.`
        }</p>
        ${canConfirmZeroShare ? `
          <div class="zero-share-confirm-actions">
            <button type="button" id="confirmZeroShareBtn" class="btn-primary btn-accent zero-share-confirm-btn" ${isLiveWriteBlocked() ? "disabled" : ""}>Yes, mark settled</button>
          </div>
          <p class="zero-share-confirm-hint">${
            live
              ? "Wait for them to claim below, or confirm if they owe \u20B10. We&apos;ll ask again if claims change."
              : "Switch Viewing as below if they still need to claim. We&apos;ll ask again if claims change."
          }</p>
        ` : ""}
      </section>
    `
    : "";
  const canNativeShare = canUseNativeShare();
  const showNextRoundBtn = !live || isLiveHost();
  const exitStatusCopy = live
    ? "Saved in Live Tabs &middot; friends can still open this link"
    : "Auto-saved to Saved Receipts";
  const backLobbyLabel = live && !isLiveHost()
    ? "Back to Lobby"
    : "New Receipt &middot; Back to Lobby";

  const shareBtnSvg = `
    <svg viewBox="0 0 18 18" fill="none" aria-hidden="true">
      <circle cx="13.2" cy="4.2" r="2" stroke="currentColor" stroke-width="1.6"/>
      <circle cx="4.8" cy="9" r="2" stroke="currentColor" stroke-width="1.6"/>
      <circle cx="13.2" cy="13.8" r="2" stroke="currentColor" stroke-width="1.6"/>
      <path d="M6.6 8L11.4 5.2M6.6 10L11.4 12.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
    </svg>
  `;
  const copyBtnSvg = `
    <svg viewBox="0 0 18 18" fill="none" aria-hidden="true">
      <rect x="6" y="6" width="9" height="9" rx="1.6" stroke="currentColor" stroke-width="1.6"/>
      <path d="M12 6V4.2A1.2 1.2 0 0 0 10.8 3H4.2A1.2 1.2 0 0 0 3 4.2V10.8A1.2 1.2 0 0 0 4.2 12H6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
    </svg>
  `;
  const pngBtnSvg = `
    <svg viewBox="0 0 18 18" fill="none" aria-hidden="true">
      <path d="M9 3V11.5M5.8 8.3L9 11.5L12.2 8.3M3.5 14.5H14.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>
  `;

  const receiptReadySub = calc.coveredByPromo
    ? "&#8369;0.00 due &middot; Covered by promo/discount."
    : calc.hostCovered
      ? "100% treated by the host. Share or save a PNG."
      : "Share the settled summary or save a PNG image.";
  const receiptReadyPill = calc.coveredByPromo
    ? "Covered by Promo"
    : calc.hostCovered
      ? "Host Covered"
      : "Settled";

  const receiptReadyTopHtml = isBillDone
    ? `
      <section class="receipt-ready-card" aria-label="Final receipt export and next steps">
        <div class="receipt-ready-head">
          <div>
            <span class="receipt-ready-title">Bill Complete &middot; Receipt Ready</span>
            <span class="receipt-ready-sub">${receiptReadySub}</span>
          </div>
          <span class="pill-tag" data-tone="libre">${receiptReadyPill}</span>
        </div>
        <div class="export-actions-grid ${canNativeShare ? "has-native-share" : ""}">
          ${canNativeShare ? `
            <button type="button" class="btn-primary btn-accent export-summary-btn export-share-primary" data-export-action="share-receipt">
              ${shareBtnSvg}
              <span>Share</span>
            </button>
          ` : ""}
          <button type="button" class="${canNativeShare ? "btn-primary" : "btn-primary btn-accent"} export-summary-btn" data-export-action="copy-text">
            ${copyBtnSvg}
            <span>Copy Text</span>
          </button>
          <button type="button" class="${canNativeShare ? "btn-ghost" : "btn-primary"} export-summary-btn" data-export-action="save-png">
            ${pngBtnSvg}
            <span>Save PNG</span>
          </button>
        </div>
        <hr class="receipt-ready-rule">
        <p class="receipt-ready-status">${exitStatusCopy}</p>
        <div class="receipt-exit-actions">
          ${showNextRoundBtn ? `<button type="button" id="settledNextRoundBtn" class="btn-primary export-exit-btn" data-settled-exit="next-round">Same Squad, Next Round</button>` : ""}
          <button type="button" id="settledBackLobbyBtn" class="btn-ghost export-exit-btn" data-settled-exit="back-lobby">${backLobbyLabel}</button>
        </div>
      </section>
    `
    : "";

  const prioritizeClaiming = shouldPrioritizeClaiming(calc);
  const stageHeadingText = isBillDone ? "Receipt Settled" : "Claim &amp; Settle";
  const stageSubcopyHtml = calc.coveredByPromo
    ? "&#8369;0.00 due &middot; Covered by promo/discount."
    : isBillDone
      ? "Everyone&apos;s paid up. Share or start a new bill."
      : live
        ? `Locked to <strong class="subcopy-anchor">${escapeHtml(viewerName)}</strong> &middot; live sync on.`
        : prioritizeClaiming
          ? `Tap what <strong class="subcopy-anchor">${escapeHtml(viewerName)}</strong> ate below.`
          : `Tap what <strong class="subcopy-anchor">${escapeHtml(viewerName)}</strong> ate &mdash; switch friends above.`;

  const roundingNoteHtml = calc.roundingSurplus >= 0.01
    ? `<p class="rounding-note">Rounded up +${formatPeso(calc.roundingSurplus)} total (shares ${formatPeso(calc.squadSharesTotal)} vs receipt ${formatPeso(calc.totals.grandTotal)}) so Taya isn&apos;t short.</p>`
    : "";
  const squadHeaderTotalLabel = calc.roundingSurplus >= 0.01
    ? `Receipt ${formatPeso(calc.totals.grandTotal)} &middot; Shares ${formatPeso(calc.squadSharesTotal)}`
    : `Total ${formatPeso(calc.totals.grandTotal)}`;

  const showManageSquad = canManageSquad();
  const headerActionsHtml = (showManageSquad || canEditBill)
    ? `
      <div class="stage-header-actions">
        ${showManageSquad ? renderEditSquadButtonHtml("settle") : ""}
        ${canEditBill ? `<button type="button" id="backToEncodeBtn" class="btn-ghost btn-micro stage-back-btn">&larr; Edit Bill</button>` : ""}
      </div>
    `
    : "";

  const claimSectionHtml = `
    <section class="claim-section ${prioritizeClaiming ? "is-claiming-priority" : ""}" id="claimSection" aria-label="Claim receipt items">
      ${liveGuardBarHtml}
      ${!live ? `
        <div class="identity-strip">
          <div class="identity-strip-left">
            <span class="identity-strip-label">Claiming as:</span>
            <select id="inlineViewerSelect" class="identity-strip-select" aria-label="Switch who is claiming items">
              ${state.participants.map((p) => {
                const suffix = p.id === state.tayaId ? " (Taya)" : p.isLibre ? " (Libre)" : "";
                const selected = p.id === state.activeViewerId ? " selected" : "";
                return `<option value="${escapeHtml(p.id)}"${selected}>${escapeHtml(p.name + suffix)}</option>`;
              }).join("")}
            </select>
          </div>
          <span class="identity-strip-label">(Switch)</span>
        </div>
      ` : ""}
      <div class="squad-meta-row">
        <span>Items (${state.items.length})</span>
        <span>${calc.totalUnclaimedSlots === 0 ? "All servings claimed" : `${calc.totalUnclaimedSlots} serving${calc.totalUnclaimedSlots === 1 ? "" : "s"} left`}</span>
      </div>
      ${showBulkBar ? `
        <div class="bulk-claim-bar">
          ${sharedCount > 0 ? `<button type="button" id="joinAllSharedBtn" class="btn-ghost" ${claimsDisabled ? "disabled" : ""}>${allSharedJoined ? "Leave All Shared" : "Join All Shared"}</button>` : ""}
          ${canEditBill && calc.totalUnclaimedSlots > 0 ? `<button type="button" id="splitUnclaimedBtn" class="btn-ghost" ${isLiveWriteBlocked() ? "disabled" : ""}>Split Unclaimed Evenly</button>` : ""}
        </div>
      ` : ""}
      <ul class="claim-list" id="claimItemsList">${claimItemsHtml}</ul>
    </section>
  `;

  const settlementBlocksHtml = `
    ${renderPersonalShareCard(calc)}

    ${zeroShareConfirmHtml}

    ${receiptReadyTopHtml}

    ${roundingNoteHtml}

    ${renderWalletsSection()}

    ${renderPendingApprovalsSection()}
  `;

  return `
    <header class="stage-header">
      <div class="stage-header-row">
        <div class="stage-title-stack">
          <span class="stage-eyebrow">04 &middot; SETTLE</span>
          <h1 class="stage-heading">${stageHeadingText}</h1>
        </div>
        ${headerActionsHtml}
      </div>
      <p class="stage-subcopy">${stageSubcopyHtml}</p>
    </header>

    ${renderPendingTayaHandoffBannerHtml()}

    ${prioritizeClaiming ? `${claimSectionHtml}<hr class="receipt-rule">${settlementBlocksHtml}` : `${settlementBlocksHtml}${claimSectionHtml}`}

    <hr class="receipt-rule">

    ${renderMemberRepaymentSection(calc)}

    <section id="squadSharesSection" class="claim-section" aria-label="Squad share breakdown">
      <div class="squad-meta-row">
        <span>Squad shares (Option B)</span>
        <span>${squadHeaderTotalLabel}</span>
      </div>
      <ul class="squad-shares-list" id="squadSharesList">${squadRowsHtml}</ul>
    </section>

    ${renderPaymentLogSection()}

    ${isBillDone ? `
      <div class="export-actions-grid ${canNativeShare ? "has-native-share" : ""}">
        ${canNativeShare ? `
          <button type="button" id="shareSummaryBtn" class="btn-primary btn-accent export-summary-btn export-share-primary" data-export-action="share-receipt">
            ${shareBtnSvg}
            <span>Share</span>
          </button>
        ` : ""}
        <button type="button" id="copySummaryBtn" class="btn-primary export-summary-btn" data-export-action="copy-text">
          ${copyBtnSvg}
          <span>Copy Text</span>
        </button>
        <button type="button" id="downloadPngBtn" class="btn-ghost export-summary-btn" data-export-action="save-png">
          ${pngBtnSvg}
          <span>Save PNG</span>
        </button>
      </div>
    ` : `
      <div class="export-progress-box" role="status">
        <div class="export-progress-head">
          <span class="export-progress-label">${calc.needsZeroShareConfirm ? "Awaiting Confirmation" : "Pending Collection"}</span>
          <span class="pill-tag" data-tone="amber">${calc.needsZeroShareConfirm ? "Confirm split" : calc.totalUnclaimedSlots > 0 ? `${calc.totalUnclaimedSlots} unclaimed` : `${formatPeso(calc.tayaLeftToCollect)} left`}</span>
        </div>
        <p class="export-progress-note">${calc.needsZeroShareConfirm ? "Confirm zero-share members above before marking this bill settled." : "Share now to collect &mdash; marked In Progress until everyone pays."}</p>
        <div class="export-actions-grid ${canNativeShare ? "has-native-share" : ""}">
          ${canNativeShare ? `
            <button type="button" id="shareSummaryBtn" class="btn-primary btn-accent export-summary-btn export-share-primary" data-export-action="share-receipt">
              ${shareBtnSvg}
              <span>Share</span>
            </button>
          ` : ""}
          <button type="button" id="copySummaryBtn" class="btn-primary export-summary-btn" data-export-action="copy-text">
            ${copyBtnSvg}
            <span>Copy Text</span>
          </button>
          <button type="button" id="downloadPngBtn" class="btn-ghost export-summary-btn" data-export-action="save-png">
            ${pngBtnSvg}
            <span>Save PNG</span>
          </button>
        </div>
      </div>
    `}
  `;
}

function bindLobbyEvents() {
  const lobbyHowItWorksBtn = document.getElementById("lobbyHowItWorksBtn");
  if (lobbyHowItWorksBtn) {
    lobbyHowItWorksBtn.addEventListener("click", () => {
      SoundFX.playClick();
      openGuideDialog();
    });
  }

  const goLiveLobbyBtn = document.getElementById("goLiveLobbyBtn");
  if (goLiveLobbyBtn) {
    goLiveLobbyBtn.addEventListener("click", () => {
      SoundFX.playClick();
      openAuthDialog();
    });
  }

  const openInviteLobbyBtn = document.getElementById("openInviteLobbyBtn");
  if (openInviteLobbyBtn) {
    openInviteLobbyBtn.addEventListener("click", () => {
      SoundFX.playClick();
      openInviteDialog();
    });
  }

  const deleteLiveLobbyBtn = document.getElementById("deleteLiveLobbyBtn");
  if (deleteLiveLobbyBtn) {
    deleteLiveLobbyBtn.addEventListener("click", () => {
      SoundFX.playClick();
      handleDeleteLiveRoomAndWipe(null, "", deleteLiveLobbyBtn, "Confirm?");
    });
  }

  const titleInput = document.getElementById("receiptTitleInput");
  if (titleInput) {
    titleInput.addEventListener("input", (event) => {
      state.title = event.target.value;
      saveSession(state);
      if (isLiveMode()) scheduleLiveRoomFieldsSync({ title: state.title || "Barkada Receipt" });
    });
    titleInput.addEventListener("change", (event) => {
      const cleaned = event.target.value.trim();
      state.title = cleaned || "Barkada Receipt";
      event.target.value = cleaned;
      saveSession(state);
      if (isLiveMode()) scheduleLiveRoomFieldsSync({ title: state.title }, true);
    });
  }

  const form = document.getElementById("addMemberForm");
  const nameInput = document.getElementById("memberNameInput");
  if (nameInput) {
    nameInput.addEventListener("input", (event) => {
      memberDraft = event.target.value;
      if (memberFormError) {
        memberFormError = "";
        nameInput.setAttribute("aria-invalid", "false");
        nameInput.removeAttribute("aria-describedby");
        const errEl = document.getElementById("memberFormError");
        if (errEl) errEl.remove();
      }
    });
  }
  if (form) {
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      handleAddMember(nameInput ? nameInput.value : memberDraft);
    });
  }

  const recentListEl = document.getElementById("recentReceiptsList");
  if (recentListEl) {
    recentListEl.addEventListener("click", (event) => {
      const delBtn = event.target.closest("button[data-recent-delete-id]");
      if (delBtn) {
        SoundFX.playClick();
        handleDeleteArchivedBill(delBtn.dataset.recentDeleteId, delBtn);
        return;
      }
      const btn = event.target.closest("button[data-recent-id]");
      if (!btn) return;
      const entry = SessionStore.loadRecent().find((e) => e.id === btn.dataset.recentId);
      if (!entry || !entry.session) return;
      cancelRouletteSpin();
      cleanupActiveTear();
      memberDraft = "";
      memberFormError = "";
      quickEqualDraft = "";
      clearItemEditing(false);
      closeWalletForm();
      payDraftViewerId = null;
      payAmountDraft = "";
      payRefDraft = "";
      payFormError = "";
      state = normalize({ ...createBlankSession(), ...JSON.parse(JSON.stringify(entry.session)) });
      syncUrlRoomCode(state.roomCode);
      SoundFX.playClick();
      showToast(`Restored "${state.title}" (#${state.roomCode}).`);
      render({ popStamp: true });
    });
  }

  const roster = document.getElementById("lobbyRoster");
  if (roster) {
    roster.addEventListener("click", (event) => {
      const btn = event.target.closest("button[data-action]");
      if (!btn) return;
      const { action, id } = btn.dataset;
      if (action === "toggle-libre") handleToggleLibre(id);
      if (action === "remove-member") handleRemoveParticipant(id);
      if (action === "release-seat") handleHostReleaseSeat(id);
    });
  }
}

function bindRouletteEvents() {
  const spinBtn = document.getElementById("spinDrumBtn");
  if (spinBtn) {
    spinBtn.addEventListener("click", requestRouletteSpin);
  }

  const toggleLockBtn = document.getElementById("toggleTayaRerollLockBtn");
  if (toggleLockBtn) {
    toggleLockBtn.addEventListener("click", () => {
      if (!canManageRoulette(state)) {
        showToast("Only the Host can pick Taya in Live mode.", "warn");
        return;
      }
      SoundFX.playClick();
      tayaRerollUnlocked = !tayaRerollUnlocked;
      if (tayaRerollUnlocked) {
        showToast(
          hasActivePayments(state)
            ? "Reroll unlocked — changing Taya will clear existing payments."
            : "Reroll unlocked — spin or pick a new Taya."
        );
      } else {
        showToast("Taya re-locked.");
      }
      render();
    });
  }

  const goEncodeBtn = document.getElementById("goToEncodeBtn");
  if (goEncodeBtn) {
    goEncodeBtn.addEventListener("click", () => goToStage("taya-entry"));
  }

  const pickGrid = document.getElementById("directPickGrid");
  if (pickGrid) {
    pickGrid.addEventListener("click", (event) => {
      const btn = event.target.closest("button[data-action='direct-pick']");
      if (!btn) return;
      requestDirectPickTaya(btn.dataset.id);
    });
  }
}

function bindTayaEntryEvents() {
  const openSquadBtn = document.getElementById("openSquadModalBtn");
  if (openSquadBtn) {
    openSquadBtn.addEventListener("click", () => {
      SoundFX.playClick();
      openSquadDialog();
    });
  }

  const inlineHandoffBtn = document.getElementById("inlineTayaHandoffBtn");
  if (inlineHandoffBtn && state.tayaId) {
    inlineHandoffBtn.addEventListener("click", () => {
      SoundFX.playClick();
      crownTaya(state.tayaId, false, false);
    });
  }

  if (!isViewerTaya()) return;

  const form = document.getElementById("itemForm");
  const nameInput = document.getElementById("itemNameInput");
  const qtyInput = document.getElementById("itemQtyInput");
  const priceInput = document.getElementById("itemPriceInput");

  const clearInlineError = () => {
    if (!itemFormError) return;
    itemFormError = "";
    if (nameInput) {
      nameInput.setAttribute("aria-invalid", "false");
      nameInput.removeAttribute("aria-describedby");
    }
    const errEl = document.getElementById("itemFormError");
    if (errEl) errEl.remove();
  };

  if (nameInput) {
    nameInput.addEventListener("input", (event) => {
      itemDraft.name = event.target.value;
      clearInlineError();
    });
  }

  const syncFieldNote = (noteId, message, containerEl) => {
    let noteEl = document.getElementById(noteId);
    if (!message) {
      if (noteEl) noteEl.remove();
      return;
    }
    if (!noteEl && containerEl) {
      noteEl = document.createElement("p");
      noteEl.id = noteId;
      noteEl.className = "field-note";
      noteEl.setAttribute("role", "status");
      containerEl.appendChild(noteEl);
    }
    if (noteEl) noteEl.textContent = message;
  };

  if (qtyInput) {
    qtyInput.addEventListener("input", (event) => {
      itemDraft.qty = event.target.value;
      clearInlineError();
      const raw = String(event.target.value || "").trim();
      const num = Number(raw);
      if (raw !== "" && Number.isFinite(num) && num >= 1 && num <= MAX_ITEM_QTY && !/\./.test(raw) && Number.isInteger(num)) {
        qtyValidationNote = "";
        syncFieldNote("qtyValidationNote", "", qtyInput.closest(".field-group"));
      }
      updateSlotPriceHintUI();
    });
    qtyInput.addEventListener("blur", (event) => {
      const raw = String(event.target.value || "").trim();
      if (raw === "") {
        qtyValidationNote = "";
        syncFieldNote("qtyValidationNote", "", qtyInput.closest(".field-group"));
        return;
      }
      const num = Number(raw);
      if (!Number.isFinite(num) || num < 1) {
        itemDraft.qty = "1";
        event.target.value = "1";
        qtyValidationNote = "Quantity must be at least 1.";
      } else if (/\./.test(raw) || !Number.isInteger(num)) {
        const corrected = Math.min(MAX_ITEM_QTY, Math.max(1, Math.floor(num)));
        itemDraft.qty = String(corrected);
        event.target.value = String(corrected);
        qtyValidationNote = "Whole numbers only \u2014 use Shared Platter for split dishes.";
      } else if (num > MAX_ITEM_QTY) {
        itemDraft.qty = String(MAX_ITEM_QTY);
        event.target.value = String(MAX_ITEM_QTY);
        qtyValidationNote = `Max quantity is ${MAX_ITEM_QTY.toLocaleString("en-PH")}.`;
      } else {
        qtyValidationNote = "";
      }
      syncFieldNote("qtyValidationNote", qtyValidationNote, qtyInput.closest(".field-group"));
      updateSlotPriceHintUI();
    });
  }

  if (priceInput) {
    priceInput.addEventListener("input", (event) => {
      itemDraft.price = event.target.value;
      clearInlineError();
      updateSlotPriceHintUI();
    });
  }

  if (form) {
    form.addEventListener("click", (event) => {
      const modeBtn = event.target.closest("button[data-mode]");
      if (modeBtn) {
        const nextMode = modeBtn.dataset.mode === "shared" ? "shared" : "qty";
        if (itemDraft.splitMode !== nextMode) {
          itemDraft.splitMode = nextMode;
          if (nextMode === "qty" && (!itemDraft.qty || Number(itemDraft.qty) < 1)) {
            itemDraft.qty = "1";
          }
          render();
        }
      }
    });

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      handleSaveItem();
    });
  }

  const cancelBtn = document.getElementById("cancelEditBtn");
  if (cancelBtn) {
    cancelBtn.addEventListener("click", handleCancelEditItem);
  }

  const list = document.getElementById("encodedItemsList");
  if (list) {
    list.addEventListener("click", (event) => {
      const btn = event.target.closest("button[data-action]");
      if (!btn) return;
      const { action, id } = btn.dataset;
      if (action === "edit-item") handleStartEditItem(id);
      if (action === "delete-item") handleDeleteItem(id);
    });
  }

  const taxInput = document.getElementById("taxPercentInput");
  if (taxInput) {
    taxInput.addEventListener("input", (event) => {
      const raw = String(event.target.value || "").trim();
      const parsed = Number(raw);
      state.taxPercent = raw !== "" && Number.isFinite(parsed) ? Math.max(0, Math.min(100, parsed)) : 0;
      if (raw === "" || (Number.isFinite(parsed) && parsed >= 0 && parsed <= 100)) {
        taxValidationNote = "";
        syncFieldNote("taxValidationNote", "", taxInput.closest(".field-group"));
      }
      saveSession(state);
      if (isLiveMode()) scheduleLiveRoomFieldsSync({ tax_percent: state.taxPercent });
      updateEncodeTotalsUI();
      renderDock();
    });
    taxInput.addEventListener("blur", (event) => {
      const raw = String(event.target.value || "").trim();
      const parsed = Number(raw);
      if (raw !== "" && (!Number.isFinite(parsed) || parsed < 0 || parsed > 100)) {
        taxValidationNote = "0%\u2013100% max.";
      } else {
        taxValidationNote = "";
      }
      state.taxPercent = raw !== "" && Number.isFinite(parsed) ? Math.max(0, Math.min(100, parsed)) : 0;
      event.target.value = formatNumberInput(state.taxPercent);
      syncFieldNote("taxValidationNote", taxValidationNote, taxInput.closest(".field-group"));
      saveSession(state);
      if (isLiveMode()) scheduleLiveRoomFieldsSync({ tax_percent: state.taxPercent }, true);
      if (!isGliding) {
        updateEncodeTotalsUI();
        renderDock();
      }
    });
  }

  const serviceInput = document.getElementById("servicePercentInput");
  if (serviceInput) {
    serviceInput.addEventListener("input", (event) => {
      const raw = String(event.target.value || "").trim();
      const parsed = Number(raw);
      state.serviceChargePercent = raw !== "" && Number.isFinite(parsed) ? Math.max(0, Math.min(100, parsed)) : 0;
      if (raw === "" || (Number.isFinite(parsed) && parsed >= 0 && parsed <= 100)) {
        serviceValidationNote = "";
        syncFieldNote("serviceValidationNote", "", serviceInput.closest(".field-group"));
      }
      saveSession(state);
      if (isLiveMode()) scheduleLiveRoomFieldsSync({ service_charge_percent: state.serviceChargePercent });
      updateEncodeTotalsUI();
      renderDock();
    });
    serviceInput.addEventListener("blur", (event) => {
      const raw = String(event.target.value || "").trim();
      const parsed = Number(raw);
      if (raw !== "" && (!Number.isFinite(parsed) || parsed < 0 || parsed > 100)) {
        serviceValidationNote = "0%\u2013100% max.";
      } else {
        serviceValidationNote = "";
      }
      state.serviceChargePercent = raw !== "" && Number.isFinite(parsed) ? Math.max(0, Math.min(100, parsed)) : 0;
      event.target.value = formatNumberInput(state.serviceChargePercent);
      syncFieldNote("serviceValidationNote", serviceValidationNote, serviceInput.closest(".field-group"));
      saveSession(state);
      if (isLiveMode()) scheduleLiveRoomFieldsSync({ service_charge_percent: state.serviceChargePercent }, true);
      if (!isGliding) {
        updateEncodeTotalsUI();
        renderDock();
      }
    });
  }

  const flatFeeInput = document.getElementById("flatFeeInput");
  if (flatFeeInput) {
    flatFeeInput.addEventListener("input", (event) => {
      const raw = String(event.target.value || "").trim();
      const parsed = Number(raw);
      state.flatFee = raw !== "" && Number.isFinite(parsed) ? Math.max(0, Math.min(MAX_ITEM_PRICE, parsed)) : 0;
      if (raw === "" || (Number.isFinite(parsed) && parsed >= 0 && parsed <= MAX_ITEM_PRICE)) {
        flatFeeValidationNote = "";
        syncFieldNote("flatFeeValidationNote", "", flatFeeInput.closest(".field-group"));
      }
      saveSession(state);
      if (isLiveMode()) scheduleLiveRoomFieldsSync({ flat_fee: state.flatFee });
      updateEncodeTotalsUI();
      renderDock();
    });
    flatFeeInput.addEventListener("blur", (event) => {
      const raw = String(event.target.value || "").trim();
      const parsed = Number(raw);
      if (raw !== "" && (!Number.isFinite(parsed) || parsed < 0)) {
        flatFeeValidationNote = "Minimum is \u20B10.";
      } else if (raw !== "" && parsed > MAX_ITEM_PRICE) {
        flatFeeValidationNote = `Max fee is ${formatPeso(MAX_ITEM_PRICE)}.`;
      } else {
        flatFeeValidationNote = "";
      }
      state.flatFee = raw !== "" && Number.isFinite(parsed) ? Math.max(0, Math.min(MAX_ITEM_PRICE, parsed)) : 0;
      event.target.value = formatNumberInput(state.flatFee);
      syncFieldNote("flatFeeValidationNote", flatFeeValidationNote, flatFeeInput.closest(".field-group"));
      saveSession(state);
      if (isLiveMode()) scheduleLiveRoomFieldsSync({ flat_fee: state.flatFee }, true);
      if (!isGliding) {
        updateEncodeTotalsUI();
        renderDock();
      }
    });
  }

  const discountInput = document.getElementById("discountValueInput");
  if (discountInput) {
    discountInput.addEventListener("input", (event) => {
      const raw = String(event.target.value || "").trim();
      const parsed = Number(raw);
      const nextVal = raw !== "" && Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
      if (state.discountType === "percent") {
        state.discountValue = Math.min(100, nextVal);
        if (raw === "" || (Number.isFinite(parsed) && parsed >= 0 && parsed <= 100)) {
          discountValidationNote = "";
          syncFieldNote("discountValidationNote", "", discountInput.closest(".field-group"));
        }
      } else {
        const subtotal = computeBillTotals(state).billSubtotal;
        const maxFixed = subtotal > 0 ? subtotal : MAX_ITEM_PRICE;
        state.discountValue = Math.min(MAX_ITEM_PRICE, nextVal);
        if (raw === "" || (Number.isFinite(parsed) && parsed >= 0 && parsed <= maxFixed)) {
          discountValidationNote = "";
          syncFieldNote("discountValidationNote", "", discountInput.closest(".field-group"));
        }
      }
      saveSession(state);
      if (isLiveMode()) scheduleLiveRoomFieldsSync({ discount_value: state.discountValue });
      updateEncodeTotalsUI();
      renderDock();
    });
    discountInput.addEventListener("blur", (event) => {
      const raw = String(event.target.value || "").trim();
      const parsed = Number(raw);
      const subtotal = computeBillTotals(state).billSubtotal;
      let nextVal = raw !== "" && Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
      if (state.discountType === "percent") {
        if (raw !== "" && (!Number.isFinite(parsed) || parsed < 0 || parsed > 100)) {
          discountValidationNote = "0%\u2013100% max.";
        } else {
          discountValidationNote = "";
        }
        nextVal = Math.min(100, nextVal);
      } else if (raw !== "" && (!Number.isFinite(parsed) || parsed < 0)) {
        discountValidationNote = "Minimum is \u20B10.";
        nextVal = 0;
      } else if (subtotal > 0 && nextVal > subtotal) {
        discountValidationNote = "Capped at bill subtotal.";
        nextVal = Number(subtotal.toFixed(2));
      } else if (subtotal === 0 && nextVal > MAX_ITEM_PRICE) {
        discountValidationNote = `Max discount is ${formatPeso(MAX_ITEM_PRICE)}.`;
        nextVal = MAX_ITEM_PRICE;
      } else {
        discountValidationNote = "";
      }
      state.discountValue = nextVal;
      event.target.value = formatNumberInput(state.discountValue);
      syncFieldNote("discountValidationNote", discountValidationNote, discountInput.closest(".field-group"));
      saveSession(state);
      if (isLiveMode()) scheduleLiveRoomFieldsSync({ discount_value: state.discountValue }, true);
      if (!isGliding) {
        updateEncodeTotalsUI();
        renderDock();
      }
    });
  }

  document.querySelectorAll("button[data-discount-type]").forEach((btn) => {
    btn.addEventListener("click", () => {
      handleSwitchDiscountType(btn.dataset.discountType);
    });
  });

  const quickEqualForm = document.getElementById("quickEqualForm");
  const quickEqualIn = document.getElementById("quickEqualInput");
  if (quickEqualIn) {
    quickEqualIn.addEventListener("input", (event) => {
      quickEqualDraft = event.target.value;
    });
  }
  if (quickEqualForm) {
    quickEqualForm.addEventListener("submit", (event) => {
      event.preventDefault();
      handleQuickEqualSplit(quickEqualIn ? quickEqualIn.value : quickEqualDraft);
    });
  }
}

function bindClaimSettleEvents() {
  const backBtn = document.getElementById("backToEncodeBtn");
  if (backBtn) {
    backBtn.addEventListener("click", () => goToStage("taya-entry"));
  }

  const openSquadBtn = document.getElementById("openSquadModalBtn");
  if (openSquadBtn) {
    openSquadBtn.addEventListener("click", () => {
      SoundFX.playClick();
      openSquadDialog();
    });
  }

  const confirmZeroShareBtn = document.getElementById("confirmZeroShareBtn");
  if (confirmZeroShareBtn) {
    confirmZeroShareBtn.addEventListener("click", () => {
      const calc = calculateShares(state);
      if (!calc.needsZeroShareConfirm) return;
      if (isLiveMode()) {
        if (!isViewerTaya() && !isLiveHost()) return;
        if (isLiveWriteBlocked()) {
          showToast("Reconnecting\u2026 please wait.", "warn");
          return;
        }
        runLockedAction("confirm-zero-share", () =>
          window.ReceivoCloud.setZeroShareConfirmedSig(state.liveRoomId, calc.claimsSignature)
            .then(() => {
              state.zeroShareConfirmedSig = calc.claimsSignature;
              SoundFX.playWinChime();
              showToast("Confirmed \u2014 receipt marked settled!");
              return refreshLiveRoomSilently(true);
            })
            .catch((err) => {
              showToast(formatFriendlyError(err, "Could not save confirmation."), "warn", 4500);
            }),
          confirmZeroShareBtn
        );
        return;
      }
      state.zeroShareConfirmedSig = calc.claimsSignature;
      SoundFX.playWinChime();
      showToast("Confirmed \u2014 receipt marked settled!");
      render({ popStamp: true });
    });
  }

  const inlineViewerSelect = document.getElementById("inlineViewerSelect");
  if (inlineViewerSelect) {
    inlineViewerSelect.addEventListener("change", (event) => {
      SoundFX.playClick();
      state.activeViewerId = event.target.value || null;
      if (!isViewerTaya()) {
        if (editingItemId) clearItemEditing(false);
        if (isWalletFormOpen) closeWalletForm();
      }
      payDraftViewerId = null;
      payFormError = "";
      render();
    });
  }

  const guestUpgradeBtn = document.getElementById("guestUpgradeCardBtn");
  if (guestUpgradeBtn) {
    guestUpgradeBtn.addEventListener("click", handleGuestSaveWithGoogle);
  }

  const inlineHandoffBtn = document.getElementById("inlineTayaHandoffBtn");
  if (inlineHandoffBtn && state.tayaId) {
    inlineHandoffBtn.addEventListener("click", () => {
      SoundFX.playClick();
      crownTaya(state.tayaId, false, false);
    });
  }

  const toggleLockClaimsBtn = document.getElementById("toggleLockClaimsBtn");
  if (toggleLockClaimsBtn) {
    toggleLockClaimsBtn.addEventListener("click", handleToggleClaimsLocked);
  }

  const joinAllBtn = document.getElementById("joinAllSharedBtn");
  if (joinAllBtn) {
    joinAllBtn.addEventListener("click", () => handleJoinAllShared(joinAllBtn));
  }

  const splitUnclaimedBtn = document.getElementById("splitUnclaimedBtn");
  if (splitUnclaimedBtn) {
    splitUnclaimedBtn.addEventListener("click", () => handleSplitUnclaimedEvenly(splitUnclaimedBtn));
  }

  const claimList = document.getElementById("claimItemsList");
  if (claimList) {
    claimList.addEventListener("click", (event) => {
      const btn = event.target.closest("button[data-action]");
      if (!btn || btn.disabled) return;
      const { action, id, delta } = btn.dataset;
      if (action === "toggle-single-qty") {
        handleToggleSingleQtyClaim(id, btn);
      } else if (action === "step-qty") {
        handleStepQtyClaim(id, Number(delta));
      } else if (action === "toggle-shared") {
        handleToggleSharedClaim(id);
      }
    });
  }

  // Pending Approvals Queue
  const approvals = document.getElementById("pendingApprovalsSection");
  if (approvals) {
    approvals.addEventListener("click", (event) => {
      const btn = event.target.closest("button[data-action]");
      if (!btn) return;
      const { action, id } = btn.dataset;
      if (action === "confirm-payment") handleResolvePayment(id, "verified", btn);
      if (action === "decline-payment") handleResolvePayment(id, "declined", btn);
    });
  }

  // Multi-Wallets Section & Add/Edit Form
  const walletsSection = document.getElementById("walletsSection");
  if (walletsSection) {
    walletsSection.addEventListener("click", (event) => {
      const btn = event.target.closest("button[data-action]");
      if (!btn) return;
      const { action, id } = btn.dataset;
      if (action === "select-wallet") {
        state.selectedWalletId = id;
        payMethodDraft = getDefaultPayMethodForWallet();
        if (isLiveMode() && (isViewerTaya() || isLiveHost())) {
          scheduleLiveRoomFieldsSync({ selected_wallet_id: id }, true);
        }
        render();
      } else if (action === "copy-wallet") {
        handleCopyWalletDetails(id, btn);
      } else if (action === "edit-wallet") {
        handleOpenEditWallet(id);
      } else if (action === "delete-wallet") {
        handleDeleteWallet(id);
      } else if (action === "zoom-qr") {
        openQrZoomDialog(id);
      }
    });
  }

  const openAddWalletBtn = document.getElementById("openAddWalletBtn");
  if (openAddWalletBtn) {
    openAddWalletBtn.addEventListener("click", handleOpenAddWallet);
  }

  const walletForm = document.getElementById("walletForm");
  if (walletForm) {
    const labelIn = document.getElementById("walletLabelInput");
    const feeIn = document.getElementById("walletFeeTagInput");
    const detailsIn = document.getElementById("walletDetailsInput");
    const qrIn = document.getElementById("walletQrInput");
    const removeQrBtn = document.getElementById("removeWalletQrBtn");
    const cancelWalletBtn = document.getElementById("cancelWalletBtn");

    if (labelIn) labelIn.addEventListener("input", (e) => { walletDraft.label = e.target.value; });
    if (feeIn) feeIn.addEventListener("input", (e) => { walletDraft.feeTag = e.target.value; });
    if (detailsIn) detailsIn.addEventListener("input", (e) => { walletDraft.accountDetails = e.target.value; });

    walletForm.querySelectorAll(".preset-chip[data-preset-label]").forEach((chip) => {
      chip.addEventListener("click", () => {
        walletDraft.label = chip.dataset.presetLabel || "";
        walletDraft.feeTag = chip.dataset.presetFee || "";
        if (labelIn) labelIn.value = walletDraft.label;
        if (feeIn) feeIn.value = walletDraft.feeTag;
        if (detailsIn) detailsIn.focus();
      });
    });

    walletForm.querySelectorAll("[data-saved-wallet-id]").forEach((chip) => {
      chip.addEventListener("click", () => {
        const sw = savedWalletsCache.find((w) => w.id === chip.dataset.savedWalletId);
        if (!sw) return;
        walletDraft.label = sw.label || "";
        walletDraft.accountDetails = sw.accountDetails || "";
        walletDraft.feeTag = sw.feeTag || "";
        walletDraft.qrDataUrl = sw.qrDataUrl || "";
        walletDraft.qrStoragePath = sw.qrStoragePath || null;
        showToast(`Auto-filled ${sw.label} from Saved Wallets.`);
        render();
      });
    });

    const saveProfileCheck = document.getElementById("saveWalletProfileCheck");
    if (saveProfileCheck) {
      saveProfileCheck.addEventListener("change", (e) => {
        saveWalletToProfile = Boolean(e.target.checked);
      });
    }

    if (qrIn) {
      qrIn.addEventListener("change", async (event) => {
        const file = event.target.files && event.target.files[0];
        if (!file || isCompressingQr) return;
        isCompressingQr = true;
        render();
        try {
          walletDraft.qrDataUrl = await compressQrImageFile(file);
          showToast("QR image compressed & attached.");
        } catch (err) {
          showToast(formatFriendlyError(err, "Could not process QR image."), "warn");
        } finally {
          isCompressingQr = false;
          render();
        }
      });
    }

    if (removeQrBtn) {
      removeQrBtn.addEventListener("click", () => {
        walletDraft.qrDataUrl = "";
        walletDraft.qrStoragePath = null;
        render();
      });
    }

    if (cancelWalletBtn) {
      cancelWalletBtn.addEventListener("click", () => {
        closeWalletForm();
        render();
      });
    }

    walletForm.addEventListener("submit", (event) => {
      event.preventDefault();
      handleSaveWallet();
    });
  }

  // Member Repayment Form
  const repayForm = document.getElementById("repayForm");
  if (repayForm) {
    const payAmountIn = document.getElementById("payAmountInput");
    const payMethodSel = document.getElementById("payMethodSelect");
    const payRefIn = document.getElementById("payRefInput");

    if (payAmountIn) {
      payAmountIn.addEventListener("input", (event) => {
        payAmountDraft = event.target.value;
        payAmountManuallyEdited = true;
        if (payFormError) {
          payFormError = "";
          payAmountIn.setAttribute("aria-invalid", "false");
          payAmountIn.removeAttribute("aria-describedby");
          const errEl = document.getElementById("payFormError");
          if (errEl) errEl.remove();
        }
      });
    }

    if (payMethodSel) {
      payMethodSel.addEventListener("change", () => {
        handlePayMethodSelectChange(payMethodSel);
      });
    }

    if (payRefIn) {
      payRefIn.addEventListener("input", (event) => {
        payRefDraft = event.target.value;
      });
    }

    repayForm.addEventListener("submit", (event) => {
      event.preventDefault();
      handleSubmitRepayment(repayForm.querySelector('button[type="submit"]'));
    });
  }

  // Payment Log Revert & Void Actions
  const logSection = document.getElementById("paymentLogSection");
  if (logSection) {
    logSection.addEventListener("click", (event) => {
      const btn = event.target.closest("button[data-action]");
      if (!btn) return;
      const { action, id } = btn.dataset;
      if (action === "revert-payment") handleRevertPayment(id);
      if (action === "void-payment") handleVoidPayment(id);
    });
  }

  // Squad Shares Quick Actions (Nudge, + Cash & Log Refund)
  const squadList = document.getElementById("squadSharesList");
  if (squadList) {
    squadList.addEventListener("click", (event) => {
      const btn = event.target.closest("button[data-action]");
      if (!btn) return;
      const { action, id } = btn.dataset;
      if (action === "nudge-member") handleCopyNudge(id, btn);
      if (action === "quick-cash") handleQuickCash(id);
      if (action === "log-refund") handleLogRefund(id);
    });
  }

  document.querySelectorAll("button[data-export-action]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (btn.dataset.exportAction === "share-receipt") handleShareSettledReceipt(btn);
      if (btn.dataset.exportAction === "copy-text") handleCopyGroupChatSummary(btn);
      if (btn.dataset.exportAction === "save-png") handleDownloadReceiptPng(btn);
    });
  });

  document.querySelectorAll("button[data-settled-exit]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (btn.dataset.settledExit === "next-round") {
        handleNewBillKeepSquad({ openInLobby: true });
      } else if (btn.dataset.settledExit === "back-lobby") {
        handleSettledBackToLobby();
      }
    });
  });
}

function renderStageContent(calc = null) {
  const mount = document.getElementById("stageContent");
  const paper = document.getElementById("receiptPaper");
  const stageEl = paper ? paper.closest(".receipt-stage") : null;
  const setClaimingPriorityClass = (active) => {
    if (paper) paper.classList.toggle("is-claiming-priority", active);
    if (stageEl) stageEl.classList.toggle("is-claiming-priority", active);
  };
  renderWebViewBanner();

  if (pendingJoinLookup) {
    setClaimingPriorityClass(false);
    document.getElementById("receiptRoomCode").textContent = `#RCV-${pendingJoinLookup.roomCode}`;
    document.getElementById("receiptDate").textContent = formatReceiptDate();
    const footerCode = document.getElementById("receiptFooterCode");
    if (footerCode) footerCode.textContent = `#RCV-${pendingJoinLookup.roomCode}`;
    mount.innerHTML = renderClaimSeatStage();
    bindClaimSeatEvents();
    return;
  }

  document.getElementById("receiptRoomCode").textContent = `#${state.roomCode}`;
  document.getElementById("receiptDate").textContent = formatReceiptDate();
  const footerCode = document.getElementById("receiptFooterCode");
  if (footerCode) footerCode.textContent = `#${state.roomCode}`;

  if (state.currentStep === "lobby") {
    setClaimingPriorityClass(false);
    mount.innerHTML = renderLobbyStage();
    bindLobbyEvents();
    return;
  }

  if (state.currentStep === "roulette") {
    setClaimingPriorityClass(false);
    mount.innerHTML = renderRouletteStage();
    bindRouletteEvents();
    return;
  }

  if (state.currentStep === "taya-entry") {
    setClaimingPriorityClass(false);
    mount.innerHTML = renderTayaEntryStage();
    bindTayaEntryEvents();
    return;
  }

  const settleCalc = calc || calculateShares(state);
  setClaimingPriorityClass(shouldPrioritizeClaiming(settleCalc));
  mount.innerHTML = renderClaimSettleStage(settleCalc);
  bindClaimSettleEvents();
}

function renderReceiptBody(calc = null) {
  renderStageContent(calc);
}

function syncRepayEditingNotice() {
  if (typeof document === "undefined") return;
  const noticeEl = document.getElementById("repayEditingNotice");
  if (!noticeEl) return;
  const show = Boolean(isLiveMode() && !pendingJoinLookup && state.roomStep === "taya-entry");
  noticeEl.hidden = !show;
}

function ensureInteractiveNotCoveredByLiveBanner() {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  const wrap = document.getElementById("liveStepBannerWrap");
  if (!wrap || wrap.hidden || typeof wrap.getBoundingClientRect !== "function") return;
  const bannerTop = wrap.getBoundingClientRect().top;
  if (!Number.isFinite(bannerTop) || bannerTop <= 0) return;

  const roleBar = document.getElementById("roleBar");
  const safeTop = (roleBar && typeof roleBar.getBoundingClientRect === "function"
    ? roleBar.getBoundingClientRect().bottom
    : 60) + 10;
  const viewportH = typeof window.innerHeight === "number" && window.innerHeight > 0 ? window.innerHeight : 667;

  const targets = [];
  const activeEl = document.activeElement;
  if (isFormInputElement(activeEl)) targets.push(activeEl);
  const submitBtn = document.querySelector('#repayForm button[type="submit"]');
  if (submitBtn && targets.indexOf(submitBtn) === -1) targets.push(submitBtn);

  let maxOverlap = 0;
  let minTargetTop = Infinity;
  targets.forEach((el) => {
    if (!el || typeof el.getBoundingClientRect !== "function") return;
    const r = el.getBoundingClientRect();
    if (r.height <= 0) return;
    if (r.top < viewportH && r.bottom > safeTop) {
      const overlap = r.bottom - (bannerTop - 8);
      if (overlap > maxOverlap) maxOverlap = overlap;
      if (r.top < minTargetTop) minTargetTop = r.top;
    }
  });

  if (maxOverlap > 1 && typeof window.scrollBy === "function") {
    const maxSafeScroll = Math.max(0, minTargetTop - safeTop);
    const nudge = Math.min(Math.ceil(maxOverlap), Math.floor(maxSafeScroll));
    if (nudge > 0) window.scrollBy(0, nudge);
  }
}

function renderLiveStepBanner() {
  if (typeof document === "undefined") return;
  const wrap = document.getElementById("liveStepBannerWrap");
  const textEl = document.getElementById("liveStepBannerText");
  const btnEl = document.getElementById("liveStepBannerBtn");
  const info = getLiveRoomStepBannerInfo(state);
  const visible = Boolean(info);

  if (document.body && document.body.classList) {
    document.body.classList.toggle("has-live-step-banner", visible);
  }
  if (!wrap) return;
  if (!visible) {
    wrap.hidden = true;
    return;
  }
  if (textEl) textEl.textContent = info.text;
  if (btnEl) {
    btnEl.textContent = info.actionLabel;
    btnEl.dataset.targetStep = info.targetStep;
  }
  wrap.hidden = false;
}

function renderChrome(calc = null, options = {}) {
  renderRoleBar(calc);
  renderStamp(Boolean(options.popStamp), calc);
  renderDock(calc);
  renderLiveStepBanner();
  syncRepayEditingNotice();
  ensureInteractiveNotCoveredByLiveBanner();
}

function findClaimSettleAnchorElement(anchor) {
  if (!anchor || typeof document === "undefined") return null;
  if (anchor.itemId) {
    const items = document.querySelectorAll("#claimItemsList > li[data-item-id]");
    for (let i = 0; i < items.length; i += 1) {
      if (items[i].getAttribute("data-item-id") === anchor.itemId) return items[i];
    }
  }
  return anchor.id ? document.getElementById(anchor.id) : null;
}

function captureClaimSettleScrollAnchor() {
  if (typeof window === "undefined" || typeof document === "undefined") return null;
  if (state.currentStep !== "claiming-settle" || window.scrollY <= 40) return null;

  const anchorIds = [
    "personalShareCard",
    "zeroShareConfirmCard",
    "walletsSection",
    "pendingApprovalsSection",
    "repayForm",
    "squadSharesSection",
    "paymentLogSection",
    "claimSection"
  ];
  const activeEl = document.activeElement;
  if (activeEl && typeof activeEl.closest === "function") {
    const activeItem = activeEl.closest("#claimItemsList > li[data-item-id]");
    if (activeItem) {
      return { itemId: activeItem.getAttribute("data-item-id"), beforeTop: activeItem.getBoundingClientRect().top };
    }
    for (let i = 0; i < anchorIds.length; i += 1) {
      const sec = document.getElementById(anchorIds[i]);
      if (sec && sec.contains(activeEl)) {
        return { id: anchorIds[i], beforeTop: sec.getBoundingClientRect().top };
      }
    }
  }

  // Anchor to the first block whose TOP edge sits below the fixed role bar and inside
  // the viewport. Anchoring a block that straddles the top edge is unreliable: its own
  // height can change (compact claiming styles revert, claim chips wrap), which would
  // push everything the user is actually looking at downward.
  const roleBar = document.getElementById("roleBar");
  const roleBarBottom = roleBar && typeof roleBar.getBoundingClientRect === "function"
    ? roleBar.getBoundingClientRect().bottom
    : 60;
  const focalY = Math.max(0, roleBarBottom) + 8;
  const viewportH = typeof window.innerHeight === "number" && window.innerHeight > 0 ? window.innerHeight : 667;
  const candidates = [];
  document.querySelectorAll("#claimItemsList > li[data-item-id]").forEach((li) => {
    const rect = li.getBoundingClientRect();
    candidates.push({ itemId: li.getAttribute("data-item-id"), rect });
  });
  anchorIds.forEach((id) => {
    if (id === "claimSection") return;
    const el = document.getElementById(id);
    if (el) candidates.push({ id, rect: el.getBoundingClientRect() });
  });
  candidates.sort((a, b) => a.rect.top - b.rect.top);

  const toAnchor = (c) => (c.itemId
    ? { itemId: c.itemId, beforeTop: c.rect.top }
    : { id: c.id, beforeTop: c.rect.top });

  for (let i = 0; i < candidates.length; i += 1) {
    if (candidates[i].rect.top >= focalY && candidates[i].rect.top < viewportH) {
      return toAnchor(candidates[i]);
    }
  }
  // Fallback: nothing starts inside the viewport (one tall block fills the screen).
  for (let i = 0; i < candidates.length; i += 1) {
    if (candidates[i].rect.bottom > focalY) return toAnchor(candidates[i]);
  }
  return null;
}

function restoreClaimSettleScrollAnchor(anchor) {
  if (!anchor || typeof window === "undefined") return;
  const nextEl = findClaimSettleAnchorElement(anchor);
  if (!nextEl || typeof nextEl.getBoundingClientRect !== "function") return;
  const delta = nextEl.getBoundingClientRect().top - anchor.beforeTop;
  if (Number.isFinite(delta) && Math.abs(delta) >= 1) {
    window.scrollBy(0, delta);
  }
}

function render(options = {}) {
  state = normalize(state);
  const calc = state.currentStep === "claiming-settle" ? calculateShares(state) : null;
  if (!options.skipSave) {
    const savedOk = saveSession(state);
    if (!savedOk && !isLiveMode() && !storageQuotaWarned) {
      storageQuotaWarned = true;
      showToast("Browser storage is full — delete old saved bills or export a JSON backup.", "warn", 5000);
    }
    // Auto-archive 100% settled offline bills into Saved Receipts (deduplicated by state.id)
    if (!isLiveMode() && calc && calc.settledReady) {
      archiveCurrentSession(true);
    }
  }

  const scrollAnchor = options.preserveScrollAnchor ? captureClaimSettleScrollAnchor() : null;
  const activeEl = document.activeElement;
  const preservedId = options.focusId ?? (activeEl && activeEl.id ? activeEl.id : null);
  const selStart = !options.focusId && activeEl && typeof activeEl.selectionStart === "number"
    ? activeEl.selectionStart
    : null;
  const selEnd = !options.focusId && activeEl && typeof activeEl.selectionEnd === "number"
    ? activeEl.selectionEnd
    : null;

  renderChrome(calc, options);
  renderReceiptBody(calc);
  restoreClaimSettleScrollAnchor(scrollAnchor);
  ensureInteractiveNotCoveredByLiveBanner();

  if (preservedId) {
    const restored = document.getElementById(preservedId);
    if (restored && restored !== document.activeElement) {
      restored.focus({ preventScroll: true });
      if (options.selectAll && typeof restored.select === "function") {
        restored.select();
      } else if (selStart !== null && typeof restored.setSelectionRange === "function") {
        try {
          restored.setSelectionRange(selStart, selEnd ?? selStart);
        } catch {
          // Non-text inputs do not support setSelectionRange.
        }
      }
    }
  }
}

/* --------------------------------------------------------------------------
   10. Motion & Synthesized Audio Layer (Slice 6 — Strictly Decoupled)
   -------------------------------------------------------------------------- */

const SoundFX = (() => {
  let audioCtx = null;

  function ensureContext() {
    if (isMuted || prefersReducedMotion()) return null;
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return null;
    if (!audioCtx) {
      try {
        audioCtx = new Ctor();
      } catch {
        return null;
      }
    }
    if (audioCtx.state === "suspended") {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }

  function playClick() {
    const ctx = ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(1050, now);
    osc.frequency.exponentialRampToValueAtTime(340, now + 0.018);

    gain.gain.setValueAtTime(0.055, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.022);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.025);
  }

  function playRouletteTick(progress = 0.5) {
    const ctx = ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const baseFreq = 520 + Math.min(1, Math.max(0, progress)) * 340;
    osc.type = "sine";
    osc.frequency.setValueAtTime(baseFreq, now);
    osc.frequency.exponentialRampToValueAtTime(baseFreq * 0.55, now + 0.024);

    gain.gain.setValueAtTime(0.06, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.028);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.03);
  }

  function playWinChime() {
    const ctx = ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((freq, i) => {
      const start = now + i * 0.065;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, start);

      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.linearRampToValueAtTime(0.065, start + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.28);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.3);
    });
  }

  function playPaperTear() {
    const ctx = ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const duration = 0.25;
    const length = Math.floor(ctx.sampleRate * duration);
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buffer.getChannelData(0);

    for (let i = 0; i < length; i += 1) {
      const env = Math.sin((i / length) * Math.PI);
      const flutter = 0.65 + 0.35 * Math.sin(i * 0.09);
      data[i] = (Math.random() * 2 - 1) * env * flutter;
    }

    const noise = ctx.createBufferSource();
    noise.buffer = buffer;

    const filter = ctx.createBiquadFilter();
    filter.type = "bandpass";
    filter.frequency.setValueAtTime(1750, now);
    filter.frequency.exponentialRampToValueAtTime(3400, now + duration);
    filter.Q.value = 1.6;

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.095, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + duration);

    noise.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    noise.start(now);
    noise.stop(now + duration);
  }

  function playPrinterFeed() {
    const ctx = ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const duration = 0.22;
    const osc = ctx.createOscillator();
    const lfo = ctx.createOscillator();
    const lfoGain = ctx.createGain();
    const gain = ctx.createGain();

    osc.type = "triangle";
    osc.frequency.setValueAtTime(145, now);
    osc.frequency.linearRampToValueAtTime(195, now + duration);

    lfo.type = "square";
    lfo.frequency.setValueAtTime(36, now);
    lfoGain.gain.setValueAtTime(0.015, now);

    gain.gain.setValueAtTime(0.032, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    lfo.connect(lfoGain);
    lfoGain.connect(gain.gain);
    osc.connect(gain);
    gain.connect(ctx.destination);

    osc.start(now);
    lfo.start(now);
    osc.stop(now + duration);
    lfo.stop(now + duration);
  }

  return {
    unlock: ensureContext,
    playClick,
    playRouletteTick,
    playWinChime,
    playPaperTear,
    playPrinterFeed
  };
})();

/* --- Launch Splash Screen: Vertical Receipt Tear (v1.3) --- */

function buildSplashArtHtml() {
  return `
    <svg class="splash-monogram" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <path class="m-body" fill="#151514" fill-rule="evenodd" d="M 10 14 Q 10 10 14 10 L 35 10 C 46.5 10 54 17.5 54 27 L 27 54 L 14 54 Q 10 54 10 50 Z M 29 18 A 9 9 0 1 0 29 36 A 9 9 0 1 0 29 18 Z" />
      <path class="m-perf" stroke="#ea4c1f" stroke-width="2.2" stroke-linecap="round" d="M 51.5 32.5 L 47 37 M 44 40 L 39.5 44.5 M 36.5 47.5 L 32 52" />
      <path class="m-stub" fill="#ea4c1f" d="M 57 30 L 57 53 Q 57 57 53 57 L 30 57 Z" />
    </svg>
    <p class="splash-wordmark">ReceivO</p>
    <p class="splash-tagline">SPLIT FAIR &middot; PAY FAST</p>
    <hr class="splash-divider">
    <div class="splash-barcode">
      <svg viewBox="0 0 176 36" fill="currentColor" aria-hidden="true">
        <rect x="2" y="0" width="3" height="36"/><rect x="8" y="0" width="2" height="36"/>
        <rect x="13" y="0" width="5" height="36"/><rect x="22" y="0" width="2" height="36"/>
        <rect x="27" y="0" width="4" height="36"/><rect x="35" y="0" width="2" height="36"/>
        <rect x="41" y="0" width="6" height="36"/><rect x="51" y="0" width="2" height="36"/>
        <rect x="56" y="0" width="3" height="36"/><rect x="63" y="0" width="5" height="36"/>
        <rect x="72" y="0" width="2" height="36"/><rect x="78" y="0" width="4" height="36"/>
        <rect x="86" y="0" width="3" height="36"/><rect x="93" y="0" width="5" height="36"/>
        <rect x="102" y="0" width="2" height="36"/><rect x="108" y="0" width="4" height="36"/>
        <rect x="116" y="0" width="2" height="36"/><rect x="122" y="0" width="6" height="36"/>
        <rect x="132" y="0" width="2" height="36"/><rect x="138" y="0" width="4" height="36"/>
        <rect x="146" y="0" width="2" height="36"/><rect x="152" y="0" width="5" height="36"/>
        <rect x="161" y="0" width="3" height="36"/><rect x="168" y="0" width="5" height="36"/>
      </svg>
      <span class="splash-barcode-code">#${escapeHtml(state.roomCode)}</span>
    </div>
  `;
}

function runSplashSequence(forceReplay = false) {
  let overlay = document.getElementById("splashOverlay");
  if (!overlay && forceReplay) {
    overlay = document.createElement("div");
    overlay.id = "splashOverlay";
    overlay.className = "splash-overlay";
    overlay.setAttribute("role", "button");
    overlay.setAttribute("tabindex", "0");
    overlay.setAttribute("aria-label", "Skip intro animation");
    overlay.innerHTML = `
      <div class="splash-backdrop"></div>
      <div class="splash-receipt-stage">
        <div class="splash-half splash-half-left"><div class="splash-zigzag"></div><div class="splash-half-clip"><div class="splash-art" data-splash-art></div></div></div>
        <div class="splash-half splash-half-right"><div class="splash-zigzag"></div><div class="splash-half-clip"><div class="splash-art" data-splash-art></div></div></div>
        <div class="splash-rip-line"></div>
      </div>
    `;
    document.body.prepend(overlay);
  }
  if (!overlay) return;

  const seenBefore = SessionStore.getSplashSeen();

  if (prefersReducedMotion() || (seenBefore && !forceReplay)) {
    overlay.remove();
    return;
  }

  SessionStore.setSplashSeen();

  const artHtml = buildSplashArtHtml();
  overlay.querySelectorAll("[data-splash-art]").forEach((slot) => {
    slot.innerHTML = artHtml;
  });

  let finished = false;
  let ripTimer = null;
  let partTimer = null;
  let doneTimer = null;

  const finishSplash = (instant = false) => {
    if (finished) return;
    finished = true;
    clearTimeout(ripTimer);
    clearTimeout(partTimer);
    clearTimeout(doneTimer);
    overlay.remove();
    if (!instant) {
      renderStamp(true);
    }
  };

  const skipSplash = () => {
    SoundFX.unlock();
    if (!overlay.classList.contains("is-parting")) {
      clearTimeout(ripTimer);
      clearTimeout(partTimer);
      clearTimeout(doneTimer);
      overlay.classList.add("is-ripping", "is-parting");
      SoundFX.playPaperTear();
      renderStamp(true);
      doneTimer = setTimeout(() => finishSplash(true), 420);
    } else {
      finishSplash(true);
    }
  };

  // Phase 2: Vertical center rip (320ms - 680ms)
  ripTimer = setTimeout(() => {
    if (finished) return;
    overlay.classList.add("is-ripping");
    SoundFX.playPaperTear();
  }, 320);

  // Phase 3: 3D parting reveal (680ms - 1220ms)
  partTimer = setTimeout(() => {
    if (finished) return;
    overlay.classList.add("is-parting");
    renderStamp(true);
  }, 680);

  doneTimer = setTimeout(() => {
    finishSplash(true);
  }, 1240);

  overlay.addEventListener("click", skipSplash);
  overlay.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      skipSplash();
    }
  });
}

/* --- Tear-Where-You-Stop 3D Stage Transitions (designC Physics) --- */

let activeTearTimer = null;
let activePrintAnim = null;

function syncPrinterThroatGeometry() {
  const dock = document.getElementById("printerDock");
  const back = document.getElementById("printerSlotBack");
  if (dock && back) {
    back.style.height = `${dock.offsetHeight + 13}px`;
  }
}

function getTearerLineY() {
  const bar = document.getElementById("printerTearerBar");
  if (!bar) return window.innerHeight - 138;
  return bar.getBoundingClientRect().top + 2;
}

function cleanupActiveTear() {
  if (activeTearTimer) {
    clearTimeout(activeTearTimer);
    activeTearTimer = null;
  }
  if (activePrintAnim) {
    activePrintAnim.cancel();
    activePrintAnim = null;
  }
  const cloneLayer = document.getElementById("tearCloneLayer");
  if (cloneLayer) cloneLayer.innerHTML = "";
  const liveSeam = document.getElementById("liveSwipeSeam");
  if (liveSeam) liveSeam.remove();
  const tearerBar = document.getElementById("printerTearerBar");
  if (tearerBar) tearerBar.classList.remove("is-tearing", "is-printing");
  const paper = document.getElementById("receiptPaper");
  if (paper) {
    paper.style.transition = "";
    paper.style.transform = "";
    paper.style.transformOrigin = "";
    paper.style.clipPath = "";
    paper.style.opacity = "";
  }
  isGliding = false;
}

function animatePrintUp(duration = 420) {
  const paper = document.getElementById("receiptPaper");
  if (!paper || prefersReducedMotion() || typeof paper.animate !== "function") return null;

  const newHeight = Math.max(240, paper.offsetHeight);
  const paperRect = paper.getBoundingClientRect();
  const tearLineY = getTearerLineY();

  const visibleHeightAboveSlot = Math.max(180, Math.min(newHeight, tearLineY - paperRect.top + 4));
  const feedDist = visibleHeightAboveSlot;
  const baseClipBottom = Math.max(0, newHeight - visibleHeightAboveSlot);

  const frameAt = (progress) => {
    const ty = feedDist * (1 - progress);
    const cb = baseClipBottom + ty;
    return {
      transform: `translate3d(0, ${ty.toFixed(1)}px, 0)`,
      clipPath: `inset(-28px -48px ${cb.toFixed(1)}px -48px)`
    };
  };

  try {
    return paper.animate(
      [
        { ...frameAt(0), opacity: 0.98, offset: 0 },
        { ...frameAt(0.32), opacity: 1, offset: 0.28 },
        { ...frameAt(0.66), opacity: 1, offset: 0.58 },
        { ...frameAt(0.88), opacity: 1, offset: 0.82 },
        { ...frameAt(1), opacity: 1, offset: 1 }
      ],
      {
        duration,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
        fill: "both"
      }
    );
  } catch {
    return null;
  }
}

function transitionToStage(nextStage, direction = 1, swipeStart = null) {
  const paper = document.getElementById("receiptPaper");
  const cloneLayer = document.getElementById("tearCloneLayer");
  const tearerBar = document.getElementById("printerTearerBar");
  const stampEl = document.getElementById("rubberStamp");

  if (!paper || !cloneLayer || prefersReducedMotion() || typeof paper.animate !== "function") {
    state.currentStep = nextStage;
    render();
    window.scrollTo({ top: 0, behavior: "auto" });
    return;
  }

  cleanupActiveTear();
  isGliding = true;

  if (document.activeElement && typeof document.activeElement.blur === "function") {
    document.activeElement.blur();
  }

  const isForward = direction >= 0;
  const sign = isForward ? -1 : 1;

  SoundFX.playPaperTear();
  if (tearerBar) tearerBar.classList.add("is-tearing");
  if (stampEl) stampEl.classList.add("is-receding");

  // Batch layout reads BEFORE writing DOM
  const savedTransform = paper.style.transform;
  paper.style.transition = "none";
  paper.style.transform = "";
  const paperRect = paper.getBoundingClientRect();
  const tearerY = getTearerLineY();
  const cutY = Math.max(56, Math.min(paperRect.height, tearerY - paperRect.top));

  const sliceWrap = document.createElement("div");
  sliceWrap.className = "tear-slice-wrap";
  sliceWrap.style.left = `${paperRect.left}px`;
  sliceWrap.style.top = `${paperRect.top - 10}px`;
  sliceWrap.style.width = `${paperRect.width}px`;
  sliceWrap.style.height = `${cutY + 10}px`;

  const sliceClip = document.createElement("div");
  sliceClip.className = "tear-slice-clip";

  const paperClone = paper.cloneNode(true);
  paperClone.removeAttribute("id");
  paperClone.style.marginTop = "10px";
  paperClone.style.transform = "";
  paperClone.style.transition = "";
  paperClone.querySelectorAll("[id]").forEach((node) => node.removeAttribute("id"));
  sliceClip.appendChild(paperClone);

  const slipTeeth = document.createElement("div");
  slipTeeth.className = "tear-slice-teeth";

  const slipSeam = document.createElement("div");
  slipSeam.className = "torn-slip-seam";

  sliceWrap.appendChild(sliceClip);
  sliceWrap.appendChild(slipTeeth);
  sliceWrap.appendChild(slipSeam);
  cloneLayer.appendChild(sliceWrap);

  const startTx = swipeStart ? swipeStart.tx : 0;
  const startTy = swipeStart ? swipeStart.ty : 0;
  const startRot = swipeStart ? swipeStart.rot : 0;
  const startRip = swipeStart ? swipeStart.rip : 0;

  if (savedTransform || swipeStart) {
    sliceWrap.style.transform = `translate3d(${startTx}px, ${startTy}px, 0) rotateZ(${startRot}deg)`;
  }
  slipSeam.style.transformOrigin = isForward ? "right center" : "left center";
  slipSeam.style.transform = `scaleX(${startRip})`;
  slipSeam.style.opacity = startRip > 0.02 ? "1" : "0";

  // Switch state & render hidden inside slot while outgoing slip rips off
  state.currentStep = nextStage;
  window.scrollTo({ top: 0, behavior: "auto" });
  render();
  paper.style.opacity = "0";

  const ripPhaseMs = swipeStart ? 75 : 155;
  const flyDurationMs = 450;
  const printDurationMs = 420;

  requestAnimationFrame(() => {
    slipSeam.style.transition = `transform ${ripPhaseMs}ms cubic-bezier(0.35, 0, 0.2, 1), opacity 75ms ease`;
    slipSeam.style.transform = "scaleX(1)";
    slipSeam.style.opacity = "1";

    const pullX = isForward ? Math.min(startTx - 16, -16) : Math.max(startTx + 16, 16);
    const pullY = Math.min(startTy - 12, -12);
    const pullRot = isForward ? Math.min(startRot - 2.2, -2.4) : Math.max(startRot + 2.2, 2.4);

    sliceWrap.style.transition = `transform ${ripPhaseMs}ms cubic-bezier(0.25, 0.46, 0.45, 0.94)`;
    sliceWrap.style.transform = `translate3d(${pullX}px, ${pullY}px, 16px) rotateX(5deg) rotateY(${-sign * 4}deg) rotateZ(${pullRot}deg)`;

    activeTearTimer = setTimeout(() => {
      slipTeeth.style.opacity = "1";
      slipSeam.style.opacity = "0";

      if (tearerBar) {
        tearerBar.classList.remove("is-tearing");
        tearerBar.classList.add("is-printing");
      }
      SoundFX.playPrinterFeed();

      sliceWrap.animate(
        [
          {
            transform: `translate3d(${pullX}px, ${pullY}px, 16px) rotateX(5deg) rotateY(${-sign * 4}deg) rotateZ(${pullRot}deg) scale(1)`,
            opacity: 1,
            filter: "drop-shadow(0 22px 32px rgba(0, 0, 0, 0.62))"
          },
          {
            transform: `translate3d(${sign * 34}%, -92px, 52px) rotateX(14deg) rotateY(${-sign * 11}deg) rotateZ(${sign * 7.5}deg) scale(0.93)`,
            opacity: 0.88,
            filter: "drop-shadow(0 36px 44px rgba(0, 0, 0, 0.42))",
            offset: 0.45
          },
          {
            transform: `translate3d(${sign * 78}%, -186px, 84px) rotateX(22deg) rotateY(${-sign * 18}deg) rotateZ(${sign * 13}deg) scale(0.83)`,
            opacity: 0,
            filter: "drop-shadow(0 48px 52px rgba(0, 0, 0, 0.12))"
          }
        ],
        {
          duration: flyDurationMs,
          easing: "cubic-bezier(0.32, 0.04, 0.22, 1)",
          fill: "forwards"
        }
      );

      paper.style.opacity = "";
      activePrintAnim = animatePrintUp(printDurationMs);

      activeTearTimer = setTimeout(() => {
        cleanupActiveTear();
        renderStamp(true);
        syncPrinterThroatGeometry();
      }, Math.max(flyDurationMs, printDurationMs) + 30);
    }, Math.max(30, ripPhaseMs - 15));
  });
}

/* --- Horizontal Pointer Swipe Gesture with Live Torn-Paper Seam --- */

function attachHorizontalSwipe() {
  const paper = document.getElementById("receiptPaper");
  if (!paper || paper.dataset.swipeBound === "1") return;
  paper.dataset.swipeBound = "1";

  let activePointerId = null;
  let startX = 0;
  let startY = 0;
  let lockedAxis = null;
  let liveTx = 0;
  let liveTy = 0;
  let liveRot = 0;
  let liveRip = 0;
  let swipeBaseRect = null;
  let swipeTearY = 0;
  let liveSeamEl = null;

  const isInteractiveTarget = (el) => {
    if (!el || !(el instanceof Element)) return false;
    return Boolean(el.closest("input, textarea, select, button, label, a"));
  };

  const removeLiveSeam = () => {
    if (liveSeamEl) {
      liveSeamEl.remove();
      liveSeamEl = null;
    }
  };

  paper.addEventListener("pointerdown", (event) => {
    if (prefersReducedMotion() || isGliding || isSpinning) return;
    if (!event.isPrimary || event.button !== 0 || isInteractiveTarget(event.target)) return;
    // 24px left/right edge dead zones so iOS Safari / Android edge-back never collides
    if (event.clientX < 24 || event.clientX > window.innerWidth - 24) return;

    activePointerId = event.pointerId;
    startX = event.clientX;
    startY = event.clientY;
    lockedAxis = null;
    liveTx = 0;
    liveTy = 0;
    liveRot = 0;
    liveRip = 0;
    swipeBaseRect = paper.getBoundingClientRect();
    swipeTearY = getTearerLineY();
    try {
      paper.setPointerCapture(event.pointerId);
    } catch {
      // Window listeners below remain active as fallback.
    }
  });

  const handlePointerMove = (event) => {
    if (activePointerId === null || event.pointerId !== activePointerId || isGliding) return;

    const dx = event.clientX - startX;
    const dy = event.clientY - startY;

    if (!lockedAxis) {
      if (Math.abs(dy) > 10 && Math.abs(dx) <= Math.abs(dy) * 1.5) {
        lockedAxis = "y";
        try { paper.releasePointerCapture(activePointerId); } catch {}
        activePointerId = null;
        return;
      }
      if (Math.abs(dx) < 12 || Math.abs(dx) <= Math.abs(dy) * 1.5) return;
      lockedAxis = "x";
    }

    const isLeft = dx < 0;
    const curIdx = STAGES.indexOf(state.currentStep);
    const targetStage = STAGES[isLeft ? curIdx + 1 : curIdx - 1] || null;
    const unlocked = Boolean(targetStage && canEnterStage(state, targetStage));

    const width = Math.max(280, swipeBaseRect ? swipeBaseRect.width : paper.offsetWidth);
    const damped = dx * (unlocked ? 1 : 0.28);
    const ripProgress = unlocked ? Math.min(0.85, Math.abs(dx) / (width * 0.42)) : 0;

    liveTx = damped * 0.42;
    liveTy = -ripProgress * 10;
    liveRot = (damped / width) * 3.6;
    liveRip = ripProgress;

    const pivotY = swipeBaseRect ? Math.max(60, swipeTearY - swipeBaseRect.top) : paper.offsetHeight;
    paper.style.transition = "none";
    paper.style.transformOrigin = `50% ${pivotY}px`;
    paper.style.transform = `translate3d(${liveTx.toFixed(1)}px, ${liveTy.toFixed(1)}px, ${(ripProgress * 14).toFixed(1)}px) rotateX(${(ripProgress * 4).toFixed(2)}deg) rotateZ(${liveRot.toFixed(2)}deg)`;

    if (unlocked && swipeBaseRect) {
      if (!liveSeamEl) {
        liveSeamEl = document.createElement("div");
        liveSeamEl.id = "liveSwipeSeam";
        liveSeamEl.className = "live-swipe-seam";
        document.body.appendChild(liveSeamEl);
      }
      liveSeamEl.style.left = `${swipeBaseRect.left}px`;
      liveSeamEl.style.width = `${swipeBaseRect.width}px`;
      liveSeamEl.style.top = `${swipeTearY - 5}px`;
      liveSeamEl.style.transition = "none";
      liveSeamEl.style.transformOrigin = isLeft ? "right center" : "left center";
      liveSeamEl.style.transform = `scaleX(${ripProgress.toFixed(3)})`;
      liveSeamEl.style.opacity = ripProgress > 0.03 ? "1" : "0";
    } else {
      removeLiveSeam();
    }
  };

  const finishPointer = (event, cancelled = false) => {
    if (activePointerId === null || event.pointerId !== activePointerId) return;
    const pid = activePointerId;
    activePointerId = null;
    try { paper.releasePointerCapture(pid); } catch {}

    if (lockedAxis !== "x" || cancelled) {
      removeLiveSeam();
      paper.style.transition = "transform 280ms cubic-bezier(0.22, 1, 0.36, 1)";
      paper.style.transform = "";
      return;
    }

    const isLeft = liveTx < 0;
    const curIdx = STAGES.indexOf(state.currentStep);
    const targetStage = STAGES[isLeft ? curIdx + 1 : curIdx - 1] || null;
    const unlocked = Boolean(targetStage && canEnterStage(state, targetStage));

    if (unlocked && targetStage && liveRip >= 0.36) {
      removeLiveSeam();
      goToStage(targetStage, {
        direction: isLeft ? 1 : -1,
        swipeStart: { tx: liveTx, ty: liveTy, rot: liveRot, rip: liveRip }
      });
      return;
    }

    if (!unlocked && targetStage && Math.abs(liveTx) > 16) {
      showToast("Complete the previous step first.", "warn");
    }
    paper.style.transition = "transform 280ms cubic-bezier(0.22, 1, 0.36, 1)";
    paper.style.transform = "";
    if (liveSeamEl) {
      const seamRef = liveSeamEl;
      liveSeamEl = null;
      seamRef.style.transition = "transform 200ms ease, opacity 200ms ease";
      seamRef.style.transform = "scaleX(0)";
      seamRef.style.opacity = "0";
      setTimeout(() => seamRef.remove(), 220);
    }
  };

  window.addEventListener("pointermove", handlePointerMove);
  window.addEventListener("pointerup", (event) => finishPointer(event, false));
  window.addEventListener("pointercancel", (event) => finishPointer(event, true));
}

/* --------------------------------------------------------------------------
   11. Navigation & Global Event Bindings
   -------------------------------------------------------------------------- */

function goToStage(stage, options = {}) {
  if (!canEnterStage(state, stage)) {
    showToast("Complete the previous step first.", "warn");
    return;
  }
  if (stage === state.currentStep) return;

  cancelRouletteSpin();
  tayaRerollUnlocked = false;
  localNavEpoch += 1;
  pendingAutoAdvanceStep = null;
  liveRenderDeferred = false;
  liveDeferredPopStamp = false;
  deferredBlurTarget = null;
  if (
    isLiveMode() &&
    options.syncRoomStep !== false &&
    (isLiveHost() || isViewerTaya()) &&
    !isLiveWriteBlocked()
  ) {
    state.roomStep = stage;
    lastSyncedRoomStep = stage;
    pendingStepWrites += 1;
    Promise.resolve(scheduleLiveRoomFieldsSync({ current_step: stage }, true)).finally(() => {
      pendingStepWrites -= 1;
      if (pendingStepWrites === 0) refreshLiveRoomSilently();
    });
  }
  const curIdx = STAGES.indexOf(state.currentStep);
  const nextIdx = STAGES.indexOf(stage);
  const direction = options.direction ?? (nextIdx >= curIdx ? 1 : -1);
  transitionToStage(stage, direction, options.swipeStart || null);
}

function initEventListeners() {
  // Unlock Web Audio silently on first user interaction
  window.addEventListener("pointerdown", () => SoundFX.unlock(), { once: true, passive: true });
  window.addEventListener("keydown", () => SoundFX.unlock(), { once: true, passive: true });

  const viewerSelect = document.getElementById("viewerSelect");
  viewerSelect.addEventListener("change", (event) => {
    SoundFX.playClick();
    state.activeViewerId = event.target.value || null;
    if (!isViewerTaya()) {
      if (editingItemId) clearItemEditing(false);
      if (isWalletFormOpen) closeWalletForm();
    }
    payDraftViewerId = null;
    payFormError = "";
    render();
  });

  const muteBtn = document.getElementById("muteBtn");
  muteBtn.addEventListener("click", () => {
    isMuted = !isMuted;
    saveMuted(isMuted);
    if (!isMuted) SoundFX.playClick();
    renderChrome();
    showToast(isMuted ? "Sound muted." : "Sound enabled.");
  });

  const goLiveTopBtn = document.getElementById("goLiveTopBtn");
  if (goLiveTopBtn) {
    goLiveTopBtn.addEventListener("click", () => {
      SoundFX.playClick();
      openAuthDialog();
    });
  }

  const inviteRoomBtn = document.getElementById("inviteRoomBtn");
  if (inviteRoomBtn) {
    inviteRoomBtn.addEventListener("click", () => {
      SoundFX.playClick();
      openInviteDialog();
    });
  }

  const billsBtn = document.getElementById("billsBtn");
  if (billsBtn) {
    billsBtn.addEventListener("click", () => {
      SoundFX.playClick();
      openBillsDialog();
    });
  }

  const liveStepBannerBtn = document.getElementById("liveStepBannerBtn");
  if (liveStepBannerBtn) {
    liveStepBannerBtn.addEventListener("click", () => {
      const info = getLiveRoomStepBannerInfo(state);
      if (!info || !canEnterStage(state, info.targetStep)) return;
      SoundFX.playClick();
      goToStage(info.targetStep, { syncRoomStep: false });
    });
  }

  document.querySelectorAll("[data-close-dialog]").forEach((btn) => {
    btn.addEventListener("click", () => closeDialogById(btn.dataset.closeDialog));
  });

  ["billsDialog", "qrDialog", "copyFallbackDialog", "authDialog", "inviteDialog", "squadDialog", "guideDialog"].forEach((dlgId) => {
    const dlg = document.getElementById(dlgId);
    if (!dlg) return;
    // Light dismiss when clicking backdrop
    dlg.addEventListener("click", (event) => {
      if (event.target === dlg) dlg.close();
    });
    if (dlgId === "authDialog") {
      dlg.addEventListener("close", () => {
        if (authUser && window.ReceivoCloud && window.ReceivoCloud.isPermanentUser(authUser)) {
          setPendingGoLiveFlag(false);
        }
      });
    }
    if (dlgId === "squadDialog") {
      dlg.addEventListener("close", () => {
        resetSquadModalTransientState();
      });
    }
    if (dlgId === "guideDialog") {
      dlg.addEventListener("close", () => {
        setGuideStep(0);
      });
    }
  });

  const guideTablist = document.getElementById("guideTablist");
  if (guideTablist) {
    guideTablist.addEventListener("click", (event) => {
      const tab = event.target.closest("button[data-guide-tab]");
      if (!tab) return;
      SoundFX.playClick();
      setGuideStep(Number(tab.dataset.guideTab));
    });
    guideTablist.addEventListener("keydown", (event) => {
      if (event.key === "ArrowRight") {
        event.preventDefault();
        SoundFX.playClick();
        setGuideStep(guideStepIndex + 1, { focusTab: true });
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        SoundFX.playClick();
        setGuideStep(guideStepIndex - 1, { focusTab: true });
      } else if (event.key === "Home") {
        event.preventDefault();
        SoundFX.playClick();
        setGuideStep(0, { focusTab: true });
      } else if (event.key === "End") {
        event.preventDefault();
        SoundFX.playClick();
        setGuideStep(GUIDE_STEP_COUNT - 1, { focusTab: true });
      }
    });
  }

  const guideBackBtn = document.getElementById("guideBackBtn");
  if (guideBackBtn) {
    guideBackBtn.addEventListener("click", () => {
      if (guideStepIndex === 0) return;
      SoundFX.playClick();
      setGuideStep(guideStepIndex - 1);
    });
  }

  const guideNextBtn = document.getElementById("guideNextBtn");
  if (guideNextBtn) {
    guideNextBtn.addEventListener("click", () => {
      SoundFX.playClick();
      if (guideStepIndex >= GUIDE_STEP_COUNT - 1) {
        closeDialogById("guideDialog");
        return;
      }
      setGuideStep(guideStepIndex + 1);
    });
  }

  const guideStageWrap = document.getElementById("guideStageWrap");
  if (guideStageWrap) {
    let swipeStartX = 0;
    let swipeStartY = 0;
    guideStageWrap.addEventListener("touchstart", (event) => {
      if (!event.touches || event.touches.length !== 1) return;
      swipeStartX = event.touches[0].clientX;
      swipeStartY = event.touches[0].clientY;
    }, { passive: true });
    guideStageWrap.addEventListener("touchend", (event) => {
      if (!event.changedTouches || event.changedTouches.length !== 1) return;
      const dx = event.changedTouches[0].clientX - swipeStartX;
      const dy = event.changedTouches[0].clientY - swipeStartY;
      if (Math.abs(dx) < 44 || Math.abs(dx) < Math.abs(dy) * 1.4) return;
      if (dx < 0 && guideStepIndex < GUIDE_STEP_COUNT - 1) {
        SoundFX.playClick();
        setGuideStep(guideStepIndex + 1);
      } else if (dx > 0 && guideStepIndex > 0) {
        SoundFX.playClick();
        setGuideStep(guideStepIndex - 1);
      }
    }, { passive: true });
  }

  const authBody = document.getElementById("authDialogBody");
  if (authBody) {
    authBody.addEventListener("input", (event) => {
      if (event.target.id === "authEmailInput") authEmailDraft = event.target.value;
      if (event.target.id === "authOtpInput") authOtpDraft = event.target.value;
      if (event.target.id === "hostFallbackNameInput") hostFallbackNameDraft = event.target.value;
    });
    authBody.addEventListener("submit", async (event) => {
      if (event.target.id === "authMagicForm") {
        event.preventDefault();
        const email = String(authEmailDraft || "").trim();
        if (!email || !email.includes("@")) {
          authSheetNote = "Enter a valid email address.";
          renderAuthDialogBody();
          return;
        }
        authSheetBusy = true;
        authSheetNote = "";
        renderAuthDialogBody();
        try {
          setPendingGoLiveFlag(true);
          await window.ReceivoCloud.signInWithMagicLink(email, { golive: "1" });
          authOtpSent = true;
          authOtpDraft = "";
          authSheetNote = `Sent to ${email}! Enter the 6-digit code below (or open the magic link in this browser).`;
        } catch (err) {
          setPendingGoLiveFlag(false);
          authSheetNote = formatFriendlyError(err, "Could not send sign-in email.");
        } finally {
          authSheetBusy = false;
          renderAuthDialogBody();
        }
        return;
      }
      if (event.target.id === "authOtpForm") {
        event.preventDefault();
        const email = String(authEmailDraft || "").trim();
        const token = String(authOtpDraft || "").replace(/\s+/g, "").trim();
        if (!token || token.length < 6) {
          authSheetNote = "Enter the 6-digit code from your email.";
          renderAuthDialogBody();
          return;
        }
        authSheetBusy = true;
        authSheetNote = "";
        renderAuthDialogBody();
        try {
          const data = await window.ReceivoCloud.verifyEmailOtp(email, token);
          authUser = (data && data.user) || await window.ReceivoCloud.getCurrentUser();
          authOtpSent = false;
          authOtpDraft = "";
          await loadHostPerks();
          SoundFX.playWinChime();
          renderChrome();
        } catch (err) {
          authSheetNote = formatFriendlyError(err, "Invalid or expired code. Tap Resend to get a new one.");
        } finally {
          authSheetBusy = false;
          renderAuthDialogBody();
        }
      }
    });
    authBody.addEventListener("click", async (event) => {
      const btn = event.target.closest("button");
      if (!btn || btn.disabled) return;
      if (btn.id === "authGoogleBtn") {
        if (detectInAppWebView()) {
          authSheetNote = "Google blocks sign-in inside Messenger/Instagram/Viber browsers. Use Email Code below or open in Chrome/Safari.";
          renderAuthDialogBody();
          return;
        }
        authSheetBusy = true;
        authSheetNote = "";
        renderAuthDialogBody();
        try {
          setPendingGoLiveFlag(true);
          await window.ReceivoCloud.signInWithGoogle({ golive: "1" });
        } catch (err) {
          setPendingGoLiveFlag(false);
          authSheetBusy = false;
          authSheetNote = formatFriendlyError(err, "Could not start Google sign-in. Try Email Code below.");
          renderAuthDialogBody();
        }
        return;
      }
      if (btn.dataset.pickHostSeat) {
        selectedHostSeatLocalId = btn.dataset.pickHostSeat;
        renderAuthDialogBody();
        return;
      }
      if (btn.id === "confirmGoLiveBtn") {
        handleUpgradeToLiveRoom();
      }
    });
  }

  const inviteBody = document.getElementById("inviteDialogBody");
  if (inviteBody) {
    inviteBody.addEventListener("click", async (event) => {
      const btn = event.target.closest("button");
      if (!btn || btn.disabled) return;
      if (btn.id === "copyInviteLinkBtn") {
        const res = await copyTextToClipboard(getLiveInviteUrl(state.rawRoomCode));
        if (res === "copied") {
          flashButtonCopied(btn, "Invite Link Copied \u2713");
          showToast("Invite link copied — paste in your barkada chat!");
        } else if (res === "fallback") {
          showToast("Clipboard blocked — copy from the box.", "warn");
        }
        return;
      }
      if (btn.id === "confirmTayaHandoffBtn" && state.tayaId) {
        crownTaya(state.tayaId, false, false);
        return;
      }
      if (btn.dataset.releaseSeat) {
        handleHostReleaseSeat(btn.dataset.releaseSeat);
        return;
      }
      if (btn.id === "hostToggleOverrideBtn") {
        hostEmergencyEditMode = !hostEmergencyEditMode;
        SoundFX.playClick();
        showToast(hostEmergencyEditMode ? "Host override enabled." : "Host override turned off.");
        renderInviteDialogBody();
        render();
        return;
      }
      if (btn.id === "deleteRoomWipeBtn") {
        handleDeleteLiveRoomAndWipe(null, "", btn, "Tap again to delete");
      }
    });
  }

  const copyFallbackSelectBtn = document.getElementById("copyFallbackSelectBtn");
  if (copyFallbackSelectBtn) {
    copyFallbackSelectBtn.addEventListener("click", () => {
      const ta = document.getElementById("copyFallbackTextarea");
      if (ta) {
        ta.focus();
        ta.select();
        showToast("Text selected — press Copy.");
      }
    });
  }

  const billsBody = document.getElementById("billsDialogBody");
  if (billsBody) {
    billsBody.addEventListener("submit", (event) => {
      if (event.target.id !== "billsJoinRoomForm") return;
      event.preventDefault();
      const input = document.getElementById("billsJoinCodeInput");
      const errEl = document.getElementById("billsJoinError");
      const clean = String(input ? input.value : "").trim().toUpperCase().replace(/^RCV-/, "").replace(/[^A-Z0-9]/g, "");
      if (!/^[A-Z0-9]{6}$/.test(clean)) {
        if (errEl) {
          errEl.textContent = "Enter a 6-character Live Room code (e.g. 8CK7U2).";
          errEl.hidden = false;
        }
        return;
      }
      if (errEl) errEl.hidden = true;
      closeDialogById("billsDialog");
      openLiveRoomByCode(clean);
    });

    billsBody.addEventListener("click", (event) => {
      const btn = event.target.closest("button");
      if (!btn || btn.disabled) return;
      if (btn.id === "leaveLiveToOfflineBtn") {
        leaveLiveRoomToPassAround();
        return;
      }
      if (btn.id === "deleteLiveRoomBillsBtn") {
        handleDeleteLiveRoomAndWipe(null, "", btn, "Tap again to delete");
        return;
      }
      if (btn.dataset.deleteLiveTabId) {
        handleDeleteLiveRoomAndWipe(btn.dataset.deleteLiveTabId, btn.dataset.deleteLiveTabTitle || "", btn, "Del?");
        return;
      }
      if (btn.id === "openAuthFromTabsBtn") {
        closeDialogById("billsDialog");
        openAuthDialog();
        return;
      }
      if (btn.id === "upgradeGuestDialogBtn") {
        handleGuestSaveWithGoogle();
        return;
      }
      if (btn.id === "signOutAccountBtn") {
        (async () => {
          try {
            await window.ReceivoCloud.signOut();
            authUser = null;
            savedWalletsCache = [];
            myTabsCache = [];
            closeDialogById("billsDialog");
            if (isLiveMode()) leaveLiveRoomToPassAround("Signed out — switched to offline Pass-Around.");
            else {
              showToast("Signed out.");
              render();
            }
          } catch (err) {
            showToast(formatFriendlyError(err, "Could not sign out."), "warn");
          }
        })();
        return;
      }
      if (btn.id === "deleteAccountBtn") {
        confirmTap(
          "delete-account-confirm",
          "Permanently delete your account, all live rooms, saved wallets, and QR images? Tap again.",
          () => {
            runLockedAction("delete-account", async () => {
              try {
                await window.ReceivoCloud.deleteAccount();
                authUser = null;
                savedWalletsCache = [];
                myTabsCache = [];
                closeDialogById("billsDialog");
                if (isLiveMode()) {
                  leaveLiveRoomToPassAround("Account and all cloud data permanently deleted.");
                } else {
                  showToast("Account and all cloud data permanently deleted.");
                  render();
                }
              } catch (err) {
                showToast(formatFriendlyError(err, "Could not delete account."), "warn");
              }
            });
          },
          btn,
          "Confirm Delete?"
        );
        return;
      }
      if (btn.dataset.liveTabId) {
        const tabId = btn.dataset.liveTabId;
        closeDialogById("billsDialog");
        enterLiveRoom(tabId).catch((err) => showToast(formatFriendlyError(err, "Could not open live tab."), "warn"));
        return;
      }
      if (btn.id === "saveCurrentBillBtn") {
        archiveCurrentSession(false);
        renderBillsDialogBody();
        return;
      }
      if (btn.id === "newKeepSquadBtn") {
        handleNewBillKeepSquad();
        return;
      }
      if (btn.id === "newBlankBillBtn") {
        handleNewBlankBill();
        return;
      }
      if (btn.id === "howItWorksBtn") {
        closeDialogById("billsDialog");
        openGuideDialog();
        return;
      }
      if (btn.id === "exportJsonBtn") {
        handleExportJsonBackup();
        return;
      }
      if (btn.id === "replaySplashBtn") {
        closeDialogById("billsDialog");
        runSplashSequence(true);
        return;
      }
      const billAction = btn.dataset.billAction;
      const billId = btn.dataset.id;
      if (billAction === "open" && billId) handleRestoreArchivedBill(billId);
      if (billAction === "delete" && billId) handleDeleteArchivedBill(billId, btn);
    });
  }

  const qrBody = document.getElementById("qrDialogBody");
  if (qrBody) {
    qrBody.addEventListener("click", (event) => {
      const btn = event.target.closest("button[data-qr-copy]");
      if (btn) handleCopyWalletDetails(btn.dataset.qrCopy, btn);
    });
  }

  const squadBody = document.getElementById("squadDialogBody");
  if (squadBody) {
    squadBody.addEventListener("input", (event) => {
      if (event.target.id === "squadAddNameInput") {
        squadAddDraft = event.target.value;
        if (squadAddError) {
          squadAddError = "";
          event.target.setAttribute("aria-invalid", "false");
          event.target.removeAttribute("aria-describedby");
          const errEl = document.getElementById("squadAddError");
          if (errEl) errEl.remove();
        }
      } else if (event.target.id === "squadRenameInput") {
        renameDraft = event.target.value;
        if (renameError) {
          renameError = "";
          event.target.setAttribute("aria-invalid", "false");
          event.target.removeAttribute("aria-describedby");
          const errEl = document.getElementById("squadRenameError");
          if (errEl) errEl.remove();
        }
      }
    });
    squadBody.addEventListener("submit", (event) => {
      if (event.target.id === "squadAddForm") {
        event.preventDefault();
        const inp = document.getElementById("squadAddNameInput");
        handleSquadAddLatecomer(inp ? inp.value : squadAddDraft);
        return;
      }
      const renameId = event.target.dataset && event.target.dataset.squadRenameId;
      if (renameId) {
        event.preventDefault();
        const inp = document.getElementById("squadRenameInput");
        handleSquadSaveRename(renameId, inp ? inp.value : renameDraft);
      }
    });
    squadBody.addEventListener("click", (event) => {
      const btn = event.target.closest("button[data-squad-action]");
      if (!btn || btn.disabled) return;
      const action = btn.dataset.squadAction;
      const pid = btn.dataset.id;
      if (action === "start-rename" && pid) {
        SoundFX.playClick();
        handleSquadStartRename(pid);
      } else if (action === "cancel-rename") {
        SoundFX.playClick();
        renamingParticipantId = null;
        renameDraft = "";
        renameError = "";
        renderSquadDialogBody();
      } else if (action === "remove" && pid) {
        SoundFX.playClick();
        handleSquadRemoveLatecomer(pid, btn);
      }
    });
  }

  const toastEl = document.getElementById("toast");
  if (toastEl) {
    toastEl.addEventListener("click", dismissToast);
  }

  const resetBtn = document.getElementById("resetBtn");
  resetBtn.addEventListener("click", () => {
    SoundFX.playClick();
    if (isLiveMode()) {
      const liveResetMsg = isLiveHost()
        ? "Leave Live Room to offline? Tap again (or open Receipts to delete room)."
        : "Leave this Live Room and return to offline Pass-Around? Tap again.";
      confirmTap("leave-live-room", liveResetMsg, () => {
        leaveLiveRoomToPassAround("Left Live Room — back in offline Pass-Around.");
      });
      return;
    }
    const calc = calculateShares(state);
    const unpaidFriends = calc.shares.filter(
      (s) => !s.isTaya && !s.isLibre && (s.status === "unpaid" || s.status === "partial" || s.status === "pending")
    );
    const warning = unpaidFriends.length > 0 && calc.tayaLeftToCollect >= 0.01
      ? `${unpaidFriends.length} friend${unpaidFriends.length === 1 ? "" : "s"} still owe ${formatPeso(calc.tayaLeftToCollect)}. Clear anyway? Tap again.`
      : "Reset receipt to blank? Tap again to confirm.";

    confirmTap("reset-session", warning, () => {
      if (state.participants.length > 0 || state.items.length > 0) {
        SessionStore.archiveRecent(state);
      }
      cancelRouletteSpin();
      cleanupActiveTear();
      memberDraft = "";
      memberFormError = "";
      quickEqualDraft = "";
      clearItemEditing(false);
      closeWalletForm();
      payDraftViewerId = null;
      payAmountDraft = "";
      payRefDraft = "";
      payFormError = "";
      state = normalize(createBlankSession());
      syncUrlRoomCode(state.roomCode);
      showToast("Receipt archived & reset to blank Lobby.");
      render();
    });
  });

  const dockNav = document.getElementById("dockNav");
  dockNav.addEventListener("click", (event) => {
    const tab = event.target.closest(".dock-tab");
    if (!tab || tab.disabled) return;
    SoundFX.playClick();
    goToStage(tab.dataset.stage);
  });

  dockNav.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    const unlockedTabs = Array.from(dockNav.querySelectorAll(".dock-tab:not(:disabled)"));
    if (unlockedTabs.length < 2) return;
    const currentIdx = unlockedTabs.indexOf(document.activeElement);
    if (currentIdx === -1) return;
    event.preventDefault();
    const delta = event.key === "ArrowRight" ? 1 : -1;
    const nextTab = unlockedTabs[(currentIdx + delta + unlockedTabs.length) % unlockedTabs.length];
    nextTab.focus();
    SoundFX.playClick();
    goToStage(nextTab.dataset.stage);
  });

  if (typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(() => {
      updateDockPillGeometry();
      syncPrinterThroatGeometry();
    });
    ro.observe(dockNav);
    const dockEl = document.getElementById("printerDock");
    if (dockEl) ro.observe(dockEl);
  }
  window.addEventListener("resize", () => {
    updateDockPillGeometry();
    syncPrinterThroatGeometry();
  });
  syncPrinterThroatGeometry();
  requestAnimationFrame(syncPrinterThroatGeometry);

  window.addEventListener("online", () => {
    if (!isLiveMode()) return;
    liveConnectionStatus = "reconnecting";
    renderChrome();
    subscribeCurrentLiveRoom(state.liveRoomId)
      .then(() => refreshLiveRoomSilently())
      .catch(() => {});
  });

  window.addEventListener("offline", () => {
    if (!isLiveMode()) return;
    liveConnectionStatus = "offline";
    renderChrome();
    showToast("You are offline — Live claims & payments paused.", "warn");
  });

  // Resync room & recover suspended mobile WebSockets when returning from GCash/Maya/background
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible" || !isLiveMode()) return;
    if (navigator.onLine === false) return;
    if (liveConnectionStatus !== "connected") {
      subscribeCurrentLiveRoom(state.liveRoomId)
        .then(() => refreshLiveRoomSilently())
        .catch(() => {});
    } else {
      refreshLiveRoomSilently();
    }
  });

  // Auto-resign expired wallet QR images once on error
  document.addEventListener("error", (event) => {
    const img = event.target;
    if (!(img instanceof HTMLImageElement) || img.dataset.qrRetried === "1") return;
    const storagePath = img.dataset.qrStoragePath;
    if (!storagePath || !window.ReceivoCloud || typeof window.ReceivoCloud.resignQrPath !== "function") return;
    img.dataset.qrRetried = "1";
    window.ReceivoCloud.resignQrPath(storagePath)
      .then((freshUrl) => {
        const safe = sanitizeDataImageUrl(freshUrl);
        if (safe) img.src = safe;
      })
      .catch(() => {});
  }, true);

  // Global error safety net so unexpected crashes release locks & notify user
  window.addEventListener("error", () => {
    inFlightActions.clear();
  });
  window.addEventListener("unhandledrejection", () => {
    inFlightActions.clear();
  });

  // Non-destructive How It Works guide from receipt brand header
  const brandHomeBtn = document.getElementById("brandHomeBtn");
  if (brandHomeBtn) {
    brandHomeBtn.addEventListener("click", () => {
      SoundFX.playClick();
      openGuideDialog();
    });
  }

  ["landingStartTopBtn", "landingStartBtn", "landingStartBottomBtn"].forEach((id) => {
    const btn = document.getElementById(id);
    if (btn) {
      btn.addEventListener("click", () => {
        SoundFX.playClick();
        closeLandingView(true, { revealSplash: true });
      });
    }
  });

  const landingJoinForm = document.getElementById("landingJoinForm");
  if (landingJoinForm) {
    landingJoinForm.addEventListener("submit", (event) => {
      event.preventDefault();
      const input = document.getElementById("landingRoomCodeInput");
      handleJoinFromLanding(input ? input.value : "");
    });
  }

  attachHorizontalSwipe();
}

/* --------------------------------------------------------------------------
   11B. First-Visit Landing Page & Strict Onboarding Bypass Rules
   -------------------------------------------------------------------------- */

function hasOnboarded() {
  try {
    return localStorage.getItem(ONBOARDED_KEY) === "1";
  } catch {
    return false;
  }
}

function markOnboarded() {
  try {
    localStorage.setItem(ONBOARDED_KEY, "1");
  } catch {
    // Ignore storage restrictions.
  }
}

function hasExistingLocalReceiptData() {
  try {
    const sessionKeys = [STORAGE_KEY, LEGACY_STORAGE_KEY];
    for (const key of sessionKeys) {
      const raw = localStorage.getItem(key);
      if (raw && raw.trim().length > 0) return true;
    }
    const listKeys = [ARCHIVE_KEY, LEGACY_ARCHIVE_KEY];
    for (const key of listKeys) {
      const raw = localStorage.getItem(key);
      if (!raw || !raw.trim()) continue;
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) return true;
      } catch {
        return true;
      }
    }
  } catch {
    // Ignore storage restrictions.
  }
  return false;
}

function hasLandingBypassParams(search = window.location.search, hash = window.location.hash) {
  try {
    const params = new URLSearchParams(search || "");
    if ((params.get("room") || "").trim()) return true;
    if (params.get("app") === "1") return true;
    if (params.has("code") || params.get("golive") === "1") return true;
    if (/(?:access_token|refresh_token|type=magiclink|type=recovery|error=)/i.test(hash || "")) {
      return true;
    }
  } catch {
    // Ignore malformed query/hash.
  }
  return false;
}

function shouldShowLandingOnBoot(search = window.location.search, hash = window.location.hash) {
  if (hasLandingBypassParams(search, hash)) return false;
  if (hasOnboarded()) return false;
  if (hasExistingLocalReceiptData()) return false;
  if (
    typeof window !== "undefined" &&
    window.ReceivoCloud &&
    typeof window.ReceivoCloud.hasStoredPermanentAuthSession === "function" &&
    window.ReceivoCloud.hasStoredPermanentAuthSession()
  ) {
    return false;
  }
  return true;
}

function openLandingView() {
  const el = document.getElementById("landingView");
  if (!el) return;
  const splash = document.getElementById("splashOverlay");
  if (splash) {
    splash.hidden = true;
    splash.classList.remove("is-active");
  }
  const returning = hasOnboarded() || state.participants.length > 0 || state.items.length > 0 || isLiveMode();
  const topBtn = document.getElementById("landingStartTopBtn");
  const heroBtn = document.getElementById("landingStartBtn");
  const bottomBtn = document.getElementById("landingStartBottomBtn");
  if (topBtn) topBtn.textContent = returning ? "Back to Receipt" : "Start Splitting";
  if (heroBtn) heroBtn.textContent = returning ? "Back to Receipt \u2192" : "Start Splitting \u2192";
  if (bottomBtn) bottomBtn.textContent = returning ? "Back to Receipt \u2192" : "Start Splitting \u2192";

  el.hidden = false;
  document.body.classList.add("is-landing-open");
  window.scrollTo({ top: 0, behavior: "auto" });
}

function closeLandingView(markSeen = true, options = {}) {
  const el = document.getElementById("landingView");
  const wasFirstOnboarding = !hasOnboarded();
  if (markSeen) markOnboarded();
  if (el) el.hidden = true;
  document.body.classList.remove("is-landing-open");
  render();
  if (!readLiveRoomCodeFromUrl()) {
    syncUrlRoomCode(state.roomCode);
  }
  requestAnimationFrame(() => {
    updateDockPillGeometry();
    syncPrinterThroatGeometry();
  });

  const shouldPlayReveal = Boolean(
    options.revealSplash &&
    wasFirstOnboarding &&
    !prefersReducedMotion() &&
    !SessionStore.getSplashSeen()
  );
  if (shouldPlayReveal) {
    const existingSplash = document.getElementById("splashOverlay");
    if (existingSplash) existingSplash.hidden = false;
    runSplashSequence(true);
  } else {
    const splash = document.getElementById("splashOverlay");
    if (splash) splash.remove();
    if (!options.skipFocus) {
      const inp = document.getElementById("memberNameInput");
      if (inp) inp.focus();
    }
  }
}

function handleJoinFromLanding(rawInput) {
  const errEl = document.getElementById("landingJoinError");
  const clean = String(rawInput || "").trim().toUpperCase().replace(/^RCV-/, "").replace(/[^A-Z0-9]/g, "");
  if (!/^[A-Z0-9]{6}$/.test(clean)) {
    if (errEl) {
      errEl.textContent = "Enter a 6-character Live Room code (e.g. 8CK7U2).";
      errEl.hidden = false;
    }
    return;
  }
  if (!SessionStore.isCloudConfigured()) {
    if (errEl) {
      errEl.textContent = "Live rooms are not configured on this build.";
      errEl.hidden = false;
    }
    return;
  }
  if (errEl) errEl.hidden = true;
  closeLandingView(true, { revealSplash: false, skipFocus: true });
  openLiveRoomByCode(clean);
}

/* --------------------------------------------------------------------------
   12. Bootstrap (Zero Network Cost in Offline Pass-Around Default)
   -------------------------------------------------------------------------- */

async function bootstrapHybridApp() {
  if (!SessionStore.isCloudConfigured() || !window.ReceivoCloud) return;

  const urlParams = new URLSearchParams(window.location.search);
  const hashParams = new URLSearchParams((window.location.hash || "").replace(/^#/, ""));
  const oauthErrorDesc = urlParams.get("error_description") || hashParams.get("error_description") || urlParams.get("error") || hashParams.get("error");
  if (oauthErrorDesc) {
    setPendingGoLiveFlag(false);
    showToast("Sign-in cancelled or failed. Try again or use Email Code.", "warn", 4500);
  }
  const liveCodeFromUrl = readLiveRoomCodeFromUrl();
  const hasAuthHash = Boolean(window.location.hash && /(access_token|refresh_token|type=magiclink|type=recovery|error=)/i.test(window.location.hash));
  const hasAuthCodeParam = urlParams.has("code");
  const wantsGoLive = urlParams.get("golive") === "1" || hasPendingGoLiveFlag();
  const hasExistingSession = window.ReceivoCloud.hasStoredAuthSession();

  // Zero-network fast path: pure offline Pass-Around opens instantaneously
  if (!liveCodeFromUrl && !hasAuthHash && !hasAuthCodeParam && !wantsGoLive && !hasExistingSession) {
    return;
  }

  try {
    authUser = await window.ReceivoCloud.getCurrentUser();
    if (hasAuthHash || hasAuthCodeParam) {
      // Refresh JWT after OAuth / linkIdentity so is_anonymous updates immediately
      try {
        const refreshed = await window.ReceivoCloud.refreshSession();
        if (refreshed && refreshed.user) authUser = refreshed.user;
      } catch {}
    }

    await window.ReceivoCloud.onAuthStateChange(async (event, session) => {
      authUser = session ? session.user : null;
      if (authUser && window.ReceivoCloud.isPermanentUser(authUser)) {
        await loadHostPerks();
        if (hasPendingGoLiveFlag() && !isLiveMode()) {
          openAuthDialog();
        }
      }
      renderChrome();
    });

    if (authUser && window.ReceivoCloud.isPermanentUser(authUser)) {
      await loadHostPerks();
    }

    if (liveCodeFromUrl) {
      await openLiveRoomByCode(liveCodeFromUrl);
      return;
    }

    if (wantsGoLive && authUser && window.ReceivoCloud.isPermanentUser(authUser)) {
      openAuthDialog();
    }
  } catch {
    // Graceful fallback: stay in 100% functional offline Pass-Around mode.
  }
}

initEventListeners();
const initialShowLanding = shouldShowLandingOnBoot();
if (initialShowLanding) {
  render({ skipSave: true });
  openLandingView();
} else {
  render();
  if (!readLiveRoomCodeFromUrl()) {
    syncUrlRoomCode(state.roomCode);
  }
  const bootParams = new URLSearchParams(window.location.search);
  const isDirectBypass = hasLandingBypassParams() && bootParams.get("app") !== "1";
  if (isDirectBypass) {
    const splash = document.getElementById("splashOverlay");
    if (splash) splash.remove();
  } else {
    runSplashSequence();
  }
}
bootstrapHybridApp();

function isActiveAuthCallbackUrl(search = window.location.search, hash = window.location.hash) {
  try {
    const params = new URLSearchParams(search || "");
    if (params.has("code")) return true;
    if (/(?:access_token|refresh_token|type=magiclink|type=recovery)/i.test(hash || "")) {
      return true;
    }
  } catch {
    // Ignore malformed query/hash.
  }
  return false;
}

if (
  typeof navigator !== "undefined" &&
  "serviceWorker" in navigator &&
  (window.location.protocol === "https:" || window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1")
) {
  const hadController = Boolean(navigator.serviceWorker.controller);
  let refreshing = false;

  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController || refreshing) return;
    if (isActiveAuthCallbackUrl()) return;
    refreshing = true;
    window.location.reload();
  });

  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register("./sw.js", { updateViaCache: "none" })
      .then((registration) => {
        if (registration && typeof registration.update === "function") {
          registration.update().catch(() => {});
        }
      })
      .catch(() => {});
  });
}

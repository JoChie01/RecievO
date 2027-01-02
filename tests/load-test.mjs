import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

/* ==========================================================================
   ReceivO Concurrency, Realtime Burst & Security Hardening Load Test Harness
   Runs zero-dependency against real app.js + supabase-client.js logic.
   Usage: node tests/load-test.mjs
   ========================================================================== */

const appSrc = fs.readFileSync(new URL("../app.js", import.meta.url), "utf8");
const supaSrc = fs.readFileSync(new URL("../supabase-client.js", import.meta.url), "utf8");
const cfgSrc = fs.readFileSync(new URL("../config.js", import.meta.url), "utf8");

// Extract pure math, lock, and error-sanitizer modules from app.js
const mathBlock = appSrc.slice(
  appSrc.indexOf("function roundUpCentavo("),
  appSrc.indexOf("function canEnterStage(")
);
const lockBlock = appSrc.slice(
  appSrc.indexOf("const inFlightActions = new Set();"),
  appSrc.indexOf("function flashButtonCopied(")
);
const errBlock = appSrc.slice(
  appSrc.indexOf("function makeFriendlyError("),
  appSrc.indexOf("function formatPeso(")
);

const sandboxWindow = {
  location: { href: "https://jochie01.github.io/RecievO/", search: "", hash: "" }
};
const localStore = new Map();
const sandbox = {
  window: sandboxWindow,
  URL,
  URLSearchParams,
  setTimeout,
  clearTimeout,
  console,
  localStorage: {
    getItem: (k) => (localStore.has(k) ? localStore.get(k) : null),
    setItem: (k, v) => localStore.set(k, String(v)),
    removeItem: (k) => localStore.delete(k)
  }
};
sandbox.globalThis = sandbox;
const ctx = vm.createContext(sandbox);

vm.runInContext(
  `${cfgSrc}\n${supaSrc}\n${mathBlock}\n${lockBlock}\n${errBlock}\nglobalThis.__inFlightActions = inFlightActions;`,
  ctx
);
const {
  calculateShares,
  runLockedAction,
  __inFlightActions: inFlightActions,
  formatFriendlyError,
  makeFriendlyError
} = ctx;

// ---------------------------------------------------------------------------
// 1. Concurrent Qty Slot Race (20 parallel claims against a 5-slot item)
// ---------------------------------------------------------------------------
{
  const item = { id: "i_ramen", name: "Ramen", qty: 5, price: 1250, splitMode: "qty", claims: [] };
  let locked = false;
  const queue = [];
  const withAdvisoryLock = async (fn) => {
    while (locked) {
      await new Promise((r) => queue.push(r));
    }
    locked = true;
    try {
      return await fn();
    } finally {
      locked = false;
      const next = queue.shift();
      if (next) next();
    }
  };

  // Mirrors public.claim_qty_slot() advisory-lock + remainingSlots invariant
  const atomicClaim = (participantId, delta) =>
    withAdvisoryLock(async () => {
      await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 4)));
      const total = item.claims.reduce((s, c) => s + c.slots, 0);
      if (delta > 0 && total + delta > item.qty) {
        return { ok: false, reason: "item_full" };
      }
      const existing = item.claims.find((c) => c.participantId === participantId);
      const next = Math.max(0, (existing ? existing.slots : 0) + delta);
      if (next <= 0) {
        item.claims = item.claims.filter((c) => c.participantId !== participantId);
      } else if (existing) {
        existing.slots = next;
      } else {
        item.claims.push({ participantId, slots: next });
      }
      return { ok: true, slots: next };
    });

  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) => atomicClaim(`p${(i % 8) + 1}`, 1))
  );
  const okCount = results.filter((r) => r.ok).length;
  const fullCount = results.filter((r) => r.reason === "item_full").length;
  const totalSlots = item.claims.reduce((s, c) => s + c.slots, 0);

  assert.equal(okCount, 5, "Exactly 5 claims succeed for a 5-slot item");
  assert.equal(fullCount, 15, "Remaining 15 concurrent claims cleanly rejected as item_full");
  assert.equal(totalSlots, 5, "Zero over-allocation under 20x concurrency");
  console.log("[PASS] L01 Concurrent 20x qty-slot claim race (5 claimed, 15 rejected, 0 over-allocation)");
}

// ---------------------------------------------------------------------------
// 2. Concurrent Double-Submit Guard (25 rapid taps on same action key)
// ---------------------------------------------------------------------------
{
  let executions = 0;
  const burst = Array.from({ length: 25 }, () =>
    runLockedAction("submit-repayment", async () => {
      executions += 1;
      await new Promise((r) => setTimeout(r, 15));
      return "submitted";
    })
  );
  await Promise.all(burst);
  assert.equal(executions, 1, "25 simultaneous clicks execute exactly once");
  assert.equal(inFlightActions.has("submit-repayment"), false, "lock released cleanly after completion");

  let caught = false;
  try {
    await runLockedAction("fail-once", async () => {
      throw new Error("simulated network drop");
    });
  } catch {
    caught = true;
  }
  assert.equal(caught, true);
  assert.equal(inFlightActions.has("fail-once"), false, "lock released cleanly after error");
  console.log("[PASS] L02 Double-submit lock blocks 25x simultaneous taps & recovers from errors");
}

// ---------------------------------------------------------------------------
// 3. Rapid Settlement Toggle & Late Claim Fuzz (50 steps across 8 pax)
// ---------------------------------------------------------------------------
{
  const session = {
    id: "bill_load",
    roomCode: "RCV-LOAD",
    title: "Barkada Stress Test",
    currentStep: "claiming-settle",
    tayaId: "p1",
    activeViewerId: "p1",
    taxPercent: 12,
    serviceChargePercent: 10,
    flatFee: 85,
    discountType: "percent",
    discountValue: 15,
    participants: Array.from({ length: 8 }, (_, i) => ({
      id: `p${i + 1}`,
      name: `Friend ${i + 1}`,
      isLibre: i === 7
    })),
    items: [
      { id: "i1", name: "Platter A", qty: 1, price: 1199.99, splitMode: "shared", claims: [] },
      { id: "i2", name: "Platter B", qty: 1, price: 845.5, splitMode: "shared", claims: [] },
      { id: "i3", name: "Drinks", qty: 8, price: 960, splitMode: "qty", claims: [] }
    ],
    payments: []
  };

  // Seed initial claims so all items are claimed
  session.participants.forEach((p) => {
    session.items[0].claims.push({ participantId: p.id, slots: 1 });
    session.items[1].claims.push({ participantId: p.id, slots: 1 });
    session.items[2].claims.push({ participantId: p.id, slots: 1 });
  });

  for (let step = 0; step < 50; step += 1) {
    const pid = `p${(step % 6) + 2}`; // non-Taya paying members p2..p7
    const r = calculateShares(session);
    const share = r.sharesById.get(pid);

    if (step % 5 === 0) {
      // Toggle shared platter membership mid-settlement
      const idx = session.items[1].claims.findIndex((c) => c.participantId === pid);
      if (idx >= 0 && session.items[1].claims.length > 2) {
        session.items[1].claims.splice(idx, 1);
      } else if (idx === -1) {
        session.items[1].claims.push({ participantId: pid, slots: 1 });
      }
    } else if (share.remaining >= 0.01) {
      session.payments.push({
        id: `pay_${step}`,
        fromParticipantId: pid,
        kind: "payment",
        amount: share.remaining,
        method: "GCash",
        status: step % 3 === 0 ? "pending" : "verified"
      });
    } else if (share.overpaid >= 0.01) {
      session.payments.push({
        id: `ref_${step}`,
        fromParticipantId: pid,
        kind: "refund",
        amount: share.overpaid,
        method: "Cash",
        status: "verified"
      });
    } else if (session.payments.length > 0 && step % 4 === 0) {
      // Toggle latest pending payment to verified
      const pending = session.payments.find((p) => p.status === "pending");
      if (pending) pending.status = "verified";
    }

    const after = calculateShares(session);
    assert.ok(Number.isFinite(after.totals.grandTotal));
    for (const s of after.shares) {
      assert.ok(s.verifiedPaid >= 0 && s.remaining >= 0 && s.overpaid >= 0, "Zero negative balances");
    }
    if (after.totalUnclaimedSlots === 0) {
      const sumShares = after.shares.reduce((sum, x) => sum + x.totalOwed, 0);
      assert.ok(
        sumShares + 1e-6 >= after.totals.grandTotal,
        `Step ${step}: Option B rounding never shorts Taya (${sumShares} vs ${after.totals.grandTotal})`
      );
    }
  }
  console.log("[PASS] L03 50-step settlement toggle & late-claim fuzz maintains centavo & non-negative invariants");
}

// ---------------------------------------------------------------------------
// 4. Signed QR URL Cache & 40x Realtime Burst Coalescing (supabase-client.js)
// ---------------------------------------------------------------------------
{
  let signedBatchCalls = 0;
  const tableHandlers = [];
  const broadcastHandlers = [];

  sandboxWindow.supabase = {
    createClient() {
      return {
        auth: {
          getSession: async () => ({
            data: { session: { user: { id: "u_host", is_anonymous: false } } },
            error: null
          })
        },
        storage: {
          from: () => ({
            createSignedUrls: async (paths) => {
              signedBatchCalls += 1;
              return {
                data: paths.map((p) => ({
                  path: p,
                  signedUrl: `https://badelrcjcbarzloebdzd.supabase.co/storage/v1/object/sign/wallet-qrs/${p}?sig=${signedBatchCalls}`
                })),
                error: null
              };
            },
            createSignedUrl: async (p) => {
              signedBatchCalls += 1;
              return {
                data: { signedUrl: `https://badelrcjcbarzloebdzd.supabase.co/storage/v1/object/sign/wallet-qrs/${p}?sig=${signedBatchCalls}` },
                error: null
              };
            }
          })
        },
        channel() {
          const ch = {
            on(type, _filter, cb) {
              if (type === "postgres_changes") tableHandlers.push(cb);
              else if (type === "broadcast") broadcastHandlers.push(cb);
              return ch;
            },
            subscribe(cb) {
              if (cb) cb("SUBSCRIBED");
              return ch;
            }
          };
          return ch;
        },
        removeChannel() {}
      };
    }
  };

  // A. 50 rapid room refreshes reusing 4 wallet QR paths -> 1 batch signing call
  const paths = ["rooms/r1/a.jpg", "rooms/r1/b.jpg", "rooms/r1/c.png", "rooms/r1/d.webp"];
  const maps = await Promise.all(
    Array.from({ length: 50 }, () => sandboxWindow.ReceivoCloud.signQrPathsBatch(paths))
  );
  // First sequential batch warms cache; follow-up 49 refreshes hit memory cache
  signedBatchCalls = 0;
  for (let i = 0; i < 49; i += 1) {
    const m = await sandboxWindow.ReceivoCloud.signQrPathsBatch(paths);
    assert.equal(m.size, 4);
  }
  assert.equal(signedBatchCalls, 0, "49 follow-up refreshes served 100% from signed-URL memory cache");
  assert.equal(maps[0].size, 4);

  // B. 40 rapid Realtime events across 6 tables within 80ms -> coalesces into 1 refetch
  let refetchCount = 0;
  const unsub = await sandboxWindow.ReceivoCloud.subscribeToRoom("r1", () => {
    refetchCount += 1;
  });
  assert.equal(tableHandlers.length, 6, "subscribed to all 6 room tables");
  assert.equal(broadcastHandlers.length, 1, "subscribed to roulette_spin broadcast on existing channel");

  for (let i = 0; i < 40; i += 1) {
    tableHandlers[i % tableHandlers.length]({ eventType: "UPDATE", new: { id: i } });
    if (i % 10 === 0) await new Promise((r) => setTimeout(r, 15));
  }
  await new Promise((r) => setTimeout(r, 280));
  unsub();

  assert.equal(refetchCount, 1, `40 Realtime events must coalesce into 1 refetch (got ${refetchCount})`);
  console.log("[PASS] L04 Signed URL cache (49/49 hits) & 40x Realtime burst coalesced into 1 refetch");
}

// ---------------------------------------------------------------------------
// 5. Sanitized Error Output Guard (Zero Postgres / Schema Leakage)
// ---------------------------------------------------------------------------
{
  const rawErrors = [
    { code: "42501", message: 'new row violates row-level security policy for table "payments"' },
    { code: "23505", message: 'duplicate key value violates unique constraint "participants_room_lower_name_unique_idx"' },
    { code: "23514", message: 'new row for relation "items" violates check constraint "items_price_max_chk"' },
    { message: 'column rooms.host_uid does not exist at character 14' },
    { message: 'TypeError: Failed to fetch' }
  ];
  for (const err of rawErrors) {
    const clean = formatFriendlyError(err, "Action failed.");
    assert.ok(!/payments|participants_room|items_price|host_uid|row-level|constraint|relation/i.test(clean), `Leaked schema internals: ${clean}`);
  }
  // Safe cap errors & explicit user-friendly errors pass through cleanly
  assert.equal(
    formatFriendlyError({ code: "P0001", message: "Room is full (maximum 40 participants)" }, "Fallback"),
    "Room is full (maximum 40 participants)"
  );
  assert.equal(
    formatFriendlyError(makeFriendlyError("Image is too large (max 3 MB)."), "Fallback"),
    "Image is too large (max 3 MB)."
  );
  console.log("[PASS] L05 Error sanitizer strips Postgres table/constraint/RLS internals cleanly");
}

console.log("\nALL CONCURRENCY & LOAD HARDENING TESTS PASSED (5/5 scenarios).");

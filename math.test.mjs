import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

// Extract pure math functions from app.js without triggering DOM bootstrap
const src = fs.readFileSync(new URL("./app.js", import.meta.url), "utf8");
const startIdx = src.indexOf("function roundUpCentavo(");
const endIdx = src.indexOf("function canEnterStage(");
assert.ok(startIdx !== -1 && endIdx > startIdx, "Could not locate pure math block in app.js");

const mathContext = vm.createContext({});
vm.runInContext(src.slice(startIdx, endIdx), mathContext);
const { roundUpCentavo, computeBillTotals, calculateShares } = mathContext;

function makeSession(overrides = {}) {
  return {
    id: "bill_test",
    roomCode: "RCV-TEST",
    title: "Test Receipt",
    currentStep: "claiming-settle",
    tayaId: "p1",
    activeViewerId: "p1",
    taxPercent: 0,
    serviceChargePercent: 0,
    flatFee: 0,
    discountType: "fixed",
    discountValue: 0,
    participants: [
      { id: "p1", name: "Alex", isLibre: false },
      { id: "p2", name: "Sam", isLibre: false }
    ],
    items: [],
    payments: [],
    ...overrides
  };
}

// 1. Exact split (no false ₱0.01 bump on exact amounts)
{
  const s = makeSession({
    items: [{ id: "i1", name: "Pizza", qty: 1, price: 200, splitMode: "shared", claims: [{ participantId: "p1", slots: 1 }, { participantId: "p2", slots: 1 }] }]
  });
  const res = calculateShares(s);
  assert.equal(roundUpCentavo(100), 100);
  assert.equal(res.sharesById.get("p1").totalOwed, 100);
  assert.equal(res.sharesById.get("p2").totalOwed, 100);
}

// 2. Repeating decimals (₱100 / 3) round up to ₱33.34 via Option B
{
  const s = makeSession({
    participants: [
      { id: "p1", name: "Alex", isLibre: false },
      { id: "p2", name: "Sam", isLibre: false },
      { id: "p3", name: "Jamie", isLibre: false }
    ],
    items: [{ id: "i1", name: "Cake", qty: 1, price: 100, splitMode: "shared", claims: [{ participantId: "p1", slots: 1 }, { participantId: "p2", slots: 1 }, { participantId: "p3", slots: 1 }] }]
  });
  const res = calculateShares(s);
  assert.equal(res.sharesById.get("p1").totalOwed, 33.34);
  assert.equal(res.sharesById.get("p2").totalOwed, 33.34);
  assert.equal(res.sharesById.get("p3").totalOwed, 33.34);
}

// 3. Unclaimed shared platter (0 claimers) produces 0 with no NaN/Infinity
{
  const s = makeSession({
    items: [{ id: "i1", name: "Unclaimed Platter", qty: 1, price: 500, splitMode: "shared", claims: [] }]
  });
  const res = calculateShares(s);
  assert.equal(res.sharesById.get("p1").totalOwed, 0);
  assert.equal(res.sharesById.get("p2").totalOwed, 0);
  assert.equal(res.itemBreakdown.get("i1").isFull, false);
  assert.equal(res.totalUnclaimedSlots, 1);
  assert.ok(Number.isFinite(res.totals.grandTotal));
}

// 4. Proportional VAT + Service Charge + fixed promo discount
{
  const s = makeSession({
    taxPercent: 12,
    serviceChargePercent: 10,
    discountType: "fixed",
    discountValue: 100,
    items: [
      { id: "i1", name: "Steak", qty: 1, price: 300, splitMode: "qty", claims: [{ participantId: "p1", slots: 1 }] },
      { id: "i2", name: "Pasta", qty: 1, price: 100, splitMode: "qty", claims: [{ participantId: "p2", slots: 1 }] }
    ]
  });
  const res = calculateShares(s);
  // Subtotal 400 + VAT 48 + SC 40 - Promo 100 = 388 (75% = 291, 25% = 97)
  assert.equal(res.totals.grandTotal, 388);
  assert.equal(res.sharesById.get("p1").totalOwed, 291);
  assert.equal(res.sharesById.get("p2").totalOwed, 97);
}

// 5. Percent promo clamped cleanly to 100%
{
  const s = makeSession({
    discountType: "percent",
    discountValue: 250,
    items: [{ id: "i1", name: "Meal", qty: 1, price: 200, splitMode: "qty", claims: [{ participantId: "p1", slots: 1 }] }]
  });
  const totals = computeBillTotals(s);
  assert.equal(totals.discountAmount, 200);
  assert.equal(totals.grandTotal, 0);
}

// 6. Flat delivery fee split equally among paying members only
{
  const s = makeSession({
    flatFee: 90,
    participants: [
      { id: "p1", name: "Alex", isLibre: false },
      { id: "p2", name: "Sam", isLibre: false },
      { id: "p3", name: "Marco", isLibre: true }
    ],
    items: [{ id: "i1", name: "Wings", qty: 1, price: 200, splitMode: "shared", claims: [{ participantId: "p1", slots: 1 }, { participantId: "p2", slots: 1 }] }]
  });
  const res = calculateShares(s);
  assert.equal(res.totals.grandTotal, 290);
  assert.equal(res.sharesById.get("p1").flatFeeShare, 45);
  assert.equal(res.sharesById.get("p2").flatFeeShare, 45);
  assert.equal(res.sharesById.get("p3").flatFeeShare, 0);
  assert.equal(res.sharesById.get("p1").totalOwed, 145);
  assert.equal(res.sharesById.get("p2").totalOwed, 145);
  assert.equal(res.sharesById.get("p3").totalOwed, 0);
}

// 7. Two-pass Libre redistribution across paying members
{
  const s = makeSession({
    participants: [
      { id: "p1", name: "Alex", isLibre: false },
      { id: "p2", name: "Sam", isLibre: false },
      { id: "p3", name: "Marco", isLibre: true }
    ],
    items: [
      { id: "i1", name: "Ramen", qty: 3, price: 300, splitMode: "qty", claims: [{ participantId: "p1", slots: 1 }, { participantId: "p2", slots: 1 }, { participantId: "p3", slots: 1 }] }
    ]
  });
  const res = calculateShares(s);
  assert.equal(res.librePool, 100);
  assert.equal(res.sharesById.get("p3").totalOwed, 0);
  assert.equal(res.sharesById.get("p1").totalOwed, 150);
  assert.equal(res.sharesById.get("p2").totalOwed, 150);
}

// 8. Libre-All (1 paying member) absorbs 100%
{
  const s = makeSession({
    participants: [
      { id: "p1", name: "Alex", isLibre: false },
      { id: "p2", name: "Sam", isLibre: true },
      { id: "p3", name: "Marco", isLibre: true }
    ],
    items: [
      { id: "i1", name: "Feast", qty: 1, price: 600, splitMode: "shared", claims: [{ participantId: "p1", slots: 1 }, { participantId: "p2", slots: 1 }, { participantId: "p3", slots: 1 }] }
    ]
  });
  const res = calculateShares(s);
  assert.equal(res.sharesById.get("p1").totalOwed, 600);
  assert.equal(res.sharesById.get("p2").totalOwed, 0);
  assert.equal(res.sharesById.get("p3").totalOwed, 0);
}

// 9. Sub-₱1 remaining balance (₱0.50) handled accurately
{
  const s = makeSession({
    items: [{ id: "i1", name: "Coffee", qty: 1, price: 100.5, splitMode: "qty", claims: [{ participantId: "p2", slots: 1 }] }],
    payments: [{ id: "pay1", fromParticipantId: "p2", amount: 100, method: "GCash", status: "verified" }]
  });
  const res = calculateShares(s);
  assert.equal(res.sharesById.get("p2").remaining, 0.5);
  assert.equal(res.sharesById.get("p2").status, "partial");
}

// 10. Overpayment detection (overpaid > 0) when late claim drops a paid member's share
{
  const s = makeSession({
    items: [{ id: "i1", name: "Platter", qty: 1, price: 200, splitMode: "shared", claims: [{ participantId: "p1", slots: 1 }, { participantId: "p2", slots: 1 }] }],
    payments: [{ id: "pay1", fromParticipantId: "p2", amount: 150, method: "GCash", status: "verified" }]
  });
  const res = calculateShares(s);
  assert.equal(res.sharesById.get("p2").overpaid, 50);
  assert.equal(res.sharesById.get("p2").status, "overpaid");
  assert.equal(res.tayaRefundOwed, 50);
  assert.equal(res.allSettled, false);
}

// 11. Voided and declined payments excluded from verifiedPaid and pendingPaid
{
  const s = makeSession({
    items: [{ id: "i1", name: "Burger", qty: 1, price: 200, splitMode: "qty", claims: [{ participantId: "p2", slots: 1 }] }],
    payments: [
      { id: "pay1", fromParticipantId: "p2", amount: 100, method: "GCash", status: "voided" },
      { id: "pay2", fromParticipantId: "p2", amount: 100, method: "Maya", status: "declined" }
    ]
  });
  const res = calculateShares(s);
  assert.equal(res.sharesById.get("p2").verifiedPaid, 0);
  assert.equal(res.sharesById.get("p2").pendingPaid, 0);
  assert.equal(res.sharesById.get("p2").remaining, 200);
  assert.equal(res.sharesById.get("p2").status, "unpaid");
}

// 12. hostCovered vs. allSettled when payingNonTayaCount === 0
{
  const s = makeSession({
    participants: [
      { id: "p1", name: "Alex", isLibre: false },
      { id: "p2", name: "Sam", isLibre: true }
    ],
    items: [{ id: "i1", name: "Treat", qty: 1, price: 400, splitMode: "shared", claims: [{ participantId: "p1", slots: 1 }, { participantId: "p2", slots: 1 }] }]
  });
  const res = calculateShares(s);
  assert.equal(res.payingNonTayaCount, 0);
  assert.equal(res.hostCovered, true);
  assert.equal(res.allSettled, false);
}

// 13. Verified refund resolves overpayment (Refund Due -> Settled)
{
  const s = makeSession({
    items: [{ id: "i1", name: "Platter", qty: 1, price: 200, splitMode: "shared", claims: [{ participantId: "p1", slots: 1 }, { participantId: "p2", slots: 1 }] }],
    payments: [
      { id: "pay1", fromParticipantId: "p2", kind: "payment", amount: 150, method: "GCash", status: "verified" },
      { id: "pay2", fromParticipantId: "p2", kind: "refund", amount: 50, method: "Cash", status: "verified" }
    ]
  });
  const res = calculateShares(s);
  assert.equal(res.sharesById.get("p2").verifiedPaid, 100);
  assert.equal(res.sharesById.get("p2").overpaid, 0);
  assert.equal(res.sharesById.get("p2").remaining, 0);
  assert.equal(res.sharesById.get("p2").status, "settled");
  assert.equal(res.tayaRefundOwed, 0);
  assert.equal(res.allSettled, true);
}

// 14. Voided refund is ignored and restores overpaid balance
{
  const s = makeSession({
    items: [{ id: "i1", name: "Platter", qty: 1, price: 200, splitMode: "shared", claims: [{ participantId: "p1", slots: 1 }, { participantId: "p2", slots: 1 }] }],
    payments: [
      { id: "pay1", fromParticipantId: "p2", kind: "payment", amount: 150, method: "GCash", status: "verified" },
      { id: "pay2", fromParticipantId: "p2", kind: "refund", amount: 50, method: "Cash", status: "voided" }
    ]
  });
  const res = calculateShares(s);
  assert.equal(res.sharesById.get("p2").verifiedPaid, 150);
  assert.equal(res.sharesById.get("p2").overpaid, 50);
  assert.equal(res.sharesById.get("p2").status, "overpaid");
  assert.equal(res.allSettled, false);
}

// 15. Refund listed BEFORE payment still nets accurately (order-independent)
{
  const s = makeSession({
    items: [{ id: "i1", name: "Platter", qty: 1, price: 200, splitMode: "shared", claims: [{ participantId: "p1", slots: 1 }, { participantId: "p2", slots: 1 }] }],
    payments: [
      { id: "pay2", fromParticipantId: "p2", kind: "refund", amount: 50, method: "Cash", status: "verified" },
      { id: "pay1", fromParticipantId: "p2", kind: "payment", amount: 150, method: "GCash", status: "verified" }
    ]
  });
  const res = calculateShares(s);
  assert.equal(res.sharesById.get("p2").verifiedPaid, 100);
  assert.equal(res.sharesById.get("p2").overpaid, 0);
  assert.equal(res.sharesById.get("p2").status, "settled");
  assert.equal(res.allSettled, true);
}

// 16. sanitizeDataImageUrl rejects XSS and empty-prefix bypasses
{
  const sanStart = src.indexOf("const SAFE_DATA_IMAGE_RE =");
  const sanEnd = src.indexOf("function createBlankSession(");
  assert.ok(sanStart !== -1 && sanEnd > sanStart, "Could not locate sanitizeDataImageUrl");

  // Case A: empty prefix (unconfigured Supabase) must NOT allow arbitrary URLs
  const ctxEmpty = vm.createContext({
    URL,
    window: { ReceivoCloud: { getSignedQrOriginPrefix: () => "" } }
  });
  vm.runInContext(src.slice(sanStart, sanEnd), ctxEmpty);
  assert.equal(ctxEmpty.sanitizeDataImageUrl('javascript:alert(1)'), "");
  assert.equal(ctxEmpty.sanitizeDataImageUrl('" onerror="alert(1)'), "");
  assert.equal(ctxEmpty.sanitizeDataImageUrl("https://evil.example/qr.png"), "");

  // Case B: configured prefix allows clean signed URL, blocks quote injection
  const prefix = "https://badelrcjcbarzloebdzd.supabase.co/storage/v1/object/sign/wallet-qrs/";
  const ctxCfg = vm.createContext({
    URL,
    window: { ReceivoCloud: { getSignedQrOriginPrefix: () => prefix } }
  });
  vm.runInContext(src.slice(sanStart, sanEnd), ctxCfg);
  assert.equal(ctxCfg.sanitizeDataImageUrl(`${prefix}rooms/123/a.jpg?token=abc`), `${prefix}rooms/123/a.jpg?token=abc`);
  assert.equal(ctxCfg.sanitizeDataImageUrl(`${prefix}" onerror="alert(1)`), "");
  assert.equal(ctxCfg.sanitizeDataImageUrl("data:image/png;base64,iVBORw0KGgo="), "data:image/png;base64,iVBORw0KGgo=");
}

// 17. Exact ₱0.01 share is unpaid (not muted), and ₱0.01 paid is partial
{
  const s = makeSession({
    participants: [
      { id: "p1", name: "Alex", isLibre: false },
      { id: "p2", name: "Sam", isLibre: false },
      { id: "p3", name: "Jamie", isLibre: false }
    ],
    items: [{ id: "i1", name: "Candy", qty: 1, price: 0.01, splitMode: "shared", claims: [{ participantId: "p1", slots: 1 }, { participantId: "p2", slots: 1 }, { participantId: "p3", slots: 1 }] }]
  });
  const rUnpaid = calculateShares(s);
  assert.equal(rUnpaid.sharesById.get("p2").totalOwed, 0.01);
  assert.equal(rUnpaid.sharesById.get("p2").status, "unpaid");
  assert.equal(rUnpaid.allSettled, false);

  const sPartial = makeSession({
    items: [{ id: "i1", name: "Snack", qty: 1, price: 10, splitMode: "qty", claims: [{ participantId: "p2", slots: 1 }] }],
    payments: [{ id: "pay1", fromParticipantId: "p2", amount: 0.01, method: "Cash", status: "verified" }]
  });
  const rPartial = calculateShares(sPartial);
  assert.equal(rPartial.sharesById.get("p2").status, "partial");
}

// 18. Pending payment when totalOwed is 0 (or after settled) remains visible as pending
{
  const sZero = makeSession({
    items: [{ id: "i1", name: "Solo", qty: 1, price: 100, splitMode: "qty", claims: [{ participantId: "p1", slots: 1 }] }],
    payments: [{ id: "pay1", fromParticipantId: "p2", amount: 50, method: "GCash", status: "pending" }]
  });
  const rZero = calculateShares(sZero);
  assert.equal(rZero.sharesById.get("p2").status, "pending");
  assert.equal(rZero.allSettled, false);

  const sDup = makeSession({
    items: [{ id: "i1", name: "Dish", qty: 1, price: 100, splitMode: "qty", claims: [{ participantId: "p2", slots: 1 }] }],
    payments: [
      { id: "pay1", fromParticipantId: "p2", amount: 100, method: "GCash", status: "verified" },
      { id: "pay2", fromParticipantId: "p2", amount: 100, method: "GCash", status: "pending" }
    ]
  });
  const rDup = calculateShares(sDup);
  assert.equal(rDup.sharesById.get("p2").status, "pending");
  assert.equal(rDup.allSettled, false);
}

// 19. normalize() clamps over-claimed qty slots and deduplicates duplicate claimers
{
  const normStart = src.indexOf("function makeId(");
  const normEnd = src.indexOf("function runOneTimeReleaseReset(");
  assert.ok(normStart !== -1 && normEnd > normStart, "Could not locate normalize block");
  const ctxNorm = vm.createContext({
    URL,
    window: { ReceivoCloud: { getSignedQrOriginPrefix: () => "" } },
    STAGES: ["lobby", "roulette", "taya-entry", "claiming-settle"],
    generateRoomCode: () => "RCV-TEST",
    sanitizeDataImageUrl: () => ""
  });
  vm.runInContext(src.slice(normStart, normEnd), ctxNorm);
  const cleaned = ctxNorm.normalize(makeSession({
    items: [{
      id: "i1", name: "Steak", qty: 2, price: 200, splitMode: "qty",
      claims: [
        { participantId: "p1", slots: 2 },
        { participantId: "p1", slots: 1 },
        { participantId: "p2", slots: 3 }
      ]
    }]
  }));
  const totalSlots = cleaned.items[0].claims.reduce((acc, c) => acc + c.slots, 0);
  assert.equal(totalSlots, 2);
  const res = calculateShares(cleaned);
  assert.equal(res.sharesById.get("p1").totalOwed, 200);
  assert.equal(res.sharesById.get("p2").totalOwed, 0);
}

// 20. Latecomer joining active receipt leaves totals unchanged until claiming, then triggers exact refund on already-paid shared dish
{
  const s = makeSession({
    taxPercent: 12,
    items: [{
      id: "i1", name: "Crispy Pata", qty: 1, price: 300, splitMode: "shared",
      claims: [{ participantId: "p1", slots: 1 }, { participantId: "p2", slots: 1 }]
    }],
    payments: [
      { id: "pay1", fromParticipantId: "p2", kind: "payment", amount: 168, method: "GCash", status: "verified" }
    ]
  });
  const before = calculateShares(s);
  assert.equal(before.sharesById.get("p1").totalOwed, 168);
  assert.equal(before.sharesById.get("p2").totalOwed, 168);
  assert.equal(before.allSettled, true);

  // Latecomer Kai added with 0 claims -> totals & settled state completely untouched
  s.participants.push({ id: "p3", name: "Kai", isLibre: false });
  const afterJoinIdle = calculateShares(s);
  assert.equal(afterJoinIdle.sharesById.get("p1").totalOwed, 168);
  assert.equal(afterJoinIdle.sharesById.get("p2").totalOwed, 168);
  assert.equal(afterJoinIdle.sharesById.get("p3").totalOwed, 0);
  assert.equal(afterJoinIdle.allSettled, true);

  // Kai claims a share of the already-paid Crispy Pata -> 336 / 3 = 112 each; Sam is now overpaid by 56
  s.items[0].claims.push({ participantId: "p3", slots: 1 });
  const afterClaim = calculateShares(s);
  assert.equal(afterClaim.sharesById.get("p1").totalOwed, 112);
  assert.equal(afterClaim.sharesById.get("p2").totalOwed, 112);
  assert.equal(afterClaim.sharesById.get("p2").status, "overpaid");
  assert.equal(afterClaim.sharesById.get("p2").overpaid, 56);
  assert.equal(afterClaim.sharesById.get("p3").totalOwed, 112);
  assert.equal(afterClaim.sharesById.get("p3").status, "unpaid");
  assert.equal(afterClaim.tayaRefundOwed, 56);
  assert.equal(afterClaim.allSettled, false);
}

// 21. Dynamic rounding surplus (₱100 / 3 = ₱33.34 × 3 = ₱100.02 -> ₱0.02; exact split -> ₱0.00)
{
  const split3 = calculateShares(makeSession({
    participants: [
      { id: "p1", name: "Alex", isLibre: false },
      { id: "p2", name: "Sam", isLibre: false },
      { id: "p3", name: "Mia", isLibre: false }
    ],
    items: [{ id: "i1", name: "Cake", qty: 1, price: 100, splitMode: "shared", claims: [{ participantId: "p1", slots: 1 }, { participantId: "p2", slots: 1 }, { participantId: "p3", slots: 1 }] }]
  }));
  assert.equal(split3.squadSharesTotal, 100.02);
  assert.equal(split3.roundingSurplus, 0.02);

  const split2 = calculateShares(makeSession({
    items: [{ id: "i1", name: "Pizza", qty: 1, price: 100, splitMode: "shared", claims: [{ participantId: "p1", slots: 1 }, { participantId: "p2", slots: 1 }] }]
  }));
  assert.equal(split2.squadSharesTotal, 100);
  assert.equal(split2.roundingSurplus, 0);
}

// 22. ₱0 grand total: empty receipt stays unsettled; promo-covered receipt settles cleanly (unless refund owed)
{
  const empty = calculateShares(makeSession({ items: [], discountValue: 100 }));
  assert.equal(empty.coveredByPromo, false);
  assert.equal(empty.allSettled, false);

  const promo = makeSession({
    discountType: "fixed",
    discountValue: 100,
    items: [{ id: "i1", name: "Meal", qty: 1, price: 100, splitMode: "qty", claims: [] }]
  });
  const promoRes = calculateShares(promo);
  assert.equal(promoRes.totals.grandTotal, 0);
  assert.equal(promoRes.coveredByPromo, true);
  assert.equal(promoRes.allSettled, true);
  assert.equal(promoRes.roundingSurplus, 0);

  promo.payments.push({ id: "pay1", fromParticipantId: "p2", kind: "payment", amount: 50, method: "GCash", status: "verified" });
  const promoWithPayment = calculateShares(promo);
  assert.equal(promoWithPayment.coveredByPromo, false);
  assert.equal(promoWithPayment.allSettled, false);
  assert.equal(promoWithPayment.tayaRefundOwed, 50);
}

// 23. normalize() clamps absurd price/qty/fee/discount to MAX_ITEM_PRICE / MAX_ITEM_QTY
{
  const normStart = src.indexOf("function makeId(");
  const normEnd = src.indexOf("function runOneTimeReleaseReset(");
  const ctxNorm = vm.createContext({
    URL,
    window: { ReceivoCloud: { getSignedQrOriginPrefix: () => "" } },
    STAGES: ["lobby", "roulette", "taya-entry", "claiming-settle"],
    generateRoomCode: () => "RCV-TEST",
    sanitizeDataImageUrl: () => ""
  });
  vm.runInContext(src.slice(normStart, normEnd), ctxNorm);
  const absurd = ctxNorm.normalize(makeSession({
    flatFee: 999999999,
    discountType: "fixed",
    discountValue: 999999999,
    items: [{ id: "i1", name: "Typo", qty: 5000, price: 999999999999, splitMode: "qty", claims: [] }]
  }));
  assert.equal(absurd.items[0].price, 1000000);
  assert.equal(absurd.items[0].qty, 1000);
  assert.equal(absurd.flatFee, 1000000);
  assert.equal(absurd.discountValue, 1000000);
}

console.log("ALL 23 RECEIVO MATH & SECURITY SCENARIOS PASSED!");

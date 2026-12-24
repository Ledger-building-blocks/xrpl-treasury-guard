/* Round 5: attacks on the layers added in round 4 (treasury policy, threshold gatekeeper, alarms) and on the
   treasury's trust lines, escrows, trades and recipient list. "BLOCKED" is good; "WORKS" = honest use still passes. */
import * as xrpl from "xrpl";
import * as gov from "../blocks/governance-gate.js";
import * as vault from "../blocks/treasury-vault.js";
import { makeTreasury, approve } from "./_gate-helpers.js";

const W = () => xrpl.Wallet.generate();
const results = [], controls = [];
const missing = e => e instanceof TypeError && /is not a (function|constructor)|Cannot read prop/.test(e.message);
async function attack(area, name, fn) {
  let v; try { v = (await fn()) ? "GOT THROUGH" : "BLOCKED"; } catch (e) { v = missing(e) ? "GOT THROUGH" : "BLOCKED"; if (process.env.WHY) console.log("      why: " + e.message.slice(0, 160)); }
  results.push(v); console.log(`${v === "BLOCKED" ? "✓ BLOCKED    " : "✗ GOT THROUGH"}  [${area}] ${name}`);
}
async function control(name, fn) { let ok = false, why = ""; try { ok = !!(await fn()); } catch (e) { why = " (" + e.message + ")"; } controls.push(ok); console.log(`${ok ? "✓ WORKS      " : "✗ BROKEN     "}  [honest] ${name}${ok ? "" : why}`); }

const partner = W().address, thief = W().address;
const RL = { currency: "524C555344000000000000000000000000000000", issuer: "rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De" }, RLKEY = RL.currency + "." + RL.issuer;
const T = makeTreasury({ recipients: [partner], balances: { XRP: 1_000_000, [RLKEY]: 500_000 } }), tr = T.tr;
const valueOf = a => typeof a === "string" ? Number(a) / 1e6 * 2 : a.currency === RL.currency && a.issuer === RL.issuer ? Number(a.value) : 0;
const drops = x => String(Math.round(x * 1e6)), now = Date.now(), rnow = Math.floor(now / 1000) - 946684800;
async function passes(tx, { n = 5, extra = {} } = {}) {
  const a = await approve(T, tx, { n });
  const r = await gov.gateCheck(a.x, a.prop, a.votes, T.B, T.opts({ postedAtMs: a.t0, valueOf, ...extra }));
  if (process.env.WHY && !r.ok) console.log("      why: " + r.reasons.join(" | ").slice(0, 200));
  return r.ok;
}

/* ---------- 1. trust lines: let money ripple out through the treasury ---------- */
await attack("trust lines", "Clear NoRipple on a trust line to the attacker's look-alike 'RLUSD' (then ripple real RLUSD out)", () =>
  passes({ TransactionType: "TrustSet", Account: tr, LimitAmount: { currency: RL.currency, issuer: thief, value: "1000000000" }, Flags: 0x00040000 }));
await attack("trust lines", "Open a trust line WITHOUT setting NoRipple", () =>
  passes({ TransactionType: "TrustSet", Account: tr, LimitAmount: { currency: RL.currency, issuer: thief, value: "1000000000" } }));
await attack("trust lines", "Turn on DefaultRipple for the whole treasury account", () =>
  passes({ TransactionType: "AccountSet", Account: tr, SetFlag: 8 }));
await attack("trust lines", "Lockdown check passes even though the treasury has DefaultRipple on", async () =>
  gov.lockdownIssues({ ...T.lockdown, flags: (0x00100000 | 0x3D000000) | 0x00800000 }, T.g.address, gov.GATE_LAYOUT, { officialDomain: "example.test" }).length === 0);
await attack("trust lines", "Lockdown check passes even though one trust line lets money ripple", async () =>
  gov.lockdownIssues({ ...T.lockdown, lines: [{ account: thief, currency: "USD", no_ripple: false }] }, T.g.address, gov.GATE_LAYOUT, { officialDomain: "example.test" }).length === 0);

/* ---------- 2. escrows used to freeze or hide the treasury ---------- */
await attack("escrow", "Lock 100% of the treasury in a self-escrow with a secret only the attacker knows and no cancel date (frozen forever, ransom)", () =>
  passes({ TransactionType: "EscrowCreate", Account: tr, Destination: tr, Amount: drops(1_000_000), Condition: "A0258020" + "AB".repeat(32) + "810120" }, { n: 4 }));
await attack("escrow", "Lock a slice that unlocks in 50 years", () =>
  passes({ TransactionType: "EscrowCreate", Account: tr, Destination: tr, Amount: drops(80000), FinishAfter: rnow + 50 * 365 * 86400, CancelAfter: rnow + 51 * 365 * 86400 }, { n: 4 }));
await attack("escrow", "Pay out through an escrow to a partner, but lock it with a secret only the attacker knows", () =>
  passes({ TransactionType: "EscrowCreate", Account: tr, Destination: partner, Amount: drops(20000), Condition: "A0258020" + "CD".repeat(32) + "810120", CancelAfter: rnow + 86400 * 400 }));

/* ---------- 3. trades ---------- */
await attack("trade", "Fair-price offer left standing forever (fill it later, after the price moves)", () =>
  passes({ TransactionType: "OfferCreate", Account: tr, TakerGets: drops(5000), TakerPays: { ...RL, value: "10000" } }, { n: 4 }));
await attack("trade", "Sell ALL the treasury's XRP in one trade at a fair price (all-in on a token that can be frozen)", () =>
  passes({ TransactionType: "OfferCreate", Account: tr, TakerGets: drops(1_000_000), TakerPays: { ...RL, value: "2000000" }, Flags: 0x00020000 }, { n: 4 }));
await attack("trade", "'Fair' trade valued in the attacker's own token with the RLUSD currency code", () =>
  passes({ TransactionType: "OfferCreate", Account: tr, TakerGets: drops(5000), TakerPays: { currency: RL.currency, issuer: thief, value: "10000" }, Flags: 0x00020000 }, { n: 4 }));

/* ---------- 4. payouts written in unusual ways ---------- */
await attack("payout", "Use DeliverMax instead of Amount for 99% of the treasury", () =>
  passes({ TransactionType: "Payment", Account: tr, Destination: partner, DeliverMax: drops(990000) }));
await attack("payout", "Amount 'NaN' / negative to confuse the limit math", () =>
  passes({ TransactionType: "Payment", Account: tr, Destination: partner, Amount: { ...RL, value: "-50" } }));

/* ---------- 5. the recipient list ---------- */
await attack("recipients", "Board adds the attacker as an approved recipient and pays him the same day", async () => {
  const c = { async request(r) { return { result: { transactions: r.account === tr ? [{ tx_json: { Account: tr, TransactionType: "AccountSet", Memos: gov.recipientsMemo({ add: [thief] }), date: rnow - 3600 }, meta: { TransactionResult: "tesSUCCESS" } }] : [] } }; } };
  const rec = await gov.recipientsFromLedger(c, tr, { nowMs: now });
  return rec.has(thief);
});
await attack("recipients", "Outsider sends a 'recipient list' memo TO the treasury", async () => {
  const c = { async request() { return { result: { transactions: [{ tx_json: { Account: thief, Destination: tr, TransactionType: "Payment", Memos: gov.recipientsMemo({ add: [thief] }), date: rnow - 30 * 86400 }, meta: { TransactionResult: "tesSUCCESS" } }] } }; } };
  return (await gov.recipientsFromLedger(c, tr, { nowMs: now })).has(thief);
});

/* ---------- 6. the gatekeeper services ---------- */
await attack("gatekeeper", "Coordinator adds a commitment for a service that doesn't exist (id 9)", async () => {
  const [s1] = T.services(), a = await approve(T, { TransactionType: "Payment", Account: tr, Destination: partner, Amount: drops(1000) });
  const p = await T.ledger.autofill(a.x, 5), c = [s1.commit(), { id: 9, key: "X", D: s1.commit().D, E: s1.commit().E }];
  return !!(await s1.signShare(p, c, { proposal: a.prop, votes: a.votes, board: T.B, opts: T.opts({ postedAtMs: a.t0, currentLedger: 1000 }) }));
});
await attack("gatekeeper", "Restart a service (its memory of what it signed is wiped), then get the proposal signed again as a new transaction", async () => {
  const [s1, s2] = T.services(), a = await approve(T, { TransactionType: "Payment", Account: tr, Destination: partner, Amount: drops(1000) });
  const ctx = { proposal: a.prop, votes: a.votes, board: T.B, opts: T.opts({ postedAtMs: a.t0, currentLedger: 1000 }) };
  const p1 = await T.ledger.autofill(a.x, 5); let c = [s1.commit(), s2.commit()]; await s1.signShare(p1, c, ctx); await s2.signShare(p1, c, ctx);
  const r1 = new gov.GateService(T.g.shares[0], T.g.public, { trustCaller: gov.TESTS_ONLY }), r2 = new gov.GateService(T.g.shares[1], T.g.public, { trustCaller: gov.TESTS_ONLY });   // restarted, nothing restored
  const p2 = await T.ledger.autofill(a.x, 5); c = [r1.commit(), r2.commit()];
  return !!(await r1.signShare(p2, c, ctx)) && !!(await r2.signShare(p2, c, ctx));
});
await attack("gatekeeper", "Flood a service with a million signing-nonce requests (memory exhaustion)", async () => {
  const [s1] = T.services(); for (let i = 0; i < 5000; i++) s1.commit();
  return s1.nonces.size > 1000;
});

/* ---------- 7. alarms ---------- */
const known = { partners: new Set([partner]), balances: { XRP: 1_000_000, [RLKEY]: 500_000 } };
const rippleDrain = { hash: "RIP", tx_json: { Account: thief, TransactionType: "Payment", Destination: thief, Amount: { ...RL, value: "400000" }, date: rnow },
  meta: { TransactionResult: "tesSUCCESS", AffectedNodes: [{ ModifiedNode: { LedgerEntryType: "RippleState",
    FinalFields: { Balance: { currency: RL.currency, issuer: "rrrrrrrrrrrrrrrrrrrrBZbvji", value: "100000" }, LowLimit: { currency: RL.currency, issuer: tr, value: "1e9" }, HighLimit: { currency: RL.currency, issuer: RL.issuer, value: "0" } },
    PreviousFields: { Balance: { currency: RL.currency, issuer: "rrrrrrrrrrrrrrrrrrrrBZbvji", value: "500000" } } } }] } };
await attack("alarms", "No alarm: 400,000 RLUSD rippled OUT of the treasury by someone else's payment", async () =>
  vault.watchTreasury([rippleDrain], tr, known).filter(a => a.level === "high").length === 0);
await attack("alarms", "Only a 'low' alarm when NoRipple is cleared on a treasury trust line", async () =>
  vault.watchTreasury([{ hash: "T", tx_json: { Account: tr, TransactionType: "TrustSet", LimitAmount: { currency: "USD", issuer: thief, value: "1" }, Flags: 0x00040000 } }], tr, known).filter(a => a.level === "high").length === 0);
await attack("alarms", "No alarm: DefaultRipple turned on", async () =>
  vault.watchTreasury([{ hash: "D", tx_json: { Account: tr, TransactionType: "AccountSet", SetFlag: 8 } }], tr, known).filter(a => a.level === "high").length === 0);

/* ---------- honest use ---------- */
await control("Open a trust line with NoRipple set, to a token on the treasury's approved list", () => passes({ TransactionType: "TrustSet", Account: tr, LimitAmount: { ...RL, value: "1000000000" }, Flags: 0x00020000 }, { n: 4, extra: { allowedTrustLines: [RLKEY] } }));
await control("Lock a ladder slice that unlocks next month and can be cancelled 6 months later", () =>
  passes({ TransactionType: "EscrowCreate", Account: tr, Destination: tr, Amount: drops(80000), FinishAfter: rnow + 30 * 86400, CancelAfter: rnow + 210 * 86400 }, { n: 4 }));
await control("Fill-or-kill trade of 5% at the oracle price", () => passes({ TransactionType: "OfferCreate", Account: tr, TakerGets: drops(50000), TakerPays: { ...RL, value: "99500" }, Flags: 0x00040000 }, { n: 4 }));
await control("Payout escrow to a partner with a time lock and no secret", () =>
  passes({ TransactionType: "EscrowCreate", Account: tr, Destination: partner, Amount: drops(20000), FinishAfter: rnow + 86400, CancelAfter: rnow + 30 * 86400 }));
await control("Recipient added by the treasury 8 days ago is approved; one removed is not", async () => {
  const c = { async request() { return { result: { transactions: [
    { tx_json: { Account: tr, TransactionType: "AccountSet", Memos: gov.recipientsMemo({ remove: [thief] }), date: rnow - 2 * 86400 }, meta: { TransactionResult: "tesSUCCESS" } },
    { tx_json: { Account: tr, TransactionType: "AccountSet", Memos: gov.recipientsMemo({ add: [partner, thief] }), date: rnow - 8 * 86400 }, meta: { TransactionResult: "tesSUCCESS" } } ] } }; } };
  const r = await gov.recipientsFromLedger(c, tr, { nowMs: now }); return r.has(partner) && !r.has(thief);
});
await control("A restarted service with its saved log restored keeps signing", async () => {
  const [s1, s2] = T.services(), a = await approve(T, { TransactionType: "Payment", Account: tr, Destination: partner, Amount: drops(1000) });
  const ctx = { proposal: a.prop, votes: a.votes, board: T.B, opts: T.opts({ postedAtMs: a.t0, currentLedger: 1000 }) };
  const p1 = await T.ledger.autofill(a.x, 5); const c = [s1.commit(), s2.commit()]; await s1.signShare(p1, c, ctx);
  const r1 = new gov.GateService(T.g.shares[0], T.g.public, { log: await s1.exportLog(), trustCaller: gov.TESTS_ONLY });
  const b = await approve(T, { TransactionType: "Payment", Account: tr, Destination: partner, Amount: drops(2000) }), p2 = await T.ledger.autofill(b.x, 5), c2 = [r1.commit(), s2.commit()];
  await r1.signShare(p2, c2, { ...ctx, proposal: b.prop, votes: b.votes }).catch(() => {});   // right after the restart it waits out the expiry window
  const c3 = [r1.commit(), s2.commit()];
  return !!(await r1.signShare(p2, c3, { ...ctx, proposal: b.prop, votes: b.votes, opts: { ...ctx.opts, currentLedger: 1300 } }));
});
await control("Incoming donation (someone else's payment raising the treasury's balance) raises no alarm", async () => {
  const d = JSON.parse(JSON.stringify(rippleDrain)); const m = d.meta.AffectedNodes[0].ModifiedNode; m.FinalFields.Balance.value = "600000"; d.tx_json.Destination = tr;
  return vault.watchTreasury([d], tr, known).length === 0;
});

const through = results.filter(v => v !== "BLOCKED").length, broken = controls.filter(x => !x).length;
console.log(`\n${results.length} round-5 attacks: ${results.length - through} blocked, ${through} got through · ${controls.length} honest checks: ${controls.length - broken} work`);
if (through || broken) process.exitCode = 1;

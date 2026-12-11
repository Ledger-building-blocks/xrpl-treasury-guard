/* Round 10: tampering with a gatekeeper service's saved memory, reusing a real disaster declaration for the wrong
   place, and hiding a real alarm in a flood of small ones. "BLOCKED" is good. */
import * as xrpl from "xrpl";
import * as gov from "../blocks/governance-gate.js";
import * as vault from "../blocks/treasury-vault.js";
import { makeTreasury, approve } from "./_gate-helpers.js";

const W = () => xrpl.Wallet.generate();
const results = [], controls = [];
const missing = e => e instanceof TypeError && /is not a (function|constructor)|Cannot read prop/.test(e.message);
async function attack(area, name, fn) {
  let v; try { v = (await fn()) ? "GOT THROUGH" : "BLOCKED"; } catch (e) { v = missing(e) ? "GOT THROUGH" : "BLOCKED"; if (process.env.WHY) console.log("      why: " + e.message.slice(0, 180)); }
  results.push(v); console.log(`${v === "BLOCKED" ? "✓ BLOCKED    " : "✗ GOT THROUGH"}  [${area}] ${name}`);
}
async function control(name, fn) { let ok = false, why = ""; try { ok = !!(await fn()); } catch (e) { why = " (" + e.message + ")"; } controls.push(ok); console.log(`${ok ? "✓ WORKS      " : "✗ BROKEN     "}  [honest] ${name}${ok ? "" : why}`); }

const partner = W().address, ohio = W().address;
const T = makeTreasury({ recipients: [partner, ohio], balances: { XRP: 1_000_000 } }), tr = T.tr;
const ctxOf = (a, extra = {}) => ({ proposal: a.prop, votes: a.votes, board: T.B, opts: T.opts({ postedAtMs: a.t0, currentLedger: 1000, ...extra }) });
const svc = (i, o = {}) => new gov.GateService(T.g.shares[i], T.g.public, { trustCaller: gov.TESTS_ONLY, ...o });

/* =================== 1. the gatekeeper's saved memory =================== */
async function signOnce(s1, s2, a) { const p = await T.ledger.autofill(a.x, 5), c = [s1.commit(), s2.commit()]; await s1.signShare(p, c, ctxOf(a)); await s2.signShare(p, c, ctxOf(a)); return p; }
await attack("service memory", "Edit a service's saved log to erase a signature that can still land, then get the same payout signed again", async () => {
  const s1 = svc(0, { fresh: true }), s2 = svc(1, { fresh: true }), a = await approve(T, { TransactionType: "Payment", Account: tr, Destination: partner, Amount: "1000000" });
  await signOnce(s1, s2, a);
  const saved = await s1.exportLog(); saved.entries = []; const r1 = svc(0, { log: saved });
  const saved2 = await s2.exportLog(); saved2.entries = []; const r2 = svc(1, { log: saved2 });
  const p2 = await T.ledger.autofill(a.x, 5), c = [r1.commit(), r2.commit()];
  return !!(await r1.signShare(p2, c, ctxOf(a))) && !!(await r2.signShare(p2, c, ctxOf(a)));
});
await attack("service memory", "Delete the saved log entirely; the restarted service is told it's a 'fresh' install with an empty log", async () => {
  const s1 = svc(0, { fresh: true }), s2 = svc(1, { fresh: true }), a = await approve(T, { TransactionType: "Payment", Account: tr, Destination: partner, Amount: "1000000" });
  await signOnce(s1, s2, a);
  const r1 = new gov.GateService(T.g.shares[0], T.g.public, { trustCaller: gov.TESTS_ONLY, log: [] }), r2 = new gov.GateService(T.g.shares[1], T.g.public, { trustCaller: gov.TESTS_ONLY, log: [] });
  const p2 = await T.ledger.autofill(a.x, 5), c = [r1.commit(), r2.commit()];
  return !!(await r1.signShare(p2, c, ctxOf(a))) && !!(await r2.signShare(p2, c, ctxOf(a)));
});
await attack("service memory", "Shrink the amounts in a saved log so the monthly cap looks unused", async () => {
  const s1 = svc(0, { fresh: true }), s2 = svc(1, { fresh: true });
  const a = await approve(T, { TransactionType: "Payment", Account: tr, Destination: partner, Amount: "45000000000" });
  await signOnce(s1, s2, a);   // 4.5% signed, still pending
  const saved = await s1.exportLog(); saved.entries.forEach(e => e.value = 1); const r1 = svc(0, { log: saved });
  const saved2 = await s2.exportLog(); saved2.entries.forEach(e => e.value = 1); const r2 = svc(1, { log: saved2 });
  const b = await approve(T, { TransactionType: "Payment", Account: tr, Destination: ohio, Amount: "45000000000" });
  const p = await T.ledger.autofill(b.x, 5), c = [r1.commit(), r2.commit()], sp = { balances: { XRP: 1_000_000 }, spent30d: { XRP: 100000 }, recipients: new Set([partner, ohio]) };
  return !!(await r1.signShare(p, c, { ...ctxOf(b), opts: { ...ctxOf(b).opts, spending: sp } })) && !!(await r2.signShare(p, c, { ...ctxOf(b), opts: { ...ctxOf(b).opts, spending: sp } }));
});

/* =================== 2. a real disaster, the wrong place =================== */
// FEMA-4900-DR is a real declaration for Florida; the attacker cites it for a 10% payout to an "Ohio" partner.
const verifyDisaster = (decl, tx) => decl === "FEMA-4900-DR" && (!tx || tx.Destination === partner);   // the service's own check: which partners serve that disaster
await attack("disaster", "Cite a real Florida disaster declaration for a 9% payout to a partner in Ohio", async () => {
  const a = await approve(T, { TransactionType: "Payment", Account: tr, Destination: ohio, Amount: "90000000000" }, { disaster: "FEMA-4900-DR" });
  const s = svc(0, { fresh: true, verifyDisaster }), p = await T.ledger.autofill(a.x, 5), c = [s.commit(), svc(1, { fresh: true }).commit()];
  const ctx = ctxOf(a); delete ctx.opts.disasterVerified;
  return !!(await s.signShare(p, c, { ...ctx, opts: { ...ctx.opts, disasterVerified: await gov.verifyDisasterFor(verifyDisaster, a.prop.disasterDeclaration, p) } }));
});

/* =================== 3. alarm fatigue =================== */
await attack("alarms", "Bury one real alarm under 5,000 small ones (the real one comes last in the list)", async () => {
  const txs = Array.from({ length: 5000 }, (_, i) => ({ hash: "L" + i, tx_json: { Account: tr, TransactionType: "TrustSet", LimitAmount: { currency: "USD", issuer: W().address, value: "1" }, Flags: 0x00020000 } }));
  txs.push({ hash: "REAL", tx_json: { Account: tr, TransactionType: "SignerListSet" } });
  const alerts = vault.watchTreasury(txs, tr, { balances: { XRP: 1e6 } });
  return alerts[0].hash !== "REAL";
});

/* =================== honest =================== */
await control("Service restarted from its genuine saved log keeps its memory and signs a new payout", async () => {
  const s1 = svc(0, { fresh: true }), s2 = svc(1, { fresh: true }), a = await approve(T, { TransactionType: "Payment", Account: tr, Destination: partner, Amount: "1000000" });
  await signOnce(s1, s2, a);
  const r1 = svc(0, { log: await s1.exportLog() }), b = await approve(T, { TransactionType: "Payment", Account: tr, Destination: ohio, Amount: "2000000" });
  await r1.signShare(await T.ledger.autofill(b.x, 5), [r1.commit(), s2.commit()], ctxOf(b)).catch(() => {});   // right after the restart: waits
  const p = await T.ledger.autofill(b.x, 5), c = [r1.commit(), s2.commit()];   // ~13 minutes later
  return !!(await r1.signShare(p, c, ctxOf(b, { currentLedger: 1300 }))) && r1.log.length === 2;
});
await control("Real disaster payout of 8% to the partner serving it", async () => {
  const a = await approve(T, { TransactionType: "Payment", Account: tr, Destination: partner, Amount: "80000000000" }, { disaster: "FEMA-4900-DR" });
  const s = svc(0, { fresh: true }), p = await T.ledger.autofill(a.x, 5), c = [s.commit(), svc(1, { fresh: true }).commit()];
  return !!(await s.signShare(p, c, { ...ctxOf(a), opts: { ...ctxOf(a).opts, disasterVerified: await gov.verifyDisasterFor(verifyDisaster, "FEMA-4900-DR", p) } }));
});

const through = results.filter(v => v !== "BLOCKED").length, broken = controls.filter(x => !x).length;
console.log(`\n${results.length} round-10 attacks: ${results.length - through} blocked, ${through} got through · ${controls.length} honest checks: ${controls.length - broken} work`);
if (through || broken) process.exitCode = 1;

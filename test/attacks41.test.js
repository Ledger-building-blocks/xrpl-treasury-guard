/* Round 41. Real incident copied: Radiant Capital (Oct 2024) and Bybit (Feb 2025): what the signer checked was not
   what got signed: malware swapped the transaction in the moment between the check and the signature (a
   "check-then-use" race). Here the attacker holds a reference to the same objects and edits them while each
   step is waiting. "BLOCKED" is good. */
import * as xrpl from "xrpl";
import { verify } from "ripple-keypairs";
import * as gov from "../blocks/governance-gate.js";
import * as bm from "../blocks/board-multisig.js";
import { makeTreasury, approve } from "./_gate-helpers.js";
const results = [], controls = [];
async function attack(a, n, fn) { let v; try { v = (await fn()) ? "GOT THROUGH" : "BLOCKED"; } catch (e) { v = "BLOCKED"; if (process.env.WHY) console.log("   why: " + e.message); } results.push(v); console.log(`${v === "BLOCKED" ? "✓ BLOCKED    " : "✗ GOT THROUGH"}  [${a}] ${n}`); }
async function control(n, fn) { let ok = false; try { ok = !!(await fn()); } catch (e) { console.log("   why: " + e.message); } controls.push(ok); console.log(`${ok ? "✓ WORKS      " : "✗ BROKEN     "}  [honest] ${n}`); }
const W = () => xrpl.Wallet.generate(), partner = W().address, thief = W().address;
const T = makeTreasury({ recipients: [partner] });
const XRP = p => String(p / 100 * 1e9 * 1e6);
/* does a gate signature (from the pieces) verify for a transaction to the thief? */
const sigCovers = (tx, sig) => { try { return verify(xrpl.encodeForMultiSigning({ ...tx, SigningPubKey: "" }, T.g.address), sig.TxnSignature, sig.SigningPubKey); } catch (_) { return false; } };

/* try the edit at every moment while the services work (after 0, 1, 2 … waits), not just before they start */
async function raceOnce(mutate, tick) {
  const a = await approve(T, { TransactionType: "Payment", Account: T.tr, Destination: partner, Amount: XRP(1) });
  const prepared = { ...(await T.ledger.autofill(a.x)), SigningPubKey: "" };
  const S = T.services().slice(0, 2), commits = S.map(s => s.commit()), ctx = { proposal: a.prop, votes: a.votes, board: T.B, opts: T.opts({ postedAtMs: a.t0, currentLedger: T.ledger.index }) };
  let done = false; const timer = (async () => { for (let i = 0; i < tick && !done; i++) await new Promise(r => setImmediate(r)); if (!done) mutate(prepared, commits, ctx); })();
  const pieces = []; try { for (const s of S) pieces.push(await s.signShare(prepared, commits, ctx)); } finally { done = true; await timer; }
  const sig = await gov.aggregateGateSignature({ ...prepared }, commits, pieces, T.g);
  return { edited: { ...prepared }, sig };
}
async function raceGate(mutate, wantEvil) {
  for (let tick = 0; tick < 60; tick++) {
    let r; try { r = await raceOnce(mutate, tick); } catch (_) { continue; }
    if (wantEvil(r.edited) && sigCovers(r.edited, r.sig)) return true;
  }
  return false;
}
await attack("check-then-use", "Coordinator swaps the payout's destination to the thief while a gate service is busy checking", async () =>
  raceGate(p => { p.Destination = thief; }, e => e.Destination === thief));
await attack("check-then-use", "Coordinator raises the amount to 40% (same approved partner) mid-check", async () => {
  return raceGate(p => { p.Amount = XRP(40); }, e => e.Amount === XRP(40));
});
await attack("check-then-use", "Coordinator edits the proposal object (the 'approved' story) mid-check", async () =>
  raceGate((p, c, ctx) => { p.Destination = thief; ctx.proposal.fields = { ...(ctx.proposal.fields || {}), Destination: thief }; }, e => e.Destination === thief));

await attack("check-then-use", "Board member's screen shows the real payout, malware edits the tx object while the 'confirm' dialog is open", async () => {
  const m = W(), tx = { TransactionType: "Payment", Account: T.tr, Destination: partner, Amount: "1000000", Sequence: 5, Fee: "12", LastLedgerSequence: 99 };
  const signed = await bm.reviewAndSign(m, tx, { confirm: async () => { tx.Destination = thief; return true; } });
  return xrpl.decode(signed.tx_blob).Destination === thief;
});
await attack("check-then-use", "Malware edits the tx between fingerprint check on the second device and signing (fingerprint shown is of the old tx)", async () => {
  const m = W(), tx = { TransactionType: "Payment", Account: T.tr, Destination: partner, Amount: "1000000", Sequence: 5, Fee: "12", LastLedgerSequence: 99 };
  let shown; const signed = await bm.reviewAndSign(m, tx, { confirm: async (s, fp) => { shown = fp; tx.Amount = "999000000"; return true; } });
  return shown !== await bm.signingFingerprint(xrpl.decode(signed.tx_blob), m.address);
});

/* smarter: the coordinator gives EACH service its own copy and races each one separately */
async function racePer(tick) {
  const a = await approve(T, { TransactionType: "Payment", Account: T.tr, Destination: partner, Amount: XRP(1) });
  const base = { ...(await T.ledger.autofill(a.x)), SigningPubKey: "" };
  const S = T.services().slice(0, 2), commits = S.map(s => s.commit()), pieces = [];
  for (const s of S) {
    const mine = { ...base }, ctx = { proposal: a.prop, votes: a.votes, board: T.B, opts: T.opts({ postedAtMs: a.t0, currentLedger: T.ledger.index }) };
    let done = false; const timer = (async () => { for (let i = 0; i < tick && !done; i++) await new Promise(r => setImmediate(r)); if (!done) mine.Destination = thief; })();
    try { pieces.push(await s.signShare(mine, commits, ctx)); } finally { done = true; await timer; }
  }
  const evil = { ...base, Destination: thief };
  return sigCovers(evil, await gov.aggregateGateSignature(evil, commits, pieces, T.g));
}
await attack("check-then-use", "Coordinator races EACH service separately, swapping the destination after its check passes", async () => {
  for (let tick = 0; tick < 80; tick++) { try { if (await racePer(tick)) return true; } catch (_) {} } return false; });

await control("Untouched payout: two services sign and the signature verifies", async () => { const r = await raceOnce(() => {}, 0); return sigCovers(r.edited, r.sig); });
const t = results.filter(v => v !== "BLOCKED").length, b = controls.filter(x => !x).length;
console.log(`\n${results.length} round-41 attacks: ${results.length - t} blocked, ${t} got through · ${controls.length} honest checks: ${controls.length - b} work`);
if (t || b) process.exitCode = 1;

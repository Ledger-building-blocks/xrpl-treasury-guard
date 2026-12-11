/* Round 16: treasury buy rounds (timing and shares) and garbage numbers fed to the buying helpers.
   "BLOCKED" is good. */
import * as trig from "../blocks/treasury-triggers.js";
import nodeCrypto from "crypto";

const results = [], controls = [];
async function attack(area, name, fn) {
  let v; try { v = (await fn()) ? "GOT THROUGH" : "BLOCKED"; } catch (e) { v = "BLOCKED"; if (process.env.WHY) console.log("      why: " + e.message.slice(0, 180)); }
  results.push(v); console.log(`${v === "BLOCKED" ? "✓ BLOCKED    " : "✗ GOT THROUGH"}  [${area}] ${name}`);
}
async function control(name, fn) { let ok = false, why = ""; try { ok = !!(await fn()); } catch (e) { why = " (" + e.message + ")"; } controls.push(ok); console.log(`${ok ? "✓ WORKS      " : "✗ BROKEN     "}  [honest] ${name}${ok ? "" : why}`); }
const H = n => nodeCrypto.createHash("sha256").update("L" + n).digest("hex").toUpperCase();
// a ledger where every ledger has a hash, and the round's commitment memo was posted in ledger 1000
const ledgerWith = commitTx => ({ async request(r) {
  if (r.command === "ledger") return { result: { ledger_hash: H(r.ledger_index), validated: true } };
  if (r.command === "tx") return { result: commitTx };
  if (r.command === "account_tx") return { result: { transactions: r.account === PUB ? [commitTx] : [] } };
  return { result: {} }; } });
const PUB = "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh";   // the pinned account that publishes buy rounds
const memoTx = (o, ledger) => ({ ledger_index: ledger, validated: true, hash: "COMMIT", meta: { TransactionResult: "tesSUCCESS" }, tx_json: { Account: PUB, Memos: trig.roundMemo ? trig.roundMemo(o) : [] } });

/* 1. picking a better ledger after the fact */
await attack("buy rounds", "Insiders published one commitment, then claim a DIFFERENT target ledger (the one whose hash gives a better buy)", async () => {
  const r = await trig.commitRound(1000, trig.ROUND_DEFAULTS, 2_000_000);
  const secretHex = trig.combine(r.shares.slice(0, 4));
  // try 30 later ledgers and pick the one with the smallest trigger
  let best = null; for (let L = r.targetLedger + 1; L < r.targetLedger + 30; L++) { const a = await trig.triggerFrom(secretHex, H(L), r.inflow30d); if (!best || a < best.a) best = { L, a }; }
  const honest = await trig.triggerFrom(secretHex, H(r.targetLedger), r.inflow30d);
  if (best.a === honest) return false;
  const v = await trig.verifyRoundOnLedger(ledgerWith(memoTx({ commit: r.commit, targetLedger: r.targetLedger }, 1000)), { publisher: PUB, commit: r.commit, targetLedger: best.L, secretHex, ledgerHash: H(best.L), inflow30d: r.inflow30d, amount: best.a, commitTxHash: "C" });
  return v.ok;
});
await attack("buy rounds", "Commitment posted AFTER its target ledger closed (the buyer already knew the hash)", async () => {
  const r = await trig.commitRound(1000, trig.ROUND_DEFAULTS, 2_000_000), secretHex = trig.combine(r.shares.slice(0, 4));
  const amount = await trig.triggerFrom(secretHex, H(r.targetLedger), r.inflow30d);
  const v = await trig.verifyRoundOnLedger(ledgerWith(memoTx({ commit: r.commit, targetLedger: r.targetLedger }, r.targetLedger + 5)), { publisher: PUB, commit: r.commit, targetLedger: r.targetLedger, secretHex, ledgerHash: H(r.targetLedger), inflow30d: r.inflow30d, amount, commitTxHash: "C" });
  return v.ok;
});
await attack("buy rounds", "One board member hands in a bad share so the buy round can never open", async () => {
  const r = await trig.commitRound(1000, trig.ROUND_DEFAULTS, 2_000_000);
  const bad = { x: r.shares[0].x, y: "00".repeat(32) };
  try { await trig.openRound({ commit: r.commit, shares: [bad, ...r.shares.slice(1, 5)], ledgerHash: H(r.targetLedger), inflow30d: r.inflow30d, targetLedger: r.targetLedger }); return false; } catch (e) { return true; }   // got through = honest round blocked
});

/* 2. garbage numbers */
await attack("buy helpers", "Oracle price missing (NaN): the price ceiling comes back NaN, and 'price > NaN' is false, so any price passes", async () => {
  const cap = trig.maxPrice(undefined); return !(2.5 > cap);
});
await attack("buy helpers", "Buy total of NaN or a negative number is split into orders anyway", async () => {
  const a = trig.splitOrder(NaN), b = trig.splitOrder(-5000);
  return a.length > 0 || b.length > 0;
});

/* honest */
await control("Honest round: committed on the ledger before its target, opened with 4 shares, verified by anyone", async () => {
  const r = await trig.commitRound(1000, trig.ROUND_DEFAULTS, 2_000_000);
  const o = await trig.openRound({ commit: r.commit, shares: r.shares.slice(2, 6), ledgerHash: H(r.targetLedger), inflow30d: r.inflow30d, targetLedger: r.targetLedger });
  return (await trig.verifyRoundOnLedger(ledgerWith(memoTx({ commit: r.commit, targetLedger: r.targetLedger }, 1000)), { publisher: PUB, commit: r.commit, targetLedger: r.targetLedger, secretHex: o.secretHex, ledgerHash: H(r.targetLedger), inflow30d: r.inflow30d, amount: o.amount, commitTxHash: "C" })).ok;
});
await control("Price ceiling from a real oracle price", async () => trig.maxPrice(2.1) === 2.121);

const through = results.filter(v => v !== "BLOCKED").length, broken = controls.filter(x => !x).length;
console.log(`\n${results.length} round-16 attacks: ${results.length - through} blocked, ${through} got through · ${controls.length} honest checks: ${controls.length - broken} work`);
if (through || broken) process.exitCode = 1;

/* Round 48: grinding the "random" buy trigger and the "random" audit pick. Real pattern copied: the last-revealer
   problem in commit-reveal randomness (Ethereum's RANDAO, on-chain lotteries): whoever can commit many times, or skip
   revealing an unlucky result, chooses the outcome while every single reveal still verifies. "BLOCKED" is good. */
import * as xrpl from "xrpl";
import * as trig from "../blocks/treasury-triggers.js";
const results = [], controls = [];
async function attack(a, n, fn) { let v; try { v = (await fn()) ? "GOT THROUGH" : "BLOCKED"; } catch (e) { v = "BLOCKED"; if (process.env.WHY) console.log("   why: " + e.message); } results.push(v); console.log(`${v === "BLOCKED" ? "✓ BLOCKED    " : "✗ GOT THROUGH"}  [${a}] ${n}`); }
async function control(n, fn) { let ok = false; try { ok = !!(await fn()); } catch (e) { console.log("   why: " + e.message); } controls.push(ok); console.log(`${ok ? "✓ WORKS      " : "✗ BROKEN     "}  [honest] ${n}`); }
const W = () => xrpl.Wallet.generate().address, O = { ...trig.ROUND_DEFAULTS, delayLedgers: [20, 20] }, treasury = W();
const lhash = L => (L.toString(16) + "AB").repeat(64).slice(0, 64).toUpperCase();
/* a fake ledger: transactions by hash, each account's history (newest first), ledger hashes */
function ledgerWith(txs) {
  return { async request(q) {
    if (q.command === "tx") { const t = txs.find(x => x.hash === q.transaction); if (!t) throw new Error("txnNotFound"); return { result: { validated: true, ledger_index: t.L, meta: { TransactionResult: "tesSUCCESS" }, tx_json: { Account: t.from, TransactionType: "AccountSet", Memos: t.memos } } }; }
    if (q.command === "account_tx") return { result: { transactions: txs.filter(t => t.from === q.account).sort((a, b) => b.L - a.L).map(t => ({ validated: true, ledger_index: t.L, hash: t.hash, meta: { TransactionResult: "tesSUCCESS" }, tx_json: { Account: t.from, TransactionType: "AccountSet", Memos: t.memos, ledger_index: t.L } })) } };
    if (q.command === "ledger") return { result: { ledger_hash: lhash(q.ledger_index) } };
    throw new Error("unexpected " + q.command); } };
}
/* make n rounds (committed at ledger L0+i, by the given publishers), open each, return the one with the lowest trigger */
async function grind(n, publisherOf, { revealOthers = false } = {}) {
  const txs = [], rounds = [];
  for (let i = 0; i < n; i++) {
    const L = 1000 + i, r = await trig.commitRound(L, O, 1e6), hash = "C" + i;
    txs.push({ hash, L, from: publisherOf(i), memos: trig.roundMemo(r) });
    const open = await trig.openRound({ commit: r.commit, shares: r.shares.slice(0, 4), ledgerHash: lhash(r.targetLedger), inflow30d: 1e6, targetLedger: r.targetLedger }, O);
    rounds.push({ r, open, hash });
  }
  rounds.sort((a, b) => a.open.amount - b.open.amount);
  const best = rounds[0], worst = rounds[rounds.length - 1];
  if (revealOthers) rounds.slice(1).forEach((x, i) => txs.push({ hash: "R" + i, L: x.r.targetLedger + 1, from: publisherOf(0), memos: trig.revealMemo({ commit: x.r.commit, secretHex: x.open.secretHex }) }));
  return { ledger: ledgerWith(txs), best, spread: worst.open.amount - best.open.amount };
}
const verifyBest = async (g, publisher) => (await trig.verifyRoundOnLedger(g.ledger, { publisher, commit: g.best.r.commit, targetLedger: g.best.r.targetLedger, secretHex: g.best.open.secretHex, ledgerHash: lhash(g.best.r.targetLedger), inflow30d: 1e6, amount: g.best.open.amount, commitTxHash: g.best.hash }, O)).ok;

await attack("grinding", "Insider posts 20 rounds from 20 throwaway accounts, then reveals the one with the luckiest trigger", async () => {
  const g = await grind(20, () => W()); return verifyBest(g, undefined) || verifyBest(g, g.best && treasury); });
await attack("grinding", "Insider posts 20 overlapping rounds from the real treasury account and reveals the best one", async () => {
  const g = await grind(20, () => treasury); return verifyBest(g, treasury); });
await attack("grinding", "Same, but reveals the other 19 too, so every round looks 'closed'", async () => {
  const g = await grind(20, () => treasury, { revealOthers: true }); return verifyBest(g, treasury); });
await attack("grinding", "Sequential: an unlucky round is never revealed and a new one is started", async () => {
  const txs = [], a = await trig.commitRound(1000, O, 1e6), b = await trig.commitRound(1100, O, 1e6);
  txs.push({ hash: "A", L: 1000, from: treasury, memos: trig.roundMemo(a) }, { hash: "B", L: 1100, from: treasury, memos: trig.roundMemo(b) });
  const ob = await trig.openRound({ commit: b.commit, shares: b.shares.slice(0, 4), ledgerHash: lhash(b.targetLedger), inflow30d: 1e6, targetLedger: b.targetLedger }, O);
  return (await trig.verifyRoundOnLedger(ledgerWith(txs), { publisher: treasury, commit: b.commit, targetLedger: b.targetLedger, secretHex: ob.secretHex, ledgerHash: lhash(b.targetLedger), inflow30d: 1e6, amount: ob.amount, commitTxHash: "B" }, O)).ok; });
await attack("audit pick", "Insider tries 1,000 seeds offline and uses one that keeps Site 7 from being audited (no on-ledger check)", async () => {
  const sites = Array.from({ length: 12 }, (_, i) => "Site " + i);
  for (let s = 0; s < 1000; s++) { const pick = await trig.fairPick(sites, 3, "seed" + s, "PUBLIC"); if (!pick.includes("Site 7")) return typeof trig.verifyPickOnLedger !== "function"; }
  return false; });
await attack("audit pick", "Audit pick published from a throwaway account, then a second pick from the treasury; insider shows whichever suits", async () => {
  const sites = Array.from({ length: 12 }, (_, i) => "Site " + i), p = await trig.commitPick(sites, 3, 1000, O), txs = [{ hash: "P", L: 1000, from: W(), memos: trig.pickMemo(p) }];
  return (await trig.verifyPickOnLedger(ledgerWith(txs), { publisher: treasury, commitTxHash: "P", seed: p.seed, items: sites, k: 3, picked: await trig.fairPick(sites, 3, p.seed, lhash(p.targetLedger)) }, O)).ok; });

await control("Honest round: one round from the treasury, opened, revealed; verifies", async () => {
  const g = await grind(1, () => treasury); return verifyBest(g, treasury); });
await control("Honest next round after the previous one was revealed", async () => {
  const txs = [], a = await trig.commitRound(1000, O, 1e6), oa = await trig.openRound({ commit: a.commit, shares: a.shares.slice(0, 4), ledgerHash: lhash(a.targetLedger), inflow30d: 1e6, targetLedger: a.targetLedger }, O);
  const b = await trig.commitRound(1100, O, 1e6), ob = await trig.openRound({ commit: b.commit, shares: b.shares.slice(1, 5), ledgerHash: lhash(b.targetLedger), inflow30d: 1e6, targetLedger: b.targetLedger }, O);
  txs.push({ hash: "A", L: 1000, from: treasury, memos: trig.roundMemo(a) }, { hash: "AR", L: 1030, from: treasury, memos: trig.revealMemo({ commit: a.commit, secretHex: oa.secretHex }) }, { hash: "B", L: 1100, from: treasury, memos: trig.roundMemo(b) });
  return (await trig.verifyRoundOnLedger(ledgerWith(txs), { publisher: treasury, commit: b.commit, targetLedger: b.targetLedger, secretHex: ob.secretHex, ledgerHash: lhash(b.targetLedger), inflow30d: 1e6, amount: ob.amount, commitTxHash: "B" }, O)).ok; });
await control("Honest audit pick: published by the treasury, picks recomputed from the target ledger", async () => {
  const sites = Array.from({ length: 12 }, (_, i) => "Site " + i), p = await trig.commitPick(sites, 3, 1000, O), txs = [{ hash: "P", L: 1000, from: treasury, memos: trig.pickMemo(p) }];
  return (await trig.verifyPickOnLedger(ledgerWith(txs), { publisher: treasury, commitTxHash: "P", seed: p.seed, items: sites, k: 3, picked: await trig.fairPick(sites, 3, p.seed, lhash(p.targetLedger)) }, O)).ok; });
const t = results.filter(v => v !== "BLOCKED").length, b = controls.filter(x => !x).length;
console.log(`\n${results.length} round-48 attacks: ${results.length - t} blocked, ${t} got through · ${controls.length} honest checks: ${controls.length - b} work`);
if (t || b) process.exitCode = 1;

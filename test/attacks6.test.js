/* Round 6: lying to the gatekeeper services, and flooding the ledger history they read.
   "BLOCKED" is good; "WORKS" = honest use still passes. */
import * as xrpl from "xrpl";
import * as gov from "../blocks/governance-gate.js";
import { makeTreasury, approve } from "./_gate-helpers.js";

const W = () => xrpl.Wallet.generate();
const results = [], controls = [];
const missing = e => e instanceof TypeError && /is not a (function|constructor)|Cannot read prop/.test(e.message);
async function attack(area, name, fn) {
  let v; try { v = (await fn()) ? "GOT THROUGH" : "BLOCKED"; } catch (e) { v = missing(e) ? "GOT THROUGH" : "BLOCKED"; if (process.env.WHY) console.log("      why: " + e.message.slice(0, 180)); }
  results.push(v); console.log(`${v === "BLOCKED" ? "✓ BLOCKED    " : "✗ GOT THROUGH"}  [${area}] ${name}`);
}
async function control(name, fn) { let ok = false, why = ""; try { ok = !!(await fn()); } catch (e) { why = " (" + e.message + ")"; } controls.push(ok); console.log(`${ok ? "✓ WORKS      " : "✗ BROKEN     "}  [honest] ${name}${ok ? "" : why}`); }

const partner = W().address, thief = W().address;
const T = makeTreasury({ recipients: [partner], balances: { XRP: 1_000_000 } }), tr = T.tr;
const drops = x => String(Math.round(x * 1e6)), rnow = Math.floor(Date.now() / 1000) - 946684800;
const ok = { TransactionResult: "tesSUCCESS" };
const memo = o => [{ Memo: { MemoData: xrpl.convertStringToHex(JSON.stringify(o)) } }];

/* A ledger the services can read for themselves: history per account (newest first, paged), signer list, lines, objects. */
function historyLedger({ txs = {}, flags = (0x00100000 | 0x3D000000), balance = "1000000000000", index = 5000 } = {}) {
  return { index, async getLedgerIndex() { return this.index; },
    async autofill(tx, n = 0) { return { ...tx, Sequence: 7, Fee: String(12 * (1 + n)), LastLedgerSequence: this.index + 20 }; },
    async request(r) {
      if (r.command === "account_tx") { const all = txs[r.account] || [], start = r.marker ? Number(r.marker) : 0, lim = r.limit || 200;
        const list = r.forward ? [...all].reverse() : all, page = list.slice(start, start + lim);
        return { result: { transactions: page, marker: start + lim < list.length ? String(start + lim) : undefined } }; }
      if (r.command === "account_info") return { result: { account_data: { Flags: flags, Balance: balance, Domain: "6578616D706C652E74657374" }, signer_lists: [T.list] } };
      if (r.command === "account_lines") return { result: { lines: [] } };
      if (r.command === "account_objects") return { result: { account_objects: r.type === "signer_list" ? [{ PreviousTxnID: "SLX" }] : [] } };
      if (r.command === "tx" && r.transaction === "SLX") return { result: { date: Math.floor(Date.now() / 1000) - 946684800 - 200 * 86400 } };
      if (r.command === "server_info") return { result: { info: { network_id: 0 } } };
      if (r.command === "ledger") return { result: { ledger: { close_time: Math.floor(Date.now() / 1000) - 946684800 } } };
      return { result: {} };
    } };
}
const spam = n => Array.from({ length: n }, (_, i) => ({ tx_json: { Account: W().address, TransactionType: "Payment", Destination: tr, Amount: "1", date: rnow - i }, meta: ok }));

/* ---------- 1. flooding the history the services read ---------- */
await attack("history", "Bury last week's payouts under 5,000 tiny incoming payments so the 30-day total reads as zero", async () => {
  const old = [1, 2, 3].map(d => ({ tx_json: { Account: tr, TransactionType: "Payment", Destination: partner, Amount: drops(45000), date: rnow - d * 86400 - 10000 }, meta: { ...ok, delivered_amount: drops(45000) } }));
  const L = historyLedger({ txs: { [tr]: [...spam(5000), ...old] } });
  const spent = await gov.outflowFromLedger(L, tr, 30);
  return !spent.XRP;   // got through = it quietly reported nothing spent
});
await attack("history", "Bury an executed payout under spam, then replay the same approval", async () => {
  const a = await approve(T, { TransactionType: "Payment", Account: tr, Destination: partner, Amount: drops(1000) });
  const L = historyLedger({ txs: { [tr]: [...spam(5000), { tx_json: { ...a.x, date: rnow - 86400 }, meta: ok }] } });
  return (await gov.executedOnLedger(L, tr, a.prop.id)) === false;
});
await attack("history", "Approval from 6 months ago, never used, fired today", async () => {
  const t0 = Date.now() - 180 * 86400e3, a = await approve(T, { TransactionType: "Payment", Account: tr, Destination: partner, Amount: drops(1000) }, { t0 });
  return (await gov.gateCheck(a.x, a.prop, a.votes, T.B, T.opts({ postedAtMs: t0 }))).ok;
});
await attack("history", "A service whose ledger reader was flooded still knows from its own log that 14% already left", async () => {
  const [s1] = T.services(); s1.log.push({ proposalId: "old", txKey: "K", lastLedger: 900, atMs: Date.now() - 86400e3, asset: "XRP", value: 140000 });
  const a = await approve(T, { TransactionType: "Payment", Account: tr, Destination: partner, Amount: drops(40000) });
  const p = await T.ledger.autofill(a.x, 5), c = [s1.commit(), T.services()[1].commit()];
  return !!(await s1.signShare(p, c, { proposal: a.prop, votes: a.votes, board: T.B, opts: T.opts({ postedAtMs: a.t0, currentLedger: 1000 }) }));
});

/* ---------- 2. the coordinator lies to the services ---------- */
// the real ledger: NO votes, proposal posted 1 hour ago, treasury locked down
const recip = { tx_json: { Account: tr, TransactionType: "AccountSet", Memos: gov.recipientsMemo({ add: [partner] }), date: rnow - 30 * 86400 }, meta: ok };
// aOld: proposed and posted 100 h ago (wait is over) — only the lie under test stands between it and a signature
const aOld = await approve(T, { TransactionType: "Payment", Account: tr, Destination: partner, Amount: drops(1000) }, { t0: Date.now() - 100 * 3600e3 });
const postedOld = { tx_json: { Account: T.B[0], TransactionType: "AccountSet", Memos: gov.proposalMemo(aOld.prop), date: rnow - 100 * 3600 }, meta: ok };
const realVotes = id => T.B.slice(0, 5).map((m, i) => ({ tx_json: { Account: m, TransactionType: "AccountSet", Memos: gov.voteMemo(id, true), date: rnow - 90 * 3600 + i }, meta: ok }));
const withVotes = (id, extra) => { const v = realVotes(id), txs = { [tr]: [recip] }; T.B.forEach((m, i) => txs[m] = i < 5 ? [v[i]] : []); txs[T.B[0]].push(extra); return txs; };
const a = await approve(T, { TransactionType: "Payment", Account: tr, Destination: partner, Amount: drops(1000) }, { t0: Date.now() - 3600e3 });
const posted = { tx_json: { Account: T.B[0], TransactionType: "AccountSet", Memos: gov.proposalMemo(a.prop), date: rnow - 3600 }, meta: ok };
const independent = (L, i = 0) => new gov.GateService(T.g.shares[i], T.g.public, { fresh: true, client: L, treasury: tr, networkId: 0, officialDomain: "example.test" });
await attack("liar", "Coordinator hands the services 5 fake 'yes' votes that aren't on the ledger", async () => {
  const L = historyLedger({ txs: { [T.B[0]]: [postedOld], [tr]: [recip] } }), s = independent(L), p = await L.autofill(aOld.x, 5);
  return !!(await s.signShare(p, [s.commit(), independent(L, 1).commit()], { proposal: aOld.prop, votes: aOld.votes, board: T.B, opts: T.opts({ postedAtMs: aOld.t0, currentLedger: 5000 }) }));
});
await attack("liar", "Coordinator tells the services it's next week, so the 72-hour wait looks over", async () => {
  const votes = T.B.slice(0, 5).map((m, i) => ({ tx_json: { Account: m, TransactionType: "AccountSet", Memos: gov.voteMemo(a.prop.id, true), date: rnow - 600 + i }, meta: ok }));
  const txs = { [tr]: [recip] }; T.B.forEach((m, i) => txs[m] = i < 5 ? [votes[i], ...(i === 0 ? [posted] : [])] : []);
  const L = historyLedger({ txs }), s = independent(L), p = await L.autofill(a.x, 5);
  return !!(await s.signShare(p, [s.commit(), independent(L, 1).commit()], { proposal: a.prop, votes: a.votes, board: T.B, opts: T.opts({ postedAtMs: a.t0 - 200 * 3600e3, nowMs: Date.now() + 7 * 86400e3, currentLedger: 5000 }) }));
});
await attack("liar", "Coordinator says the treasury is locked down when its master key is actually still on", async () => {
  const L = historyLedger({ flags: 0, txs: withVotes(aOld.prop.id, postedOld) }), s = independent(L), p = await L.autofill(aOld.x, 5);
  return !!(await s.signShare(p, [s.commit(), independent(L, 1).commit()], { proposal: aOld.prop, votes: aOld.votes, board: T.B, opts: T.opts({ postedAtMs: aOld.t0, currentLedger: 5000 }) }));
});
await attack("liar", "Coordinator adds the attacker to the 'approved recipients' it passes in", async () => {
  const b = await approve(T, { TransactionType: "Payment", Account: tr, Destination: thief, Amount: drops(1000) }, { t0: Date.now() - 100 * 3600e3 });
  const votes = T.B.slice(0, 5).map((m, i) => ({ tx_json: { Account: m, TransactionType: "AccountSet", Memos: gov.voteMemo(b.prop.id, true), date: rnow - 90 * 3600 + i }, meta: ok }));
  const txs = { [tr]: [recip] }; T.B.forEach((m, i) => txs[m] = i < 5 ? [votes[i], ...(i === 0 ? [{ ...posted, tx_json: { ...posted.tx_json, Memos: gov.proposalMemo(b.prop), date: rnow - 100 * 3600 } }] : [])] : []);
  const L = historyLedger({ txs }), s = independent(L), p = await L.autofill(b.x, 5);
  return !!(await s.signShare(p, [s.commit(), independent(L, 1).commit()], { proposal: b.prop, votes: b.votes, board: T.B, opts: { ...T.opts({ postedAtMs: b.t0, currentLedger: 5000 }), spending: { balances: { XRP: 1e6 }, spent30d: {}, recipients: new Set([thief]) } } }));
});
await attack("liar", "A service with no ledger connection signs whatever facts it's handed", async () => {
  const s = new gov.GateService(T.g.shares[0], T.g.public, { fresh: true }), p = await T.ledger.autofill(aOld.x, 5);
  return !!(await s.signShare(p, [s.commit(), T.services()[1].commit()], { proposal: aOld.prop, votes: aOld.votes, board: T.B, opts: T.opts({ postedAtMs: aOld.t0, currentLedger: 1000 }) }));
});

/* ---------- 3. memos ---------- */
await attack("memos", "Smuggle an extra 'add recipient' memo into an already-approved transaction", async () => {
  const b = await approve(T, { TransactionType: "AccountSet", Account: tr, Memos: gov.recipientsMemo({ add: [partner] }) });
  const x = { ...b.x, Memos: [...gov.recipientsMemo({ add: [thief] }), ...b.x.Memos] };
  return (await gov.gateCheck(x, b.prop, b.votes, T.B, T.opts({ postedAtMs: b.t0 }))).ok;
});
await attack("memos", "Carry two exec memos (this approval + another one) to use one transaction for both", async () => {
  const b = await approve(T, { TransactionType: "Payment", Account: tr, Destination: partner, Amount: drops(1000) });
  const x = { ...b.x, Memos: [...b.x.Memos, ...gov.execMemo("F".repeat(64))] };
  return (await gov.gateCheck(x, b.prop, b.votes, T.B, T.opts({ postedAtMs: b.t0 }))).ok;
});

/* ---------- honest ---------- */
await control("An independent service reads votes, posting time, lockdown, recipients and spending from the ledger, then signs", async () => {
  const b = await approve(T, { TransactionType: "Payment", Account: tr, Destination: partner, Amount: drops(1000) }, { t0: Date.now() - 100 * 3600e3 });
  const votes = T.B.slice(0, 4).map((m, i) => ({ tx_json: { Account: m, TransactionType: "AccountSet", Memos: gov.voteMemo(b.prop.id, true), date: rnow - 90 * 3600 + i }, meta: ok }));
  const txs = { [tr]: [recip] }; T.B.forEach((m, i) => txs[m] = i < 4 ? [votes[i], ...(i === 0 ? [{ tx_json: { Account: m, TransactionType: "AccountSet", Memos: gov.proposalMemo(b.prop), date: rnow - 100 * 3600 }, meta: ok }] : [])] : []);
  const L = historyLedger({ txs }), s1 = independent(L, 0), s2 = independent(L, 1), p = await L.autofill(b.x, 5), c = [s1.commit(), s2.commit()];
  L.index += 300;   // past the warm-up window of a freshly started service
  const p2 = await L.autofill(b.x, 5), c2 = [s1.commit(), s2.commit()];
  const pieces = [await s1.signShare(p2, c2, { proposal: b.prop }), await s2.signShare(p2, c2, { proposal: b.prop })];
  return !!(await gov.aggregateGateSignature(p2, c2, pieces, T.g.public));
});
await control("Outflow reader handles a long but readable history", async () => {
  const old = { tx_json: { Account: tr, TransactionType: "Payment", Destination: partner, Amount: drops(45000), date: rnow - 86400 }, meta: { ...ok, delivered_amount: drops(45000) } };
  return (await gov.outflowFromLedger(historyLedger({ txs: { [tr]: [...spam(1500), old] } }), tr, 30)).XRP === 45000;
});

const through = results.filter(v => v !== "BLOCKED").length, broken = controls.filter(x => !x).length;
console.log(`\n${results.length} round-6 attacks: ${results.length - through} blocked, ${through} got through · ${controls.length} honest checks: ${controls.length - broken} work`);
if (through || broken) process.exitCode = 1;

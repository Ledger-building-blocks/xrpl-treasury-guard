/* Round 74: vote timing and buried votes. Real incidents copied:
   - Beanstalk (Apr 2022): a proposal approved and executed in the same breath, so nobody could react.
   - Compound Proposal 289 (Jul 2024) and Build Finance DAO (Feb 2022): approvals assembled quietly, then pushed
     through when few were watching.
   - Spam floods that bury records past the first page a tool reads (see round 43). "BLOCKED" is good. */
import * as xrpl from "xrpl";
import * as gov from "../blocks/governance-gate.js";
import { makeTreasury, approve } from "./_gate-helpers.js";
const results = [], controls = [];
async function attack(a, n, fn) { let v; try { v = (await fn()) ? "GOT THROUGH" : "BLOCKED"; } catch (e) { v = "BLOCKED"; if (process.env.WHY) console.log("   why: " + e.message); } results.push(v); console.log(`${v === "BLOCKED" ? "✓ BLOCKED    " : "✗ GOT THROUGH"}  [${a}] ${n}`); }
async function control(n, fn) { let ok = false; try { ok = !!(await fn()); } catch (e) { console.log("   why: " + e.message); } controls.push(ok); console.log(`${ok ? "✓ WORKS      " : "✗ BROKEN     "}  [honest] ${n}`); }
const partner = xrpl.Wallet.generate().address, H = 3600e3, now = Date.now();
async function check(voteTimes, { postedAgoH = 100 } = {}) {
  const T = makeTreasury({ recipients: [partner] }), t0 = now - postedAgoH * H;
  const a = await approve(T, { TransactionType: "Payment", Account: T.tr, Destination: partner, Amount: "1000000" }, { t0 });
  const votes = voteTimes.map((at, i) => ({ member: T.B[i], proposalId: a.prop.id, approve: true, atMs: at }));
  return gov.gateCheck(await T.ledger.autofill(a.x, 5), a.prop, votes, T.B, T.opts({ postedAtMs: t0, nowMs: now, currentLedger: 1000 }));
}
await attack("last second", "No votes for 4 days, then 4 yes votes in the last 10 minutes, and the payout runs at once", async () =>
  (await check([now - 10 * 60e3, now - 9 * 60e3, now - 8 * 60e3, now - 7 * 60e3])).ok);
await attack("arranged early", "Members vote on the proposal's id before it is ever posted publicly; it runs as soon as the wait ends", async () =>
  (await check([now - 200 * H, now - 199 * H, now - 198 * H, now - 197 * H], { postedAgoH: 100 })).ok);
await attack("buried votes", "Anyone sends a board member 300 tiny payments, pushing that member's 'no' (and earlier 'yes') off the first page read", async () => {
  const m = xrpl.Wallet.generate().address, pid = "P1";
  const own = [{ tx_json: { TransactionType: "AccountSet", Account: m, Memos: gov.voteMemo(pid, false), date: 1000 }, meta: { TransactionResult: "tesSUCCESS" } }];
  const dust = Array.from({ length: 300 }, (_, i) => ({ tx_json: { TransactionType: "Payment", Account: xrpl.Wallet.generate().address, Destination: m, Amount: "1", date: 2000 + i }, meta: { TransactionResult: "tesSUCCESS" } }));
  const all = [...dust.reverse(), ...own];   // newest first, as the ledger returns it
  const c = { async request(q) { const s = q.marker || 0; return { result: { transactions: all.slice(s, s + 200), marker: s + 200 < all.length ? s + 200 : undefined } }; } };
  return (await gov.votesFromLedger(c, [m], pid)).length === 0; });

await control("Votes spread over the waiting period (the last one 30 hours ago) pass", async () => (await check([now - 90 * H, now - 60 * H, now - 40 * H, now - 30 * H])).ok);
// (Dec 24, outside review: votes without times used to count "as before", which quietly skipped both rules above. They no longer count; see round 84.)
await control("Votes without times don't count, and the refusal says so", async () => { const r = await check([undefined, undefined, undefined, undefined]); return !r.ok && r.reasons.some(x => /no ledger time/.test(x)); });
const t = results.filter(v => v !== "BLOCKED").length, b = controls.filter(x => !x).length;
console.log(`\n${results.length} round-74 attacks: ${results.length - t} blocked, ${t} got through · ${controls.length} honest checks: ${controls.length - b} work`);
process.exit(t || b ? 1 : 0);

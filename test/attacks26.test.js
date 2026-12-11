/* Round 26: race conditions. Two requests hit the SAME gatekeeper service at the same instant, so both check the
   limits before either one is written down. "BLOCKED" is good. */
import * as xrpl from "xrpl";
import { makeTreasury, approve } from "./_gate-helpers.js";
const results = [], controls = [];
async function attack(a, n, fn) { let v; try { v = (await fn()) ? "GOT THROUGH" : "BLOCKED"; } catch (e) { v = "BLOCKED"; } results.push(v); console.log(`${v === "BLOCKED" ? "✓ BLOCKED    " : "✗ GOT THROUGH"}  [${a}] ${n}`); }
async function control(n, fn) { let ok = false; try { ok = !!(await fn()); } catch (_) {} controls.push(ok); console.log(`${ok ? "✓ WORKS      " : "✗ BROKEN     "}  [honest] ${n}`); }
const partner = xrpl.Wallet.generate().address, p2 = xrpl.Wallet.generate().address;
const T = makeTreasury({ recipients: [partner, p2], balances: { XRP: 1_000_000 } });
const sp = { balances: { XRP: 1_000_000 }, spent30d: { XRP: 100_000 }, recipients: new Set([partner, p2]) };
const ctx = a => ({ proposal: a.prop, votes: a.votes, board: T.B, opts: T.opts({ postedAtMs: a.t0, currentLedger: 1000, spending: sp }) });
await attack("race", "Two 4.5% payouts sent to the same two services AT THE SAME INSTANT when 10% already left (together 19%, over the 15% monthly cap)", async () => {
  const [s1, s2] = T.services();
  const a = await approve(T, { TransactionType: "Payment", Account: T.tr, Destination: partner, Amount: "45000000000" }), b = await approve(T, { TransactionType: "Payment", Account: T.tr, Destination: p2, Amount: "45000000000" });
  const pa = await T.ledger.autofill(a.x, 5), pb = await T.ledger.autofill(b.x, 5), ca = [s1.commit(), s2.commit()], cb = [s1.commit(), s2.commit()];
  const r = await Promise.allSettled([s1.signShare(pa, ca, ctx(a)), s1.signShare(pb, cb, ctx(b)), s2.signShare(pa, ca, ctx(a)), s2.signShare(pb, cb, ctx(b))]);
  const okA = r[0].status === "fulfilled" && r[2].status === "fulfilled", okB = r[1].status === "fulfilled" && r[3].status === "fulfilled";
  return okA && okB;
});
await attack("race", "The same approval sent twice at the same instant as two different transactions", async () => {
  const [s1, s2] = T.services(), a = await approve(T, { TransactionType: "Payment", Account: T.tr, Destination: partner, Amount: "1000000" });
  const p1 = await T.ledger.autofill(a.x, 5), q1 = await T.ledger.autofill(a.x, 5), c1 = [s1.commit(), s2.commit()], c2 = [s1.commit(), s2.commit()];
  const opts = { ...ctx(a), opts: { ...ctx(a).opts, spending: { ...sp, spent30d: {} } } };
  const r = await Promise.allSettled([s1.signShare(p1, c1, opts), s1.signShare(q1, c2, opts), s2.signShare(p1, c1, opts), s2.signShare(q1, c2, opts)]);
  return r.every(x => x.status === "fulfilled");
});
await control("Two 2% payouts at the same instant (together under the cap) both sign", async () => {
  const [s1, s2] = T.services();
  const a = await approve(T, { TransactionType: "Payment", Account: T.tr, Destination: partner, Amount: "20000000000" }), b = await approve(T, { TransactionType: "Payment", Account: T.tr, Destination: p2, Amount: "20000000000" });
  const pa = await T.ledger.autofill(a.x, 5), pb = await T.ledger.autofill(b.x, 5), ca = [s1.commit(), s2.commit()], cb = [s1.commit(), s2.commit()];
  const r = await Promise.allSettled([s1.signShare(pa, ca, ctx(a)), s1.signShare(pb, cb, ctx(b)), s2.signShare(pa, ca, ctx(a)), s2.signShare(pb, cb, ctx(b))]);
  return r.every(x => x.status === "fulfilled");
});
const t = results.filter(v => v !== "BLOCKED").length, b = controls.filter(x => !x).length;
console.log(`\n${results.length} round-26 attacks: ${results.length - t} blocked, ${t} got through · ${controls.length} honest checks: ${controls.length - b} work`);
if (t || b) process.exitCode = 1;

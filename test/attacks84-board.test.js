/* Round 84, second part: the rest of the outside review (Dec 24-25, 2026), board, vault, prices and buy rounds.
   What got through:
   - The plain-words summary a board member confirms before signing named who was ADDED or REMOVED from the signer
     list, never whose weight changed. A proposal that kept every member but gave one of them the whole quorum read
     "adds nobody; removes nobody".
   - The succession list builder took any quorum: one the recovery keys could reach on their own, or one nobody could
     ever reach (a treasury locked for good once the master key is off).
   - "Would these keys meet the quorum?" counted an account listed twice as two.
   - The treasury's value counted a negative holding as negative money, quietly lowering the total.
   - The watcher sized up payments only. One escrow of 90% of the treasury to a listed partner raised nothing.
   - The escrow ladder planner took 2.5 rungs (and planned more than the total) and 0 rungs (and locked nothing).
   - Putting a secret back together from shares gave a wrong secret, silently, when one share was handed in twice.
   The review also found that the rule "a quorum must be a majority" could be deleted without any test noticing.
   "BLOCKED" is good: the trick didn't work. Tested first on the code as it was. */
import * as xrpl from "xrpl";
import * as bm from "../blocks/board-multisig.js";
import * as vault from "../blocks/treasury-vault.js";
import * as oracle from "../blocks/price-oracle.js";
import * as trig from "../blocks/treasury-triggers.js";
const results = [], controls = [];
async function attack(a, n, fn) { let v; try { v = (await fn()) ? "GOT THROUGH" : "BLOCKED"; } catch (e) { v = "GOT THROUGH"; console.log("   crashed: " + e.message); } results.push(v); console.log(`${v === "BLOCKED" ? "✓ BLOCKED    " : "✗ GOT THROUGH"}  [${a}] ${n}`); }
async function control(n, fn) { let ok = false; try { ok = !!(await fn()); } catch (e) { console.log("   why: " + e.message); } controls.push(ok); console.log(`${ok ? "✓ WORKS      " : "✗ BROKEN     "}  [honest] ${n}`); }
const A = () => xrpl.Wallet.generate().address, throws = fn => { try { fn(); return false; } catch (_) { return true; } };
const rejects = async fn => { try { await fn(); return false; } catch (_) { return true; } };
const list = (q, ...ws) => ({ SignerQuorum: q, SignerEntries: ws.map(([a, w]) => ({ SignerEntry: { Account: a, SignerWeight: w } })) });
const tr = A(), B = Array.from({ length: 5 }, A), R = Array.from({ length: 3 }, A);

/* ---------- the summary a signer confirms ---------- */
const cur = list(9, ...B.map(a => [a, 3]), ...R.map(a => [a, 2]));
const propose = next => bm.describeTx({ TransactionType: "SignerListSet", Account: tr, ...next }, { currentList: cur });
await attack("blind signing", "Every member stays, but one signer's weight goes from 3 to 9 (the whole quorum): the summary doesn't name that signer's new weight", async () => {
  const s = propose(list(9, [B[0], 9], ...B.slice(1).map(a => [a, 3]), ...R.map(a => [a, 2]))); return !(s.includes(B[0]) && /3 → 9/.test(s)); });
await attack("blind signing", "The same change doesn't warn that one key alone can now sign", async () => {
  const s = propose(list(9, [B[0], 9], ...B.slice(1).map(a => [a, 3]), ...R.map(a => [a, 2]))); return !/ONE KEY ALONE/.test(s); });
await attack("blind signing", "A recovery key's weight is raised from 2 to 5 and the summary says nobody changed", async () => {
  const s = propose(list(9, ...B.map(a => [a, 3]), [R[0], 5], ...R.slice(1).map(a => [a, 2]))); return !(s.includes(R[0]) && /2 → 5/.test(s)); });
await attack("blind signing", "Same members and weights, quorum dropped from 9 to 3: the summary doesn't say what the quorum was", async () => {
  const s = propose(list(3, ...B.map(a => [a, 3]), ...R.map(a => [a, 2]))); return !/quorum 3 \(was 9\)/.test(s) || !/ONE KEY ALONE/.test(s); });
await attack("blind signing", "A new list names the same account twice and the summary shows it once", async () => {
  const s = propose(list(9, ...B.map(a => [a, 3]), [B[0], 3], ...R.map(a => [a, 2]))); return !/MORE THAN ONCE/.test(s); });
await control("An ordinary change (one member out, one in, same weights) reads as before, with no false alarm", async () => {
  const n = A(), s = propose(list(9, ...B.slice(1).map(a => [a, 3]), [n, 3], ...R.map(a => [a, 2])));
  return s.includes(`adds ${n} (weight 3)`) && s.includes(`removes ${B[0]}`) && /changes the weight of nobody/.test(s) && !/ONE KEY ALONE|MORE THAN ONCE|was 9/.test(s); });

/* ---------- building the succession list ---------- */
await attack("succession", "Quorum 6 with three recovery keys of weight 2: the recovery custodians alone can sign", async () => !throws(() => bm.buildSignerEntries({ board: B, recovery: R }, { ...bm.SUCCESSION_DEFAULTS, quorum: 6 })));
await attack("succession", "The default quorum of 9 with a single board member: nobody can ever sign, the treasury is locked once the master key is off", async () => !throws(() => bm.buildSignerEntries({ board: [B[0]], recovery: [] })));
await attack("succession", "One board member plus the three recovery keys (3 + 6 = 9): it works only if every custodian signs", async () => { try { const l = bm.buildSignerEntries({ board: [B[0]], recovery: R }); return !bm.canSign(l, [B[0], ...R]).ok; } catch (_) { return false; } });
await attack("succession", "A quorum of 3 when each board key weighs 3: one member alone can sign", async () => !throws(() => bm.buildSignerEntries({ board: B, recovery: [] }, { ...bm.SUCCESSION_DEFAULTS, quorum: 3 })));
for (const [what, o] of [["a quorum of 2.5", { quorum: 2.5 }], ["a quorum written as text", { quorum: "9" }], ["a quorum of NaN", { quorum: NaN }], ["a board weight of 0", { boardWeight: 0 }], ["a negative recovery weight", { recoveryWeight: -2 }]])
  await attack("succession", `The list is built with ${what}`, async () => !throws(() => bm.buildSignerEntries({ board: B, recovery: R }, { ...bm.SUCCESSION_DEFAULTS, ...o })));
await control("The standard 5-member board with 3 recovery keys still builds, and so does the 7-member layout", async () => {
  const l = bm.buildSignerEntries({ board: B, recovery: R }), l7 = bm.buildSignerEntries({ board: [...B, A(), A()], recovery: R }, bm.SEVEN_MEMBER_LAYOUT);
  return l.SignerQuorum === 9 && l.SignerEntries.length === 8 && bm.canSign(l, B.slice(0, 3)).ok && !bm.canSign(l, R).ok && l7.SignerQuorum === 12; });

/* ---------- "would these keys meet the quorum?" ---------- */
await attack("quorum math", "A proposed list names one account twice at weight 5; that single key is reported as meeting a quorum of 9", async () => bm.canSign(list(9, [B[0], 5], [B[0], 5], [B[1], 3]), [B[0]]).ok);
await attack("quorum math", "The same list is reported as fine when everyone is present", async () => bm.canSign(list(9, [B[0], 5], [B[0], 5], [B[1], 3]), [B[0], B[1]]).ok);
await control("A normal list: three of five board keys meet the quorum, two don't", async () => bm.canSign(cur, B.slice(0, 3)).ok && !bm.canSign(cur, B.slice(0, 2)).ok && bm.canSign(cur, B.slice(0, 3)).weight === 9);

/* ---------- the plain "N of M" list: a quorum must be a majority ---------- */
const never = { autofill: async () => { throw new Error("should not get this far"); } }, w = xrpl.Wallet.generate();
for (const [q, n] of [[1, 5], [2, 5], [2, 4], [0, 3], [6, 5], [2.5, 4]])
  await attack("majority", `A plain signer list of ${n} is set up with a quorum of ${q}`, async () => { try { await bm.setSignerList(never, w, B.slice(0, n), q); return true; } catch (e) { return !/majority/.test(e.message); } });
await attack("majority", "A signer is replaced and the quorum is dropped to 2 of 5 on the way", async () => { try { await bm.replaceSigner(never, tr, B, [...B.slice(1), A()], 2); return true; } catch (e) { return !/majority/.test(e.message); } });
await control("3 of 5 passes the majority rule (it gets as far as sending)", async () => { try { await bm.setSignerList(never, w, B, 3); return false; } catch (e) { return /should not get this far/.test(e.message); } });

/* ---------- what the treasury is worth ---------- */
const px = { XRP: 2, ETH: 1000 };
await attack("valuation", "A holding of -3 ETH is counted as -$3,000, lowering the treasury's value with no price moving", async () => { const r = oracle.valueHoldings({ XRP: 1000, ETH: -3 }, px); return r.total < 2000 || !r.missing.includes("ETH"); });
await attack("valuation", "A holding given as the text \"1000\" is counted", async () => !oracle.valueHoldings({ XRP: "1000" }, px).missing.includes("XRP"));
await attack("valuation", "A holding of Infinity is counted", async () => !oracle.valueHoldings({ XRP: Infinity }, px).missing.includes("XRP"));
await control("Ordinary holdings add up, a stablecoin counts as 1, and a holding of zero is fine", async () => { const r = oracle.valueHoldings({ XRP: 1000, ETH: 0, [oracle.DEFAULT_STABLES[0]]: 50 }, px); return r.total === 2050 && r.missing.length === 0; });

/* ---------- the watcher: every way out is sized ---------- */
const partner = A(), known = { balance: 1000000, partners: new Set([partner]) };
const seen = txs => vault.watchTreasury(txs.map((t, i) => ({ hash: "H" + i, tx_json: { Account: tr, ...t } })), tr, known);
const big = a => a.some(x => x.level === "high" && /Large outflow/.test(x.what));
await attack("watcher", "One escrow of 900,000 XRP (90% of the treasury) to a listed partner raises no alert", async () => !big(seen([{ TransactionType: "EscrowCreate", Destination: partner, Amount: String(900000e6) }])));
await attack("watcher", "A check for 60% of the treasury is flagged only as 'a check was written', with nothing about its size", async () => !big(seen([{ TransactionType: "CheckCreate", Destination: partner, SendMax: String(600000e6) }])));
await attack("watcher", "A payment channel funded with half the treasury says nothing about its size", async () => !big(seen([{ TransactionType: "PaymentChannelCreate", Destination: partner, Amount: String(500000e6) }])));
await control("The treasury locking its own money in its own ladder is not called a large outflow", async () => !big(seen([{ TransactionType: "EscrowCreate", Destination: tr, Amount: String(900000e6) }])));
await control("A small escrow to a partner (1% of the treasury) stays quiet", async () => seen([{ TransactionType: "EscrowCreate", Destination: partner, Amount: String(10000e6) }]).filter(a => a.level === "high").length === 0);
await control("A large plain payment is still flagged, once", async () => seen([{ TransactionType: "Payment", Destination: partner, Amount: String(900000e6) }]).filter(a => /Large outflow/.test(a.what)).length === 1);

/* ---------- the escrow ladder ---------- */
const T0 = Date.UTC(2026, 0, 1), opt = o => ({ ...vault.VAULT_DEFAULTS, ...o });
await attack("ladder", "2.5 rungs: the planner lays out slices that add up to more than the total", async () => { try { const r = vault.planLadder(1200, T0, opt({ rungs: 2.5 })); return r.reduce((s, x) => s + x.amount, 0) > 1200 + 1e-6 || r.length !== 2.5; } catch (_) { return false; } });
for (const [what, o] of [["0 rungs (nothing gets locked, and no error)", { rungs: 0 }], ["-3 rungs", { rungs: -3 }], ["rungs written as text", { rungs: "12" }], ["a million rungs", { rungs: 1e6 }], ["a period of 0 days (every slice unlocks at once)", { periodDays: 0 }], ["a period of NaN days", { periodDays: NaN }], ["a negative grace time", { cancelGraceDays: -1 }]])
  await attack("ladder", `The ladder is planned with ${what}`, async () => !throws(() => vault.planLadder(1200, T0, opt(o))));
await attack("ladder", "The total is given as text", async () => !throws(() => vault.planLadder("1200", T0)));
await control("The standard 12-rung ladder adds up exactly to the total, one rung a month", async () => { const r = vault.planLadder(1200.000007, T0);
  return r.length === 12 && Math.abs(r.reduce((s, x) => s + x.amount, 0) - 1200.000007) < 1e-6 && r[1].unlockMs - r[0].unlockMs === 30 * 86400e3; });

/* ---------- putting a secret back together ---------- */
const round = await trig.commitRound(1000, trig.ROUND_DEFAULTS, 500000), sh = round.shares, q = trig.ROUND_DEFAULTS.quorum, real = trig.combine(sh.slice(0, q));
await attack("shares", "One share is handed in twice: a wrong secret comes back, with no error", async () => { try { return trig.combine([sh[0], sh[0], sh[1], sh[2]]) !== real; } catch (_) { return false; } });
await attack("shares", "A share is handed in twice alongside enough real ones", async () => { try { return trig.combine([sh[0], ...sh.slice(0, q)]) !== real; } catch (_) { return false; } });
for (const [what, bad] of [["a share numbered 0 (that number is the secret itself)", { x: 0, y: sh[0].y }], ["a share with a shorter value", { x: 9, y: sh[0].y.slice(2) }], ["a share whose value isn't hex", { x: 9, y: "zz".repeat(sh[0].y.length / 2) }], ["a share with no number", { y: sh[0].y }], ["an empty slot", null]])
  await attack("shares", `Among the shares is ${what}`, async () => !throws(() => trig.combine([bad, ...sh.slice(1, q)])));
await attack("shares", "A single share is 'combined'", async () => !throws(() => trig.combine([sh[0]])));
await control("Any quorum of different shares gives the same secret, in any order", async () => trig.combine(sh.slice(1, q + 1)) === real && trig.combine([...sh.slice(0, q)].reverse()) === real && trig.combine(sh) === real);

const t = results.filter(v => v !== "BLOCKED").length, b = controls.filter(x => !x).length;
console.log(`\n${results.length} round-84 board and vault attacks: ${results.length - t} blocked, ${t} got through · ${controls.length} honest checks: ${controls.length - b} work`);
process.exit(t || b ? 1 : 0);

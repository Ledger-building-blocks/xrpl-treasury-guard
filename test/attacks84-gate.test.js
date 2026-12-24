/* Round 84: the first outside review by a second AI (Dec 24, 2026). It read the gate cold, wrote its own attacks, and six
   got through. None moved money on its own, but each was a place where the gate said yes without the facts:
   - votes with no ledger time skipped both the "cast before it was public" rule and the stay-public period;
   - a yes taken back inside the same ledger still counted (two votes, one timestamp, read in the wrong order);
   - a trust line's token was never looked at, so an unlimited line to a look-alike token would be signed;
   - a signer list naming the same account twice passed the "5 to 7 board members" count;
   - a negative fee passed the fee cap;
   - 256 extra commit() calls pushed a waiting signing round's nonce out of a service.
   Its mutation sweep also found one rule no test watched: no payouts to anyone who controls the treasury.
   Real incidents this class resembles: Beanstalk (Apr 2022, approve-and-run), and every "checked the top of the range,
   forgot the bottom" bug. "BLOCKED" is good. */
import * as xrpl from "xrpl";
import * as gov from "../blocks/governance-gate.js";
import { makeTreasury, approve } from "./_gate-helpers.js";
const results = [], controls = [];
async function attack(a, n, fn) { let v; try { v = (await fn()) ? "GOT THROUGH" : "BLOCKED"; } catch (e) { v = "BLOCKED"; if (process.env.WHY) console.log("   why: " + e.message); } results.push(v); console.log(`${v === "BLOCKED" ? "✓ BLOCKED    " : "✗ GOT THROUGH"}  [${a}] ${n}`); }
async function control(n, fn) { let ok = false; try { ok = !!(await fn()); } catch (e) { console.log("   why: " + e.message); } controls.push(ok); console.log(`${ok ? "✓ WORKS      " : "✗ BROKEN     "}  [honest] ${n}`); }
const W = () => xrpl.Wallet.generate().address, H = 3600e3, now = Date.now(), partner = W();
const pay = T => ({ TransactionType: "Payment", Account: T.tr, Destination: partner, Amount: "1000000" });
// a refusal only counts when it is for the reason under test (a test that passes for another reason proves nothing)
const refusedFor = (r, re) => !r.ok && r.reasons.some(x => re.test(x));

/* ---------- votes without a ledger time ---------- */
async function voted(mk, { postedAgoH = 100, extra = {} } = {}) {
  const T = makeTreasury({ recipients: [partner] }), t0 = now - postedAgoH * H, a = await approve(T, pay(T), { t0 });
  return gov.gateCheck(await T.ledger.autofill(a.x, 5), a.prop, mk(T, a, t0), T.B, T.opts({ postedAtMs: t0, nowMs: now, currentLedger: 1000, ...extra }));
}
const yes = (T, a, at) => T.B.slice(0, 4).map((m, i) => ({ member: m, proposalId: a.prop.id, approve: true, ...(at === undefined ? {} : { atMs: typeof at === "function" ? at(i) : at }) }));
await attack("untimed votes", "Four yes votes with no time on them, cast ten minutes ago: the stay-public period is skipped and the payout runs", async () =>
  !refusedFor(await voted((T, a) => yes(T, a)), /no ledger time/));
await attack("untimed votes", "Four yes votes arranged before the proposal was public, with the times stripped off", async () =>
  (await voted((T, a) => yes(T, a), { postedAgoH: 80 })).ok);
await attack("untimed votes", "Three timed yes votes and a fourth with no time, to reach the four needed", async () =>
  !refusedFor(await voted((T, a, t0) => [...yes(T, a, i => t0 + H + i).slice(0, 3), { member: T.B[3], proposalId: a.prop.id, approve: true }]), /board approvals 3 of 4/));
for (const [label, at] of [["NaN", NaN], ["Infinity", Infinity], ["a string", "yesterday"], ["null", null]])
  await attack("untimed votes", `Vote times given as ${label}`, async () => (await voted((T, a) => yes(T, a, at))).ok);
await attack("untimed votes", "The tests-only switch spelled loosely (true instead of the exact words)", async () =>
  (await voted((T, a) => yes(T, a), { extra: { untimedVotes: true } })).ok);
await attack("untimed votes", "A real service is handed untimed votes and the tests-only switch by the coordinator", async () => {
  // a service with its own ledger connection reads the votes itself; nothing the coordinator sends reaches gateCheck's options
  const src = gov.GateService.prototype._signShareOne.toString();
  return !/if \(this\.client\) \(\{ votes, board, opts \} = await this\.readFacts/.test(src) || /untimedVotes/.test(gov.GateService.prototype.readFacts.toString());
});

/* ---------- a yes taken back in the same ledger ---------- */
const sameLedger = (order, seqs) => async () => {
  const at = now - 50 * H;
  const r = await voted((T, a, t0) => { const base = yes(T, a, i => t0 + H + i).slice(0, 3), m = T.B[3];
    const y = { member: m, proposalId: a.prop.id, approve: true, atMs: at, ...(seqs ? { seq: 10 } : {}) }, n = { member: m, proposalId: a.prop.id, approve: false, atMs: at, ...(seqs ? { seq: 11 } : {}) };
    return [...base, ...(order === "newest first" ? [n, y] : [y, n])]; });
  return !refusedFor(r, /board approvals 3 of 4/);
};
await attack("same-ledger retraction", "Member votes yes then no inside one ledger; the list arrives newest first, as the ledger returns it", sameLedger("newest first", true));
await attack("same-ledger retraction", "The same two votes, listed oldest first", sameLedger("oldest first", true));
await attack("same-ledger retraction", "The same two votes with no sequence numbers to order them, newest first", sameLedger("newest first", false));
await attack("same-ledger retraction", "The same two votes with no sequence numbers, oldest first", sameLedger("oldest first", false));
await attack("same-ledger retraction", "votesFromLedger: yes (sequence 7) then no (sequence 8) in one ledger, returned newest first", async () => {
  const m = W(), pid = "P".repeat(8), memo = v => [{ Memo: { MemoData: xrpl.convertStringToHex(JSON.stringify({ t: "gov-vote", p: pid, v })) } }];
  const tx = (v, seq) => ({ tx_json: { Account: m, Sequence: seq, date: 800000000, Memos: memo(v) }, meta: { TransactionResult: "tesSUCCESS" } });
  const c = { async request() { return { result: { transactions: [tx(0, 8), tx(1, 7)] } }; } };
  const got = await gov.votesFromLedger(c, [m], pid);
  return !(got.length === 2 && got[0].approve === true && got[1].approve === false && got[1].seq === 8);
});

/* ---------- the trust line itself ---------- */
const USD = { currency: "USD", issuer: W() }, FAKE = { currency: "USD", issuer: W() }, KEY = gov.assetKey(USD);
async function line(LimitAmount, { extra = {}, more = {} } = {}) {
  const T = makeTreasury({ recipients: [partner] }), a = await approve(T, { TransactionType: "TrustSet", Account: T.tr, LimitAmount, Flags: 0x00020000, ...more }, { n: 4 });
  return gov.gateCheck(a.x, a.prop, a.votes, T.B, T.opts({ postedAtMs: a.t0, ...extra }));
}
await attack("trust line", "Unlimited trust line to a look-alike token from an unknown issuer, NoRipple set", async () => (await line({ ...FAKE, value: "9999999999999999" }, { extra: { allowedTrustLines: [KEY] } })).ok);
await attack("trust line", "Any trust line when the treasury has no approved list at all", async () => (await line({ ...USD, value: "1000" })).ok);
await attack("trust line", "Same currency code as an approved token, different issuer", async () => !refusedFor(await line({ ...FAKE, value: "1000" }, { extra: { allowedTrustLines: [KEY] } }), /approved list/));
for (const [label, v] of [["a number instead of text", 1000], ["1e999", "1e999"], ["negative", "-5"], ["NaN", "NaN"], ["missing", undefined]])
  await attack("trust line", `Limit given as ${label}`, async () => (await line({ ...USD, value: v }, { extra: { allowedTrustLines: [KEY] } })).ok);
await attack("trust line", "No LimitAmount at all", async () => (await line(undefined, { extra: { allowedTrustLines: [KEY] } })).ok);
await attack("trust line", "Approved token, with a quality setting that reprices what arrives", async () => (await line({ ...USD, value: "1000" }, { extra: { allowedTrustLines: [KEY] }, more: { QualityIn: 1 } })).ok);
await attack("trust line", "The approved list given as an object whose 'includes' always says yes", async () => (await line({ ...FAKE, value: "1000" }, { extra: { allowedTrustLines: { includes: () => true, has: () => true } } })).ok);
await control("Open a trust line to a token on the approved list", async () => (await line({ ...USD, value: "1000000" }, { extra: { allowedTrustLines: [KEY] } })).ok);
await control("Close a trust line (limit 0) even when the token is no longer on the list", async () => (await line({ ...FAKE, value: "0" }, { extra: { allowedTrustLines: [KEY] } })).ok);

/* ---------- one account, two seats ---------- */
{
  const T = makeTreasury(), E = () => structuredClone(T.list);
  const issues = l => gov.signerListIssues(l, T.g.address);
  await attack("signer list", "Five board seats held by four people (one account listed twice)", async () => {
    const l = E(), b = l.SignerEntries.filter(e => e.SignerEntry.SignerWeight === 3); l.SignerEntries = l.SignerEntries.filter(e => !b.slice(4).includes(e)); l.SignerEntries.push(structuredClone(b[0]));
    return !issues(l).some(x => /more than once/.test(x)); });
  await attack("signer list", "The gatekeeper's account also given a board seat", async () => {
    const l = E(), i = l.SignerEntries.findIndex(e => e.SignerEntry.SignerWeight === 3); l.SignerEntries[i] = { SignerEntry: { Account: T.g.address, SignerWeight: 3 } };
    return !issues(l).some(x => /more than once/.test(x)); });
  await attack("signer list", "A custodian listed twice", async () => {
    const l = E(), c = l.SignerEntries.filter(e => e.SignerEntry.SignerWeight === 2); l.SignerEntries = l.SignerEntries.filter(e => e !== c[2]); l.SignerEntries.push(structuredClone(c[0]));
    return !issues(l).some(x => /more than once/.test(x)); });
  await control("The treasury's real signer list has no issues", async () => issues(E()).length === 0);
}

/* ---------- the fee ---------- */
async function fee(Fee) {
  const T = makeTreasury({ recipients: [partner] }), a = await approve(T, pay(T));
  return gov.gateCheck({ ...(await T.ledger.autofill(a.x, 5)), Fee }, a.prop, a.votes, T.B, T.opts({ postedAtMs: a.t0, currentLedger: 1000 }));
}
for (const [label, f] of [["-100", "-100"], ["a negative number", -100], ["1e3", "1e3"], ["0x10", "0x10"], ["12.5", "12.5"], ["NaN", "NaN"], ["an empty string", ""], ["a 40-digit number", "9".repeat(40)], ["600000 (over the cap)", "600000"]])
  await attack("fee", `Fee of ${label}`, async () => (await fee(f)).ok);
await control("An ordinary fee passes", async () => (await fee("60")).ok);

/* ---------- the waiting nonce ---------- */
{
  const T = makeTreasury({ recipients: [partner] }), [s1, s2] = T.services(), a = await approve(T, pay(T));
  const ctx = { proposal: a.prop, votes: a.votes, board: T.B, opts: T.opts({ postedAtMs: a.t0, currentLedger: 1000 }) };
  await attack("nonce flood", "256 extra commit() calls between a service's commitment and its signature push the waiting nonce out", async () => {
    const p = await T.ledger.autofill(a.x, 5), c = [s1.commit(), s2.commit()];
    let refusedFlood = false; try { for (let i = 0; i < 300; i++) s1.commit(); } catch (e) { refusedFlood = /too many signing rounds/.test(e.message); }
    let signed = false; try { await s1.signShare(p, c, ctx); signed = true; } catch (e) { if (process.env.WHY) console.log("   why: " + e.message); }
    return !(signed && refusedFlood); });
  await attack("nonce flood", "A full pool that never empties (old commitments kept forever)", async () => {
    const s = T.services()[0]; try { for (let i = 0; i < 256; i++) s.commit(); } catch (_) {}
    const real = Date.now; Date.now = () => real() + 6 * 60e3;   // six minutes later
    try { s.commit(); return s.nonces.size !== 1; } catch (_) { return true; } finally { Date.now = real; } });
  await attack("nonce flood", "A used nonce offered again after the flood", async () => {
    const [x1, x2] = T.services(), p = await T.ledger.autofill(a.x, 5), c = [x1.commit(), x2.commit()];
    await x1.signShare(p, c, ctx); try { await x1.signShare(p, c, ctx); return true; } catch (e) { return !/unknown or already-used nonce/.test(e.message); } });
}

/* ---------- no payouts to the people who control the treasury (a rule no test was watching) ---------- */
{
  const to = async (pick, n = 5) => { const T = makeTreasury({ recipients: [partner] }), d = pick(T);
    const T2 = { ...T, opts: (x = {}) => ({ ...T.opts(x), spending: { ...T.opts().spending, recipients: new Set([partner, d]) } }) };
    const a = await approve(T, { TransactionType: "Payment", Account: T.tr, Destination: d, Amount: "1000000" }, { n });
    return gov.gateCheck(a.x, a.prop, a.votes, T.B, T2.opts({ postedAtMs: a.t0 })); };
  const why = /can't go to anyone who controls the treasury/;
  await attack("self-dealing", "Payout to a board member who was also put on the approved-recipient list", async () => !refusedFor(await to(T => T.B[6]), why));
  await attack("self-dealing", "Payout to a recovery custodian on the approved list", async () => !refusedFor(await to(T => T.rec[0]), why));
  await attack("self-dealing", "Payout to the gatekeeper's account on the approved list", async () => !refusedFor(await to(T => T.g.address), why));
  await control("The same payout to an outside partner on the list goes through", async () => (await to(() => partner)).ok);
}

const t = results.filter(v => v !== "BLOCKED").length, b = controls.filter(x => !x).length;
console.log(`\n${results.length} round-84 gate attacks: ${results.length - t} blocked, ${t} got through · ${controls.length} honest checks: ${controls.length - b} work`);
process.exit(t || b ? 1 : 0);

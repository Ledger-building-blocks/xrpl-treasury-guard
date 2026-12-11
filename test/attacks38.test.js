/* Round 38: attacks on the gatekeeper's KEY SETUP. Real-world model: Multichain 2023, where one person effectively
   held every key. Before this round, the only setup was createGatekeeper(): one machine generated all three shares,
   so whoever ran setup could rebuild the full key. Fix: distributed key generation (DKG). "BLOCKED" is good. */
import * as xrpl from "xrpl";
import * as gov from "../blocks/governance-gate.js";
import { makeTreasury, approve } from "./_gate-helpers.js";
const results = [], controls = [];
async function attack(a, n, fn) { let v; try { v = (await fn()) ? "GOT THROUGH" : "BLOCKED"; } catch (e) { v = "BLOCKED"; if (process.env.WHY) console.log("   why: " + e.message); } results.push(v); console.log(`${v === "BLOCKED" ? "✓ BLOCKED    " : "✗ GOT THROUGH"}  [${a}] ${n}`); }
async function control(n, fn) { let ok = false; try { ok = !!(await fn()); } catch (e) { console.log("   why: " + e.message); } controls.push(ok); console.log(`${ok ? "✓ WORKS      " : "✗ BROKEN     "}  [honest] ${n}`); }
const party = () => [1, 2, 3].map(id => new gov.DkgParticipant(id, 3, 2));
async function run(P, { tamper1, tamper2 } = {}) {
  let b1 = await Promise.all(P.map(p => p.round1())); if (tamper1) b1 = await tamper1(b1);
  const priv = []; for (const p of P) priv.push(await p.round2(b1));
  if (tamper2) tamper2(priv);
  const done = []; for (const [i, p] of P.entries()) done.push(await p.finish(Object.fromEntries(P.map((q, j) => [q.id, priv[j][p.id]])), b1));
  return { b1, priv, done };
}

await attack("key setup", "The setup coordinator relays every public message, then tries to rebuild the key from them", async () => {
  const { b1, done } = await run(party()); const seen = JSON.stringify(b1);
  return done.some(d => seen.includes(d.share.secret));
});
await attack("key setup", "Rogue key: a cheating service publishes a public part that cancels the others', so the group key is one only it knows", async () => {
  const P = party(); let b1 = await Promise.all(P.map(p => p.round1()));
  b1[2] = await gov.dkgRogueBroadcast(3, b1.slice(0, 2)); await P[0].round2(b1); return true;
});
await attack("key setup", "Copycat: service 3 replays service 1's message (and proof) under its own number", async () => {
  const P = party(); const b1 = await Promise.all(P.map(p => p.round1()));
  b1[2] = { ...b1[0], id: 3 }; await P[1].round2(b1); return true;
});
await attack("key setup", "Cheating service sends one honest service a wrong share (that service ends up with a broken key piece)", async () => {
  const r = await run(party(), { tamper2: priv => { priv[2][1] = priv[2][2]; } }); return !!r;
});
await attack("key setup", "Service commits to 3 coefficients instead of 2, quietly making the key need all 3 services", async () => {
  const P = party(); const b1 = await Promise.all(P.map(p => p.round1()));
  b1[1] = { ...b1[1], C: [...b1[1].C, b1[1].C[1]] }; await P[0].round2(b1); return true;
});
await attack("key setup", "Coordinator shows different first-round messages to different services (equivocation), splitting them onto different keys", async () => {
  const A = party(), b1 = await Promise.all(A.map(p => p.round1()));
  const evil = new gov.DkgParticipant(3, 3, 2), alt = await evil.round1();
  const view = i => i === 1 ? [b1[0], b1[1], alt] : b1;   // service 2 sees a different "service 3"
  const priv = []; for (const [i, p] of A.entries()) priv.push(await p.round2(view(i)));
  const s3for2 = await evil.round2([b1[0], b1[1], alt]);
  const done = [];
  for (const [i, p] of A.entries()) { if (i === 2) continue;
    const got = Object.fromEntries(A.map((q, j) => [q.id, j === 2 && i === 1 ? s3for2[p.id] : priv[j][p.id]]));
    done.push(await p.finish(got, view(i))); }
  gov.dkgAgree(done); return true;   // got through = nobody noticed the split
});
await attack("key setup", "First-round messages swapped between round 2 and finish", async () => {
  const P = party(); const b1 = await Promise.all(P.map(p => p.round1())), priv = []; for (const p of P) priv.push(await p.round2(b1));
  const other = await new gov.DkgParticipant(2, 3, 2).round1(), b1x = [b1[0], other, b1[2]];
  await P[0].finish(Object.fromEntries(P.map((q, j) => [q.id, priv[j][1]])), b1x); return true;
});
await attack("key setup", "Service 1 is fed back its OWN altered message (coordinator rewrites it)", async () => {
  const P = party(); const b1 = await Promise.all(P.map(p => p.round1()));
  const alt = await new gov.DkgParticipant(1, 3, 2).round1(); await P[0].round2([alt, b1[1], b1[2]]); return true;
});
await attack("key setup", "Setup run as 2-of-2 or 1-of-3 (single point of failure)", async () => !!(new gov.DkgParticipant(1, 2, 2)) || !!(new gov.DkgParticipant(1, 3, 1)));
await attack("key setup", "Commitment point is the identity / a small-order point (weak key)", async () => {
  const P = party(); const b1 = await Promise.all(P.map(p => p.round1()));
  b1[2] = { ...b1[2], C: ["0100000000000000000000000000000000000000000000000000000000000000", b1[2].C[1]] }; await P[0].round2(b1); return true;
});

await control("Distributed setup, then 2 of the 3 services (one offline) sign a real payout the multisig ledger accepts", async () => {
  const { done } = await run(party()); const pub = gov.dkgAgree(done);
  const partner = xrpl.Wallet.generate().address;
  const T = makeTreasury({ recipients: [partner], gate: { gate: done[0].gate, shares: done.map(d => d.share) } });
  if (T.g.address !== pub.address) return false;
  const S = T.services(), a = await approve(T, { TransactionType: "Payment", Account: T.tr, Destination: partner, Amount: "1000000" });
  const r = await gov.submitGated(T.ledger, a.x, T.board.slice(0, 4), [S[0], S[2]], T.g.public, { proposal: a.prop, votes: a.votes, board: T.B, opts: T.opts({ postedAtMs: a.t0 }) });
  return r.ok;
});
const t = results.filter(v => v !== "BLOCKED").length, b = controls.filter(x => !x).length;
console.log(`\n${results.length} round-38 attacks: ${results.length - t} blocked, ${t} got through · ${controls.length} honest checks: ${controls.length - b} work`);
if (t || b) process.exitCode = 1;

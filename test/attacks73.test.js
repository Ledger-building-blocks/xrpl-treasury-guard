/* Round 73: knocking the gatekeeper offline. Not stealing, just stalling: the treasury's 2-of-3 gatekeeper services
   are separate machines, and any of them can go silent, slow or sabotage. Real incidents copied:
   - Bridges halted for days when signer nodes stopped responding (Multichain, July 2023; Harmony after its hack).
   - A "pending" result read as "failed", then retried: the original went through too (exchange double withdrawals).
   "BLOCKED" is good: the release still happens once, and nobody is left guessing. */
import * as xrpl from "xrpl";
import * as gov from "../blocks/governance-gate.js";
import { makeTreasury, approve } from "./_gate-helpers.js";
const results = [], controls = [];
async function attack(a, n, fn) { let v; try { v = (await fn()) ? "GOT THROUGH" : "BLOCKED"; } catch (e) { v = "BLOCKED"; if (process.env.WHY) console.log("   why: " + e.message); } results.push(v); console.log(`${v === "BLOCKED" ? "✓ BLOCKED    " : "✗ GOT THROUGH"}  [${a}] ${n}`); }
async function control(n, fn) { let ok = false; try { ok = !!(await fn()); } catch (e) { console.log("   why: " + e.message); } controls.push(ok); console.log(`${ok ? "✓ WORKS      " : "✗ BROKEN     "}  [honest] ${n}`); }
const partner = xrpl.Wallet.generate().address;
const hang = () => new Promise(() => {});
const within = (p, ms) => Promise.race([p.then(r => ({ done: true, r }), e => ({ done: true, e })), new Promise(r => setTimeout(() => r({ done: false }), ms))]);
async function release(mod = S => S, { ledgerMod } = {}) {
  const T = makeTreasury({ recipients: [partner] }); if (ledgerMod) ledgerMod(T.ledger);
  const S = mod(T.services()), a = await approve(T, { TransactionType: "Payment", Account: T.tr, Destination: partner, Amount: "1000000" });
  const go = () => gov.submitGated(T.ledger, a.x, T.board.slice(0, 4), S, T.g.public, { proposal: a.prop, votes: a.votes, board: T.B, opts: T.opts({ postedAtMs: a.t0 }), timeoutMs: 300 });
  return { T, S, go }; }

await attack("stall", "Service 2 never answers when asked to sign: the release hangs forever instead of trying services 1 and 3", async () => {
  const { go } = await release(S => { S[1].signShare = hang; return S; }); const r = await within(go(), 4000); return !r.done || !(r.r && r.r.ok); });
await attack("stall", "Service 1 never answers when asked for its one-time commitment", async () => {
  const { go } = await release(S => { S[0].commit = hang; return S; }); const r = await within(go(), 4000); return !r.done || !(r.r && r.r.ok); });
await attack("blame", "One service offline and one sabotaging: the error names only the last failure, so the board can't tell which to replace", async () => {
  const { go } = await release(S => { S[0].signShare = async () => { throw new Error("connection refused"); }; S[1].signShare = async () => ({ id: S[1].id, z: "00".repeat(32) }); return S; });
  try { await go(); return true; } catch (e) { const m = e.message; return !(/service 1|service #1|\b1\b/.test(m) && /service 2|service #2|\b2\b/.test(m)) || !/offline|connection refused/i.test(m); } });
await attack("double pay", "The network says 'queued' (terQUEUED: may still go through); the code reports failure, the app retries, and both payments land", async () => {
  let n = 0; const { T, go } = await release(S => S, { ledgerMod: L => { const sub = L.submit.bind(L); L.submit = async b => { const r = await sub(b); n++; return n === 1 ? { result: { engine_result: "terQUEUED" } } : r; }; } });
  const r1 = await go(); if (r1.ok) return false; try { await go(); } catch (_) { } return T.ledger.submitted.length >= 2; });

await control("All three services healthy: released on the first try", async () => { const { go } = await release(); return (await go()).ok; });
await control("Service 3 offline (throws): services 1 and 2 still release it", async () => { const { go } = await release(S => { S[2].signShare = async () => { throw new Error("offline"); }; return S; }); return (await go()).ok; });
const t = results.filter(v => v !== "BLOCKED").length, b = controls.filter(x => !x).length;
console.log(`\n${results.length} round-73 attacks: ${results.length - t} blocked, ${t} got through · ${controls.length} honest checks: ${controls.length - b} work`);
process.exit(t || b ? 1 : 0);

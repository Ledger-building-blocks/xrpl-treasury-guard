/* Round 35: Ronin 2022: one party secretly controlled several of the "independent" seats. Here: a new board
   member whose account was funded by an existing member (or a custodian, or the gatekeeper), or by the same
   private wallet as an existing member. "BLOCKED" is good. */
import * as xrpl from "xrpl";
import * as gov from "../blocks/governance-gate.js";
import { makeTreasury, approve } from "./_gate-helpers.js";
const results = [], controls = [];
async function attack(a, n, fn) { let v; try { v = (await fn()) ? "GOT THROUGH" : "BLOCKED"; } catch (e) { v = "BLOCKED"; } results.push(v); console.log(`${v === "BLOCKED" ? "✓ BLOCKED    " : "✗ GOT THROUGH"}  [${a}] ${n}`); }
async function control(n, fn) { let ok = false; try { ok = !!(await fn()); } catch (_) {} controls.push(ok); console.log(`${ok ? "✓ WORKS      " : "✗ BROKEN     "}  [honest] ${n}`); }
const W = () => xrpl.Wallet.generate().address, T = makeTreasury({ balances: { XRP: 1e6 } }), newbie = W(), privateWallet = W(), exchange = W();
const funders = { ...Object.fromEntries(T.B.map((m, i) => [m, i === 3 ? privateWallet : exchange])) };
const change = async (fundedBy) => { const tx = { TransactionType: "SignerListSet", Account: T.tr, ...gov.gateSignerList({ board: [...T.B.slice(0, 6), newbie], gatekeeper: T.g.address, recovery: T.rec }) };
  const a = await approve(T, tx); return (await gov.gateCheck(a.x, a.prop, a.votes, T.B, T.opts({ postedAtMs: a.t0, lastSignerChangeMs: 0, funders: { ...funders, [newbie]: fundedBy }, sharedFunders: [exchange] }))).ok; };
await attack("hidden control", "New board seat funded directly by an existing board member", () => change(T.B[2]));
await attack("hidden control", "New board seat funded by a recovery custodian", () => change(T.rec[0]));
await attack("hidden control", "New board seat funded by the same private wallet that funded member 4", () => change(privateWallet));
await attack("hidden control", "Signer change with no funding information at all (fail open?)", async () => {
  const tx = { TransactionType: "SignerListSet", Account: T.tr, ...gov.gateSignerList({ board: [...T.B.slice(0, 6), newbie], gatekeeper: T.g.address, recovery: T.rec }) };
  const a = await approve(T, tx); return (await gov.gateCheck(a.x, a.prop, a.votes, T.B, T.opts({ postedAtMs: a.t0, lastSignerChangeMs: 0, strict: true, currentLedger: 1000 }), )).reasons.every(r => !/fund/i.test(r));
});
await control("New member funded from a big exchange that many people use", () => change(exchange));
await control("New member funded by an unrelated wallet", () => change(W()));
const t = results.filter(v => v !== "BLOCKED").length, b = controls.filter(x => !x).length;
console.log(`\n${results.length} round-35 attacks: ${results.length - t} blocked, ${t} got through · ${controls.length} honest checks: ${controls.length - b} work`);
if (t || b) process.exitCode = 1;

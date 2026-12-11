/* Round 22 (targeted): starving the treasury instead of stealing from it. "BLOCKED" is good. */
import * as xrpl from "xrpl";
import * as gov from "../blocks/governance-gate.js";
import { makeTreasury, approve } from "./_gate-helpers.js";
const results = [], controls = [];
async function attack(a, n, fn) { let v; try { v = (await fn()) ? "GOT THROUGH" : "BLOCKED"; } catch (e) { v = "BLOCKED"; } results.push(v); console.log(`${v === "BLOCKED" ? "✓ BLOCKED    " : "✗ GOT THROUGH"}  [${a}] ${n}`); }
async function control(n, fn) { let ok = false; try { ok = !!(await fn()); } catch (_) {} controls.push(ok); console.log(`${ok ? "✓ WORKS      " : "✗ BROKEN     "}  [honest] ${n}`); }
const T = makeTreasury({ balances: { XRP: 1_000_000 } }), tr = T.tr, rnow = Math.floor(Date.now() / 1000) - 946684800;
const check = async (tx, n = 4) => { const a = await approve(T, tx, { n }); return (await gov.gateCheck(a.x, a.prop, a.votes, T.B, T.opts({ postedAtMs: a.t0 }))).ok; };
const lock = (xrp, days, cancelDays = days + 180) => ({ TransactionType: "EscrowCreate", Account: tr, Destination: tr, Amount: String(xrp * 1e6), FinishAfter: rnow + days * 86400, CancelAfter: rnow + cancelDays * 86400 });
await attack("starve", "4 board members lock 95% of the treasury in ONE slice for 2 years, so no disaster can be paid", () => check(lock(950000, 720)));
await attack("starve", "Lock 30% for 23 months in one go (just under the old 2-year limit)", () => check(lock(300000, 700)));
await control("Normal ladder slice: 8% unlocking next month", () => check(lock(80000, 30)));
await control("Normal ladder slice: 8% unlocking in 12 months", () => check(lock(80000, 365)));
const t = results.filter(v => v !== "BLOCKED").length, b = controls.filter(x => !x).length;
console.log(`\n${results.length} round-22 attacks: ${results.length - t} blocked, ${t} got through · ${controls.length} honest checks: ${controls.length - b} work`);
if (t || b) process.exitCode = 1;

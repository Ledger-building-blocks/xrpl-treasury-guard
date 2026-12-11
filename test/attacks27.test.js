/* Round 27: slipping changes past the public alarms. "BLOCKED" is good. */
import * as xrpl from "xrpl";
import * as gov from "../blocks/governance-gate.js";
import * as vault from "../blocks/treasury-vault.js";
const results = [], controls = [];
async function attack(a, n, fn) { let v; try { v = (await fn()) ? "GOT THROUGH" : "BLOCKED"; } catch (e) { v = "BLOCKED"; } results.push(v); console.log(`${v === "BLOCKED" ? "✓ BLOCKED    " : "✗ GOT THROUGH"}  [${a}] ${n}`); }
async function control(n, fn) { let ok = false; try { ok = !!(await fn()); } catch (_) {} controls.push(ok); console.log(`${ok ? "✓ WORKS      " : "✗ BROKEN     "}  [honest] ${n}`); }
const tr = xrpl.Wallet.generate().address, accomplice = xrpl.Wallet.generate().address;
const quiet = txs => vault.watchTreasury(txs.map((t, i) => ({ hash: "H" + i, tx_json: { Account: tr, ...t } })), tr, { balances: { XRP: 1e6 } }).filter(a => a.level === "high").length === 0;
await attack("alarms", "Board adds an accomplice to the approved recipients (a plain AccountSet with a memo): no alarm during the 7-day cooling period", async () =>
  quiet([{ TransactionType: "AccountSet", Memos: gov.recipientsMemo({ add: [accomplice] }) }]));
await attack("alarms", "Board quietly REMOVES the real partner mid-disaster (payouts to them stop): no alarm", async () =>
  quiet([{ TransactionType: "AccountSet", Memos: gov.recipientsMemo({ remove: [accomplice] }) }]));
await control("A plain AccountSet with no changes raises no high alarm", async () => quiet([{ TransactionType: "AccountSet" }]));
const t = results.filter(v => v !== "BLOCKED").length, b = controls.filter(x => !x).length;
console.log(`\n${results.length} round-27 attacks: ${results.length - t} blocked, ${t} got through · ${controls.length} honest checks: ${controls.length - b} work`);
if (t || b) process.exitCode = 1;

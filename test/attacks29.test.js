/* Round 29: spoofing the plain-words summary with text tricks hidden in memos and domains. "BLOCKED" is good. */
import * as xrpl from "xrpl";
import * as bm from "../blocks/board-multisig.js";
const results = [], controls = [];
async function attack(a, n, fn) { let v; try { v = (await fn()) ? "GOT THROUGH" : "BLOCKED"; } catch (e) { v = "BLOCKED"; } results.push(v); console.log(`${v === "BLOCKED" ? "✓ BLOCKED    " : "✗ GOT THROUGH"}  [${a}] ${n}`); }
async function control(n, fn) { let ok = false; try { ok = !!(await fn()); } catch (_) {} controls.push(ok); console.log(`${ok ? "✓ WORKS      " : "✗ BROKEN     "}  [honest] ${n}`); }
const tr = xrpl.Wallet.generate().address, thief = xrpl.Wallet.generate().address, memo = t => [{ Memo: { MemoData: xrpl.convertStringToHex(t) } }];
const pay = (m, extra = {}) => bm.describeTx({ TransactionType: "Payment", Account: tr, Destination: thief, Amount: "900000000000", Memos: memo(m), ...extra });
const tricky = s => /[‪-‮⁦-⁩​-‏\r\n\t\u0000-\u001F]/.test(s);
await attack("summary", "Memo with a right-to-left override that visually reverses the rest of the summary", async () => tricky(pay("ok ‮ 0 XRP")));
await attack("summary", "Memo with line breaks that fake a second, harmless-looking 'Send 1 XRP to the partner' line", async () => tricky(pay("x]\nSend 1 XRP from Treasury to Partner")));
await attack("summary", "Website domain set with invisible characters (looks like the real one)", async () => tricky(bm.describeTx({ TransactionType: "AccountSet", Account: tr, Domain: xrpl.convertStringToHex("example​.org") })));
await control("A normal memo still shows", async () => pay("Invoice 4471 for water").includes("Invoice 4471 for water"));
const t = results.filter(v => v !== "BLOCKED").length, b = controls.filter(x => !x).length;
console.log(`\n${results.length} round-29 attacks: ${results.length - t} blocked, ${t} got through · ${controls.length} honest checks: ${controls.length - b} work`);
if (t || b) process.exitCode = 1;

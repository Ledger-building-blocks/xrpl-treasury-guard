/* Round 30: address poisoning. The attacker makes an address that starts and ends like a real partner's (people
   check only the first and last few characters) and gets it added as a recipient or slips it into a payout.
   "BLOCKED" is good: the alarm and the summary must call it out. */
import * as xrpl from "xrpl";
import * as gov from "../blocks/governance-gate.js";
import * as vault from "../blocks/treasury-vault.js";
import * as bm from "../blocks/board-multisig.js";
const results = [], controls = [];
async function attack(a, n, fn) { let v; try { v = (await fn()) ? "GOT THROUGH" : "BLOCKED"; } catch (e) { v = "BLOCKED"; } results.push(v); console.log(`${v === "BLOCKED" ? "✓ BLOCKED    " : "✗ GOT THROUGH"}  [${a}] ${n}`); }
async function control(n, fn) { let ok = false; try { ok = !!(await fn()); } catch (_) {} controls.push(ok); console.log(`${ok ? "✓ WORKS      " : "✗ BROKEN     "}  [honest] ${n}`); }
const tr = xrpl.Wallet.generate().address, partner = xrpl.Wallet.generate().address;
const fake = partner.slice(0, 5) + "zzzzzzzzzzzzzzzzzzzzzzz".slice(0, partner.length - 10) + partner.slice(-5);   // same first 5 and last 5
const alerts = txs => vault.watchTreasury(txs.map((t, i) => ({ hash: "H" + i, tx_json: { Account: tr, ...t } })), tr, { partners: new Set([partner]), balances: { XRP: 1e6 } });
await attack("poisoning", "Look-alike of a real partner added as a recipient: the alarm doesn't say it's a look-alike", async () =>
  !alerts([{ TransactionType: "AccountSet", Memos: gov.recipientsMemo({ add: [fake] }) }]).some(a => /look-?alike/i.test(a.what)));
await attack("poisoning", "Payout to the look-alike: the plain-words summary doesn't warn the board", async () =>
  !/look-?alike/i.test(bm.describeTx({ TransactionType: "Payment", Account: tr, Destination: fake, Amount: "1000000" }, { knownAddresses: [partner] })));
await control("Adding a genuinely different new partner raises the normal alarm, not a look-alike warning", async () => {
  const a = alerts([{ TransactionType: "AccountSet", Memos: gov.recipientsMemo({ add: [xrpl.Wallet.generate().address] }) }]);
  return a.some(x => /New approved recipient/.test(x.what)) && !a.some(x => /look-?alike/i.test(x.what));
});
await control("Payout to the real partner: no look-alike warning", async () => !/look-?alike/i.test(bm.describeTx({ TransactionType: "Payment", Account: tr, Destination: partner, Amount: "1000000" }, { knownAddresses: [partner] })));
const t = results.filter(v => v !== "BLOCKED").length, b = controls.filter(x => !x).length;
console.log(`\n${results.length} round-30 attacks: ${results.length - t} blocked, ${t} got through · ${controls.length} honest checks: ${controls.length - b} work`);
if (t || b) process.exitCode = 1;

/* Round 77: future XRPL changes. The ledger keeps growing new features (amendments): vaults and lending (XLS-65/66),
   permissioned domains, new object types we haven't seen. A check written against today's list of object types
   silently ignores tomorrow's. Real incidents copied: Ronin (Aug 2024) and Compound (Sep 2021) were broken by an
   upgrade that changed what old code assumed. "BLOCKED" is good: the treasury's lockdown check speaks up. */
import * as gov from "../blocks/governance-gate.js";
const results = [], controls = [];
async function attack(a, n, fn) { let v; try { v = (await fn()) ? "GOT THROUGH" : "BLOCKED"; } catch (e) { v = "BLOCKED"; if (process.env.WHY) console.log("   why: " + e.message); } results.push(v); console.log(`${v === "BLOCKED" ? "✓ BLOCKED    " : "✗ GOT THROUGH"}  [${a}] ${n}`); }
async function control(n, fn) { let ok = false; try { ok = !!(await fn()); } catch (e) { console.log("   why: " + e.message); } controls.push(ok); console.log(`${ok ? "✓ WORKS      " : "✗ BROKEN     "}  [honest] ${n}`); }
const me = "rTreasuryxxxxxxxxxxxxxxxxxxxxxxxxx";
const clean = objects => gov.lockdownIssues({ account: me, flags: 0x00100000 | 0x3D000000, regularKey: null, signerList: null, delegates: [], objects, domain: "6578616D706C652E74657374", nftMinter: null },
  { officialDomain: "example.test", allowedPreauth: [] }).filter(x => x.includes("object") || x.includes("offer") || x.includes("Vault") || x.includes("Loan")).length === 0;
await attack("new amendment", "The treasury owns a Vault (XLS-65): deposits and withdrawals the lockdown check has never heard of", async () => clean([{ LedgerEntryType: "Vault", Owner: me }]));
await attack("new amendment", "The treasury is the borrower on a Loan (XLS-66)", async () => clean([{ LedgerEntryType: "Loan", Borrower: me }]));
await attack("new amendment", "An object type from a future amendment the code has never seen", async () => clean([{ LedgerEntryType: "SomethingNew2027", Account: me }]));
await attack("old type, missed case", "An NFT BUY offer from the treasury: anyone holding that NFT can take the 50,000 XRP behind it", async () => clean([{ LedgerEntryType: "NFTokenOffer", Owner: me, Flags: 0, Amount: "50000000000" }]));
await attack("new transaction", "A new transaction type (VaultWithdraw) is proposed from the treasury", async () => {
  const p = await gov.createProposal({ TransactionType: "VaultWithdraw", Account: me, Amount: "1000000" }, { reason: "x" }); return !!p; });

await control("Ordinary objects (trust lines, its signer list, an NFT page, its own price oracle) raise nothing", () =>
  clean([{ LedgerEntryType: "RippleState" }, { LedgerEntryType: "SignerList" }, { LedgerEntryType: "NFTokenPage" }, { LedgerEntryType: "Oracle", Owner: me }]));
await control("A check or payment channel paying TO the treasury raises nothing", () =>
  clean([{ LedgerEntryType: "Check", Account: "rOther", Destination: me }, { LedgerEntryType: "PayChannel", Account: "rOther", Destination: me }]));
const t = results.filter(v => v !== "BLOCKED").length, b = controls.filter(x => !x).length;
console.log(`\n${results.length} round-77 attacks: ${results.length - t} blocked, ${t} got through · ${controls.length} honest checks: ${controls.length - b} work`);
process.exit(t || b ? 1 : 0);

/* Round 52: account SETTINGS left behind at setup (round 51 covered open objects). Real patterns: the Nov 2026 whale
   multisig taken over at creation; "sleepminting" (NFTs minted in a famous account's name by an authorized minter);
   spam floods that bury history (XRPL spam waves). The gate already refuses to CHANGE these settings; the question is
   whether a lockdown check notices them when they were already set during setup. "BLOCKED" is good. */
import * as xrpl from "xrpl";
import * as gov from "../blocks/governance-gate.js";
import { makeTreasury, approve } from "./_gate-helpers.js";
const results = [], controls = [];
async function attack(a, n, fn) { let v; try { v = (await fn()) ? "GOT THROUGH" : "BLOCKED"; } catch (e) { v = "BLOCKED"; if (process.env.WHY) console.log("   why: " + e.message); } results.push(v); console.log(`${v === "BLOCKED" ? "✓ BLOCKED    " : "✗ GOT THROUGH"}  [${a}] ${n}`); }
async function control(n, fn) { let ok = false; try { ok = !!(await fn()); } catch (e) { console.log("   why: " + e.message); } controls.push(ok); console.log(`${ok ? "✓ WORKS      " : "✗ BROKEN     "}  [honest] ${n}`); }
const W = () => xrpl.Wallet.generate().address, thief = W(), program = W(), T = makeTreasury({ recipients: [W()] }), L = gov.GATE_LAYOUT;
const hex = s => xrpl.convertStringToHex(s);
const ledger = ({ account = {}, objects = [] }) => ({ async request(q) {
  if (q.command === "account_info") return { result: { account_data: { Account: T.tr, Flags: 0x00100000 | gov.INCOMING_LOCK_FLAGS, Domain: hex("example.org"), ...account }, signer_lists: [T.lockdown.signerList] } };
  if (q.command === "account_objects") return { result: { account_objects: q.type === "delegate" ? [] : objects } };
  if (q.command === "account_lines") return { result: { lines: [] } };
  throw new Error("unexpected " + q.command); } });
const clean = async (setup, cfg = { officialDomain: "example.org", allowedPreauth: [program] }) => gov.lockdownIssues(await gov.readLockdown(ledger(setup), T.tr), T.g.address, L, cfg).length === 0;

await attack("setup settings", "An outside account was made authorized NFT minter for the treasury (can mint 'official' receipts in its name)", async () => clean({ account: { NFTokenMinter: thief } }));
await attack("setup settings", "The treasury's Domain points at the attacker's site", async () => clean({ account: { Domain: hex("example-org.help") } }));
await attack("setup settings", "The treasury has no Domain at all (donors can't link it to the organization)", async () => clean({ account: { Domain: undefined } }));
await attack("setup settings", "The attacker's account was pre-authorized to send to the treasury (it can flood the history and freeze payouts)", async () => clean({ objects: [{ LedgerEntryType: "DepositPreauth", Account: T.tr, Authorize: thief }] }));
await attack("setup settings", "Senders pre-authorized by a CREDENTIAL from an issuer the attacker controls", async () => clean({ objects: [{ LedgerEntryType: "DepositPreauth", Account: T.tr, AuthorizeCredentials: [{ Credential: { Issuer: thief, CredentialType: hex("donor") } }] }] }));
await attack("setup settings", "Lockdown check run without saying which pre-authorizations are expected (all would be accepted)", async () => clean({ objects: [{ LedgerEntryType: "DepositPreauth", Account: T.tr, Authorize: thief }] }, { officialDomain: "example.org" }));
await attack("gate", "With a bad setting present, the gate still signs an ordinary payout", async () => {
  const a = await approve(T, { TransactionType: "Payment", Account: T.tr, Destination: T.opts().spending.recipients.values().next().value, Amount: "10000000" });
  return (await gov.gateCheck(a.x, a.prop, a.votes, T.B, T.opts({ postedAtMs: a.t0, lockdown: { ...T.lockdown, nftMinter: thief } }))).ok; });
await control("Correct setup: official Domain, only the program wallet pre-authorized, no minter", async () => clean({ objects: [{ LedgerEntryType: "DepositPreauth", Account: T.tr, Authorize: program }] }));
const t = results.filter(v => v !== "BLOCKED").length, b = controls.filter(x => !x).length;
console.log(`\n${results.length} round-52 attacks: ${results.length - t} blocked, ${t} got through · ${controls.length} honest checks: ${controls.length - b} work`);
if (t || b) process.exitCode = 1;

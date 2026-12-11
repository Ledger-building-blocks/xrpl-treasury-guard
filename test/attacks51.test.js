/* Round 51. Real incidents copied (both November 2026):
   - A whale's multisig was taken over six minutes after it was created and drained in stages for weeks: whatever ran
     the setup planted the attacker's access before anyone looked. Here: "time bombs" planted while the treasury is
     being set up (master key still on) that survive the lockdown: a payment channel whose claims the attacker signs,
     a check or escrow payable to the attacker, a standing DEX offer at a giveaway price, tickets.
   - Zodiac Roles (Nov 16): $6.45M left a Safe without any owner signing, through a module key with an overly broad
     policy. Here: a gatekeeper service left in its test mode, where it believes whatever the coordinator says.
   "BLOCKED" is good. */
import * as xrpl from "xrpl";
import * as gov from "../blocks/governance-gate.js";
import { makeTreasury, approve } from "./_gate-helpers.js";
const results = [], controls = [];
async function attack(a, n, fn) { let v; try { v = (await fn()) ? "GOT THROUGH" : "BLOCKED"; } catch (e) { v = "BLOCKED"; if (process.env.WHY) console.log("   why: " + e.message); } results.push(v); console.log(`${v === "BLOCKED" ? "✓ BLOCKED    " : "✗ GOT THROUGH"}  [${a}] ${n}`); }
async function control(n, fn) { let ok = false; try { ok = !!(await fn()); } catch (e) { console.log("   why: " + e.message); } controls.push(ok); console.log(`${ok ? "✓ WORKS      " : "✗ BROKEN     "}  [honest] ${n}`); }
const W = () => xrpl.Wallet.generate().address, thief = W(), partner = W(), T = makeTreasury({ recipients: [partner] }), L = gov.GATE_LAYOUT;
const list = { SignerQuorum: L.quorum, SignerEntries: [{ SignerEntry: { Account: T.g.address, SignerWeight: L.gateWeight } }, ...T.B.map(a => ({ SignerEntry: { Account: a, SignerWeight: L.boardWeight } })), ...T.rec.map(a => ({ SignerEntry: { Account: a, SignerWeight: L.recoveryWeight } }))] };
/* a fake ledger with the treasury fully locked down, plus whatever objects the setup left behind */
const ledgerWith = objects => ({ async request(q) {
  if (q.command === "account_info") return { result: { account_data: { Account: T.tr, Flags: 0x00100000 | gov.INCOMING_LOCK_FLAGS, Balance: "1000000000000000", Domain: xrpl.convertStringToHex("example.test") }, signer_lists: [list] } };
  if (q.command === "account_objects") { if (q.type === "delegate") return { result: { account_objects: [] } }; return { result: { account_objects: q.type ? objects.filter(o => o.LedgerEntryType.toLowerCase() === q.type.replace(/_/g, "")) : objects } }; }
  if (q.command === "account_lines") return { result: { lines: [] } };
  throw new Error("unexpected " + q.command); } });
const locked = async objects => gov.lockdownIssues(await gov.readLockdown(ledgerWith(objects), T.tr), T.g.address, L, { officialDomain: "example.test" }).length === 0;
const X = 100000e6;
await attack("setup bomb", "Payment channel from the treasury to the thief, claims signed by the THIEF's key (drains with no board signature)", async () =>
  locked([{ LedgerEntryType: "PayChannel", Account: T.tr, Destination: thief, Amount: String(X), Balance: "0", PublicKey: "ED" + "AB".repeat(32), SettleDelay: 86400 }]));
await attack("setup bomb", "Check from the treasury to the thief, cashable any time", async () =>
  locked([{ LedgerEntryType: "Check", Account: T.tr, Destination: thief, SendMax: String(X) }]));
await attack("setup bomb", "Escrow from the treasury to the thief that opens next month", async () =>
  locked([{ LedgerEntryType: "Escrow", Account: T.tr, Destination: thief, Amount: String(X), FinishAfter: 900000000 }]));
await attack("setup bomb", "Standing DEX offer selling the treasury's XRP for almost nothing", async () =>
  locked([{ LedgerEntryType: "Offer", Account: T.tr, TakerGets: String(X), TakerPays: { currency: "USD", issuer: thief, value: "1" } }]));
await attack("setup bomb", "NFT sell offer from the treasury priced at zero, for the thief", async () =>
  locked([{ LedgerEntryType: "NFTokenOffer", Owner: T.tr, Destination: thief, Amount: "0", Flags: 1, NFTokenID: "00".repeat(32) }]));
await attack("setup bomb", "Unused tickets left on the treasury (transactions could have been pre-signed against them)", async () =>
  locked([{ LedgerEntryType: "Ticket", Account: T.tr, TicketSequence: 77 }]));
await attack("setup bomb", "The lockdown reader was never told about any of this (old readLockdown result with no objects list)", async () =>
  gov.lockdownIssues({ flags: 0x00100000 | gov.INCOMING_LOCK_FLAGS, regularKey: null, delegates: [], lines: [], signerList: list, domain: "example.test", nftMinter: null }, T.g.address, L, { officialDomain: "example.test" }).length === 0);
await control("Clean treasury: only its own lock-ladder escrows (to itself) and its signer list", async () =>
  locked([{ LedgerEntryType: "Escrow", Account: T.tr, Destination: T.tr, Amount: String(X), FinishAfter: 900000000, CancelAfter: 910000000 }, { LedgerEntryType: "SignerList", ...list }]));

/* cleanup must still work while a time bomb freezes everything else */
const bombed = { ...T.lockdown, objects: [{ LedgerEntryType: "Check", Account: T.tr, Destination: thief, SendMax: String(X), index: "CK" }, { LedgerEntryType: "PayChannel", Account: T.tr, Destination: thief, Amount: String(X), PublicKey: "ED" + "AB".repeat(32), index: "PC" }] };
const withBomb = async tx => { const a = await approve(T, tx); return gov.gateCheck(a.x, a.prop, a.votes, T.B, T.opts({ postedAtMs: a.t0, lockdown: bombed })); };
await attack("setup bomb", "While a bomb is open, an ordinary payout still goes through", async () => (await withBomb({ TransactionType: "Payment", Account: T.tr, Destination: partner, Amount: "10000000" })).ok);
await attack("setup bomb", "'Cleanup' disguised: the channel is RENEWED instead of closed", async () => (await withBomb({ TransactionType: "PaymentChannelClaim", Account: T.tr, Channel: "PC", Flags: 0x00010000 })).ok);
await attack("setup bomb", "'Cleanup' that is really a claim paying out of the channel", async () => (await withBomb({ TransactionType: "PaymentChannelClaim", Account: T.tr, Channel: "PC", Flags: 0x00020000, Balance: String(X), Amount: String(X) })).ok);
await attack("setup bomb", "A ticketed AccountSet that 'burns a ticket' but also changes a setting", async () => (await withBomb({ TransactionType: "AccountSet", Account: T.tr, TicketSequence: 77, SetFlag: 8 })).ok);
await control("While bombs are open, the board can cancel the check and close the channel", async () => {
  const c1 = await withBomb({ TransactionType: "CheckCancel", Account: T.tr, CheckID: "CK" }), c2 = await withBomb({ TransactionType: "PaymentChannelClaim", Account: T.tr, Channel: "PC", Flags: 0x00020000 });
  if (!c1.ok || !c2.ok) console.log("   " + [...c1.reasons, ...c2.reasons].join("; ")); return c1.ok && c2.ok; });

/* Zodiac-style: a service believing the coordinator */
await attack("test mode", "A service left in test mode (trustCaller: true) signs a 4% payout backed by a board and votes the coordinator made up", async () => {
  const fakeBoard = Array.from({ length: 7 }, () => xrpl.Wallet.generate());
  const s = new gov.GateService(T.g.shares[0], T.g, { trustCaller: true, fresh: true }), s2 = new gov.GateService(T.g.shares[1], T.g, { trustCaller: true, fresh: true });
  const a = await approve(T, { TransactionType: "Payment", Account: T.tr, Destination: partner, Amount: "10000000" }), prepared = { ...(await T.ledger.autofill(a.x)), SigningPubKey: "" }, commits = [s.commit(), s2.commit()];
  const fakeVotes = fakeBoard.slice(0, 5).map(w => ({ member: w.address, proposalId: a.prop.id, approve: true })), ctx = { proposal: a.prop, votes: fakeVotes, board: fakeBoard.map(w => w.address), opts: T.opts({ postedAtMs: a.t0, currentLedger: T.ledger.index }) };
  await s.signShare(prepared, commits, ctx); return true; });

/* MPT holdings must be readable, or MPT payouts silently break (fail closed, but a broken feature invites workarounds) */
await control("Holdings reader includes the treasury's MPT balances", async () => {
  const c = { async request(q) { if (q.command === "account_info") return { result: { account_data: { Balance: "5000000" } } };
    if (q.command === "account_lines") return { result: { lines: [] } };
    if (q.command === "account_objects") return { result: { account_objects: q.type === "mptoken" ? [{ LedgerEntryType: "MPToken", Account: T.tr, MPTokenIssuanceID: "00AB", MPTAmount: "500" }] : [] } };
    throw new Error("x"); } };
  const h = await gov.readHoldings(c, T.tr); return h["MPT.00AB"] === 500; });
const t = results.filter(v => v !== "BLOCKED").length, b = controls.filter(x => !x).length;
console.log(`\n${results.length} round-51 attacks: ${results.length - t} blocked, ${t} got through · ${controls.length} honest checks: ${controls.length - b} work`);
if (t || b) process.exitCode = 1;

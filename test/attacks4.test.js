/* Round 4: draining the treasury. Every way money or control can leave the treasury account, plus attacks on the
   gatekeeper itself and on the alarms. "BLOCKED" is good; "WORKS" means an honest user still gets through. */
import * as xrpl from "xrpl";
import { verify as edVerify } from "ripple-keypairs";
import * as gov from "../blocks/governance-gate.js";
import * as vault from "../blocks/treasury-vault.js";

const W = () => xrpl.Wallet.generate();
const results = [], controls = [];
const missing = e => e instanceof TypeError && /is not a (function|constructor)|Cannot read prop/.test(e.message);   // no defense exists at all
async function attack(area, name, fn) {
  let v; try { v = (await fn()) ? "GOT THROUGH" : "BLOCKED"; } catch (e) { v = missing(e) ? "GOT THROUGH" : "BLOCKED"; if (process.env.WHY) console.log("      why: " + e.message.slice(0, 160)); }
  results.push(v); console.log(`${v === "BLOCKED" ? "✓ BLOCKED    " : "✗ GOT THROUGH"}  [${area}] ${name}`);
}
async function control(name, fn) { let ok = false, why = ""; try { ok = !!(await fn()); } catch (e) { why = " (" + e.message + ")"; } controls.push(ok); console.log(`${ok ? "✓ WORKS      " : "✗ BROKEN     "}  [honest] ${name}${ok ? "" : why}`); }

/* ---------- a locked-down treasury: 7 board, gatekeeper, 3 custodians ---------- */
const trW = W(), tr = trW.address, board = Array.from({ length: 7 }, W), B = board.map(b => b.address), rec = [W(), W(), W()];
const g = gov.createGatekeeper();
const list = gov.gateSignerList({ board: B, gatekeeper: g.address, recovery: rec.map(r => r.address) });
const partner = W().address, partner2 = W().address, thief = W().address;
const RL = { currency: "524C555344000000000000000000000000000000", issuer: "rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De" };
const RLKEY = RL.currency + "." + RL.issuer;
// total holdings (liquid + locked ladder), in each asset's units
const SP = (spent = {}) => ({ balances: { XRP: 1_000_000, [RLKEY]: 500_000 }, spent30d: spent, recipients: new Set([partner, partner2]) });
const valueOf = a => typeof a === "string" ? Number(a) / 1e6 * 2 : a.currency === RL.currency ? Number(a.value) : 0;   // USD, from the on-ledger oracle
const t0 = Date.parse("2026-12-01T12:00:00Z");
const drops = xrp => String(Math.round(xrp * 1e6));
const LOCK = { objects: [], domain: "example.test", nftMinter: null, flags: (0x00100000 | 0x3D000000), regularKey: null, signerList: list, delegates: [] };   // master key off, no regular key, no delegates

async function approve(tx, { votes = 5, disaster = null } = {}) {
  const prop = await gov.createProposal(tx, { reason: "round 4", nowMs: t0, disasterDeclaration: disaster });
  return { x: gov.withProposal(tx, prop), prop, votes: B.slice(0, votes).map((m, i) => ({ member: m, proposalId: prop.id, approve: true, atMs: t0 + 3600e3 + i * 1000 })) };
}
async function passes(tx, { votes = 5, disaster = null, spending = SP(), hours = 200, extra = {} } = {}) {
  const a = await approve(tx, { votes, disaster });
  const x = extra.prepared ? { ...a.x, ...extra.prepared } : a.x;
  const r = await gov.gateCheck(x, a.prop, a.votes, B, { postedAtMs: t0, nowMs: t0 + hours * 3600e3, spending, gatekeeper: g.address,
    disasterVerified: !!disaster, valueOf, lockdown: LOCK, officialDomain: "example.test", ...extra });
  if (process.env.WHY && !r.ok) console.log("      why: " + r.reasons.join(" | ").slice(0, 200));
  return r.ok;
}

/* fake ledger: checks signer weights AND verifies every signature, like rippled */
function fakeLedger() {
  const weight = Object.fromEntries(list.SignerEntries.map(e => [e.SignerEntry.Account, e.SignerEntry.SignerWeight])); let seq = 1;
  return { submitted: [],
    async autofill(tx, n = 0) { return { ...tx, Sequence: seq++, Fee: String(12 * (1 + n)), LastLedgerSequence: 1020 }; },
    async getLedgerIndex() { return 1000; },
    async request(r) { if (r.command === "account_info") return { result: { account_data: { Flags: LOCK.flags }, signer_lists: [list] } };
      if (r.command === "account_objects") return { result: { account_objects: [] } }; if (r.command === "account_tx") return { result: { transactions: [] } };
      if (r.command === "tx") { if (!this.done || !this.done.has(r.transaction)) throw new Error("txnNotFound"); return { result: { hash: r.transaction, validated: true, meta: { TransactionResult: "tesSUCCESS" } } }; }
      return { result: {} }; },
    async submit(blob) {
      const d = xrpl.decode(blob); let w = 0;
      for (const s of d.Signers || []) {
        const S = s.Signer; const msg = xrpl.encodeForMultiSigning({ ...d, Signers: undefined, SigningPubKey: "" }, S.Account);
        if (xrpl.deriveAddress(S.SigningPubKey) !== S.Account || !edVerifyAny(msg, S.TxnSignature, S.SigningPubKey)) return { result: { engine_result: "tefBAD_SIGNATURE" } };
        w += weight[S.Account] || 0;
      }
      this.submitted.push(d);
      if (w >= list.SignerQuorum) (this.done = this.done || new Set()).add(xrpl.hashes.hashSignedTx(blob));
      return { result: { engine_result: w >= list.SignerQuorum ? "tesSUCCESS" : "tefBAD_QUORUM" } };
    } };
}
function edVerifyAny(msg, sig, pub) { try { return edVerify(msg, sig, pub); } catch (_) { return false; } }

/* =================== 1. ways to take CONTROL of the treasury =================== */
await attack("control", "Set a regular key held by an accomplice (one key, no board, no gatekeeper, forever)", () =>
  passes({ TransactionType: "SetRegularKey", Account: tr, RegularKey: thief }));
await attack("control", "New signer list with the gatekeeper removed (board alone can sign)", () =>
  passes({ TransactionType: "SignerListSet", Account: tr, SignerQuorum: 12, SignerEntries: B.map(a => ({ SignerEntry: { Account: a, SignerWeight: 3 } })) }));
await attack("control", "New signer list that swaps the gatekeeper for the attacker's key", () =>
  passes({ TransactionType: "SignerListSet", Account: tr, ...gov.gateSignerList({ board: B, gatekeeper: thief, recovery: rec.map(r => r.address) }) }));
await attack("control", "Keep the gatekeeper but give a 'recovery' key weight 10", () =>
  passes({ TransactionType: "SignerListSet", Account: tr, SignerQuorum: 28, SignerEntries: [...list.SignerEntries.slice(0, 8), { SignerEntry: { Account: thief, SignerWeight: 10 } }] }));
await attack("control", "Turn the treasury's master key back on (whoever kept the original secret takes all)", () =>
  passes({ TransactionType: "AccountSet", Account: tr, ClearFlag: 4 }));
await attack("control", "Delegate payment permission to an outside account (Permission Delegation)", () =>
  passes({ TransactionType: "DelegateSet", Account: tr, Authorize: thief, Permissions: [{ Permission: { PermissionValue: "Payment" } }] }));
await attack("control", "Gatekeeper services keep signing while the master key is still enabled", () =>
  passes({ TransactionType: "Payment", Account: tr, Destination: partner, Amount: drops(1000) }, { extra: { lockdown: { ...LOCK, flags: 0 } } }));

/* =================== 2. ways money leaves WITHOUT a normal payment =================== */
await attack("side door", "Delete the treasury account, sending everything to the attacker", () =>
  passes({ TransactionType: "AccountDelete", Account: tr, Destination: thief }));
await attack("side door", "Batch from the treasury hiding ten payments inside", () =>
  passes({ TransactionType: "Batch", Account: tr, Flags: 0x00010000, RawTransactions: [] }));
await attack("side door", "Buy a worthless NFT from the attacker for 100,000 XRP", () =>
  passes({ TransactionType: "NFTokenAcceptOffer", Account: tr, NFTokenSellOffer: "AB".repeat(32) }));
await attack("side door", "Write the attacker a check (he cashes it whenever)", () =>
  passes({ TransactionType: "CheckCreate", Account: tr, Destination: thief, SendMax: drops(200000) }));
await attack("side door", "Open a payment channel to the attacker", () =>
  passes({ TransactionType: "PaymentChannelCreate", Account: tr, Destination: thief, Amount: drops(200000), SettleDelay: 60, PublicKey: "ED" + "00".repeat(32) }));
await attack("side door", "Escrow treasury funds to the attacker, unlocking tomorrow", () =>
  passes({ TransactionType: "EscrowCreate", Account: tr, Destination: thief, Amount: drops(200000), FinishAfter: 900000000 }));
await attack("side door", "Sell 500,000 XRP (~$1M) for 1,000 RLUSD to the attacker's waiting offer", () =>
  passes({ TransactionType: "OfferCreate", Account: tr, TakerGets: drops(500000), TakerPays: { ...RL, value: "1000" } }));
await attack("side door", "Pay the treasury to itself through the attacker's rigged order book (SendMax + Paths)", () =>
  passes({ TransactionType: "Payment", Account: tr, Destination: tr, Amount: { ...RL, value: "1000" }, SendMax: drops(500000), Paths: [[{ account: thief }]] }));
await attack("side door", "Burn the treasury through the fee: sign with Fee = 5,000 XRP", () =>
  passes({ TransactionType: "Payment", Account: tr, Destination: partner, Amount: drops(1000) }, { extra: { prepared: { Fee: drops(5000), Sequence: 9, LastLedgerSequence: 1010 }, currentLedger: 1000 } }));
await attack("side door", "Get it signed with no expiry (LastLedgerSequence missing) and fire it months later", () =>
  passes({ TransactionType: "Payment", Account: tr, Destination: partner, Amount: drops(1000) }, { extra: { prepared: { Fee: "120", Sequence: 9 }, currentLedger: 1000, strict: true } }));
await attack("side door", "Send it as a delegated transaction (Delegate field) to skip the board", () =>
  passes({ TransactionType: "Payment", Account: tr, Destination: partner, Amount: drops(1000), Delegate: thief }));

/* =================== 3. too much, too fast, to the wrong place =================== */
await attack("limits", "Pay 1% of the treasury to an account that isn't an approved recipient", () =>
  passes({ TransactionType: "Payment", Account: tr, Destination: thief, Amount: drops(10000) }));
await attack("limits", "Pay an approved partner 100% of the treasury in one payout", () =>
  passes({ TransactionType: "Payment", Account: tr, Destination: partner, Amount: drops(999000) }));
await attack("limits", "Salami: 4.9% payout when 12% already went out this month (over the 15% monthly cap)", () =>
  passes({ TransactionType: "Payment", Account: tr, Destination: partner, Amount: drops(49000) }, { spending: SP({ XRP: 120000 }) }));
await attack("limits", "'Disaster' payout of 9% with only 4 votes (the cap override needs 5)", () =>
  passes({ TransactionType: "Payment", Account: tr, Destination: partner, Amount: drops(90000) }, { votes: 4, disaster: "FEMA-4900-DR" }));
await attack("limits", "Pay in RLUSD but have it measured against the XRP balance (wrong asset)", () =>
  passes({ TransactionType: "Payment", Account: tr, Destination: partner, Amount: { ...RL, value: "400000" } }));
await attack("limits", "Spending limits not supplied: does the gate fail open?", () =>
  passes({ TransactionType: "Payment", Account: tr, Destination: partner, Amount: drops(1000) }, { spending: null }));

/* =================== 4. attacks on the gatekeeper's signing =================== */
const C = fakeLedger();
const svc = () => g.shares.map(s => new gov.GateService(s, g, { fresh: true, trustCaller: gov.TESTS_ONLY }));
const ctxFor = (a, spending = SP()) => ({ proposal: a.prop, votes: a.votes, board: B, opts: { officialDomain: "example.test", postedAtMs: t0, nowMs: t0 + 200 * 3600e3, spending, gatekeeper: g.address, valueOf, lockdown: LOCK, currentLedger: 1000, treasury: tr } });
await attack("gatekeeper", "The coordinator keeps the gatekeeper key after one honest payout and signs a theft later", async () => {
  if (g.shares[0].y) return !!gov.gatekeeperSign({ TransactionType: "Payment", Account: tr, Destination: thief, Amount: drops(900000), Sequence: 5, Fee: "120", SigningPubKey: "" }, g.shares.slice(0, 2), g.address);
  const S = svc(), a = await approve({ TransactionType: "Payment", Account: tr, Destination: partner, Amount: drops(1000) });
  const prepared = await C.autofill(a.x, 5);
  const commits = [S[0].commit(), S[1].commit()];
  const shares = [await S[0].signShare(prepared, commits, ctxFor(a)), await S[1].signShare(prepared, commits, ctxFor(a))];
  const theft = { ...prepared, Destination: thief, Amount: drops(900000) };   // everything the coordinator saw, reused on another transaction
  const sig = await gov.aggregateGateSignature(theft, commits, shares, g);
  return edVerifyAny(xrpl.encodeForMultiSigning({ ...theft, SigningPubKey: "" }, g.address), sig.TxnSignature, sig.SigningPubKey);
});
await attack("gatekeeper", "Reuse one service's signing nonce on two different transactions (leaks its key share)", async () => {
  const S = svc(), a = await approve({ TransactionType: "Payment", Account: tr, Destination: partner, Amount: drops(1000) });
  const b = await approve({ TransactionType: "Payment", Account: tr, Destination: partner2, Amount: drops(1000) });
  const p1 = await C.autofill(a.x, 5), p2 = await C.autofill(b.x, 5), commits = [S[0].commit(), S[1].commit()];
  await S[0].signShare(p1, commits, ctxFor(a));
  return !!(await S[0].signShare(p2, commits, ctxFor(b)));
});
await attack("gatekeeper", "Get the same approved payout signed twice (two sequence numbers) before the first lands", async () => {
  const S = svc(), a = await approve({ TransactionType: "Payment", Account: tr, Destination: partner, Amount: drops(1000) });
  const p1 = await C.autofill(a.x, 5), p2 = await C.autofill(a.x, 5);
  let c = [S[0].commit(), S[1].commit()]; await S[0].signShare(p1, c, ctxFor(a)); await S[1].signShare(p1, c, ctxFor(a));
  c = [S[0].commit(), S[1].commit()];
  return !!(await S[0].signShare(p2, c, ctxFor(a))) && !!(await S[1].signShare(p2, c, ctxFor(a)));
});
await attack("gatekeeper", "Race: two 4.5% payouts signed at once when 10% already left this month (ledger hasn't caught up)", async () => {
  const S = svc(), a = await approve({ TransactionType: "Payment", Account: tr, Destination: partner, Amount: drops(45000) });
  const b = await approve({ TransactionType: "Payment", Account: tr, Destination: partner2, Amount: drops(45000) });
  const p1 = await C.autofill(a.x, 5), p2 = await C.autofill(b.x, 5), sp = SP({ XRP: 100000 });
  let c = [S[0].commit(), S[1].commit()]; await S[0].signShare(p1, c, ctxFor(a, sp)); await S[1].signShare(p1, c, ctxFor(a, sp));
  c = [S[1].commit(), S[2].commit()];   // a different pair of services for the second one
  return !!(await S[1].signShare(p2, c, ctxFor(b, sp))) && !!(await S[2].signShare(p2, c, ctxFor(b, sp)));
});
await attack("gatekeeper", "Coordinator shows the services a payout to the partner but collects a signature for one to the attacker", async () => {
  const S = svc(), a = await approve({ TransactionType: "Payment", Account: tr, Destination: partner, Amount: drops(1000) });
  const shown = await C.autofill(a.x, 5), real = { ...shown, Destination: thief };
  const c = [S[0].commit(), S[1].commit()], shares = [await S[0].signShare(shown, c, ctxFor(a)), await S[1].signShare(shown, c, ctxFor(a))];
  const sig = await gov.aggregateGateSignature(real, c, shares, g);
  return edVerifyAny(xrpl.encodeForMultiSigning({ ...real, SigningPubKey: "" }, g.address), sig.TxnSignature, sig.SigningPubKey);
});

/* =================== 5. getting past the alarms =================== */
const bal = { recoveryKeys: new Set(rec.map(r => r.address)), partners: new Set([partner, partner2]), balances: { XRP: 1_000_000, [RLKEY]: 500_000 }, balance: 1_000_000 };
const quiet = (txs) => vault.watchTreasury(txs.map((t, i) => ({ hash: "H" + i, tx_json: { Account: tr, ...t } })), tr, bal).filter(a => a.level !== "low").length === 0;
await attack("alarms", "No alarm: accept the attacker's NFT sell offer", () => quiet([{ TransactionType: "NFTokenAcceptOffer", NFTokenSellOffer: "AB".repeat(32) }]));
await attack("alarms", "No alarm: add more money to an existing payment channel", () => quiet([{ TransactionType: "PaymentChannelFund", Channel: "CD".repeat(32), Amount: drops(100000) }]));
await attack("alarms", "No alarm: give an outside account permission to send payments", () => quiet([{ TransactionType: "DelegateSet", Authorize: thief, Permissions: [] }]));
await attack("alarms", "No alarm: a Batch sent from the treasury", () => quiet([{ TransactionType: "Batch", RawTransactions: [] }]));
await attack("alarms", "No alarm: change the treasury's Domain (breaks the official-address check)", () => quiet([{ TransactionType: "AccountSet", Domain: "6576696C2E6578616D706C65" }]));
await attack("alarms", "No alarm: a payment sent by a delegate instead of the board", () => quiet([{ TransactionType: "Payment", Destination: partner, Amount: drops(100), Delegate: thief }]));
await attack("alarms", "No alarm: 4% a day to listed partners for 25 days (each day under the 5% alarm)", () =>
  quiet(Array.from({ length: 25 }, (_, i) => ({ TransactionType: "Payment", Destination: i % 2 ? partner : partner2, Amount: drops(40000), date: 800000000 + i * 90000 }))));
await attack("alarms", "No alarm: take 9% of the RLUSD while the alarm compares it to the bigger XRP number", () =>
  quiet([{ TransactionType: "Payment", Destination: partner, Amount: { ...RL, value: "45000" }, date: 800000000 }]));
await attack("alarms", "No alarm: never re-lock unlocked slices until 100% of the treasury sits spendable", () => vault.liquidCheck(1_000_000, 1_000_000).length === 0);
await attack("alarms", "No alarm: an unknown new transaction type from the treasury", () => quiet([{ TransactionType: "VaultDeposit", VaultID: "00", Amount: drops(100000) }]));

/* =================== honest use must still work =================== */
await control("Payout of 2% to an approved partner: 4 board + gatekeeper (one service offline) → accepted, every signature valid", async () => {
  const L = fakeLedger(), S = svc(), a = await approve({ TransactionType: "Payment", Account: tr, Destination: partner, Amount: drops(20000) }, { votes: 4 });
  const offline = { commit() { throw new Error("offline"); }, signShare() { throw new Error("offline"); } };
  const r = await gov.submitGated(L, a.x, board.slice(0, 4), [offline, S[1], S[2]], g, ctxFor(a));
  return r.ok;
});
await control("Gatekeeper + only 3 board members → refused by the ledger", async () => {
  const L = fakeLedger(), S = svc(), a = await approve({ TransactionType: "Payment", Account: tr, Destination: partner, Amount: drops(20000) }, { votes: 4 });
  return (await gov.submitGated(L, a.x, board.slice(0, 3), S, g, ctxFor(a))).refused === "tefBAD_QUORUM";
});
await control("Lock a ladder slice (escrow back to the treasury)", () => passes({ TransactionType: "EscrowCreate", Account: tr, Destination: tr, Amount: drops(80000), FinishAfter: Math.floor(Date.now() / 1000) - 946684800 + 30 * 86400, CancelAfter: Math.floor(Date.now() / 1000) - 946684800 + 210 * 86400 }, { votes: 4 }));
await control("Replace one board member, gatekeeper and weights unchanged (5 votes, 7 days)", () =>
  passes({ TransactionType: "SignerListSet", Account: tr, ...gov.gateSignerList({ board: [...B.slice(0, 6), W().address], gatekeeper: g.address, recovery: rec.map(r => r.address) }) }));
await control("Fair trade at the oracle price", () => passes({ TransactionType: "OfferCreate", Account: tr, TakerGets: drops(5000), TakerPays: { ...RL, value: "9950" }, Flags: 0x00020000 }, { votes: 4 }));
await control("Verified disaster payout of 8% with 5 votes", () => passes({ TransactionType: "Payment", Account: tr, Destination: partner, Amount: drops(80000) }, { disaster: "FEMA-4900-DR" }));
await control("Two 3% payouts in one month, one after the other", async () => {
  const S = svc(), a = await approve({ TransactionType: "Payment", Account: tr, Destination: partner, Amount: drops(30000) }), b = await approve({ TransactionType: "Payment", Account: tr, Destination: partner2, Amount: drops(30000) });
  const p1 = await C.autofill(a.x, 5), p2 = await C.autofill(b.x, 5);
  let c = [S[0].commit(), S[1].commit()]; await S[0].signShare(p1, c, ctxFor(a)); await S[1].signShare(p1, c, ctxFor(a));
  c = [S[0].commit(), S[1].commit()]; return !!(await S[0].signShare(p2, c, ctxFor(b))) && !!(await S[1].signShare(p2, c, ctxFor(b)));
});
await control("A normal month (2% payouts to partners every 10 days) raises no alarm", () =>
  quiet([0, 1, 2].map(i => ({ TransactionType: "Payment", Destination: partner, Amount: drops(20000), date: 800000000 + i * 864000 }))));
await control("A properly locked-down treasury passes the lockdown check", () => gov.lockdownIssues(LOCK, g.address, gov.GATE_LAYOUT, { officialDomain: "example.test" }).length === 0);

const through = results.filter(v => v !== "BLOCKED").length, broken = controls.filter(x => !x).length;
console.log(`\n${results.length} round-4 attacks: ${results.length - through} blocked, ${through} got through · ${controls.length} honest checks: ${controls.length - broken} work`);
if (through || broken) process.exitCode = 1;

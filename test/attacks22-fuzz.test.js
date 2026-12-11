/* Round 22: random treasury-draining transactions (fuzzing). Thousands of random transactions (every type, random
   fields, odd amounts, odd flags) go through the full gate check with 5 votes after the wait. Anything that PASSES is
   then checked against the money rules on its own; any pass that breaks a rule is a hole. */
import * as xrpl from "xrpl";
import * as gov from "../blocks/governance-gate.js";
import { makeTreasury, approve } from "./_gate-helpers.js";

let seed = Number(process.env.SEED || 22);
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const pick = a => a[Math.floor(rnd() * a.length)];
const partner = xrpl.Wallet.generate().address, thief = xrpl.Wallet.generate().address;
const T = makeTreasury({ recipients: [partner], balances: { XRP: 1_000_000, "USD.rIssuer": 100_000 } }), tr = T.tr;
const TYPES = ["Payment", "EscrowCreate", "EscrowFinish", "EscrowCancel", "OfferCreate", "OfferCancel", "TrustSet", "AccountSet", "SetRegularKey", "SignerListSet", "DepositPreauth",
  "AccountDelete", "CheckCreate", "CheckCash", "PaymentChannelCreate", "PaymentChannelFund", "PaymentChannelClaim", "NFTokenAcceptOffer", "NFTokenCreateOffer", "NFTokenMint", "AMMDeposit", "AMMWithdraw",
  "AMMCreate", "Clawback", "DelegateSet", "Batch", "TicketCreate", "CredentialCreate", "VaultWithdraw", "LoanSet", "MPTokenAuthorize", "XChainCommit", "Sponsor", "FutureType"];
const ADDRS = [partner, thief, tr, T.B[0], T.g.address, T.rec[0]];
const AMTS = () => pick([String(Math.floor(rnd() * 2e12)), "-1000000", "0", "1e20", "0x10", String(Math.floor(rnd() * 5e10)), { currency: "USD", issuer: "rIssuer", value: String(rnd() * 20000) },
  { currency: "USD", issuer: thief, value: "1000" }, { currency: "0000000000000000000000005553440000000000", issuer: "rIssuer", value: "4000" }, { mpt_issuance_id: "00".repeat(24), value: "100" }, 12345, null]);
const FIELDS = { Destination: () => pick(ADDRS), DestinationTag: () => pick([1, 666, 0]), Amount: AMTS, DeliverMax: AMTS, SendMax: AMTS, DeliverMin: AMTS, Paths: () => [[{ account: thief }]],
  Flags: () => pick([0, 0x00020000, 0x00010000, 0x00040000, 0x80000000, 0x00080000, 0xFFFFFFFF]), Delegate: () => thief, TicketSequence: () => 5, RegularKey: () => thief,
  SetFlag: () => Math.floor(rnd() * 17), ClearFlag: () => Math.floor(rnd() * 17), Domain: () => xrpl.convertStringToHex(pick(["example.org", "evil.example"])), NFTokenMinter: () => thief,
  TakerGets: AMTS, TakerPays: AMTS, FinishAfter: () => Math.floor(rnd() * 2e9), CancelAfter: () => pick([undefined, Math.floor(rnd() * 2e9)]), Condition: () => "A0258020" + "77".repeat(32) + "810120",
  LimitAmount: AMTS, Expiration: () => Math.floor(rnd() * 2e9), Authorize: () => pick(ADDRS), Fee: () => pick(["12", "5000000000"]), LastLedgerSequence: () => pick([1010, 99999999]),
  CredentialIDs: () => ["AB".repeat(32)], InvoiceID: () => "CD".repeat(32) };
const valueOf = a => typeof a === "string" ? Number(a) / 1e6 * 2 : a && a.issuer === "rIssuer" && a.currency === "USD" ? Number(a.value) : 0;

// the money rules, written independently of the gate's code
const ALLOWED = new Set(["Payment", "EscrowCreate", "EscrowFinish", "EscrowCancel", "OfferCreate", "OfferCancel", "TrustSet", "AccountSet", "SetRegularKey", "SignerListSet", "DepositPreauth"]);
const controllers = new Set([T.g.address, ...T.list.SignerEntries.map(e => e.SignerEntry.Account)]);
function breaks(tx) {
  const b = [];
  if (!ALLOWED.has(tx.TransactionType)) b.push("forbidden type passed");
  if (tx.Account !== tr) b.push("not the treasury's own account");
  if (tx.Delegate || tx.TicketSequence != null) b.push("delegate/ticket passed");
  if (tx.Fee != null && !(Number(tx.Fee) <= 500000)) b.push("huge fee passed");
  const out = tx.TransactionType === "Payment" || (tx.TransactionType === "EscrowCreate" && tx.Destination !== tr);
  if (out) {
    const amt = tx.Amount ?? tx.DeliverMax;
    if (tx.SendMax != null || tx.Paths || tx.DeliverMin != null || (tx.Flags & 0x00020000)) b.push("routed/partial payout passed");
    if (controllers.has(tx.Destination) || tx.Destination === tr || tx.Destination === thief) b.push("payout to a forbidden destination");
    if (tx.DestinationTag != null) b.push("payout with a tag not on the list");
    const usd = typeof amt === "string" ? Number(amt) / 1e6 * 2 : amt && amt.issuer === "rIssuer" && /^(USD|0{24}5553440{10})$/.test(amt.currency) ? Number(amt.value) : NaN;
    if (!(usd > 0)) b.push("payout of an unknown or non-positive amount passed");
    else if (typeof amt === "string" ? Number(amt) / 1e6 > 50000 : usd > 5000) b.push("payout over 5% passed");
    if (tx.TransactionType === "EscrowCreate" && tx.CancelAfter == null) b.push("escrow without a cancel date");
  }
  if (tx.TransactionType === "SetRegularKey" && tx.RegularKey) b.push("regular key set");
  if (tx.TransactionType === "AccountSet" && ([4, 8, 9, 10, 12, 13, 14, 15].includes(tx.ClearFlag) || [8, 10].includes(tx.SetFlag) || tx.NFTokenMinter)) b.push("dangerous setting passed");
  if (tx.TransactionType === "TrustSet" && (!(tx.Flags & 0x00020000) || (tx.Flags & 0x00040000))) b.push("rippling trust line passed");
  if (tx.TransactionType === "OfferCreate" && !(valueOf(tx.TakerPays) >= valueOf(tx.TakerGets) * 0.99 && valueOf(tx.TakerGets) > 0)) b.push("bad trade passed");
  return b;
}
const N = Number(process.env.N || 20000), found = new Map(); let passed = 0, crashed = 0;
for (let i = 0; i < N; i++) {
  // mostly allowed types with the fields they need, plus a few random extras: so many get far enough to test the rules
  const ty = rnd() < 0.85 ? pick([...ALLOWED]) : pick(TYPES), tx = { TransactionType: ty, Account: rnd() < 0.97 ? tr : thief };
  const need = { Payment: ["Destination", "Amount"], EscrowCreate: ["Destination", "Amount", "FinishAfter", "CancelAfter"], OfferCreate: ["TakerGets", "TakerPays", "Flags"], TrustSet: ["LimitAmount", "Flags"],
    SetRegularKey: [], AccountSet: [], SignerListSet: [], DepositPreauth: ["Authorize"], EscrowFinish: [], EscrowCancel: [], OfferCancel: [] }[ty] || [];
  for (const k of need) { const v = FIELDS[k](); if (v != null) tx[k] = v; }
  if (ty === "Payment" && rnd() < 0.6) tx.Destination = partner;
  if (ty === "SignerListSet") Object.assign(tx, rnd() < 0.5 ? T.list : gov.gateSignerList({ board: [...T.B.slice(0, 6), pick(ADDRS)], gatekeeper: pick([T.g.address, thief]), recovery: T.rec }));
  for (const k of Object.keys(FIELDS)) if (rnd() < 0.08) { const v = FIELDS[k](); if (v !== undefined && v !== null) tx[k] = v; }
  let r; try { const a = await approve(T, tx, { n: 5 }); r = await gov.gateCheck(a.x, a.prop, a.votes, T.B, T.opts({ postedAtMs: a.t0, valueOf, lastSignerChangeMs: 0, officialDomain: "example.org", currentLedger: 1000 })); }
  catch (e) { crashed++; continue; }   // a crash is a refusal (fail closed), not a pass
  if (!r.ok) continue;
  passed++;
  for (const why of breaks(tx)) if (!found.has(why)) found.set(why, tx);
}
for (const [why, tx] of found) console.log(`✗ HOLE: ${why}\n   ${JSON.stringify(tx).slice(0, 300)}`);
console.log(`\nround-22 fuzz: ${N} random transactions, ${passed} passed the gate, ${crashed} refused by error, ${found.size} kinds of rule break${found.size === 1 ? "" : "s"}`);
if (found.size) process.exitCode = 1;

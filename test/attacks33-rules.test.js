/* Round 33: every treasury rule, alone. Each case breaks exactly ONE rule and checks that this rule's own reason
   is given, so no rule can be deleted or broken without a test failing (mutation testing found 26 rules that were
   only ever backed up by other rules). */
import * as xrpl from "xrpl";
import * as gov from "../blocks/governance-gate.js";
import { makeTreasury, approve } from "./_gate-helpers.js";
const partner = xrpl.Wallet.generate().address, RLI = "rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De";
const T = makeTreasury({ recipients: [partner], balances: { XRP: 1_000_000 } }), tr = T.tr, rnow = Math.floor(Date.now() / 1000) - 946684800;
const valueOf = a => typeof a === "string" ? Number(a) / 1e6 * 2 : a.issuer === RLI ? Number(a.value) : 0;
const SP = (x = {}) => ({ balances: { XRP: 1_000_000, ["RLUSD." + RLI]: 1e6 }, spent30d: {}, traded30d: {}, locked30d: {}, recipients: new Set([partner]), ...x });
const pay = (x = {}) => ({ TransactionType: "Payment", Account: tr, Destination: partner, Amount: "1000000", ...x });
const lock = (x = {}) => ({ TransactionType: "EscrowCreate", Account: tr, Destination: tr, Amount: "80000000000", FinishAfter: rnow + 30 * 86400, CancelAfter: rnow + 210 * 86400, ...x });
const trade = (x = {}) => ({ TransactionType: "OfferCreate", Account: tr, TakerGets: "5000000000", TakerPays: { currency: "RLUSD", issuer: RLI, value: "9990" }, Flags: 0x00020000, ...x });
const sl = (board, recovery = T.rec) => ({ TransactionType: "SignerListSet", Account: tr, ...gov.gateSignerList({ board, gatekeeper: T.g.address, recovery }) });
const W = () => xrpl.Wallet.generate().address;
const cases = [
  ["service doesn't know its treasury", pay(), { treasury: undefined, strict: true, currentLedger: 1000 }, /which treasury/, { Fee: "12", LastLedgerSequence: 1010 }],
  ["ticketed transaction", pay({ TicketSequence: 5 }), {}, /tickets/],
  ["signing without fee/expiry", pay(), { strict: true, currentLedger: 1000 }, /needs the fee/],
  ["expiry too far away", pay({ LastLedgerSequence: 99999 }), { currentLedger: 1000 }, /too far in the future/],
  ["no expiry at all", pay(), { currentLedger: 1000 }, /must expire/],
  ["Amount and DeliverMax differ", pay({ DeliverMax: "2000000" }), {}, /disagree/],
  ["escrow with no cancel date", lock({ CancelAfter: undefined }), {}, /CancelAfter/],
  ["ladder slice with no unlock date", lock({ FinishAfter: undefined }), {}, /FinishAfter date/],
  ["lock without known holdings", lock(), { spending: undefined }, /locking needs the treasury's holdings/],
  ["lock over 20% in one slice", lock({ Amount: "250000000000" }), {}, /one slice can lock/],
  ["signing a lock without the month's locks", lock(), { strict: true, currentLedger: 1000, spending: SP({ locked30d: undefined }) }, /last 30 days of locks/, { Fee: "12", LastLedgerSequence: 1010 }],
  ["locks over 25% in 30 days", lock(), { spending: SP({ locked30d: { XRP: 200000 } }) }, /newly locked in 30 days/],
  ["cancel date far after unlock", lock({ CancelAfter: rnow + 30 * 86400 + 400 * 86400 }), {}, /cancel date is too far/],
  ["Domain change with no official domain set", { TransactionType: "AccountSet", Account: tr, Domain: "AA" }, { officialDomain: undefined }, /official domain configured/],
  ["recipient change hidden in a payment", pay({ Memos: gov.recipientsMemo({ add: [W()] }) }), {}, /plain AccountSet/],
  ["payout with no amount", pay({ Amount: undefined }), {}, /no amount/],
  ["payout with SendMax", pay({ SendMax: "2000000" }), {}, /SendMax, Paths/],
  ["payout back to the treasury", pay({ Destination: tr }), { spending: SP({ recipients: new Set([partner, tr]) }) }, /back to the treasury itself/],
  ["payout in an asset with no holdings", pay({ Amount: { currency: "EUR", issuer: RLI, value: "5" } }), {}, /no known holdings/],
  ["trade with no oracle", trade(), { valueOf: undefined }, /oracle prices/],
  ["signing a trade without the month's trades", trade(), { strict: true, currentLedger: 1000, spending: SP({ traded30d: undefined }) }, /last 30 days of trades/, { Fee: "12", LastLedgerSequence: 1010 }],
  ["trades over 50% in 30 days", trade(), { spending: SP({ traded30d: { XRP: 499000 } }) }, /traded away in 30 days/],
  ["two new board members at once", sl([...T.B.slice(0, 5), W(), W()]), {}, /at most one new board member/],
  ["two new custodians at once", sl(T.B, [T.rec[0], W(), W()]), {}, /replace at most one recovery custodian/],
  ["signer change without the current list", sl([...T.B.slice(0, 6), W()]), { lockdown: undefined }, /current signer list is needed/],
  ["signing a signer change without the last change date", sl([...T.B.slice(0, 6), W()]), { strict: true, currentLedger: 1000, lastSignerChangeMs: undefined }, /last signer change is needed/, { Fee: "12", LastLedgerSequence: 1010 }],
];
let bad = 0;
for (const [label, tx0, extra, want, prep] of cases) {
  const tx = Object.fromEntries(Object.entries(tx0).filter(([, v]) => v !== undefined));
  const a = await approve(T, tx, { n: 5 }), x = prep ? { ...a.x, ...prep } : a.x;
  const o = { ...T.opts({ postedAtMs: a.t0, valueOf, lastSignerChangeMs: 0, officialDomain: "example.org", spending: SP() }), ...extra };
  for (const k of Object.keys(extra)) if (extra[k] === undefined) delete o[k];
  const r = await gov.gateCheck(x, a.prop, a.votes, T.B, o), hit = r.reasons.some(s => want.test(s));
  if (!hit) bad++;
  console.log(`${hit ? "✓ RULE FIRES " : "✗ RULE MISSING"}  ${label}${hit ? "" : "  → got: " + r.reasons.join(" | ").slice(0, 160)}`);
}
console.log(`\nround-33: ${cases.length} rules tested one at a time, ${cases.length - bad} fire on their own`);
if (bad) process.exitCode = 1;

// SPDX-License-Identifier: Apache-2.0
// Part of XRPL Building Blocks (open tools for transparent organizations on the XRP Ledger). Standalone: copy this one file.
// Needs: npm install xrpl   (tested with xrpl 5.4.0). Works in Node 18+ and modern browsers.
/* Governance gate: propose → vote → wait → sign. Nobody can "just get together and sign."

   1. PROPOSE: every treasury transaction starts as a public proposal (exact type, amount, recipient, reason),
      identified by a hash of those fields and posted on the ledger.
   2. VOTE: board members vote from their own accounts; votes are memos on the ledger.
   3. WAIT: the proposal sits in public: 72 hours normally, 24 hours for a payout tied to an official disaster
      declaration, 7 days for any change to who can sign. Outside monitors and donors can raise alarms meanwhile.
   4. SIGN: a GATEKEEPER key is required on every transaction. It's a 2-of-3 THRESHOLD key (FROST, RFC 9591):
      three independent services each hold a share, and the full key is never put together anywhere, not even
      while signing. Each service checks the exact transaction it is about to sign (gateCheck + the treasury policy
      below) and only then adds its part of the signature. Whoever coordinates the signing only ever sees signature
      pieces for that one transaction, which are useless for anything else.

   TREASURY POLICY (enforced by every service, fail closed):
   - Allowed: payouts, escrows (a ladder slice back to the treasury, or a payout escrow), fair trades checked against
     the on-ledger oracle, cancelling offers, finishing/cancelling escrows, trust lines, and governance changes.
   - Never allowed: deleting the account, Batch, checks, payment channels, NFT buys or sells, AMM moves, delegating
     permissions, setting a regular key, re-enabling the master key, a signer list without the approved gatekeeper
     or with changed weights, delegated or ticketed transactions, and any transaction type not on the allowed list.
   - Payouts: only to approved recipients; no SendMax, Paths or partial payments; at most 5% of holdings per payout
     and 15% per 30 days per asset (a verified disaster with 5 votes: 10% and 25%); fee capped; must expire soon.
   - Services refuse to sign anything unless the treasury is locked down (master key off, no regular key, no
     delegates, the gatekeeper in the signer list), so a leftover key can't go around them.

   Why one weighted gatekeeper key: XRPL signer weights only ADD, so a single list can't say "4 board AND 2 of 3
   services". GATE_LAYOUT solves it with weights: board 7 × 3, gatekeeper 1 × 18, recovery custodians 3 × 2,
   quorum 28. auditGateLayout() proves: the gatekeeper + 4 board can act; the whole board alone can't; the board
   plus all custodians can't; the gatekeeper with custodians alone can't; recovery needs the gatekeeper + 2 board
   + 2 custodians. Nothing moves without the gatekeeper, and the gatekeeper moves nothing without the board. */
import * as xrpl from "xrpl";
import { ownNewestOr } from "./own-newest.js";

const C = globalThis.crypto;
const toHex = b => [...b].map(x => x.toString(16).padStart(2, "0")).join("").toUpperCase();
const fromHex = h => Uint8Array.from(h.match(/../g).map(x => parseInt(x, 16)));
async function sha256Hex(s) { return toHex(new Uint8Array(await C.subtle.digest("SHA-256", new TextEncoder().encode(s)))); }

export const GATE_LAYOUT = { board: 7, boardWeight: 3, gateWeight: 18, recovery: 3, recoveryWeight: 2, quorum: 28 };
export const WAITS_HOURS = { payout: 72, disasterPayout: 24, lock: 72, trade: 72, signerChange: 168, other: 72 };
export const PROPOSAL_MAX_AGE_DAYS = 30;   // an approval that isn't used within 30 days expires
export const BOARD_VOTES_NEEDED = { payout: 4, disasterPayout: 4, lock: 4, trade: 4, signerChange: 5, other: 4 };
/** Shares are of total holdings (liquid + locked), per asset. */
export const SPEND_LIMITS = { perPayout: 0.05, per30d: 0.15, disasterPerPayout: 0.10, disaster30d: 0.25, disasterVotes: 5,
  maxTradeLoss: 0.01, maxTradeShare: 0.25, maxTradeMonthly: 0.5, maxFeeDrops: 500000, maxLedgerWindow: 200, maxLockDays: 400, maxLockShare: 0.2, maxLock30d: 0.25, maxCancelGraceDays: 365 };

/** Every combination of board (b), gatekeeper (g: 0/1) and custodians (r); returns broken promises. */
export function auditGateLayout(L = GATE_LAYOUT) {
  const bad = [];
  for (let g = 0; g <= 1; g++) for (let b = 0; b <= L.board; b++) for (let r = 0; r <= L.recovery; r++) {
    const ok = g * L.gateWeight + b * L.boardWeight + r * L.recoveryWeight >= L.quorum;
    if (ok && g === 0) bad.push(`without the gatekeeper: ${b} board + ${r} custodians can sign`);
    if (ok && b < 2) bad.push(`gatekeeper with only ${b} board + ${r} custodians can sign`);
    if (!ok && g === 1 && b >= 4) bad.push(`gatekeeper + ${b} board can't sign`);
    if (!ok && g === 1 && b >= 2 && r >= 2 && b + r >= 4) bad.push(`recovery (gatekeeper + ${b} board + ${r} custodians) can't sign`);
  }
  return bad;
}
export function gateSignerList({ board, gatekeeper, recovery }, L = GATE_LAYOUT) {
  return { SignerQuorum: L.quorum, SignerEntries: [
    ...board.map(a => ({ SignerEntry: { Account: a, SignerWeight: L.boardWeight } })),
    { SignerEntry: { Account: gatekeeper, SignerWeight: L.gateWeight } },
    ...recovery.map(a => ({ SignerEntry: { Account: a, SignerWeight: L.recoveryWeight } })) ] };
}

/* ---------- proposals and votes ---------- */
/* The WHOLE transaction is approved, not just payee and amount: every field except the ones filled in at signing
   time. So adding a DestinationTag, SendMax, Paths, a partial-payment flag or anything else after approval fails. */
const SIGNING_FIELDS = new Set(["Sequence", "Fee", "LastLedgerSequence", "SigningPubKey", "TxnSignature", "Signers", "NetworkID", "TicketSequence", "Memos", "hash"]);
function canon(v) { if (Array.isArray(v)) return v.map(canon); if (v && typeof v === "object") return Object.keys(v).sort().reduce((o, k) => (o[k] = canon(v[k]), o), {}); return v; }
function essentials(tx) {
  const e = Object.create(null); for (const [k, v] of Object.entries(tx)) if (!SIGNING_FIELDS.has(k)) e[k] = v;
  const memos = (tx.Memos || []).filter(m => memoType(m) !== "gov-exec");   // every memo but the exec memo is part of what's approved
  if (memos.length) e.Memos = memos;
  if (e.Flags === 0) delete e.Flags;
  return JSON.stringify(canon(e));
}
function memoJson(m) { try { return JSON.parse(xrpl.convertHexToString(m.Memo.MemoData)); } catch (_) { return null; } }
const memoType = m => { const j = memoJson(m); return j && j.t; };
/** Every executed transaction carries exactly one memo naming its proposal, so it can be found on the ledger later. */
export const execMemo = proposalId => [{ Memo: { MemoData: xrpl.convertStringToHex(JSON.stringify({ t: "gov-exec", p: proposalId })) } }];
export function withProposal(tx, proposal) { return { ...tx, Memos: [...(tx.Memos || []).filter(m => memoType(m) !== "gov-exec"), ...execMemo(proposal.id)] }; }
function execMemoOf(tx) { const ex = (tx.Memos || []).filter(m => memoType(m) === "gov-exec"); return ex.length === 1 ? memoJson(ex[0]).p : null; }
/* A history that simply ends proves nothing: many servers keep only recent ledgers, and then an old payout is missing
   without a word (round 85). So when a read reaches the end, either the account's creation was in it, or the server's
   oldest ledger must be older than the time asked about. (A real server always says which ledger that is.) */
async function reachesBack(client, account, r, since, what) {
  const list = r.result.transactions || [], last = list[list.length - 1], nodes = last && last.meta && last.meta.AffectedNodes;
  if (Array.isArray(nodes) && nodes.some(n => n.CreatedNode && n.CreatedNode.LedgerEntryType === "AccountRoot" && n.CreatedNode.NewFields && n.CreatedNode.NewFields.Account === account)) return;
  const min = Number(r.result.ledger_index_min);
  if (r.result.ledger_index_min == null || min <= 32570) return;   // 32570: the oldest ledger there is on Mainnet
  let t = NaN; try { const l = await client.request({ command: "ledger", ledger_index: min }); if (l.result.validated === true) t = Number(l.result.ledger.close_time); } catch (_) { /* can't date it */ }
  if (!(t <= since)) throw new Error(`this server's history starts too late to ${what} (fail closed): use a server that keeps at least 60 days`);
}
const undated = (x, what) => { if (x.date == null) throw new Error(`a transaction in the history has no date, so it can't be used to ${what} (fail closed)`); };
/** Has this proposal already been carried out? Looks for its exec memo in the account's history on the ledger. */
/* Reads the whole history back to `sinceMs` (default: 31 days, the longest a proposal stays valid). If spam makes the
   history too long to read, it throws rather than answering "no" (fail closed). */
export async function executedOnLedger(client, account, proposalId, o = {}) {
  const { sinceMs = Date.now() - 31 * 86400e3, pages = 500 } = typeof o === "number" ? {} : o;
  const since = Math.floor(sinceMs / 1000) - 946684800; let marker;
  for (let i = 0; i < pages; i++) {
    const r = await client.request({ command: "account_tx", account, limit: 200, marker });
    for (const t of r.result.transactions || []) {
      const x = t.tx_json || t.tx; if (!x) continue;
      if (x.Account === account && execMemoOf(x) === proposalId && (!t.meta || t.meta.TransactionResult === "tesSUCCESS")) return true;
      if (x.date != null && x.date < since) return false;
    }
    marker = r.result.marker; if (!marker) { await reachesBack(client, account, r, since, "check whether this proposal already ran"); return false; }
  }
  // outside round (Dec 22): past the read limit (strangers can fill any history), the account's own chain is read
  for (const t of await ownNewestOr(client, account, "history too long to check whether this proposal already ran")) {
    const x = t.tx_json;
    if (execMemoOf(x) === proposalId && t.meta.TransactionResult === "tesSUCCESS") return true;
    if (x.date != null && x.date < since) return false;
  }
  return false;
}
export function markUsed(proposal) { proposal.used = true; return proposal; }
/* Every transaction type the treasury may ever send. Anything else (AccountDelete, Batch, CheckCreate, payment
   channels, NFT offers, AMM, DelegateSet, and any type added to the XRPL in future) is "forbidden". */
const KIND_BY_TYPE = { Payment: "payout", OfferCreate: "trade", OfferCancel: "other", EscrowFinish: "other", EscrowCancel: "other",
  CheckCancel: "other", NFTokenCancelOffer: "other", PaymentChannelClaim: "other",   // cleanup only (see setup time bombs)
  TrustSet: "other", SignerListSet: "signerChange", SetRegularKey: "signerChange", AccountSet: "signerChange", DepositPreauth: "signerChange" };
export const kindOf = (tx, disasterDeclaration) => {
  if (tx.TransactionType === "EscrowCreate") return tx.Destination === tx.Account ? "lock" : (disasterDeclaration ? "disasterPayout" : "payout");
  if (tx.TransactionType === "Payment") return disasterDeclaration ? "disasterPayout" : "payout";
  return KIND_BY_TYPE[tx.TransactionType] || "forbidden";
};
/* One spelling per asset: a standard 3-letter code can also be written as 40 hex digits ("USD" =
   0000000000000000000000005553440000000000). Both mean the same asset, so both map to the 3-letter form. */
const canonCurrency = c => { const m = /^0{24}([0-9A-Fa-f]{6})0{10}$/.exec(c || ""); if (!m) return c;
  const s = m[1].match(/../g).map(h => String.fromCharCode(parseInt(h, 16))).join(""); return /^[A-Za-z0-9?!@#$%^&*<>(){}[\]|]{3}$/.test(s) && s !== "XRP" ? s : c; };
export const assetKey = a => typeof a === "string" ? "XRP" : a.mpt_issuance_id ? "MPT." + a.mpt_issuance_id : canonCurrency(a.currency) + "." + a.issuer;
export const amountValue = a => typeof a === "string" ? Number(a) / 1e6 : Number(a.value);
const has = (set, x) => set instanceof Set ? set.has(x) : Array.isArray(set) && set.includes(x);
/** Create a proposal. Post { id, ... } on the ledger (e.g. a memo from the treasury or a board member). */
const proposalIdOf = (ess, reason, disasterDeclaration, createdMs) => sha256Hex(JSON.stringify(["v2", ess, reason, disasterDeclaration || "", createdMs]));   // round 85: each field is kept apart, so text can't move from one to another
const realDate = ms => Number.isSafeInteger(ms) && ms > 0;
export async function createProposal(tx, { reason, disasterDeclaration = null, nowMs = Date.now() }) {
  if (!readableText(reason)) throw new Error("every proposal needs a stated reason, in plain text (no hidden or text-reversing characters)");
  if (disasterDeclaration != null && !readableText(disasterDeclaration)) throw new Error("the disaster declaration must be plain text");
  if (!realDate(nowMs)) throw new Error("a proposal needs a real date (whole milliseconds)");
  const kind = kindOf(tx, disasterDeclaration);
  if (kind === "forbidden") throw new Error(`a ${tx.TransactionType} can never be sent from the treasury`);
  const id = await proposalIdOf(essentials(tx), reason, disasterDeclaration, nowMs);
  const p = { id, kind, essentials: essentials(tx), reason, disasterDeclaration, createdMs: nowMs, waitUntilMs: nowMs + WAITS_HOURS[kind] * 3600e3, used: false };
  proposalMemo(p);   // too long to publish? better to hear it now than after the board has read it
  return p;
}
/* What the public sees. Until round 85 the memo held only the proposal's id, so during the waiting period anyone could see
   THAT something was coming but not what: who is paid, how much, or why. Now the memo holds the whole proposal in plain
   text, and a posting only counts (proposalPostedAt) if its details add up to the id the board voted on.
   It stays on the ledger for good: keep private people's names and details out of the reason. */
const MEMO_ROOM = 1000;   // the ledger takes 1,024 bytes of memos in one transaction
const readableText = t => typeof t === "string" && t.trim().length > 0 && !/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/.test(t) && !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(t);
const only = (o, ...keys) => !!o && typeof o === "object" && Object.keys(o).length === keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(o, k));
/* two long parts are written shorter, and only when they can be turned back exactly: a signer list as "account:weight",
   and memos as their text instead of hex (which is also what makes them readable) */
function pack(tx) {
  const o = { ...tx };
  if (Array.isArray(o.SignerEntries) && o.SignerEntries.every(e => only(e, "SignerEntry") && only(e.SignerEntry, "Account", "SignerWeight") && Number.isInteger(e.SignerEntry.SignerWeight))) {
    o.signers = o.SignerEntries.map(e => e.SignerEntry.Account + ":" + e.SignerEntry.SignerWeight); delete o.SignerEntries; }
  if (Array.isArray(o.Memos) && o.Memos.every(m => { if (!only(m, "Memo") || !only(m.Memo, "MemoData")) return false; try { return xrpl.convertStringToHex(xrpl.convertHexToString(m.Memo.MemoData)) === m.Memo.MemoData; } catch (_) { return false; } })) {
    o.memos = o.Memos.map(m => xrpl.convertHexToString(m.Memo.MemoData)); delete o.Memos; }
  return o;
}
function unpack(o) {
  const tx = { ...o };
  if (Array.isArray(tx.signers)) { tx.SignerEntries = tx.signers.map(s => { const [Account, w] = String(s).split(":"); return { SignerEntry: { Account, SignerWeight: Number(w) } }; }); delete tx.signers; }
  if (Array.isArray(tx.memos)) { tx.Memos = tx.memos.map(t => ({ Memo: { MemoData: xrpl.convertStringToHex(String(t)) } })); delete tx.memos; }
  return tx;
}
const proposalText = p => JSON.stringify({ t: "gov-proposal", p: p.id, reason: p.reason, ...(p.disasterDeclaration ? { disaster: p.disasterDeclaration } : {}), tx: pack(JSON.parse(p.essentials)), made: p.createdMs });
/** Post this memo (from the treasury or a board member) to publish a proposal; its ledger time starts the wait. */
export const proposalMemo = p => {
  const hex = xrpl.convertStringToHex(proposalText(p)), over = hex.length / 2 - MEMO_ROOM;
  if (over > 0) throw new Error(`this proposal is ${over} bytes too long to publish on the ledger: shorten the reason${Array.isArray(JSON.parse(p.essentials).Memos) ? " or split the change into smaller ones" : ""}`);
  return [{ Memo: { MemoData: hex } }];
};
/** Read a posted proposal from its memo: { id, tx, reason, disasterDeclaration, createdMs, kind }, or null if it isn't one or
    its details don't add up to its id. Anyone can use this to see exactly what is waiting to happen. */
export async function readProposal(memo) {
  try {
    const data = memo.Memo.MemoData, text = xrpl.convertHexToString(data), m = JSON.parse(text);
    if (!m || m.t !== "gov-proposal" || !readableText(m.reason) || (m.disaster !== undefined && !readableText(m.disaster)) || !realDate(m.made)) return null;
    const tx = unpack(m.tx), p = { id: m.p, essentials: essentials(tx), reason: m.reason, disasterDeclaration: m.disaster ?? null, createdMs: m.made };
    // written exactly the one way this file writes it: no second "reason", no extra note beside the real one
    if (proposalText(p) !== text || await proposalIdOf(p.essentials, p.reason, p.disasterDeclaration, p.createdMs) !== p.id) return null;
    return { id: p.id, tx, reason: p.reason, disasterDeclaration: p.disasterDeclaration, createdMs: p.createdMs, kind: kindOf(tx, p.disasterDeclaration) };
  } catch (_) { return null; }
}
const postsProposal = async (x, proposalId) => { const m = memoJson(x.Memos[0]); if (!m || m.t !== "gov-proposal" || m.p !== proposalId) return false; const p = await readProposal(x.Memos[0]); return !!p && p.id === proposalId; };
/** When was this proposal posted on the ledger? (ms, from the ledger's own close time) — the ONLY trusted clock. */
/* Reads newest first, back to `sinceMs` (the proposal's creation): old spam in the history can't hide it. */
export async function proposalPostedAt(client, account, proposalId, o = {}) {
  const { pages = 100, sinceMs = 0 } = typeof o === "number" ? { pages: o } : o;
  const since = Math.floor(sinceMs / 1000) - 946684800 - 3600; let marker, found = null;
  for (let i = 0; i < pages; i++) {
    const r = await client.request({ command: "account_tx", account, limit: 200, marker });
    for (const t of r.result.transactions || []) {
      const x = t.tx_json || t.tx; if (!x) continue;
      if (sinceMs && x.date != null && x.date < since) return found;
      if (x.Account !== account || !x.Memos) continue;
      if (t.meta && t.meta.TransactionResult && t.meta.TransactionResult !== "tesSUCCESS") continue;
      try { if (x.date != null && await postsProposal(x, proposalId)) found = (x.date + 946684800) * 1000; } catch (_) {}   // keep going: the EARLIEST posting counts
    }
    marker = r.result.marker; if (!marker) break;
  }
  if (marker) {
    // outside round (Dec 22): past the read limit (strangers can fill any history), the account's own chain is read
    found = null;
    for (const t of await ownNewestOr(client, account, "history too long to find when this proposal was posted")) {
      const x = t.tx_json;
      if (sinceMs && x.date != null && x.date < since) return found;
      if (!x.Memos || t.meta.TransactionResult !== "tesSUCCESS") continue;
      try { if (x.date != null && await postsProposal(x, proposalId)) found = (x.date + 946684800) * 1000; } catch (_) { /* not a proposal memo */ }
    }
  }
  return found;
}
/** The board is whoever the LEDGER's signer list says, at board weight — never a list someone hands the gatekeeper. */
export async function boardFromLedger(client, account, boardWeight = GATE_LAYOUT.boardWeight) {
  const r = await client.request({ command: "account_info", account, signer_lists: true, ledger_index: "validated" });
  const l = (r.result.signer_lists || (r.result.account_data && r.result.account_data.signer_lists) || [])[0];
  if (!l) throw new Error("no signer list on the ledger for " + account);
  return l.SignerEntries.filter(e => e.SignerEntry.SignerWeight === boardWeight).map(e => e.SignerEntry.Account);
}
/** Votes as recorded on the ledger: only memos SENT BY each board member's own account count, oldest first. */
export async function votesFromLedger(client, boardAddresses, proposalId) {
  const out = [];
  for (const m of boardAddresses) {
    // read every page: anyone can send a member hundreds of tiny payments to push their vote off the first page
    const txs = []; let marker;
    for (let page = 0; ; page++) {
      // outside round (Dec 22): past the read limit (strangers can fill any history), the member's own chain is read
      if (page >= 25) { txs.length = 0; txs.push(...await ownNewestOr(client, m, `board member ${m}'s history is too long to read every vote`)); break; }
      let r; try { r = await client.request({ command: "account_tx", account: m, limit: 200, marker }); } catch (_) { break; }
      txs.push(...(r.result.transactions || [])); marker = r.result.marker; if (!marker) break;
    }
    for (const t of txs) {
      const x = t.tx_json || t.tx; if (!x || x.Account !== m || !x.Memos) continue;
      if (t.meta && t.meta.TransactionResult && t.meta.TransactionResult !== "tesSUCCESS") continue;
      try { const v = JSON.parse(xrpl.convertHexToString(x.Memos[0].Memo.MemoData)); if (v.t === "gov-vote" && v.p === proposalId) out.push({ member: m, proposalId, approve: v.v === 1, atMs: x.date != null ? (x.date + 946684800) * 1000 : 0, seq: Number.isInteger(x.Sequence) ? x.Sequence : null }); } catch (_) {}
    }
  }
  // oldest first. Two votes from one member inside the same ledger share a time; the account's own sequence number orders them
  return out.sort((a, b) => a.atMs - b.atMs || (a.seq ?? 0) - (b.seq ?? 0));
}
/** A vote is a ledger memo from a board member's own account; this builds it. */
export const voteMemo = (proposalId, approve) => [{ Memo: { MemoData: xrpl.convertStringToHex(JSON.stringify({ t: "gov-vote", p: proposalId, v: approve ? 1 : 0 })) } }];

/* Seats are people only if different keys control them (round 85): board accounts that share a regular key, or whose
   regular key is another member's account, are one vote. The vote that came last is kept, so sharing never helps. */
function onePerKey(votes, keys) {
  const groups = [];
  for (const v of votes) {
    const mine = new Set([v.member, keys && keys[v.member]].filter(Boolean)), hit = groups.filter(g => [...mine].some(k => g.keys.has(k)));
    const all = { keys: mine, votes: [v] };
    for (const g of hit) { for (const k of g.keys) all.keys.add(k); all.votes.push(...g.votes); groups.splice(groups.indexOf(g), 1); }
    groups.push(all);
  }
  return groups.map(g => g.votes.reduce((a, b) => ((b.atMs ?? 0) > (a.atMs ?? 0) ? b : a)));
}
/** The regular key of each account, from the ledger: { address: key or null }. An account that isn't on the ledger has none. */
export async function signerKeysFromLedger(client, accounts) {
  const out = Object.create(null);
  for (const a of accounts) {
    try { out[a] = (await client.request({ command: "account_info", account: a, ledger_index: "validated" })).result.account_data.RegularKey || null; }
    catch (e) { if (!/actNotFound|Account not found/i.test(String(e && e.data && e.data.error) + " " + String(e && e.message))) throw e; out[a] = null; }
  }
  return out;
}
/** What each gatekeeper service runs on its own. votes: [{ member, proposalId, approve }], board: [addresses]. */
/* Fail closed: a disaster's short wait applies only if the service has verified the declaration itself.
   alreadyExecuted: pass the result of executedOnLedger() so a used proposal is refused even after a restart. */
/* Nothing in the proposal record is trusted: its id is recomputed from the transaction, its kind is recomputed, and the
   waiting period starts at postedAtMs, the time the proposal appeared ON THE LEDGER (see proposalPostedAt). Each board
   member's LATEST vote counts. Every vote must carry atMs, the ledger time it was cast (votesFromLedger supplies it): a vote
   with no time can't be shown to come after the public posting or to have stayed public, so it doesn't count. Tests that
   hand votes over directly can pass opts.untimedVotes: TESTS_ONLY to get the old listed-oldest-first behaviour. */
export async function gateCheck(tx, proposal, votes, board, opts = {}) {
  const { nowMs = Date.now(), vetoed = false, disasterVerified = false, alreadyExecuted = false, postedAtMs = null } = opts;
  const reasons = [];
  if (!proposal) return { ok: false, reasons: ["no proposal for this transaction"] };
  // round 85: with a date that isn't a number every "is it too early?" question below came out "no", so the public wait was skipped
  if (!realDate(proposal.createdMs)) return { ok: false, reasons: ["the proposal's date isn't a real date"] };
  if (!Number.isFinite(nowMs) || (postedAtMs != null && !Number.isFinite(postedAtMs))) return { ok: false, reasons: ["the current time and the posting time must be real times"] };
  if (essentials(tx) !== proposal.essentials) reasons.push("transaction doesn't match the approved proposal exactly");
  const realId = await proposalIdOf(essentials(tx), proposal.reason, proposal.disasterDeclaration, proposal.createdMs);
  if (realId !== proposal.id) reasons.push("proposal record was altered (its id doesn't match its contents)");
  const kind = kindOf(tx, proposal.disasterDeclaration);
  if (kind === "forbidden") return { ok: false, reasons: [`a ${tx.TransactionType} can never be sent from the treasury`] };
  if (postedAtMs == null) reasons.push("the proposal's posting time on the ledger is required");
  const waitUntil = (postedAtMs == null ? Infinity : Math.max(postedAtMs, proposal.createdMs)) + WAITS_HOURS[kind] * 3600e3;
  if (execMemoOf(tx) !== proposal.id) reasons.push("transaction must carry exactly one exec memo naming its proposal");
  if (proposal.used || alreadyExecuted) reasons.push("proposal already used");
  if (vetoed) reasons.push("proposal was vetoed or flagged during its waiting period");
  if (postedAtMs != null && proposal.createdMs > postedAtMs + 3600e3) reasons.push("proposal is dated after it was posted (future-dated)");
  if (nowMs - proposal.createdMs > PROPOSAL_MAX_AGE_DAYS * 86400e3) reasons.push(`approval expired: proposals must be used within ${PROPOSAL_MAX_AGE_DAYS} days`);
  if (postedAtMs != null && nowMs < waitUntil) reasons.push(`waiting period not over (${Math.ceil((waitUntil - nowMs) / 3600e3)} h left)`);
  if (kind === "disasterPayout" && !disasterVerified) reasons.push("disaster declaration not verified, so the short wait doesn't apply");
  const latest = new Map(), postedFrom = postedAtMs != null ? Math.max(postedAtMs, proposal.createdMs) : null;
  let early = 0, untimed = 0; const untimedOk = opts.untimedVotes === TESTS_ONLY;
  [...votes].map((v, i) => ({ ...v, _o: v.atMs != null ? v.atMs : i, _i: i })).sort((a, b) => a._o - b._o || (a.seq ?? a._i) - (b.seq ?? b._i))
    .forEach(v => { if (v.proposalId !== proposal.id || !board.includes(v.member)) return;
      // outside review (Dec 24): a vote with no ledger time used to skip both the "cast before it was public" rule and the
      // stay-public period, silently. Now it simply doesn't count (everything else here already failed closed on missing facts)
      if (!Number.isFinite(v.atMs) && !untimedOk) { untimed++; return; }
      // (or in the same ledger, where the times are equal and the vote may well have come first: round 85)
      // a vote cast before the proposal was public was arranged out of sight: it doesn't count
      if (v.atMs != null && postedFrom != null && (v.atMs < postedFrom || v.atMs === postedAtMs)) { early++; return; }
      // two votes from one member at the same moment with nothing to order them: a yes that may have been taken back is not a yes
      const was = latest.get(v.member), tie = was && Number.isFinite(v.atMs) && was.atMs === v.atMs && (v.seq == null || was.seq == null || v.seq === was.seq);
      latest.set(v.member, { yes: v.approve === true && !(tie && !was.yes), atMs: v.atMs, seq: v.seq }); });   // only an explicit yes counts (not "no", 1, or any other truthy value)
  const yesAll = [...latest].filter(([, v]) => v.yes).map(([member, v]) => ({ ...v, member })), yesVotes = onePerKey(yesAll, opts.signerKeys), yes = yesVotes.length;
  if (yesAll.length > yes) reasons.push(`${yesAll.length - yes} approval(s) come from accounts that share a key with another approver: accounts one key controls count as one`);
  if (untimed) reasons.push(`${untimed} vote(s) carry no ledger time and don't count`);
  if (early) reasons.push(`${early} vote(s) were cast before the proposal was posted publicly and don't count`);
  if (yes < BOARD_VOTES_NEEDED[kind]) reasons.push(`board approvals ${yes} of ${BOARD_VOTES_NEEDED[kind]} needed`);
  // last-second approvals: once the deciding vote is in, the approved proposal must stay public for a while before it
  // can run (like a governance timelock), so nobody can approve and execute in the same breath
  else if (yesVotes.every(v => Number.isFinite(v.atMs))) {
    const deciding = yesVotes.map(v => v.atMs).sort((a, b) => a - b)[BOARD_VOTES_NEEDED[kind] - 1], settleMs = Math.min(24, WAITS_HOURS[kind] / 3) * 3600e3;
    if (nowMs < deciding + settleMs) reasons.push(`the approval only became final ${((nowMs - deciding) / 3600e3).toFixed(1)} h ago: approved proposals stay public ${settleMs / 3600e3} h before they can run`);
  }
  // trade values are worked out here, where waiting is allowed (live price functions read the ledger); a failure means no value
  let tradeValues = null;
  if (kind === "trade" && Object.prototype.hasOwnProperty.call(opts, "valueOf") && typeof opts.valueOf === "function") {
    try { tradeValues = { give: Number(await opts.valueOf(tx.TakerGets)), get: Number(await opts.valueOf(tx.TakerPays)) }; }
    catch (e) { tradeValues = { give: NaN, get: NaN, why: e.message }; }
  }
  reasons.push(...policyReasons(tx, kind, yes, { ...opts, disasterVerified, tradeValues }));
  return { ok: reasons.length === 0, reasons };
}


/* ---------- treasury policy ---------- */
/* Limits a deployment passes in may only TIGHTEN the defaults (Ronin, Aug 2024: a threshold left unset after an
   upgrade let withdrawals through unchecked). A blank, non-number or looser value is refused, never ignored. */
const RAISE_ONLY = new Set(["disasterVotes", "signerChangeGapDays"]);
function safeLimits(given, r) {
  const Lm = { ...SPEND_LIMITS, signerChangeGapDays: 90 };
  if (given == null) return Lm;
  if (typeof given !== "object") { r.push("limits config must be an object"); return Lm; }
  for (const k of Object.keys(given)) {
    const v = given[k];
    if (!(k in Lm)) { r.push(`unknown limit "${k}" in config`); continue; }
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) { r.push(`limit "${k}" is blank or not a number (${String(v)}): refusing`); continue; }
    if (RAISE_ONLY.has(k) ? v < Lm[k] : v > Lm[k]) { r.push(`limit "${k}" = ${v} is looser than the standard's ${Lm[k]}: config may only tighten limits`); continue; }
    Lm[k] = v;
  }
  return Lm;
}
function policyReasons(tx, kind, yes, o) {
  const r = [], Lm = safeLimits(o.limits, r);
  if (tx.Delegate) r.push("delegated transactions are never allowed from the treasury");
  for (const k of Object.getOwnPropertyNames(tx)) if (k === "__proto__" || k === "constructor" || k === "prototype") r.push(`the transaction has a field called "${k}": refused`);
  // the facts (board, votes, limits) belong to ONE treasury: refuse to sign for any other account the gatekeeper guards
  if (!o.treasury) { if (o.strict) r.push("signing needs to know which treasury this service guards"); }
  else if (tx.Account !== o.treasury) r.push(`this service guards ${o.treasury}, not ${tx.Account}`);
  // burning a leftover ticket: an AccountSet that changes nothing (held and sent later, it still changes nothing)
  const ticketBurn = tx.TransactionType === "AccountSet" && tx.TicketSequence != null && !(tx.Flags) && Object.keys(tx).every(k => ["TransactionType", "Account", "Flags", ...SIGNING_FIELDS].includes(k));
  if (tx.TicketSequence != null && !ticketBurn) r.push("tickets aren't allowed (a ticketed transaction can be held and sent much later)");
  if (tx.TransactionType === "PaymentChannelClaim" && (tx.Flags !== 0x00020000 || tx.Balance != null || tx.Amount != null || tx.Signature != null || tx.PublicKey != null))
    r.push("the treasury may only CLOSE a payment channel (no claims, renewals or amounts)");
  const settingFix = (tx.TransactionType === "DepositPreauth" && (tx.Unauthorize || tx.UnauthorizeCredentials) && !tx.Authorize && !tx.AuthorizeCredentials)
    || (tx.TransactionType === "AccountSet" && !tx.SetFlag && tx.TicketSequence == null && (tx.ClearFlag === 10 || (tx.Domain !== undefined && tx.ClearFlag == null)));
  const cleanup = ticketBurn || settingFix || ["CheckCancel", "NFTokenCancelOffer", "OfferCancel", "EscrowCancel", "PaymentChannelClaim"].includes(tx.TransactionType);
  // a transaction that removes a setup time bomb must still go through while the bomb makes everything else refuse
  r.push(...lockdownIssues(o.lockdown, o.gatekeeper, GATE_LAYOUT, { officialDomain: o.officialDomain, allowedPreauth: o.allowedPreauth }).filter(x => !(cleanup && x.startsWith(OPEN))).map(x => "treasury not locked down: " + x));
  if (o.strict && (tx.Fee == null || tx.LastLedgerSequence == null || o.currentLedger == null)) r.push("signing needs the fee, an expiry (LastLedgerSequence) and the current ledger");
  if (tx.Fee != null && !/^\d{1,12}$/.test(String(tx.Fee))) r.push(`fee ${String(tx.Fee).slice(0, 20)} isn't a plain whole number of drops`);
  else if (tx.Fee != null && !(Number(tx.Fee) <= Lm.maxFeeDrops)) r.push(`fee ${tx.Fee} drops is over the ${Lm.maxFeeDrops}-drop cap`);
  if (o.currentLedger != null && tx.LastLedgerSequence != null && tx.LastLedgerSequence > o.currentLedger + Lm.maxLedgerWindow) r.push("expires too far in the future");
  if (o.currentLedger != null && tx.LastLedgerSequence == null) r.push("must expire: LastLedgerSequence required");
  const amt = tx.Amount !== undefined ? tx.Amount : tx.DeliverMax;
  if (tx.Amount !== undefined && tx.DeliverMax !== undefined && JSON.stringify(tx.Amount) !== JSON.stringify(tx.DeliverMax)) r.push("Amount and DeliverMax disagree");
  const nowR = Math.floor((o.nowMs ?? Date.now()) / 1000) - 946684800, okCond = c => has(o.approvedConditions || [], c);
  if (tx.TransactionType === "EscrowCreate") {
    if (tx.CancelAfter == null) r.push("every treasury escrow needs a CancelAfter, so it can't be frozen forever");
    if (tx.Condition && !okCond(tx.Condition)) r.push("escrow secret (Condition) isn't one of the published custodian conditions");
    if (kind === "lock") {
      if (tx.FinishAfter == null) r.push("a ladder slice needs a FinishAfter date");
      else if (tx.FinishAfter > nowR + Lm.maxLockDays * 86400) r.push(`a ladder slice can't be locked more than ${Lm.maxLockDays} days`);
      // locking isn't stealing, but locking everything starves the treasury: no disaster could be paid
      const bal = o.spending && o.spending.balances ? Number(o.spending.balances[assetKey(tx.Amount)]) : NaN, v = amountValue(tx.Amount);
      if (!(bal > 0)) r.push("locking needs the treasury's holdings");
      else {
        if (!(v <= Lm.maxLockShare * bal)) r.push(`one slice can lock at most ${Lm.maxLockShare * 100}% of holdings`);
        const locked = o.spending.locked30d;
        if (!locked && o.strict) r.push("signing a lock needs the last 30 days of locks");
        else if (locked && !((Number(locked[assetKey(tx.Amount)]) || 0) + v <= Lm.maxLock30d * bal)) r.push(`at most ${Lm.maxLock30d * 100}% of holdings can be newly locked in 30 days`);
      }
      if (tx.CancelAfter != null && tx.FinishAfter != null && tx.CancelAfter > tx.FinishAfter + Lm.maxCancelGraceDays * 86400) r.push("cancel date is too far after the unlock date");
    }
  }
  if (tx.TransactionType === "TrustSet") {
    if (!(tx.Flags & 0x00020000) || (tx.Flags & 0x00040000)) r.push("treasury trust lines must set NoRipple (otherwise outsiders can ripple funds out through the treasury)");
    // outside review (Dec 24): the line itself was never looked at, so the gate would sign an unlimited line to any token,
    // a look-alike included. A line may only be opened to a token on the configured list (allowedTrustLines:
    // ["USD.rIssuer..."], same form as assetKey); closing a line (limit 0) is always allowed.
    const la = tx.LimitAmount, lim = la && typeof la === "object" && typeof la.value === "string" && /^\d+(\.\d+)?$/.test(la.value) ? Number(la.value) : NaN;
    if (!la || typeof la !== "object" || typeof la.currency !== "string" || typeof la.issuer !== "string" || !Number.isFinite(lim)) r.push("a trust line must state its token (currency and issuer) and a plain limit");
    else if (lim > 0 && !has(o.allowedTrustLines, assetKey(la))) r.push(`the treasury may only open trust lines to tokens on its approved list (${String(la.currency).slice(0, 40)} from ${la.issuer} isn't on it)`);
    if (tx.QualityIn != null || tx.QualityOut != null) r.push("trust line quality settings aren't allowed");
  }
  if (tx.TransactionType === "AccountSet" && tx.SetFlag === 8) r.push("DefaultRipple would let outsiders ripple funds out through the treasury");
  if (tx.TransactionType === "AccountSet" && INCOMING_ASF[tx.ClearFlag]) r.push(`turning off the ${INCOMING_ASF[tx.ClearFlag]} would let anyone flood the treasury's history`);
  if (tx.TransactionType === "AccountSet" && (tx.SetFlag === 10 || tx.NFTokenMinter !== undefined)) r.push("no outside account may mint NFTs in the treasury's name");
  if (tx.TransactionType === "AccountSet" && tx.Domain !== undefined) {
    let d = ""; try { d = xrpl.convertHexToString(tx.Domain).toLowerCase(); } catch (_) {}
    if (!o.officialDomain) r.push("a Domain change needs the organization's official domain configured to compare against");
    else if (d !== String(o.officialDomain).toLowerCase()) r.push(`the treasury's Domain must stay ${o.officialDomain}`);
  }
  const recMemo = (tx.Memos || []).some(m => memoType(m) === "gov-recipients");
  if (recMemo && (tx.TransactionType !== "AccountSet" || tx.SetFlag != null || tx.ClearFlag != null)) r.push("recipient-list changes must be a plain AccountSet (a governance change)");
  if (kind === "payout" || kind === "disasterPayout") {
    if (amt === undefined) r.push("payout has no amount");
    if (tx.SendMax != null || tx.Paths != null || tx.DeliverMin != null || (tx.Flags & 0x00020000)) r.push("payouts can't use SendMax, Paths, DeliverMin or partial payments");
    if (tx.Destination === tx.Account) r.push("a payout can't go back to the treasury itself");
    // no self-dealing: nobody who controls the treasury (board, gatekeeper, custodians) can be paid from it
    const controllers = new Set(((o.lockdown && o.lockdown.signerList && o.lockdown.signerList.SignerEntries) || []).map(e => e.SignerEntry.Account));
    if (controllers.has(tx.Destination) || tx.Destination === o.gatekeeper) r.push("payouts can't go to anyone who controls the treasury (a board member, the gatekeeper or a custodian)");
    const sp = o.spending;
    if (!sp || !sp.balances || !sp.recipients || !sp.spent30d) r.push("spending limits need holdings, 30-day outflow and approved recipients (fail closed)");
    else {
      // an approved recipient is an address, or "address:tag" for an account shared by many people (an exchange)
      if (!has(sp.recipients, tx.DestinationTag != null ? `${tx.Destination}:${tx.DestinationTag}` : tx.Destination)) r.push(`recipient ${tx.Destination}${tx.DestinationTag != null ? " with tag " + tx.DestinationTag : ""} isn't on the approved list`);
      const a = amt === undefined ? "?" : assetKey(amt), v = amt === undefined ? NaN : amountValue(amt), bal = Number(sp.balances[a]);
      if (!(bal > 0)) r.push("no known holdings of " + a);
      else if (!(v > 0)) r.push("amount must be positive");
      else {
        const dis = kind === "disasterPayout" && o.disasterVerified && yes >= Lm.disasterVotes;
        const per = dis ? Lm.disasterPerPayout : Lm.perPayout, month = dis ? Lm.disaster30d : Lm.per30d, spent = Number(sp.spent30d[a]) || 0;
        if (v > per * bal) r.push(`payout is ${(100 * v / bal).toFixed(1)}% of holdings (cap ${per * 100}%${dis ? "" : "; a verified disaster with " + Lm.disasterVotes + " votes allows " + Lm.disasterPerPayout * 100 + "%"})`);
        if (spent + v > month * bal) r.push(`30-day outflow would be ${(100 * (spent + v) / bal).toFixed(1)}% of holdings (cap ${month * 100}%)`);
      }
    }
  }
  if (kind === "trade") {
    // an own valueOf only: every JavaScript object inherits a built-in valueOf, which must never pass for an oracle
    if (!Object.prototype.hasOwnProperty.call(o, "valueOf") || typeof o.valueOf !== "function") r.push("trades need on-ledger oracle prices to check the deal");
    else { const tv = o.tradeValues || { give: Number(o.valueOf(tx.TakerGets)), get: Number(o.valueOf(tx.TakerPays)) }, give = tv.give, get = tv.get;
      if (tv.why) r.push("couldn't price this trade: " + tv.why);
      else if (!(give > 0) || !(get >= give * (1 - Lm.maxTradeLoss))) r.push(`trade gives $${give} for $${get}: worse than the oracle price allows`); }
    const quick = (tx.Flags & 0x00020000) || (tx.Flags & 0x00040000) || (tx.Expiration != null && tx.Expiration <= nowR + 3600);
    if (!quick) r.push("trades must fill now (immediate-or-cancel / fill-or-kill) or expire within an hour, so a stale price can't be filled later");
    const bal = o.spending && o.spending.balances ? Number(o.spending.balances[assetKey(tx.TakerGets)]) : NaN;
    if (!(amountValue(tx.TakerGets) <= Lm.maxTradeShare * bal)) r.push(`one trade can move at most ${Lm.maxTradeShare * 100}% of an asset's holdings`);
    // many small, slightly-bad trades add up: cap what can be traded away per asset in 30 days
    const traded = o.spending && o.spending.traded30d;
    if (!traded && o.strict) r.push("signing a trade needs the last 30 days of trades");
    else if (traded && !((Number(traded[assetKey(tx.TakerGets)]) || 0) + amountValue(tx.TakerGets) <= Lm.maxTradeMonthly * bal)) r.push(`at most ${Lm.maxTradeMonthly * 100}% of an asset's holdings can be traded away in 30 days`);
  }
  if (tx.TransactionType === "SetRegularKey" && tx.RegularKey) r.push("a regular key would bypass the board and the gatekeeper; only removing one is allowed");
  if (tx.TransactionType === "AccountSet" && tx.ClearFlag === 4) r.push("the master key can never be turned back on");
  if (tx.TransactionType === "SignerListSet") {
    r.push(...signerListIssues(tx, o.gatekeeper, o.allowedGatekeepers));
    // slow capture: at most one board seat and one custodian seat per change, and one change per 90 days
    const cur = o.lockdown && o.lockdown.signerList, by = (l, w) => new Set((l.SignerEntries || []).filter(e => e.SignerEntry.SignerWeight === w).map(e => e.SignerEntry.Account));
    if (cur) {
      const nb = by(tx, GATE_LAYOUT.boardWeight), ob = by(cur, GATE_LAYOUT.boardWeight), nr = by(tx, GATE_LAYOUT.recoveryWeight), orr = by(cur, GATE_LAYOUT.recoveryWeight);
      if ([...nb].filter(a => !ob.has(a)).length > 1) r.push("a signer change can bring in at most one new board member");
      if ([...ob].filter(a => !nb.has(a)).length > 1) r.push("a signer change can remove at most one board member");
      // Ronin 2022: one party secretly held several "independent" seats. A new member's account must not be funded by
      // anyone who already controls the treasury, nor by the same private wallet as an existing member (big shared
      // exchange wallets, listed in sharedFunders, are exempt).
      const added = [...nb, ...nr].filter(a => !ob.has(a) && !orr.has(a)), ctrl = new Set([...(cur.SignerEntries || []).map(e => e.SignerEntry.Account), o.gatekeeper]);
      for (const a of added) {
        const f = o.funders && o.funders[a];
        if (!f) { if (o.strict || o.funders) r.push(`who funded new signer ${a} is unknown`); continue; }
        if (ctrl.has(f)) r.push(`new signer ${a} was funded by ${f}, who already controls the treasury`);
        else if (!has(o.sharedFunders || [], f) && [...ob, ...orr].some(m => o.funders[m] === f)) r.push(`new signer ${a} was funded by the same private wallet (${f}) as an existing signer`);
      }
      if ([...nr].filter(a => !orr.has(a)).length > 1) r.push("a signer change can replace at most one recovery custodian");
      if ([...orr].filter(a => !nr.has(a)).length > 1) r.push("a signer change can remove at most one recovery custodian");
    } else r.push("the current signer list is needed to compare the change");
    // exception: refilling the seat of a member whose heartbeats have lapsed (read from the ledger) needn't wait
    const removed = cur ? [...by(cur, GATE_LAYOUT.boardWeight)].filter(a => !by(tx, GATE_LAYOUT.boardWeight).has(a)) : [];
    const refill = removed.length > 0 && removed.every(a => has(o.lapsedMembers || [], a));
    if (!refill && o.lastSignerChangeMs != null && (o.nowMs ?? Date.now()) - o.lastSignerChangeMs < (Lm.signerChangeGapDays || 90) * 86400e3) r.push(`only one signer change per ${Lm.signerChangeGapDays || 90} days (unless it refills the seat of a member who went silent)`);
    else if (o.lastSignerChangeMs == null && o.strict) r.push("the date of the last signer change is needed");
  }
  return r;
}
/** A new signer list must keep the approved gatekeeper, the same weights and quorum, and pass the layout audit. */
export function signerListIssues(l, gatekeeper, allowedGatekeepers = [], L = GATE_LAYOUT) {
  const r = [], E = (l.SignerEntries || []).map(e => e.SignerEntry);
  if (!E.length || l.SignerQuorum !== L.quorum) r.push(`the quorum must stay ${L.quorum}, with signers listed`);
  const gates = E.filter(e => e.SignerWeight === L.gateWeight), b = E.filter(e => e.SignerWeight === L.boardWeight), rc = E.filter(e => e.SignerWeight === L.recoveryWeight);
  const okGate = new Set([gatekeeper, ...allowedGatekeepers].filter(Boolean));
  if (gates.length !== 1 || !okGate.has(gates[0].Account)) r.push("the signer list must keep the approved gatekeeper");
  if (gates.length + b.length + rc.length !== E.length) r.push("every signer must have the board, gatekeeper or custodian weight");
  // outside review (Dec 24): seats were counted, not people. The ledger refuses a repeated signer, and so does this check now
  if (new Set(E.map(e => e.Account)).size !== E.length) r.push("the same account is listed more than once (each signer is one seat)");
  if (b.length < 5 || b.length > L.board) r.push(`the board must have 5 to ${L.board} members`);
  if (rc.length > L.recovery || auditGateLayout({ ...L, board: b.length, recovery: rc.length }).length) r.push("the new list breaks a safety promise of the layout");
  return r;
}
/** Account flags that stop strangers from touching the treasury: Deposit Authorization (only preauthorized senders),
    and no incoming NFT offers, checks, payment channels or trust lines. Without them anyone can flood its history
    with millions of entries, and the services (which must read 30 days of history) would refuse every payout. */
export const INCOMING_LOCK_FLAGS = 0x01000000 | 0x04000000 | 0x08000000 | 0x10000000 | 0x20000000;
const INCOMING_ASF = { 9: "Deposit Authorization", 12: "incoming NFT offers block", 13: "incoming checks block", 14: "incoming payment channels block", 15: "incoming trust lines block" };
/** Is the treasury locked down? state: { flags, regularKey, signerList, delegates } (see readLockdown). */
export function lockdownIssues(state, gatekeeper, L = GATE_LAYOUT, cfg = {}) {
  if (!state) return ["lockdown status unknown (read it with readLockdown)"];
  const r = [];
  if (!(state.flags & 0x00100000)) r.push("the master key is still enabled");
  if (state.regularKey) r.push("a regular key is set");
  if ((state.delegates && state.delegates.length) || (state.objects || []).some(o => o && o.LedgerEntryType === "Delegate" && o.Account === state.account))
    r.push("another account holds delegated permissions");   // also found among the treasury's own objects, in case the delegation lookup wasn't available
  if ((state.flags & INCOMING_LOCK_FLAGS) !== INCOMING_LOCK_FLAGS) r.push("strangers can still send the treasury payments, trust lines, checks, NFT offers or channels (its history could be flooded): set Deposit Authorization and the four DisallowIncoming flags");
  if (state.flags & 0x00800000) r.push("DefaultRipple is on: outsiders could ripple funds out through the treasury");
  const rip = (state.lines || []).filter(l => l.no_ripple !== true);   // a line that doesn't REPORT NoRipple counts as rippling
  if (rip.length) r.push(`${rip.length} trust line(s) without NoRipple: outsiders could ripple funds out through them`);
  if (!state.signerList) r.push("there's no signer list"); else r.push(...signerListIssues(state.signerList, gatekeeper, [], L));
  r.push(...openObjectIssues(state, gatekeeper), ...settingIssues(state, cfg));
  return r;
}
/* Account settings left behind at setup (the gate refuses to CHANGE them later, but they could already be set):
   an outside NFT minter (it could mint "official" receipts in the treasury's name), a Domain that isn't the
   organization's (donors' address checks would follow it), and pre-authorized senders nobody expected (they can flood
   the treasury's history until the services can't read it and refuse every payout).
   cfg: { officialDomain, allowedPreauth: [accounts or credential issuers] } */
function settingIssues(state, cfg) {
  const r = [];
  if (!("domain" in state) || !("nftMinter" in state)) return [OPEN + "the treasury's account settings weren't read (use readLockdown)"];
  if (state.nftMinter) r.push(OPEN + `${state.nftMinter} may mint NFTs in the treasury's name: clear the authorized minter`);
  if (!cfg.officialDomain) r.push(OPEN + "the organization's official domain isn't configured, so the treasury's Domain can't be checked");
  else if (String(state.domain || "").toLowerCase() !== String(cfg.officialDomain).toLowerCase()) r.push(OPEN + `the treasury's Domain is "${state.domain || "(none)"}", not ${cfg.officialDomain}: set it`);
  const ok = new Set(Array.isArray(cfg.allowedPreauth) ? cfg.allowedPreauth : []);
  for (const o of state.objects || []) {
    if (o.LedgerEntryType !== "DepositPreauth" || o.Account !== state.account) continue;
    if (o.Authorize && !ok.has(o.Authorize)) r.push(OPEN + `${o.Authorize} is pre-authorized to send to the treasury but isn't on the expected list: remove it`);
    for (const c of o.AuthorizeCredentials || []) { const iss = c.Credential && c.Credential.Issuer;
      if (!ok.has(iss)) r.push(OPEN + `anyone holding a credential from ${iss} may send to the treasury, and that issuer isn't on the expected list: remove it`); }
  }
  return r;
}
/* Setup time bombs (Nov 2026: a whale's multisig was taken over six minutes after it was created). While the treasury
   is being set up its master key is still on, and whatever runs the setup could leave things behind that move money
   later WITHOUT the board: a payment channel whose claims another key signs, a check or escrow payable to someone else,
   a standing DEX offer at a giveaway price, an NFT sell offer, tickets for pre-signed transactions. Run this check
   BEFORE funding the treasury: a channel's or escrow's money has already left, so only finding it first protects it.
   Each such object stops all gated activity except the transaction that removes it. */
const OPEN = "open: ";
// ledger objects a treasury can own that can't move its money on their own (trust lines, its signer list, NFT pages, ...)
const SAFE_OBJECTS = new Set(["RippleState", "SignerList", "NFTokenPage", "DirectoryNode", "DepositPreauth", "Delegate", "MPToken", "DID", "Credential", "Oracle"]);
// types handled case by case above (only some of them are a problem, e.g. a check TO the treasury is fine)
const OBJECTS_CHECKED_ABOVE = new Set(["PayChannel", "Check", "Escrow", "Offer", "NFTokenOffer", "Ticket"]);
function openObjectIssues(state, gatekeeper) {
  if (!Array.isArray(state.objects)) return [OPEN + "the treasury's open ledger objects weren't read (use readLockdown), so setup time bombs can't be ruled out"];
  const me = state.account, r = [], nowR = Math.floor(Date.now() / 1000) - 946684800;
  for (const o of state.objects) {
    const t = o.LedgerEntryType;
    if (t === "PayChannel" && o.Account === me) r.push(OPEN + `payment channel to ${o.Destination} (claims are signed by key ${String(o.PublicKey).slice(0, 10)}…, not the board): close it`);
    else if (t === "Check" && o.Account === me) r.push(OPEN + `check payable to ${o.Destination}: cancel it`);
    // a payout escrow the gatekeeper itself signed went through the board and the wait: it isn't a leftover (round 85:
    // it used to stop every other payment until it was finished)
    else if (t === "Escrow" && o.Account === me && o.Destination !== me && gatekeeper && (o.createdSigners || []).includes(gatekeeper)) continue;
    else if (t === "Escrow" && o.Account === me && o.Destination !== me) r.push(OPEN + `escrow paying ${o.Destination}: cancel it if it can be cancelled`);
    else if (t === "Offer" && o.Account === me && !(o.Expiration && o.Expiration <= nowR + 3600)) r.push(OPEN + "a standing DEX offer that anyone can fill later: cancel it");
    else if (t === "NFTokenOffer" && o.Owner === me && ((o.Flags || 0) & 1)) r.push(OPEN + `an NFT sell offer${o.Destination ? " for " + o.Destination : ""}: cancel it`);
    else if (t === "Ticket" && o.Account === me) r.push(OPEN + `ticket ${o.TicketSequence} (a transaction could have been pre-signed for it): burn it with an empty AccountSet`);
    else if (t === "NFTokenOffer" && o.Owner === me && !((o.Flags || 0) & 1)) r.push(OPEN + `an NFT buy offer (anyone holding that NFT can take ${typeof o.Amount === "string" ? Number(o.Amount) / 1e6 + " XRP" : "the offered amount"}): cancel it`);
    // anything else must be a type known to be harmless; a newer or unknown type (a Vault, a Loan, whatever a future
    // amendment adds) could move money in ways this check doesn't understand, so it's flagged, not ignored
    else if (!SAFE_OBJECTS.has(t) && !OBJECTS_CHECKED_ABOVE.has(t)) r.push(OPEN + `a ${t || "unknown"} object this check doesn't know: find out what it can do with the treasury's money before trusting the lockdown`);
  }
  return r;
}
export async function readLockdown(client, account) {
  const r = await client.request({ command: "account_info", account, signer_lists: true, ledger_index: "validated" });
  const d = r.result.account_data || {}, lists = r.result.signer_lists || d.signer_lists || [];
  let delegates = [];
  try { delegates = (await client.request({ command: "account_objects", account, type: "delegate", ledger_index: "validated" })).result.account_objects || []; }
  // only the server's exact "I don't know this type" answer means the network has no Permission Delegation; any other
  // error (a flaky server, a dropped connection) stops the check instead of being read as "no delegations"
  catch (e) { if (!/\binvalidParams\b|Invalid field 'type'/.test(e.message)) throw e; }
  const lines = []; let marker;
  for (let i = 0; i < 20; i++) { const l = await client.request({ command: "account_lines", account, limit: 400, marker, ledger_index: "validated" }); lines.push(...(l.result.lines || [])); marker = l.result.marker; if (!marker) break; }
  if (marker) throw new Error("too many trust lines on the treasury to check them all (fail closed)");
  const objects = []; marker = undefined;
  for (let i = 0; i < 20; i++) { const o = await client.request({ command: "account_objects", account, limit: 400, marker, ledger_index: "validated" }); objects.push(...(o.result.account_objects || [])); marker = o.result.marker; if (!marker) break; }
  if (marker) throw new Error("too many open ledger objects on the treasury to check them all (fail closed)");
  for (const o of objects) if (o.LedgerEntryType === "Escrow" && o.Account === account && o.Destination !== account && o.PreviousTxnID) {
    const t = (await client.request({ command: "tx", transaction: o.PreviousTxnID })).result, x = t.tx_json || t;
    if (t.validated === true && x.TransactionType === "EscrowCreate" && x.Account === account) o.createdSigners = (x.Signers || []).map(e => e.Signer.Account);
  }
  let domain = ""; try { domain = d.Domain ? xrpl.convertHexToString(d.Domain) : ""; } catch (_) { domain = "(unreadable)"; }
  return { account, flags: d.Flags || 0, regularKey: d.RegularKey || null, signerList: lists[0] || null, delegates, lines, objects, domain, nftMinter: d.NFTokenMinter || null };
}
/** A disaster declaration is checked against the transaction it is used for (which partner, which place), so a real
    declaration for one region can't be cited to pay a partner somewhere else. verify(declaration, tx) is the service's
    own check against the official source (FEMA / UN OCHA) and its list of partners serving that disaster. */
export async function verifyDisasterFor(verify, declaration, tx) {
  if (typeof verify !== "function" || !declaration || !tx) return false;
  return (await verify(declaration, tx)) === true;
}
/** Board members with no heartbeat (a "board-alive" memo sent from their OWN account) in `days` days. */
export async function lapsedMembers(client, board, treasury, nowMs = Date.now(), days = 60) {
  const since = Math.floor(nowMs / 1000) - 946684800 - days * 86400, out = [];
  for (const m of board) {
    // lapsed only if we PROVE silence: read back past the cut-off (or to the start of the history) without a heartbeat.
    // If spam makes the history too long to read, the member counts as present (spam can't fake an absence).
    let alive = false, proven = false, marker;
    for (let i = 0; i < 50 && !alive && !proven; i++) {
      const r = await client.request({ command: "account_tx", account: m, limit: 200, marker });
      for (const t of r.result.transactions || []) { const x = t.tx_json || t.tx; if (!x) continue;
        if (x.date != null && x.date < since) { proven = true; break; }
        if (x.Account !== m || (t.meta && t.meta.TransactionResult !== "tesSUCCESS")) continue;
        if ((x.Memos || []).some(mm => { const j = memoJson(mm); return j && j.t === "board-alive" && j.for === treasury; })) { alive = true; break; } }
      // a history that ends without reaching back far enough proves nothing: the member counts as present (round 85)
      marker = r.result.marker; if (!marker) { try { if (!alive && !proven) await reachesBack(client, m, r, since, "show a member's silence"); proven = true; } catch (_) { break; } }
    }
    if (!alive && !proven && marker) {
      // outside round (Dec 22): past the read limit, the member's own chain shows whether it sent a heartbeat (before,
      // a filled history kept a member counted as present for ever, so no lapsed member could be replaced). If the
      // chain can't be read either, the member still counts as present (spam can't fake an absence)
      let own = null; try { own = await ownNewestOr(client, m, "history too long"); } catch (_) { /* counts as present */ }
      if (own) { proven = true; for (const t of own) { const x = t.tx_json; if (x.date != null && x.date < since) break;
        if (t.meta.TransactionResult !== "tesSUCCESS") continue;
        if ((x.Memos || []).some(mm => { const j = memoJson(mm); return j && j.t === "board-alive" && j.for === treasury; })) { alive = true; break; } } }
    }
    if (!alive && proven) out.push(m);
  }
  return out;
}
/** Who funded (created) each account: the sender of the first payment it ever received. */
export async function fundersFromLedger(client, accounts) {
  const out = Object.create(null);
  for (const a of accounts) { try {
    const r = await client.request({ command: "account_tx", account: a, limit: 20, forward: true });
    const first = (r.result.transactions || []).map(t => t.tx_json || t.tx).find(x => x && x.TransactionType === "Payment" && x.Destination === a);
    if (first) out[a] = first.Account; } catch (_) {} }
  return out;
}
/** When did the signer list last change? From the SignerList object's last transaction (no history paging needed). */
export async function lastSignerChange(client, account) {
  const o = await client.request({ command: "account_objects", account, type: "signer_list", ledger_index: "validated" });
  const sl = (o.result.account_objects || [])[0]; if (!sl || !sl.PreviousTxnID) throw new Error("can't find the signer list's last change");
  const t = (await client.request({ command: "tx", transaction: sl.PreviousTxnID })).result, x = t.tx_json || t;
  const d = t.date ?? x.date; if (d == null) throw new Error("can't date the last signer change");
  return (d + 946684800) * 1000;
}
/** Total holdings per asset: spendable balance + amounts locked in the treasury's own escrows (the ladder). */
export async function readHoldings(client, account) {
  const out = Object.create(null), add = (k, v) => { if (v > 0) out[k] = (out[k] || 0) + v; };
  const info = await client.request({ command: "account_info", account, ledger_index: "validated" });
  add("XRP", Number(info.result.account_data.Balance) / 1e6);
  let marker;
  for (let i = 0; i < 20; i++) { const l = await client.request({ command: "account_lines", account, limit: 400, marker, ledger_index: "validated" });
    for (const x of l.result.lines || []) add(canonCurrency(x.currency) + "." + x.account, Number(x.balance)); marker = l.result.marker; if (!marker) break; }
  marker = undefined;
  for (let i = 0; i < 20; i++) { const o = await client.request({ command: "account_objects", account, type: "escrow", limit: 400, marker, ledger_index: "validated" });
    for (const e of o.result.account_objects || []) if (e.Account === account && e.Destination === account) add(assetKey(e.Amount), amountValue(e.Amount));
    marker = o.result.marker; if (!marker) break; }
  marker = undefined;   // MPT holdings live in MPToken entries
  for (let i = 0; i < 20; i++) { const o = await client.request({ command: "account_objects", account, type: "mptoken", limit: 400, marker, ledger_index: "validated" });
    for (const m of o.result.account_objects || []) if (m.Account === account) add("MPT." + m.MPTokenIssuanceID, Number(m.MPTAmount || 0));
    marker = o.result.marker; if (!marker) break; }
  return out;
}
/** Approved recipients come from the LEDGER: memos sent BY the treasury itself (so each change went through the
    board, the 7-day wait and the gatekeeper). Additions count only `coolDays` after they appear; removals at once. */
export const recipientsMemo = ({ add = [], remove = [] }) => [{ Memo: { MemoData: xrpl.convertStringToHex(JSON.stringify({ t: "gov-recipients", add, remove })) } }];
export async function recipientsFromLedger(client, treasury, { nowMs = Date.now(), coolDays = 7, pages = 20 } = {}) {
  const events = []; let marker;
  for (let i = 0; i < pages; i++) {
    const r = await client.request({ command: "account_tx", account: treasury, limit: 200, marker });
    for (const t of r.result.transactions || []) {
      const x = t.tx_json || t.tx; if (!x || x.Account !== treasury || x.date == null) continue;
      if (!t.meta || t.meta.TransactionResult !== "tesSUCCESS") continue;
      for (const m of x.Memos || []) { const j = memoJson(m); if (j && j.t === "gov-recipients") events.push({ at: (x.date + 946684800) * 1000, add: j.add || [], remove: j.remove || [] }); }
    }
    marker = r.result.marker; if (!marker) break;
  }
  if (marker) {
    // outside round (Dec 22): past the read limit (strangers can fill any history), the treasury's own chain is read,
    // so an older addition isn't simply left out
    events.length = 0;
    for (const t of await ownNewestOr(client, treasury, "the treasury's history is too long to read every recipient change")) {
      const x = t.tx_json; if (x.date == null || t.meta.TransactionResult !== "tesSUCCESS") continue;
      for (const m of x.Memos || []) { const j = memoJson(m); if (j && j.t === "gov-recipients") events.push({ at: (x.date + 946684800) * 1000, add: j.add || [], remove: j.remove || [] }); }
    }
  }
  const out = new Map();   // address -> effective time
  // the history comes newest first: turned round before sorting, so changes inside one ledger keep the order they ran in (round 85)
  for (const e of events.reverse().sort((a, b) => a.at - b.at)) { for (const a of e.add) out.set(a, e.at + coolDays * 86400e3); for (const a of e.remove) out.delete(a); }
  return new Set([...out].filter(([, at]) => at <= nowMs).map(([a]) => a));
}
/** What the treasury offered away in trades in the last `days`, per asset (an upper bound: the full offer counts). */
/* what: "trade" (OfferCreate, TakerGets) or "lock" (EscrowCreate back to the treasury, Amount). */
export async function tradedFromLedger(client, account, days = 30, nowMs = Date.now(), pages = 500, what = "trade") {
  const since = Math.floor(nowMs / 1000) - 946684800 - days * 86400, out = Object.create(null); let marker;
  for (let i = 0; i < pages; i++) {
    const r = await client.request({ command: "account_tx", account, limit: 200, marker });
    for (const t of r.result.transactions || []) {
      const x = t.tx_json || t.tx, m = t.meta || {}; if (!x) continue;
      if (x.Account === account) undated(x, "total what left the treasury"); else if (x.date == null) continue;
      if (x.date < since) return out;
      if (x.Account !== account || (m.TransactionResult && m.TransactionResult !== "tesSUCCESS")) continue;
      const a = what === "lock" ? (x.TransactionType === "EscrowCreate" && x.Destination === account ? x.Amount : null) : (x.TransactionType === "OfferCreate" ? x.TakerGets : null);
      if (a == null) continue; const k = assetKey(a); out[k] = (out[k] || 0) + amountValue(a);
    }
    marker = r.result.marker; if (!marker) { await reachesBack(client, account, r, since, `total the last ${days} days`); return out; }
  }
  // outside round (Dec 22): past the read limit (strangers can fill any history), the account's own chain is read
  const out2 = Object.create(null);
  for (const t of await ownNewestOr(client, account, "history too long to total the last " + days + " days of trades")) {
    const x = t.tx_json; undated(x, "total what left the treasury");
    if (x.date < since) return out2;
    if (t.meta.TransactionResult !== "tesSUCCESS") continue;
    const a = what === "lock" ? (x.TransactionType === "EscrowCreate" && x.Destination === account ? x.Amount : null) : (x.TransactionType === "OfferCreate" ? x.TakerGets : null);
    if (a == null) continue; const k = assetKey(a); out2[k] = (out2[k] || 0) + amountValue(a);
  }
  return out2;
}
/** Sum what left the treasury in the last `days`, per asset, from the ledger (payouts and payout escrows). */
export async function outflowFromLedger(client, account, days = 30, nowMs = Date.now(), pages = 500) {
  const since = Math.floor(nowMs / 1000) - 946684800 - days * 86400, out = Object.create(null); let marker;
  for (let i = 0; i < pages; i++) {
    const r = await client.request({ command: "account_tx", account, limit: 200, marker });
    for (const t of r.result.transactions || []) {
      const x = t.tx_json || t.tx, m = t.meta || {}; if (!x || x.Account !== account) continue;
      undated(x, "total what left the treasury");
      if (x.date < since) return out;
      if (m.TransactionResult && m.TransactionResult !== "tesSUCCESS") continue;
      const outflow = x.TransactionType === "Payment" && x.Destination !== account ? (m.delivered_amount || x.Amount || x.DeliverMax)
        : x.TransactionType === "EscrowCreate" && x.Destination !== account ? x.Amount : null;
      if (outflow && outflow !== "unavailable") { const k = assetKey(outflow); out[k] = (out[k] || 0) + amountValue(outflow); }
    }
    marker = r.result.marker; if (!marker) { await reachesBack(client, account, r, since, `total the last ${days} days`); return out; }
  }
  // outside round (Dec 22): past the read limit (strangers can fill any history), the account's own chain is read
  const out2 = Object.create(null);
  for (const t of await ownNewestOr(client, account, "history too long to total the last " + days + " days of outflows")) {
    const x = t.tx_json, m = t.meta; undated(x, "total what left the treasury");
    if (x.date < since) return out2;
    if (m.TransactionResult !== "tesSUCCESS") continue;
    const outflow = x.TransactionType === "Payment" && x.Destination !== account ? (m.delivered_amount || x.Amount || x.DeliverMax)
      : x.TransactionType === "EscrowCreate" && x.Destination !== account ? x.Amount : null;
    if (outflow && outflow !== "unavailable") { const k = assetKey(outflow); out2[k] = (out2[k] || 0) + amountValue(outflow); }
  }
  return out2;
}

/* ---------- the gatekeeper key: 2-of-3 threshold signing (FROST(Ed25519, SHA-512), RFC 9591) ----------
   Produces an ordinary Ed25519 signature that the XRPL checks like any other, but the private key never exists in
   one place. Key setup here uses a one-time dealer (do it at a public ceremony and wipe the machine; a distributed
   key generation removes even that). Math is plain BigInt, not constant-time: run services on dedicated machines. */
const P = 2n ** 255n - 19n, Lq = 2n ** 252n + 27742317777372353535851937790883648493n;
const md = (a, m = P) => { a %= m; return a < 0n ? a + m : a; };
const pw = (b, e, m = P) => { let r = 1n; b = md(b, m); while (e > 0n) { if (e & 1n) r = r * b % m; b = b * b % m; e >>= 1n; } return r; };
const inv = (a, m = P) => pw(a, m - 2n, m);
const Dc = md(-121665n * inv(121666n)), D2 = md(2n * Dc), SQRTM1 = pw(2n, (P - 1n) / 4n), ZERO = [0n, 1n, 1n, 0n];
function padd([X1, Y1, Z1, T1], [X2, Y2, Z2, T2]) {
  const A = md((Y1 - X1) * (Y2 - X2)), B = md((Y1 + X1) * (Y2 + X2)), Cc = md(T1 * D2 * T2), Dd = md(2n * Z1 * Z2);
  const E = B - A, F = Dd - Cc, G = Dd + Cc, H = B + A;
  return [md(E * F), md(G * H), md(F * G), md(E * H)];
}
function pmul(pt, k, reduce = true) { let R = ZERO, Q = pt; if (reduce) k = md(k, Lq); while (k > 0n) { if (k & 1n) R = padd(R, Q); Q = padd(Q, Q); k >>= 1n; } return R; }
const le2n = b => { let n = 0n; for (let i = b.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(b[i]); return n; };
const n2le = (n, len = 32) => { const b = new Uint8Array(len); for (let i = 0; i < len; i++) { b[i] = Number(n & 255n); n >>= 8n; } return b; };
function penc([X, Y, Z]) { const zi = inv(Z), x = md(X * zi), y = md(Y * zi), b = n2le(y); if (x & 1n) b[31] |= 0x80; return b; }
function pdec(bytes) {
  const b = Uint8Array.from(bytes); if (b.length !== 32) throw new Error("bad point");
  const sign = b[31] >> 7; b[31] &= 0x7f; const y = le2n(b); if (y >= P) throw new Error("bad point");
  const y2 = md(y * y), u = md(y2 - 1n), v = md(Dc * y2 + 1n);
  let x = md(u * pw(v, 3n) * pw(u * pw(v, 7n), (P - 5n) / 8n));
  const vx2 = md(v * x * x);
  if (vx2 === md(-u)) x = md(x * SQRTM1); else if (vx2 !== u) throw new Error("bad point");
  if (x === 0n && sign) throw new Error("bad point");
  if (Number(x & 1n) !== sign) x = md(-x);
  return [x, y, 1n, md(x * y)];
}
const BASE = pdec(fromHex("5866666666666666666666666666666666666666666666666666666666666666"));
const isIdentity = p => toHex(penc(p)) === toHex(penc(ZERO));
const goodPoint = hex => { const p = pdec(fromHex(hex)); if (isIdentity(p) || !isIdentity(pmul(p, Lq, false))) throw new Error("bad commitment point"); return p; };
const cat = (...a) => { const o = new Uint8Array(a.reduce((s, x) => s + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
const sha512 = async (...p) => new Uint8Array(await C.subtle.digest("SHA-512", cat(...p)));
const TE = s => new TextEncoder().encode(s), CTX = TE("FROST-ED25519-SHA512-v1");
const Hs = async (...p) => md(le2n(await sha512(...p)), Lq);
const randScalar = () => { const b = new Uint8Array(64); C.getRandomValues(b); return md(le2n(b), Lq) || 1n; };
const lagrange = (id, ids) => { let num = 1n, den = 1n; for (const j of ids) if (j !== id) { num = num * BigInt(j) % Lq; den = den * md(BigInt(j) - BigInt(id), Lq) % Lq; } return num * inv(den, Lq) % Lq; };
async function frostContext(gate, prepared, commits) {
  const ids = commits.map(c => c.id);
  if (new Set(ids).size !== ids.length || ids.length < gate.needed || ids.some(i => !Number.isInteger(i) || i < 1)) throw new Error("bad signer set");
  const sorted = [...commits].sort((a, b) => a.id - b.id);
  const msg = fromHex(xrpl.encodeForMultiSigning({ ...prepared, SigningPubKey: "" }, gate.address));
  const PKb = fromHex(gate.publicKey.slice(2));
  const enc = cat(...sorted.flatMap(c => [n2le(BigInt(c.id)), fromHex(c.D), fromHex(c.E)]));
  const pre = cat(PKb, await sha512(CTX, TE("msg"), msg), await sha512(CTX, TE("com"), enc));
  const rho = {}; let R = ZERO;
  for (const c of sorted) { rho[c.id] = await Hs(CTX, TE("rho"), pre, n2le(BigInt(c.id))); R = padd(R, padd(goodPoint(c.D), pmul(goodPoint(c.E), rho[c.id]))); }
  const Rb = penc(R), ch = await Hs(Rb, PKb, msg);
  return { msg, rho, Rb, ch, ids };
}
/** TESTS/DEMOS ONLY: create the gatekeeper and its 2-of-3 shares in one place (a "trusted dealer": this machine sees
    every share). For real money use DkgParticipant below so the full key never exists anywhere. */
export function createGatekeeper(services = 3, needed = 2) {
  if (!(Number.isInteger(needed) && Number.isInteger(services) && needed >= 2 && needed < services)) throw new Error("the gatekeeper must need at least 2 services and keep working with one down (e.g. 2 of 3)");
  const coeffs = Array.from({ length: needed }, randScalar);
  const publicKey = "ED" + toHex(penc(pmul(BASE, coeffs[0])));
  const shares = Array.from({ length: services }, (_, i) => { const id = BigInt(i + 1); let y = 0n, xp = 1n;
    for (const c of coeffs) { y = md(y + c * xp, Lq); xp = xp * id % Lq; }
    return { id: i + 1, secret: toHex(n2le(y)), pub: toHex(penc(pmul(BASE, y))) }; });
  coeffs.fill(0n);
  const pub = { address: xrpl.deriveAddress(publicKey), publicKey, needed, sharePubs: Object.fromEntries(shares.map(s => [s.id, s.pub])) };
  return { ...pub, public: pub, shares };
}
/* DISTRIBUTED KEY GENERATION (production setup; Multichain 2023 lesson: one machine must never see every key share).
   createGatekeeper() above is a "trusted dealer": the machine running it sees all shares and could rebuild the key.
   Use it only for tests and demos. For real money, each service runs a DkgParticipant (Pedersen DKG with a proof of
   knowledge, as in the FROST paper): every service invents its own secret polynomial, so the full key never exists
   anywhere, not even during setup.
     1. b = await p.round1()            → publish b to everyone (commitments + proof; contains no secrets)
     2. m = await p.round2(allB)        → checks every proof (blocks the "rogue key" trick); send m[j] to service j
                                           PRIVATELY (encrypted, never through the coordinator)
     3. r = await p.finish(myShares, allB) → checks each share it received against its sender's commitments
     4. dkgAgree([r of every service])  → all services must end with the same transcript and key before use */
const pneg = ([X, Y, Z, T]) => [md(-X), Y, Z, md(-T)];
const DKG_CTX = TE("XRPL-BLOCKS-FROST-DKG-v1");
async function dkgChallenge(id, C0hex, Rhex) { return Hs(DKG_CTX, n2le(BigInt(id)), fromHex(C0hex), fromHex(Rhex)); }
const evalCommit = (Cpts, x) => { let acc = ZERO, xp = 1n; for (const Ck of Cpts) { acc = padd(acc, pmul(Ck, xp)); xp = xp * BigInt(x) % Lq; } return acc; };
function checkBroadcasts(all, n, t) {
  if (!Array.isArray(all) || all.length !== n) throw new Error(`expected ${n} first-round messages, got ${Array.isArray(all) ? all.length : "none"}`);
  const ids = all.map(b => b && b.id);
  if (ids.some(i => !Number.isInteger(i) || i < 1 || i > n) || new Set(ids).size !== n) throw new Error("first-round messages must come from services 1.." + n + ", once each");
  for (const b of all) {
    if (!Array.isArray(b.C) || b.C.length !== t) throw new Error(`service ${b.id} committed to ${Array.isArray(b.C) ? b.C.length : 0} coefficients, not ${t} (would change how many services are needed)`);
    if (typeof b.R !== "string" || typeof b.mu !== "string" || !/^[0-9A-F]{64}$/i.test(b.mu)) throw new Error(`service ${b.id}: malformed proof`);
  }
  return [...all].sort((a, b) => a.id - b.id);
}
export class DkgParticipant {
  constructor(id, n = 3, t = 2) {
    if (!(Number.isInteger(n) && Number.isInteger(t) && t >= 2 && t < n)) throw new Error("need at least 2 services and to keep working with one down (e.g. 2 of 3)");
    if (!(Number.isInteger(id) && id >= 1 && id <= n)) throw new Error("service id must be 1.." + n);
    Object.assign(this, { id, n, t, stage: 0 });
  }
  /** Round 1: public commitments to my secret polynomial plus a proof that I know its constant term. */
  async round1() {
    if (this.stage !== 0) throw new Error("round1 already ran");
    this.a = Array.from({ length: this.t }, randScalar);
    const C = this.a.map(a => toHex(penc(pmul(BASE, a)))), k = randScalar(), R = toHex(penc(pmul(BASE, k)));
    const c = await dkgChallenge(this.id, C[0], R), mu = md(k + this.a[0] * c, Lq);
    this.mine = { id: this.id, C, R, mu: toHex(n2le(mu)) }; this.stage = 1;
    return JSON.parse(JSON.stringify(this.mine));
  }
  /** Round 2: check every service's proof, then compute the private share for each service (send each privately). */
  async round2(all) {
    if (this.stage !== 1) throw new Error("run round1 first (and round2 only once)");
    const sorted = checkBroadcasts(all, this.n, this.t), me = sorted.find(b => b.id === this.id);
    if (JSON.stringify(me) !== JSON.stringify(this.mine)) throw new Error("my own first-round message was altered in transit");
    for (const b of sorted) {
      const pts = b.C.map(goodPoint), R = goodPoint(b.R), mu = le2n(fromHex(b.mu));
      if (mu >= Lq) throw new Error(`service ${b.id}: malformed proof`);
      const c = await dkgChallenge(b.id, b.C[0], b.R);
      if (toHex(penc(pmul(BASE, mu))) !== toHex(penc(padd(R, pmul(pts[0], c))))) throw new Error(`service ${b.id}'s proof of knowledge fails: possible rogue-key attack; setup aborted`);
    }
    this.transcript = await sha256Hex(JSON.stringify(sorted));
    const out = {};
    for (let j = 1; j <= this.n; j++) { let y = 0n, xp = 1n; for (const a of this.a) { y = md(y + a * xp, Lq); xp = xp * BigInt(j) % Lq; } out[j] = toHex(n2le(y)); }
    this.stage = 2; return out;
  }
  /** Round 3: check the shares I received, then build my key share and the public gatekeeper description. */
  async finish(received, all) {
    if (this.stage !== 2) throw new Error("run round2 first (and finish only once)");
    const sorted = checkBroadcasts(all, this.n, this.t);
    if (await sha256Hex(JSON.stringify(sorted)) !== this.transcript) throw new Error("first-round messages changed between rounds: setup aborted");
    let secret = 0n;
    for (const b of sorted) {
      const h = received && received[b.id];
      if (typeof h !== "string" || !/^[0-9A-F]{64}$/i.test(h)) throw new Error(`no valid share from service ${b.id}`);
      const s = le2n(fromHex(h));
      if (s >= Lq || toHex(penc(pmul(BASE, s))) !== toHex(penc(evalCommit(b.C.map(goodPoint), this.id)))) throw new Error(`share from service ${b.id} doesn't match its public commitments: service ${b.id} is cheating; setup aborted`);
      secret = md(secret + s, Lq);
    }
    this.a.fill(0n); this.stage = 3;
    const allPts = sorted.map(b => b.C.map(goodPoint));
    let PK = ZERO; for (const p of allPts) PK = padd(PK, p[0]);
    if (isIdentity(PK)) throw new Error("group key is degenerate: setup aborted");
    const sharePubs = {}; for (let m = 1; m <= this.n; m++) { let acc = ZERO; for (const p of allPts) acc = padd(acc, evalCommit(p, m)); sharePubs[m] = toHex(penc(acc)); }
    const myPub = toHex(penc(pmul(BASE, secret)));
    if (myPub !== sharePubs[this.id]) throw new Error("my share doesn't match the group's commitments: setup aborted");
    const publicKey = "ED" + toHex(penc(PK)), pub = { address: xrpl.deriveAddress(publicKey), publicKey, needed: this.t, sharePubs, transcript: this.transcript };
    return { share: { id: this.id, secret: toHex(n2le(secret)), pub: myPub }, gate: { ...pub, public: pub } };
  }
}
/** Every service must report the same transcript and key before the gatekeeper is used (catches a coordinator
    that showed different first-round messages to different services). Returns the shared public description. */
export function dkgAgree(results) {
  const pubs = results.map(r => (r.gate || r).public || r.gate || r);
  if (!pubs.length || pubs.some(p => p.transcript !== pubs[0].transcript || p.publicKey !== pubs[0].publicKey || JSON.stringify(p.sharePubs) !== JSON.stringify(pubs[0].sharePubs)))
    throw new Error("services disagree about the setup (someone was shown different messages): don't use this key");
  return pubs[0];
}
/** TEST ONLY: what a cheating service would broadcast to pull off a rogue-key attack (no valid proof is possible). */
export async function dkgRogueBroadcast(id, others, t = 2) {
  let sum = ZERO; for (const b of others) sum = padd(sum, pdec(fromHex(b.C[0])));
  const X = randScalar(), C0 = padd(pmul(BASE, X), pneg(sum));
  return { id, C: [toHex(penc(C0)), ...Array.from({ length: t - 1 }, () => toHex(penc(pmul(BASE, randScalar()))))], R: toHex(penc(pmul(BASE, randScalar()))), mu: toHex(n2le(randScalar())) };
}
/** One independent gatekeeper service. It signs only what passes every check, on the exact bytes being signed. */
export const TESTS_ONLY = "TESTS ONLY: believe the coordinator";
export class GateService {
  /* After ANY restart the service waits out the expiry window (about 200 ledgers, ~13 minutes) before signing, so
     nothing it signed before the restart can still land behind its back, even if its saved log was deleted, edited
     or rolled back to an older copy. fresh: true skips the wait only for a brand-new install that never signed.
     log: the envelope from exportLog(); it is sealed with a key derived from this service's share, so edited
     amounts or erased entries are detected. It restores the 30-day spending memory. */
  /* INDEPENDENT (production): pass `client` (its own ledger connection) and `treasury`. The service then reads every
     fact itself (board, votes, posting time, lockdown, recipients, holdings, outflows, prior execution, ledger index,
     its own clock) and ignores whatever the coordinator claims. Only the proposal text and the transaction come from
     the coordinator, and both are checked against each other. Optional: valueOf (oracle prices), verifyDisaster,
     isVetoed, approvedConditions, allowedGatekeepers, limits. trustCaller: true is for tests only. */
  constructor(share, gate, { name, log, fresh = false, client, treasury, networkId, officialDomain, allowedPreauth, allowedTrustLines, sharedFunders, valueOf, verifyDisaster, isVetoed, approvedConditions, allowedGatekeepers, limits, trustCaller = false } = {}) {
    this.id = share.id; this.secret = le2n(fromHex(share.secret)); this.gate = gate.public || gate; this.name = name || "service " + share.id;
    this.nonces = new Map(); this.nonceAt = new Map(); this.log = []; this.saved = log && !Array.isArray(log) ? log : null; this.warmFrom = fresh ? -Infinity : null;
    Object.assign(this, { client, treasury, networkId, officialDomain, allowedPreauth, allowedTrustLines, sharedFunders, valueOf, verifyDisaster, isVetoed, approvedConditions, allowedGatekeepers, limits, trustCaller });
    if (client && (!treasury || networkId == null)) throw new Error("an independent service needs the treasury address and the network it serves (networkId: 0 = mainnet)");
    // test mode believes whatever the coordinator says (Zodiac Roles, Nov 2026: one key with an overly broad policy moved
    // $6.45M with no owner signing). It must be asked for by name, never switched on with a stray `true`.
    if (trustCaller && trustCaller !== TESTS_ONLY) throw new Error(`trustCaller makes this service believe whatever the coordinator claims; it can only be set to the string "${TESTS_ONLY}"`);
    if (trustCaller && client) throw new Error("a service with its own ledger connection can't also trust the coordinator");
  }
  async logKey() { return C.subtle.importKey("raw", await C.subtle.digest("SHA-256", TE("gate-log|" + this.id + "|" + this.secret.toString(16))), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]); }
  /** Sealed copy of what this service has signed: save it after every signature, pass it back as `log` on restart. */
  async exportLog() { const body = JSON.stringify({ id: this.id, entries: this.log });
    return { v: 1, id: this.id, entries: JSON.parse(JSON.stringify(this.log)), mac: toHex(new Uint8Array(await C.subtle.sign("HMAC", await this.logKey(), TE(body)))) }; }
  async restoreLog() {
    const s = this.saved; this.saved = null;
    const ok = s && s.id === this.id && Array.isArray(s.entries) && typeof s.mac === "string" && /^[0-9A-F]+$/i.test(s.mac) && s.mac.length % 2 === 0 &&
      await C.subtle.verify("HMAC", await this.logKey(), fromHex(s.mac), TE(JSON.stringify({ id: this.id, entries: s.entries })));
    if (!ok) throw new Error(`${this.name}: saved log failed its integrity check (edited or forged): not restored`);
    this.log = s.entries;
  }
  /** Everything gateCheck needs, read from the ledger by this service alone. */
  async readFacts(proposal, prepared) {
    const c = this.client, tr = this.treasury;
    // right network? (a signature made on Testnet could otherwise be replayed on mainnet, and vice versa)
    const net = ((await c.request({ command: "server_info" })).result.info || {}).network_id;
    if ((net ?? null) !== this.networkId) throw new Error(`${this.name}: connected to network ${net ?? "unknown"}, but serves network ${this.networkId}`);
    // the clock is the LEDGER's close time, not this machine's (a spoofed machine clock can't skip a waiting period)
    const led = (await c.request({ command: "ledger", ledger_index: "validated" })).result, nowMs = ((led.ledger || led).close_time + 946684800) * 1000;
    if (!(nowMs > 0)) throw new Error(`${this.name}: can't read the ledger's clock`);
    if (Math.abs(Date.now() - nowMs) > 3600e3) throw new Error(`${this.name}: this machine's clock is off by more than an hour from the ledger: refusing`);
    const currentLedger = await c.getLedgerIndex(), board = await boardFromLedger(c, tr);
    const votes = await votesFromLedger(c, board, proposal.id);
    let postedAtMs = null;
    for (const a of [tr, ...board]) { const t = await proposalPostedAt(c, a, proposal.id, { sinceMs: proposal.createdMs }); if (t != null && (postedAtMs == null || t < postedAtMs)) postedAtMs = t; }
    const spending = { balances: await readHoldings(c, tr), spent30d: await outflowFromLedger(c, tr, 30, nowMs), traded30d: await tradedFromLedger(c, tr, 30, nowMs), locked30d: await tradedFromLedger(c, tr, 30, nowMs, 500, "lock"), recipients: await recipientsFromLedger(c, tr, { nowMs }) };
    return { board, votes, opts: { signerKeys: await signerKeysFromLedger(c, board), treasury: tr, nowMs, currentLedger, postedAtMs, spending, lockdown: await readLockdown(c, tr), lastSignerChangeMs: await lastSignerChange(c, tr), lapsedMembers: await lapsedMembers(c, board, tr, nowMs), officialDomain: this.officialDomain, allowedPreauth: this.allowedPreauth || [],
      sharedFunders: this.sharedFunders || [], funders: prepared && prepared.TransactionType === "SignerListSet"
        ? await fundersFromLedger(c, [...new Set([...(prepared.SignerEntries || []), ...((await readLockdown(c, tr)).signerList || {}).SignerEntries || []].map(e => e.SignerEntry.Account))]) : undefined,
      alreadyExecuted: await executedOnLedger(c, tr, proposal.id, { sinceMs: Math.min(proposal.createdMs, nowMs) - 86400e3 }),
      disasterVerified: proposal.disasterDeclaration ? await verifyDisasterFor(this.verifyDisaster, proposal.disasterDeclaration, prepared) : false,
      vetoed: this.isVetoed ? !!(await this.isVetoed(proposal)) : false,
      valueOf: this.valueOf, approvedConditions: this.approvedConditions, allowedGatekeepers: this.allowedGatekeepers, allowedTrustLines: this.allowedTrustLines, limits: this.limits } };
  }
  /** Round 1: a fresh one-time nonce pair. Publish { id, key, D, E } to the coordinator. */
  commit() { const d = randScalar(), e = randScalar(), key = toHex(n2le(randScalar())), now = Date.now();
    // bounded memory. Outside review (Dec 24): a full pool used to push out the OLDEST nonce, so 256 extra requests could
    // knock out a signing round that was still waiting. Now only nonces past their 5-minute life are dropped, and a full
    // pool refuses new requests instead: a flood can delay new rounds for a few minutes but can't cancel one in progress.
    for (const [k, v] of this.nonces) if (now - (this.nonceAt.get(k) || 0) > 300e3 || now < (this.nonceAt.get(k) || 0)) { v.fill(0n); this.nonces.delete(k); this.nonceAt.delete(k); }
    if (this.nonces.size >= 256) throw new Error(`${this.name}: too many signing rounds are waiting; try again in a few minutes`);
    this.nonces.set(key, [d, e]); this.nonceAt.set(key, now); return { id: this.id, key, D: toHex(penc(pmul(BASE, d))), E: toHex(penc(pmul(BASE, e))) }; }
  /** Round 2: check everything, then return this service's piece of the signature. */
  /* One request at a time: two requests arriving together must not both pass the limits before either is written
     down (a race), so each waits for the one before it to finish. */
  signShare(prepared, commits, ctx = {}) {
    // private copies, taken the instant the request arrives: nobody holding the originals can edit what this service
    // checks or signs while it works (Radiant 2024 / Bybit 2025: the transaction was swapped between check and signing)
    prepared = structuredClone(prepared); commits = structuredClone(commits);
    if (ctx && ctx.proposal) ctx = { ...ctx, proposal: structuredClone(ctx.proposal), votes: ctx.votes && structuredClone(ctx.votes), board: ctx.board && structuredClone(ctx.board) };
    const run = (this._lock || Promise.resolve()).then(() => this._signShareOne(prepared, commits, ctx));
    this._lock = run.catch(() => {});
    return run;
  }
  async _signShareOne(prepared, commits, ctx = {}) {
    let { proposal, votes, board, opts = {} } = ctx;
    if (!proposal) throw new Error(`${this.name}: no proposal`);
    if (this.saved) await this.restoreLog();
    if (this.client) ({ votes, board, opts } = await this.readFacts(proposal, prepared));   // the coordinator's claims are ignored
    else if (!this.trustCaller) throw new Error(`${this.name}: needs its own ledger connection (client + treasury) to check the facts itself`);
    const mine = commits.find(c => c.id === this.id); if (!mine) throw new Error(`${this.name}: my commitment isn't in the list`);
    const n = this.nonces.get(mine.key); this.nonces.delete(mine.key); this.nonceAt.delete(mine.key);   // burned now, even if anything below refuses
    if (!n) throw new Error(`${this.name}: unknown or already-used nonce, refused`);
    if (mine.D !== toHex(penc(pmul(BASE, n[0]))) || mine.E !== toHex(penc(pmul(BASE, n[1])))) throw new Error(`${this.name}: my commitment was altered`);
    const now = opts.nowMs ?? Date.now(), cur = opts.currentLedger, txKey = xrpl.encodeForMultiSigning({ ...prepared, SigningPubKey: "" }, this.gate.address);
    if (cur == null) throw new Error(`${this.name}: needs the current validated ledger index`);
    if (commits.some(c => !this.gate.sharePubs[c.id]) || commits.length > Object.keys(this.gate.sharePubs).length) throw new Error(`${this.name}: commitment from an unknown service`);
    if (this.warmFrom === null) this.warmFrom = cur;
    const win = Math.min(SPEND_LIMITS.maxLedgerWindow, Number((opts.limits || {}).maxLedgerWindow) > 0 ? Number(opts.limits.maxLedgerWindow) : Infinity);
    if (cur <= this.warmFrom + win) throw new Error(`${this.name}: just restarted; waiting ${this.warmFrom + win - cur + 1} more ledgers so nothing signed before can still land`);
    this.log = this.log.filter(e => now - e.atMs < 31 * 86400e3);
    const pid = proposal && proposal.id;
    if (this.log.some(e => e.proposalId === pid && e.txKey !== txKey && e.lastLedger >= cur)) throw new Error(`${this.name}: this proposal was already signed as another transaction that can still land`);
    const same = this.log.find(e => e.txKey === txKey);
    let spending = opts.spending;
    if (spending && spending.spent30d) {   // what I signed that the ledger may not show yet counts against the caps
      // max(ledger total, my settled log) + my still-pending signatures: spam that hides history from the ledger reader
      // can't hide what this service itself signed, and nothing leaves the treasury without the gatekeeper
      const settled = Object.create(null), pending = Object.create(null), merged = Object.create(null);
      for (const e of this.log) if (e.asset && e !== same && now - e.atMs < 30 * 86400e3) { const b = e.lastLedger >= cur ? pending : settled; b[e.asset] = (b[e.asset] || 0) + e.value; }
      for (const k of new Set([...Object.keys(spending.spent30d), ...Object.keys(settled), ...Object.keys(pending)]))
        merged[k] = Math.max(Number(spending.spent30d[k]) || 0, settled[k] || 0) + (pending[k] || 0);
      const fold = (field, valueField, base) => { const st = Object.create(null), pd = Object.create(null), out = Object.create(null);
        for (const e of this.log) if (e[field] && e !== same && now - e.atMs < 30 * 86400e3) { const b = e.lastLedger >= cur ? pd : st; b[e[field]] = (b[e[field]] || 0) + e[valueField]; }
        for (const k of new Set([...Object.keys(base || {}), ...Object.keys(st), ...Object.keys(pd)])) out[k] = Math.max(Number((base || {})[k]) || 0, st[k] || 0) + (pd[k] || 0);
        return base || Object.keys(out).length ? out : undefined; };
      const traded30d = fold("trade", "tradeValue", spending.traded30d), locked30d = fold("lock", "lockValue", spending.locked30d);
      spending = { ...spending, spent30d: merged, ...(traded30d ? { traded30d } : {}), ...(locked30d ? { locked30d } : {}) };
    }
    const r = await gateCheck(prepared, proposal, votes, board, { ...opts, spending, strict: true, gatekeeper: this.gate.address });
    if (!r.ok) throw new Error(`${this.name} refused: ${r.reasons.join("; ")}`);
    const f = await frostContext(this.gate, prepared, commits);
    const z = md(n[0] + n[1] * f.rho[this.id] + lagrange(this.id, f.ids) * this.secret % Lq * f.ch, Lq);
    n.fill(0n);
    const outflow = prepared.TransactionType === "Payment" || (prepared.TransactionType === "EscrowCreate" && prepared.Destination !== prepared.Account);
    const amt = prepared.Amount !== undefined ? prepared.Amount : prepared.DeliverMax;
    const isTrade = prepared.TransactionType === "OfferCreate";
    if (!same) this.log.push({ proposalId: pid, txKey, lastLedger: prepared.LastLedgerSequence, atMs: now, asset: outflow ? assetKey(amt) : null, value: outflow ? amountValue(amt) : 0,
      trade: isTrade ? assetKey(prepared.TakerGets) : null, tradeValue: isTrade ? amountValue(prepared.TakerGets) : 0,
      lock: prepared.TransactionType === "EscrowCreate" && prepared.Destination === prepared.Account ? assetKey(prepared.Amount) : null,
      lockValue: prepared.TransactionType === "EscrowCreate" && prepared.Destination === prepared.Account ? amountValue(prepared.Amount) : 0 });
    return { id: this.id, z: toHex(n2le(z)) };
  }
}
/** Coordinator: combine the services' pieces into the gatekeeper's Signer entry. Checks every piece. */
export async function aggregateGateSignature(prepared, commits, sigShares, gate) {
  gate = gate.public || gate;
  const f = await frostContext(gate, prepared, commits), PK = pdec(fromHex(gate.publicKey.slice(2)));
  let z = 0n;
  for (const c of commits) {
    const s = sigShares.find(x => x.id === c.id); if (!s) throw new Error(`missing signature piece from service ${c.id}`);
    const zi = le2n(fromHex(s.z)); if (zi >= Lq) throw new Error(`bad signature piece from service ${c.id}`);
    const lhs = pmul(BASE, zi), rhs = padd(padd(goodPoint(c.D), pmul(goodPoint(c.E), f.rho[c.id])), pmul(pdec(fromHex(gate.sharePubs[c.id])), f.ch * lagrange(c.id, f.ids) % Lq));
    if (toHex(penc(lhs)) !== toHex(penc(rhs))) throw new Error(`signature piece from service ${c.id} doesn't match this transaction`);
    z = md(z + zi, Lq);
  }
  if (toHex(penc(pmul(BASE, z))) !== toHex(penc(padd(pdec(f.Rb), pmul(PK, f.ch))))) throw new Error("combined gatekeeper signature doesn't verify");
  return { Account: gate.address, SigningPubKey: gate.publicKey, TxnSignature: toHex(cat(f.Rb, n2le(z))) };
}
function* groups(arr, k, s = 0, pick = []) { if (pick.length === k) { yield pick; return; } for (let i = s; i < arr.length; i++) yield* groups(arr, k, i + 1, [...pick, arr[i]]); }
/* A server's first answer to a submit is only a forecast: the transaction can still fail, or still go through after
   a "try again" answer. Only the validated ledger's answer counts. Returns the validated result code, or
   "tefMAX_LEDGER" once the transaction's last ledger has passed without it; throws (unknownOutcome) if neither can
   be established, with the hash to look up. */
async function finalOutcome(client, hash, lastLedger, { tries = 40, waitMs = 1000 } = {}) {
  // the search is limited to the ledgers it can be in, so the server says whether it has them all: if it has dropped
  // some, "not found" is not an answer (round 85)
  let gap = false;
  const range = Number.isSafeInteger(lastLedger) ? { min_ledger: Math.max(1, lastLedger - SPEND_LIMITS.maxLedgerWindow - 20), max_ledger: lastLedger } : {};
  const look = async () => { gap = false; try { const t = await client.request({ command: "tx", transaction: hash, ...range });
    if (t && t.result && t.result.validated === true && t.result.meta && typeof t.result.meta.TransactionResult === "string") return t.result.meta.TransactionResult; } catch (x) { gap = !!(x && x.data && x.data.searched_all === false); } return null; };
  for (let i = 0; i < tries; i++) {
    const code = await look(); if (code) return code;
    try { const l = await client.request({ command: "ledger", ledger_index: "validated" }), idx = Number(l.result.ledger_index ?? (l.result.ledger && l.result.ledger.ledger_index));
      if (l.result.validated === true && Number.isSafeInteger(lastLedger) && Number.isSafeInteger(idx) && idx > lastLedger) { const late = await look(); if (late) return late; if (!gap) return "tefMAX_LEDGER"; } } catch (_) {}
    await new Promise(r => setTimeout(r, waitMs));
  }
  const e = new Error(`submitted but not yet validated: ${hash} (it may or may not have gone through: look it up before retrying)`); e.unknownOutcome = true; e.hash = hash; throw e;
}
/** Is a server's first answer a refusal that can't turn into success later? (tefALREADY means it is already in.) */
const refusedForGood = code => typeof code === "string" && /^(tem|tef|tel)/.test(code) && code !== "tefALREADY";
/** Full release: board signatures + the gatekeeper's threshold signature, combined and submitted.
    services: GateService objects (or remote stubs with the same commit/signShare); ctx: { proposal, votes, board, opts }
    that each service checks for itself. Tries every group of services, so one offline or corrupt service can't block. */
export async function submitGated(client, tx, boardWallets, services, gate, ctx) {
  if (!tx.Memos) throw new Error("use withProposal(tx, proposal) so the transaction names its proposal");
  if (!ctx || !ctx.proposal) throw new Error("pass { proposal, votes, board, opts } so each service can check the transaction");
  gate = gate.public || gate;
  const prepared = { ...(await client.autofill(tx, boardWallets.length + 1)), SigningPubKey: "" };
  const opts = { ...(ctx.opts || {}) };
  if (opts.currentLedger == null) opts.currentLedger = await client.getLedgerIndex();
  // every call to a service has a time limit, so one silent or very slow service can't stall the release: the next
  // group is tried instead. Each failure is recorded against the service that caused it, so the board knows which to fix.
  const timeoutMs = ctx.timeoutMs ?? 30000;
  const limit = (p, sid, what) => Promise.race([Promise.resolve(p), new Promise((_, no) => setTimeout(() => no(Object.assign(new Error(`service ${sid} didn't answer ${what} within ${timeoutMs / 1000}s (offline or stalling)`), { sid })), timeoutMs))]);
  let signer = null; const blame = new Map();
  for (const g of groups(services, gate.needed)) {
    let sid = null;
    try { const commits = [];
      for (const s of g) { sid = s.id; commits.push(await limit(s.commit(), s.id, "with its commitment")); }
      const pieces = [];
      for (const s of g) { sid = s.id; pieces.push(await limit(s.signShare(prepared, commits, { ...ctx, opts }), s.id, "with its signature piece")); }
      sid = null; signer = await aggregateGateSignature(prepared, commits, pieces, gate); break; }
    catch (e) { const m = /service (\d+)/.exec(e.message), who = e.sid ?? (m ? Number(m[1]) : sid);
      if (who != null && !blame.has(who)) blame.set(who, e.message.replace(/^service \d+ /, "")); }
  }
  if (!signer) throw new Error("gatekeeper didn't sign. " + ([...blame].map(([id, m]) => `Service ${id}: ${m}`).join("; ") || "no service available"));
  if (blame.size) ctx.onServiceProblem && ctx.onServiceProblem([...blame].map(([id, message]) => ({ id, message })));   // released, but tell someone
  const blob = xrpl.multisign([...boardWallets.map(w => w.sign(prepared, true).tx_blob), xrpl.encode({ ...prepared, Signers: [{ Signer: signer }] })]);
  // "ok" means a validated ledger shows the release succeeded, never just that a server accepted it for later
  const hash = xrpl.hashes.hashSignedTx(blob);
  // the caller can save this before anything is sent: { hash, blob, lastLedger } (round 85)
  if (ctx.onSigned) await ctx.onSigned({ hash, blob, lastLedger: prepared.LastLedgerSequence });
  // a dropped connection says nothing about the release: its real outcome is looked up like any other
  let first = null; try { const r = await client.submit(blob); first = r && r.result && r.result.engine_result; } catch (_) { /* looked up below */ }
  if (refusedForGood(first)) return { ok: false, refused: first };
  const code = await finalOutcome(client, hash, prepared.LastLedgerSequence, ctx.confirm);
  return code === "tesSUCCESS" ? { ok: true, hash, validated: true } : { ok: false, refused: code, hash };
}

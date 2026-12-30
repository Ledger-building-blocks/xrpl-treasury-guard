/* Board multi-signing (SignerListSet)
   Puts an M-of-N signer list on a treasury wallet so no single person can move money.
   Includes the succession step: replacing a departing member's key with a new SignerListSet,
   which itself needs a quorum of the current signers. Production: disable the master key afterwards.

   Succession and recovery (weighted signer list, defaults below):
   - 5 board keys, weight 3 each; 3 sealed recovery keys held by independent custodians, weight 2 each; quorum 9.
   - Normal: any 3 board members (9). Two board members alone can't (6).
   - Three board members gone at once: 2 board + 2 recovery (10), or 1 board + 3 recovery (9), can sign a new list.
   - Recovery custodians alone can never move money (3 × 2 = 6 < 9), and neither can 2 board + 1 recovery (8).
   - Every board member proves they still hold their key with a heartbeat every 30 days; two missed heartbeats
     start a replacement, which the remaining signers must complete within 7 days.
   - Any transaction signed by a recovery key should trigger a public alert (e.g. Ledger Watch). */
// SPDX-License-Identifier: Apache-2.0
// Part of XRPL Building Blocks (open tools for transparent organizations on the XRP Ledger). Standalone: copy this one file.
// Needs: npm install xrpl   (tested with xrpl 5.4.0). Works in Node 18+ and modern browsers.
import * as xrpl from "xrpl";
import { ownNewestOr } from "./own-newest.js";

/** Most a transaction may pay in fees (0.5 XRP); normal fees are about 0.00001 XRP. */
export const MAX_FEE_DROPS = 500000;
/* An error from a submit is only a claim about what happened. Before anyone retries a payment, the validated ledger is
   asked about this exact transaction. Found there: that result is the answer, whatever the error said (the xrpl
   library reports "LastLedgerSequence passed" without looking the transaction up, and it can have landed in the very
   last ledger it was allowed in). Not found, and a validated ledger is already past its last ledger: it can never
   apply (e.notApplied). Anything else is unknown,
   and says so with the hash to look up. */
async function afterError(client, hash, lastLedger, e) {
  const look = async () => { try { const t = await client.request({ command: "tx", transaction: hash });
    if (t && t.result && t.result.validated === true && t.result.meta && typeof t.result.meta.TransactionResult === "string") return { result: { ...t.result, hash } }; } catch (x) { if (/txnNotFound/i.test(String(x && x.data && x.data.error) + " " + String(x && x.message))) return null; } return { unsure: true }; };   // a failed lookup is not "not found" (round 85)
  const found = await look(); if (found && found.result) return found;
  // "malformed" (tem) is one server's word, and it could have passed the transaction on before saying it. So the answer is
  // waited for: once the last ledger it was allowed in has gone by (about a minute), the ledger itself says (round 85)
  const refused = /(^|[^A-Za-z])tem[A-Z_]{3,}\b/.test(String(e.message)), wait = () => typeof client.pause === "function" ? client.pause(3000) : new Promise(r => setTimeout(r, 3000));
  let passed = false;
  for (let i = 0; ; i++) {
    try { const l = await client.request({ command: "ledger", ledger_index: "validated" }), idx = Number(l.result.ledger_index ?? (l.result.ledger && l.result.ledger.ledger_index));
      passed = l.result.validated === true && Number.isSafeInteger(lastLedger) && Number.isSafeInteger(idx) && idx > lastLedger; } catch (_) { /* can't tell */ }
    if (passed || !refused || i >= 60) break;
    await wait();
  }
  if (passed) { const late = await look(); if (late && late.result) return late; if (!late) { e.notApplied = true; throw e; } }
  e.unknownOutcome = true; e.hash = hash;
  e.message += ` (transaction ${hash} may or may not have gone through: look it up before retrying)`; throw e;
}
/** Autofill, sign, submit and wait; throws unless the result is tesSUCCESS. */
async function submit(client, wallet, tx) {
  const prepared = await client.autofill(tx);
  // a congested network or a lying server can ask for a huge fee: refuse above the limit instead of paying it
  if (!(/^\d{1,12}$/.test(String(prepared.Fee)) && Number(prepared.Fee) <= MAX_FEE_DROPS)) throw new Error(`fee ${prepared.Fee} drops is above the ${MAX_FEE_DROPS}-drop limit: the network is congested or the server is misbehaving; try again later`);
  const signed = wallet.sign(prepared);
  let res;
  try { res = await client.submitAndWait(signed.tx_blob); }
  catch (e) { res = await afterError(client, signed.hash, prepared.LastLedgerSequence, e); }   // an error is only a claim: ask the validated ledger
  if (!res || !res.result || res.result.validated !== true || !res.result.meta) {   // not from a validated ledger: not final
    const e = new Error(`transaction ${signed.hash} has no validated result yet (it may or may not have gone through: look it up before retrying)`); e.unknownOutcome = true; e.hash = signed.hash; throw e; }
  const code = res.result.meta.TransactionResult;
  if (code !== "tesSUCCESS") throw new Error(code);
  return res.result;
}
export const ASF_DISABLE_MASTER = 4;

export async function setSignerList(client, treasuryWallet, signerAddresses, quorum) {
  checkPlainQuorum(signerAddresses, quorum);
  return (await submit(client, treasuryWallet, { TransactionType: "SignerListSet", Account: treasuryWallet.address, SignerQuorum: quorum,
    SignerEntries: signerAddresses.map(a => ({ SignerEntry: { Account: a, SignerWeight: 1 } })) })).hash;
}
/* A server's first answer to a submit is only a forecast: the transaction can still fail, or still go through after
   a "try again" answer. Only the validated ledger's answer counts. Returns the validated result code, or
   "tefMAX_LEDGER" once the transaction's last ledger has passed without it; throws (unknownOutcome) if neither can
   be established, with the hash to look up. */
async function finalOutcome(client, hash, lastLedger, { tries = 40, waitMs = 1000 } = {}) {
  const look = async () => { try { const t = await client.request({ command: "tx", transaction: hash });
    if (t && t.result && t.result.validated === true && t.result.meta && typeof t.result.meta.TransactionResult === "string") return t.result.meta.TransactionResult; } catch (_) {} return null; };
  for (let i = 0; i < tries; i++) {
    const code = await look(); if (code) return code;
    try { const l = await client.request({ command: "ledger", ledger_index: "validated" }), idx = Number(l.result.ledger_index ?? (l.result.ledger && l.result.ledger.ledger_index));
      if (l.result.validated === true && Number.isSafeInteger(lastLedger) && Number.isSafeInteger(idx) && idx > lastLedger) return (await look()) || "tefMAX_LEDGER"; } catch (_) {}
    await new Promise(r => setTimeout(r, waitMs));
  }
  const e = new Error(`submitted but not yet validated: ${hash} (it may or may not have gone through: look it up before retrying)`); e.unknownOutcome = true; e.hash = hash; throw e;
}
/** Is a server's first answer a refusal that can't turn into success later? (tefALREADY means it is already in.) */
const refusedForGood = code => typeof code === "string" && /^(tem|tef|tel)/.test(code) && code !== "tefALREADY";
/** Build any transaction for the treasury, collect signatures from the given signer wallets, submit.
    Returns { hash } only once a validated ledger shows success, or { refused } when the ledger turns it down for good. */
export async function multisignAndSubmit(client, tx, signerWallets, { confirm } = {}) {
  const prepared = await client.autofill(tx, signerWallets.length);
  const blob = xrpl.multisign(signerWallets.map(w => w.sign(prepared, true).tx_blob));
  const h = xrpl.hashes.hashSignedTx(blob);
  const r = await client.submit(blob), first = r && r.result && r.result.engine_result;
  if (refusedForGood(first)) return { refused: first };
  const code = await finalOutcome(client, h, prepared.LastLedgerSequence, confirm);
  if (code === "tefMAX_LEDGER") return { refused: code, hash: h };
  if (code !== "tesSUCCESS") throw new Error(code);
  return { hash: h };
}
/** Board change: current signers (a quorum) approve a new signer list. */
/* A plain (equal-weight) list must need a majority: a quorum of 1 or 2 out of many lets one or two keys move everything. */
const checkPlainQuorum = (n, quorum) => { if (new Set(n).size !== n.length) throw new Error("a key can't appear twice");
  if (!(Number.isInteger(quorum) && quorum > n.length / 2 && quorum <= n.length && quorum >= 2)) throw new Error(`quorum ${quorum} of ${n.length} isn't a majority of at least 2`); };
export async function replaceSigner(client, treasuryAddress, currentSigners, newAddresses, quorum) {
  checkPlainQuorum(newAddresses, quorum);
  return multisignAndSubmit(client, { TransactionType: "SignerListSet", Account: treasuryAddress, SignerQuorum: quorum,
    SignerEntries: newAddresses.map(a => ({ SignerEntry: { Account: a, SignerWeight: 1 } })) }, currentSigners);
}
/** After the signer list is set: turn off the treasury's own key so only the board can move money. */
export async function disableMasterKey(client, treasuryWallet) {
  return (await submit(client, treasuryWallet, { TransactionType: "AccountSet", Account: treasuryWallet.address, SetFlag: ASF_DISABLE_MASTER })).hash;
}

/* ---------------- succession & recovery ---------------- */
export const SUCCESSION_DEFAULTS = { boardWeight: 3, recoveryWeight: 2, quorum: 9, heartbeatDays: 30, missedBeforeReplace: 2, replaceWithinDays: 7 };

/** Signer entries for a board plus sealed recovery keys (XRPL allows up to 32 entries). */
export function buildSignerEntries({ board, recovery = [] }, o = SUCCESSION_DEFAULTS) {
  const all = [...board.map(a => ({ a, w: o.boardWeight })), ...recovery.map(a => ({ a, w: o.recoveryWeight }))];
  if (new Set(all.map(x => x.a)).size !== all.length) throw new Error("a key can't appear twice in the signer list");
  if (all.length > 32) throw new Error("XRPL allows at most 32 signers");
  // outside review (Dec 24): any quorum was accepted here. A quorum the recovery keys could reach alone broke this
  // file's main promise, and one the whole list couldn't reach built a treasury nobody could ever sign for.
  const whole = w => Number.isInteger(w) && w >= 1 && w <= 65535;
  if (!whole(o.boardWeight) || (recovery.length && !whole(o.recoveryWeight)) || !Number.isInteger(o.quorum) || o.quorum < 2) throw new Error("weights and the quorum must be whole numbers (quorum at least 2)");
  const boardSum = board.length * o.boardWeight, recSum = recovery.length * o.recoveryWeight;
  if (boardSum + recSum < o.quorum) throw new Error(`these ${all.length} keys can never reach the quorum of ${o.quorum}: nobody could sign for the treasury`);
  if (recSum >= o.quorum) throw new Error("the recovery keys could sign on their own with this quorum: recovery custodians alone must never be able to move money");
  if (Math.max(o.boardWeight, recovery.length ? o.recoveryWeight : 0) >= o.quorum) throw new Error("one key alone could sign with this quorum");
  return { SignerQuorum: o.quorum, SignerEntries: all.map(x => ({ SignerEntry: { Account: x.a, SignerWeight: x.w } })) };
}
/** Would these keys meet the quorum? (pure check, same math the ledger does) */
export function canSign(signerList, presentAddresses) {
  const present = new Set(presentAddresses), seen = new Set(); let weight = 0, duplicate = false;
  // each account counts once, as on the ledger (which refuses a list naming an account twice). Outside review (Dec 24):
  // a proposed list naming one account twice at weight 5 used to report weight 10 for a single key.
  for (const e of signerList.SignerEntries) { const a = e.SignerEntry.Account; if (seen.has(a)) { duplicate = true; continue; } seen.add(a); if (present.has(a)) weight += e.SignerEntry.SignerWeight; }
  return { weight, quorum: signerList.SignerQuorum, ok: !duplicate && weight >= signerList.SignerQuorum, ...(duplicate ? { duplicate: true } : {}) };
}
/** A 7-member board: 4 of 7 normally; recovery needs at least 2 board members, so 1 bribed member + all custodians can't act. */
export const SEVEN_MEMBER_LAYOUT = { boardWeight: 3, recoveryWeight: 2, quorum: 12, heartbeatDays: 30, missedBeforeReplace: 2, replaceWithinDays: 7 };
/** Check a layout's promises; returns every combination that breaks one.
    boardNeeded: how many board members alone must be able to sign. minBoardForRecovery: fewest board members that,
    with all recovery keys, may still act (1 = maximum survivability, 2 = harder to hijack). */
export function auditLayout(o = SUCCESSION_DEFAULTS, boardN = 5, recoveryN = 3, boardNeeded = 3, minBoardForRecovery = 1) {
  // XRPL allows 32 signer entries, so no real layout has more. Without this bound a huge or broken number (a typo, a
  // bad config file) made the loops below run until the program ran out of memory.
  const whole = (v, max) => Number.isSafeInteger(v) && v >= 0 && v <= max;
  if (!o || typeof o !== "object" || !whole(boardN, 32) || !whole(recoveryN, 32) || boardN + recoveryN > 32 || !whole(boardNeeded, 32) || !whole(minBoardForRecovery, 32) ||
      !whole(o.boardWeight, 65535) || !whole(o.recoveryWeight, 65535) || !whole(o.quorum, 4294967295) || o.quorum < 1)
    throw new Error("auditLayout: counts must be whole numbers from 0 to 32 (32 signers in all), weights 0 to 65535, and a quorum of at least 1");
  const problems = [];
  for (let b = 0; b <= boardN; b++) for (let r = 0; r <= recoveryN; r++) {
    const ok = b * o.boardWeight + r * o.recoveryWeight >= o.quorum;
    if (b === 0 && ok) problems.push(`recovery keys alone can sign (${r} recovery)`);
    if (b >= boardNeeded && !ok) problems.push(`${b} board members can't sign`);
    if (b < boardNeeded && r === 0 && ok) problems.push(`${b} board members alone can sign`);
    if (b < minBoardForRecovery && ok) problems.push(`${b} board members with ${r} recovery keys can sign`);
  }
  if (!(minBoardForRecovery * o.boardWeight + recoveryN * o.recoveryWeight >= o.quorum)) problems.push(`with ${minBoardForRecovery} board member(s) left, recovery is impossible`);
  return problems;
}
/** No region may hold more than maxPerRegion keys, so one disaster can't take out a quorum. keyholders: [{address, region}] */
export function checkRegions(keyholders, maxPerRegion = 2) {
  const by = Object.create(null); for (const k of keyholders) (by[k.region] = by[k.region] || []).push(k.address);
  return Object.entries(by).filter(([, a]) => a.length > maxPerRegion).map(([region, a]) => ({ region, count: a.length }));
}
/* Blind-signing defense (the 2025 Bybit theft: signers' screens showed one transaction while their wallets signed
   another). reviewAndSign builds the summary and a short fingerprint FROM THE EXACT BYTES it is about to sign, and
   signs only if confirm(summary, fingerprint) says yes. Run confirm on a second device (e.g. a phone that shows the
   fingerprint) so a compromised computer can't swap the transaction between what you read and what you sign. */
export async function signingFingerprint(tx, signerAddress) {
  const bytes = Uint8Array.from(xrpl.encodeForMultiSigning({ ...tx, SigningPubKey: "" }, signerAddress).match(/../g).map(h => parseInt(h, 16)));
  const h = Array.from(new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes)), b => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  return h.slice(0, 16).match(/..../g).join("-");
}
export async function reviewAndSign(wallet, tx, { confirm, currentList = null, knownAddresses = [] }) {
  if (typeof confirm !== "function") throw new Error("reviewAndSign needs a confirm(summary, fingerprint) step");
  const exact = xrpl.decode(xrpl.encode({ ...tx, SigningPubKey: "" }));   // what will really be signed, round-tripped through the encoder
  const summary = describeTx(exact, { currentList, knownAddresses }), fingerprint = await signingFingerprint(exact, wallet.address);
  if ((await confirm(summary, fingerprint)) !== true) throw new Error("not confirmed: nothing signed");
  return wallet.sign(exact, true);
}
/** Plain-words summary a signer must read (and confirm on a second device) before signing. It names EVERYTHING that
    changes where money goes or who controls it: tags, which issuer's token, flags, memos, every signer added or
    removed. Anything it doesn't recognise is listed field by field and marked unusual. currentList: the signer list
    now on the ledger, so a change can say who comes and goes. */
const ASF = { 1: "require destination tags", 2: "require authorization", 3: "disallow XRP", 4: "the MASTER KEY", 6: "no-freeze", 7: "global freeze", 8: "DefaultRipple (lets funds ripple through)",
  9: "DEPOSIT PROTECTION (who may send to this account)", 10: "outside NFT minting", 12: "block incoming NFT offers", 13: "block incoming checks", 14: "block incoming payment channels", 15: "block incoming trust lines" };
/* Text from a transaction (memos, website names) is shown made-safe: invisible characters, text-direction overrides and
   line breaks are replaced with a visible marker, so a memo can't fake extra lines or flip what the reader sees. */
const safeText = t => String(t).replace(/[\u202A-\u202E\u2066-\u2069\u200B-\u200F\uFEFF\u0000-\u001F\u007F]/g, "⍰");
/* Address poisoning: an address that starts AND ends like a known one but isn't it. */
export const lookAlikeOf = (addr, known) => [...(known || [])].find(k => k !== addr && typeof k === "string" && typeof addr === "string" &&
  k.split(":")[0].slice(0, 4) === addr.slice(0, 4) && k.split(":")[0].slice(-4) === addr.slice(-4)) || null;
export function describeTx(tx, { currentList = null, knownAddresses = [] } = {}) {
  const amt = a => typeof a === "string" ? `${Number(a) / 1e6} XRP` : a ? `${a.value} ${a.currency.length === 3 ? a.currency : "token " + a.currency} issued by ${a.issuer}` : "";
  const extras = [];
  if (tx.DestinationTag != null) extras.push(`destination tag ${tx.DestinationTag}`);
  if (tx.Flags & 0x00020000 && tx.TransactionType === "Payment") extras.push("PARTIAL PAYMENT (the receiver may get far less)");
  if (tx.SendMax != null) extras.push(`may spend up to ${amt(tx.SendMax)}`);
  if (tx.Paths) extras.push("routed through other accounts");
  if (tx.InvoiceID) extras.push(`invoice ${tx.InvoiceID.slice(0, 12)}…`);
  if (tx.Memos && tx.Memos.length) extras.push(`${tx.Memos.length} memo(s): ${tx.Memos.map(m => { try { return "\"" + safeText(xrpl.convertHexToString(m.Memo.MemoData)).slice(0, 80) + "\""; } catch (_) { return "?"; } }).join(" | ")}`);
  const tail = extras.length ? ` [${extras.join("; ")}]` : "";
  switch (tx.TransactionType) {
    case "Payment": { const la = lookAlikeOf(tx.Destination, knownAddresses);
      return `${la ? `WARNING, LOOK-ALIKE ADDRESS: the destination starts and ends like ${la} but is NOT that account. ` : ""}Send ${amt(tx.Amount || tx.DeliverMax)} from ${tx.Account} to ${tx.Destination}${tail}`; }
    case "SignerListSet": {
      const now = new Map((currentList ? currentList.SignerEntries : []).map(e => [e.SignerEntry.Account, e.SignerEntry.SignerWeight]));
      const next = new Map((tx.SignerEntries || []).map(e => [e && e.SignerEntry ? e.SignerEntry.Account : "(malformed entry)", e && e.SignerEntry ? e.SignerEntry.SignerWeight : 0]));
      const added = [...next].filter(([a]) => !now.has(a)).map(([a, w]) => `${a} (weight ${w})`), removed = [...now.keys()].filter(a => !next.has(a));
      // outside review (Dec 24): only who was added or removed used to be named. Keeping every member but raising one
      // signer's weight to the whole quorum hands that one key the treasury, and the summary said "adds nobody; removes
      // nobody". Weight changes for members who stay, and the old quorum, are now part of what a person confirms.
      const reweighted = [...next].filter(([a, w]) => now.has(a) && now.get(a) !== w).map(([a, w]) => `${a} (weight ${now.get(a)} → ${w})`);
      const alone = [...next].filter(([, w]) => Number(w) >= Number(tx.SignerQuorum)).map(([a]) => a);
      const dup = (tx.SignerEntries || []).length !== next.size ? "; THE SAME ACCOUNT IS LISTED MORE THAN ONCE" : "";
      const was = currentList && currentList.SignerQuorum !== undefined && currentList.SignerQuorum !== tx.SignerQuorum ? ` (was ${currentList.SignerQuorum})` : "";
      return `CHANGE WHO CAN MOVE MONEY: quorum ${tx.SignerQuorum}${was}; ` + (currentList ? `adds ${added.join(", ") || "nobody"}; removes ${removed.join(", ") || "nobody"}; changes the weight of ${reweighted.join(", ") || "nobody"}` : `full new list: ${[...next].map(([a, w]) => `${a} (weight ${w})`).join(", ")}`)
        + (alone.length ? `; ONE KEY ALONE CAN NOW SIGN: ${alone.join(", ")}` : "") + dup + tail;
    }
    case "EscrowCreate": return `Lock ${amt(tx.Amount)} for ${tx.Destination === tx.Account ? "the treasury itself" : tx.Destination} until ${tx.FinishAfter ? new Date((tx.FinishAfter + 946684800) * 1000).toISOString().slice(0, 10) : "a condition is met"}${tx.Condition ? " (needs a secret)" : ""}${tx.CancelAfter ? ", cancellable after " + new Date((tx.CancelAfter + 946684800) * 1000).toISOString().slice(0, 10) : ", NEVER cancellable"}${tail}`;
    case "EscrowCancel": return `Cancel a locked slice (owner ${tx.Owner}, #${tx.OfferSequence}) back to the treasury${tail}`;
    case "OfferCreate": return `Trade: give ${amt(tx.TakerGets)} for ${amt(tx.TakerPays)}${tx.Flags & 0x00030000 ? " (fill now or cancel)" : " (STANDING OFFER)"}${tail}`;
    case "TrustSet": return `Trust line for ${amt(tx.LimitAmount)}${(tx.Flags & 0x00040000) ? " — CLEARS NoRipple (funds can ripple out)" : (tx.Flags & 0x00020000) ? " (NoRipple set)" : " — NoRipple NOT set"}${tail}`;
    case "AccountSet": {
      const parts = [];
      if (tx.SetFlag != null) parts.push(`turn ON ${ASF[tx.SetFlag] || "setting #" + tx.SetFlag}`);
      if (tx.ClearFlag != null) parts.push(`turn OFF ${ASF[tx.ClearFlag] || "setting #" + tx.ClearFlag}`);
      if (tx.Domain !== undefined) { let d = ""; try { d = xrpl.convertHexToString(tx.Domain); } catch (_) {} parts.push(`set the account's website to "${safeText(d)}"${safeText(d) !== d ? " (CONTAINS HIDDEN CHARACTERS)" : ""}`); }
      if (tx.NFTokenMinter !== undefined) parts.push(`let ${tx.NFTokenMinter} mint NFTs in this account's name`);
      const danger = [4, 8, 9, 10, 12, 13, 14, 15].includes(tx.ClearFlag) || [8, 10].includes(tx.SetFlag) || tx.Domain !== undefined || tx.NFTokenMinter !== undefined;
      return (danger ? "DANGEROUS: " : "") + (parts.length ? parts.join("; ") : "Account settings: no flags changed") + tail;
    }
    case "SetRegularKey": return tx.RegularKey ? `DANGEROUS: give key ${tx.RegularKey} full control${tail}` : `Remove the regular key${tail}`;
    default: return safeText(`${tx.TransactionType} (unusual: check carefully): ${Object.entries(tx).filter(([k]) => !["TransactionType", "Account", "Sequence", "Fee", "LastLedgerSequence", "SigningPubKey"].includes(k)).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ")}`);
  }
}
/** Heartbeats: lastSeen = { address: Date or ms }. Returns who is fine, late, or due for replacement. */
export function heartbeatStatus(lastSeen, boardAddresses, now = Date.now(), o = SUCCESSION_DEFAULTS) {
  const out = { ok: [], late: [], replace: [] }, period = o.heartbeatDays * 86400e3;
  for (const a of boardAddresses) {
    const seen = lastSeen[a] ? +new Date(lastSeen[a]) : 0, missed = Math.floor((now - seen) / period);
    // a public notice goes out first; the member can show up and dispute it before the replacement is signed
    if (missed >= o.missedBeforeReplace) out.replace.push({ address: a, noticeUntil: new Date(now + o.replaceWithinDays * 86400e3).toISOString().slice(0, 10), replaceBy: new Date(now + o.replaceWithinDays * 86400e3).toISOString().slice(0, 10) });
    else if (missed >= 1) out.late.push(a); else out.ok.push(a);
  }
  return out;
}
/** Members whose heartbeat lapsed, read from the ledger: only memos sent from the member's OWN account count, so
    nobody can make an active member look absent (or keep a vanished one looking alive). */
export async function lapsedFromLedger(client, members, treasury, { nowMs = Date.now(), days = SUCCESSION_DEFAULTS.heartbeatDays * SUCCESSION_DEFAULTS.missedBeforeReplace, pages = 20 } = {}) {
  const since = Math.floor(nowMs / 1000) - 946684800 - days * 86400, out = [];
  for (const m of members) {
    let alive = false, proven = false, marker;   // silence must be PROVEN; unreadable (spammed) history counts as present
    for (let i = 0; i < pages && !alive && !proven; i++) {
      const r = await client.request({ command: "account_tx", account: m, limit: 200, marker });
      for (const t of r.result.transactions || []) { const x = t.tx_json || t.tx; if (!x) continue;
        if (x.date != null && x.date < since) { proven = true; break; }
        if (x.Account !== m || (t.meta && t.meta.TransactionResult !== "tesSUCCESS")) continue;
        try { if ((x.Memos || []).some(mm => { const j = JSON.parse(xrpl.convertHexToString(mm.Memo.MemoData)); return j.t === "board-alive" && j.for === treasury; })) { alive = true; break; } } catch (_) {} }
      marker = r.result.marker; if (!marker) proven = true;
    }
    if (!alive && !proven) {
      // outside round (Dec 22): past the read limit, the member's own chain shows whether it sent a heartbeat (before,
      // a filled history kept a member counted as present for ever). If that can't be read either, it still counts
      // as present (spam can't fake an absence)
      let own = null; try { own = await ownNewestOr(client, m, "history too long"); } catch (_) { /* counts as present */ }
      if (own) { proven = true; for (const t of own) { const x = t.tx_json; if (x.date != null && x.date < since) break;
        if (t.meta.TransactionResult !== "tesSUCCESS") continue;
        try { if ((x.Memos || []).some(mm => { const j = JSON.parse(xrpl.convertHexToString(mm.Memo.MemoData)); return j.t === "board-alive" && j.for === treasury; })) { alive = true; break; } } catch (_) { /* not a heartbeat */ } } }
    }
    if (!alive && proven) out.push(m);
  }
  return out;
}
/** A board member's heartbeat: a no-op AccountSet from the member's own funded account with a memo. */
export async function sendHeartbeat(client, memberWallet, treasuryAddress) {
  return (await submit(client, memberWallet, { TransactionType: "AccountSet", Account: memberWallet.address,
    Memos: [{ Memo: { MemoData: xrpl.convertStringToHex(JSON.stringify({ t: "board-alive", for: treasuryAddress, d: new Date().toISOString().slice(0, 10) })) } }] })).hash;
}

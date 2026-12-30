// SPDX-License-Identifier: Apache-2.0
// Part of XRPL Building Blocks (open tools for transparent organizations on the XRP Ledger). Standalone: copy this one file.
// Needs: npm install xrpl   (tested with xrpl 5.4.0). Works in Node 18+ and modern browsers.
/* Treasury vault: limit what a hijacked board can take, and make any attempt loud.

   Even a board where most members are bribed or threatened can only move what's unlocked. So:
   - LIQUID: only what disasters may need soon (e.g. RLUSD) stays spendable.
   - LADDER: the rest is split into escrows that unlock one slice at a time (default: monthly over 12 months).
     A time lock (FinishAfter) can't be opened early by anyone, not even a full quorum. Optionally each rung also
     needs a secret held by outside custodians (Condition), so a slice only releases when the time has passed AND
     they agree. Note: after CancelAfter anyone can cancel a rung and it returns to the treasury, so a custodian
     who refuses forever can't freeze funds forever. The ladder caps SPEED: at most one slice per period.
   - RE-LOCK: a slice that unlocks but isn't needed goes back onto the far end of the ladder.
   - ALERTS: watchTreasury() turns treasury activity into public alerts (signer changes, recovery-key use,
     large or unusual outflows, escrow cancels, master-key changes) so outside monitors and donors can react fast.

   Escrowing tokens needs the issuer to allow it (Token Escrow, XLS-85); XRP always works. Coins held on other chains
   can't be put in XRPL escrow: lock those with their own chain's time lock and track them in the same ladder plan. */
import * as xrpl from "xrpl";

const RIPPLE_EPOCH = 946684800;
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
/** Most a transaction may pay in fees (0.5 XRP); normal fees are about 0.00001 XRP. */
export const MAX_FEE_DROPS = 500000;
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
  return { ...res.result, sequence: prepared.Sequence };
}
export const VAULT_DEFAULTS = { rungs: 12, periodDays: 30, cancelGraceDays: 180, largeOutflowShare: 0.05, monthlyOutflowShare: 0.15 };
const toRipple = ms => Math.floor(ms / 1000) - RIPPLE_EPOCH;

/** Plan a ladder: equal slices unlocking one per period. Amounts are numbers in the asset's units. */
export function planLadder(total, startMs = Date.now(), o = VAULT_DEFAULTS) {
  if (!(typeof total === "number" && total > 0) || !Number.isFinite(total)) throw new Error("ladder total must be a positive number");
  // outside review (Dec 24): 2.5 rungs planned three slices adding up to MORE than the total, and 0 rungs locked nothing
  if (!o || !(Number.isInteger(o.rungs) && o.rungs >= 1 && o.rungs <= 120)) throw new Error("the number of rungs must be a whole number from 1 to 120");
  if (!(typeof o.periodDays === "number" && Number.isFinite(o.periodDays) && o.periodDays > 0) || !(typeof o.cancelGraceDays === "number" && Number.isFinite(o.cancelGraceDays) && o.cancelGraceDays >= 0) || !(typeof startMs === "number" && Number.isFinite(startMs) && startMs > 0)) throw new Error("the ladder's period, grace time and start must be real, positive numbers");
  const slice = Math.floor(total / o.rungs * 1e6) / 1e6, rungs = [];
  for (let i = 0; i < o.rungs; i++) {
    const amount = i === o.rungs - 1 ? +(total - slice * (o.rungs - 1)).toFixed(6) : slice;
    const unlock = startMs + (i + 1) * o.periodDays * 86400e3;
    rungs.push({ index: i, amount, unlockMs: unlock, cancelAfterMs: unlock + o.cancelGraceDays * 86400e3 });
  }
  return rungs;
}
/** The most a hijacked quorum could reach within `days` (liquid funds + rungs that unlock in that time). */
export function maxExposure(liquid, rungs, days, nowMs = Date.now()) {
  const until = nowMs + days * 86400e3;
  return +(liquid + rungs.filter(r => r.unlockMs <= until).reduce((s, r) => s + r.amount, 0)).toFixed(6);
}
/** Lock one rung: an escrow from the treasury back to itself. makeAmount(n) → XRP drops string or token object. */
export async function lockRung(client, treasuryWallet, rung, makeAmount, { condition } = {}) {
  const tx = { TransactionType: "EscrowCreate", Account: treasuryWallet.address, Destination: treasuryWallet.address,
    Amount: makeAmount(rung.amount), FinishAfter: toRipple(rung.unlockMs), CancelAfter: toRipple(rung.cancelAfterMs) };
  if (condition) tx.Condition = condition;
  const r = await submit(client, treasuryWallet, tx);
  return { ...rung, hash: r.hash, sequence: r.sequence };
}
/** Re-lock an unneeded slice onto the far end of the ladder. */
export function relockPlan(rungs, amount, o = VAULT_DEFAULTS) {
  const last = rungs.reduce((m, r) => Math.max(m, r.unlockMs), Date.now());
  const unlock = last + o.periodDays * 86400e3;
  return { index: rungs.length, amount, unlockMs: unlock, cancelAfterMs: unlock + o.cancelGraceDays * 86400e3 };
}

/** Turn treasury transactions into public alerts. txs: [{ tx_json, hash }] (e.g. from account_tx).
    known: { recoveryKeys:Set, partners:Set, balances:{ [asset]: total holdings } } where asset is "XRP",
    "CURRENCY.issuer" or "MPT.id". (Old form: balance:number, used for every asset.) Every transaction type that
    isn't on the quiet list raises an alert, so a type added to the XRPL later can't slip by unnoticed. */
/* One spelling per asset: a standard 3-letter code can also be written as 40 hex digits ("USD" =
   0000000000000000000000005553440000000000). Both mean the same asset, so both map to the 3-letter form. */
const canonCurrency = c => { const m = /^0{24}([0-9A-Fa-f]{6})0{10}$/.exec(c || ""); if (!m) return c;
  const s = m[1].match(/../g).map(h => String.fromCharCode(parseInt(h, 16))).join(""); return /^[A-Za-z0-9?!@#$%^&*<>(){}[\]|]{3}$/.test(s) && s !== "XRP" ? s : c; };
const assetKey = a => typeof a === "string" ? "XRP" : a.mpt_issuance_id ? "MPT." + a.mpt_issuance_id : canonCurrency(a.currency) + "." + a.issuer;
const amountValue = a => typeof a === "string" ? Number(a) / 1e6 : Number(a.value);
const HANDLED = new Set(["Payment", "EscrowCreate", "EscrowFinish", "EscrowCancel", "SignerListSet", "SetRegularKey", "AccountSet", "OfferCreate", "OfferCancel", "TrustSet", "CheckCreate", "PaymentChannelCreate", "AccountDelete"]);
export function watchTreasury(txs, treasury, known = {}, o = VAULT_DEFAULTS) {
  const alerts = [], rec = known.recoveryKeys || new Set(), partners = known.partners || new Set();
  const holdings = a => known.balances ? Number(known.balances[a]) || 0 : Number(known.balance) || 0;
  const outflow = tx => {
    if (tx.TransactionType === "Payment" && tx.Destination !== treasury) return tx.Amount || tx.DeliverMax;
    if (tx.TransactionType === "EscrowCreate" && tx.Destination !== treasury) return tx.Amount;
    if (tx.TransactionType === "CheckCreate") return tx.SendMax;
    if (/^PaymentChannel(Create|Fund)$/.test(tx.TransactionType)) return tx.Amount;
    return null;
  };
  for (const t of txs) {
    const tx = t.tx_json || t.tx || t; if (!tx) continue;
    // funds can leave through SOMEONE ELSE's transaction (rippling through a trust line): read the balance changes
    if (tx.Account !== treasury && t.meta) {
      for (const [asset, delta] of Object.entries(treasuryDeltas(t.meta, treasury))) if (delta < 0)
        alerts.push({ level: "high", hash: t.hash, what: `${-delta} ${asset} left the treasury through a transaction it didn't send (rippling): check NoRipple on its trust lines, or whether the token's issuer clawed it back` });
      continue;
    }
    if (tx.Account !== treasury) continue;
    const ty = tx.TransactionType, signers = (tx.Signers || []).map(s => s.Signer.Account);
    if (ty === "SignerListSet") alerts.push({ level: "high", hash: t.hash, what: "Signer list changed: who can move money is different now" });
    if (signers.some(a => rec.has(a))) alerts.push({ level: "high", hash: t.hash, what: "A sealed recovery key signed a transaction" });
    if (tx.Delegate) alerts.push({ level: "high", hash: t.hash, what: `Sent by a delegate (${tx.Delegate}) instead of the board` });
    if (ty === "AccountSet" && (tx.ClearFlag === 4 || tx.SetFlag === 4)) alerts.push({ level: "high", hash: t.hash, what: "Master key setting changed" });
    if (ty === "AccountSet" && tx.Domain !== undefined) alerts.push({ level: "high", hash: t.hash, what: "The treasury's Domain changed: official-address checks depend on it" });
    // recipient-list changes: the 7-day cooling period only protects anyone if watchdogs hear about it at once
    for (const m of tx.Memos || []) { let j = null; try { j = JSON.parse(xrpl.convertHexToString(m.Memo.MemoData)); } catch (_) {}
      if (j && j.t === "gov-recipients") {
        if ((j.add || []).length) alerts.push({ level: "high", hash: t.hash, what: `New approved recipient(s): ${j.add.join(", ")} (can be paid in 7 days: check who they are)` });
        for (const a of j.add || []) { const k = lookAlikeOf(a, partners); if (k) alerts.push({ level: "high", hash: t.hash, what: `LOOK-ALIKE ADDRESS: ${a} starts and ends like the partner ${k} but is a different account (address poisoning)` }); }
        if ((j.remove || []).length) alerts.push({ level: "high", hash: t.hash, what: `Recipient(s) removed: ${j.remove.join(", ")} (payouts to them stop now)` });
      } }
    if (ty === "SetRegularKey") alerts.push({ level: "high", hash: t.hash, what: "A regular key was set or removed" });
    if (ty === "EscrowCancel") alerts.push({ level: "medium", hash: t.hash, what: "A locked slice was cancelled back to the treasury" });
    const away = tx.Destination && tx.Destination !== treasury && !partners.has(tx.Destination);
    if (ty === "EscrowCreate" && away) alerts.push({ level: "high", hash: t.hash, what: `Escrow to an account that isn't the treasury or a listed partner: ${tx.Destination}` });
    if (ty === "CheckCreate") alerts.push({ level: "high", hash: t.hash, what: `A check was written to ${tx.Destination}` });
    if (ty === "PaymentChannelCreate") alerts.push({ level: "high", hash: t.hash, what: `A payment channel was opened to ${tx.Destination}` });
    if (ty === "AccountDelete") alerts.push({ level: "high", hash: t.hash, what: `The treasury account is being DELETED, sending everything to ${tx.Destination}` });
    if (ty === "OfferCreate") alerts.push({ level: "high", hash: t.hash, what: "The treasury placed a trade on the DEX: check the price against the on-ledger oracle" });
    if (ty === "TrustSet") alerts.push((tx.Flags & 0x00040000) || !(tx.Flags & 0x00020000) ? { level: "high", hash: t.hash, what: "A treasury trust line allows rippling (NoRipple cleared or not set): funds can be pulled out through it" } : { level: "low", hash: t.hash, what: "The treasury changed a trust line" });
    if (ty === "AccountSet" && tx.SetFlag === 8) alerts.push({ level: "high", hash: t.hash, what: "DefaultRipple turned on: funds can be pulled out through the treasury's trust lines" });
    if (!HANDLED.has(ty)) alerts.push({ level: "high", hash: t.hash, what: `Unusual transaction from the treasury: ${ty}${/^AMM|^NFToken|^PaymentChannel|^Batch$|^Delegate/.test(ty) ? " (can move or hand over treasury funds)" : ""}` });
    // outside review (Dec 24): the size check below covered payments only, so ONE escrow of 90% of the treasury to a
    // listed partner (a compromised or look-alike partner included) raised no alert at all. Every way out is sized now.
    if (ty !== "Payment" && outflow(tx)) { const a = outflow(tx), v = amountValue(a), bal = holdings(assetKey(a));
      if (bal && v >= o.largeOutflowShare * bal) alerts.push({ level: "high", hash: t.hash, what: `Large outflow by ${ty}: ${v} (≥ ${o.largeOutflowShare * 100}% of the treasury)` }); }
    if (ty === "Payment" && tx.Destination !== treasury) {
      const v = amountValue(tx.Amount || tx.DeliverMax), bal = holdings(assetKey(tx.Amount || tx.DeliverMax));
      if (bal && v >= o.largeOutflowShare * bal) alerts.push({ level: "high", hash: t.hash, what: `Large outflow: ${v} (≥ ${o.largeOutflowShare * 100}% of the treasury)` });
      if (partners.size && !partners.has(tx.Destination)) alerts.push({ level: "medium", hash: t.hash, what: `Payment to an account that isn't a listed partner: ${tx.Destination}` });
    }
  }
  // slow drains, per asset: everything that left within 24 hours (≥ 5%) and within 30 days (≥ 15%)
  const byAsset = Object.create(null);
  for (const t of txs) { const x = t.tx_json || t.tx || t; if (!x || x.Account !== treasury || x.date == null) continue; const a = outflow(x); if (!a) continue;
    (byAsset[assetKey(a)] = byAsset[assetKey(a)] || []).push({ d: x.date, v: amountValue(a) }); }
  for (const [asset, list] of Object.entries(byAsset)) {
    const bal = holdings(asset); if (!bal) continue; list.sort((a, b) => a.d - b.d);
    for (const [secs, share, label] of [[86400, o.largeOutflowShare, "24 hours"], [30 * 86400, o.monthlyOutflowShare, "30 days"]]) {
      let i = 0, sum = 0;
      for (let j = 0; j < list.length; j++) { sum += list[j].v; while (list[j].d - list[i].d > secs) { sum -= list[i].v; i++; }
        if (sum >= share * bal && j - i >= 1) { alerts.push({ level: "high", hash: null, what: `${j - i + 1} outflows of ${asset} totalling ${Math.round(sum)} within ${label} (≥ ${share * 100}% of holdings)` }); break; } }
    }
  }
  const rank = { high: 0, medium: 1, low: 2 };   // the serious ones first, so a flood of small alerts can't bury them
  return alerts.map((a, i) => ({ a, i })).sort((x, y) => (rank[x.a.level] ?? 3) - (rank[y.a.level] ?? 3) || x.i - y.i).map(x => x.a);
}
/* Address poisoning: an address that starts AND ends like a known one but isn't it. */
export const lookAlikeOf = (addr, known) => [...(known || [])].find(k => k !== addr && typeof k === "string" && typeof addr === "string" &&
  k.split(":")[0].slice(0, 4) === addr.slice(0, 4) && k.split(":")[0].slice(-4) === addr.slice(-4)) || null;
/** The treasury's balance change per asset in one transaction, read from its metadata. */
export function treasuryDeltas(meta, treasury) {
  const out = Object.create(null);
  for (const n of meta.AffectedNodes || []) {
    const node = n.ModifiedNode || n.DeletedNode || n.CreatedNode; if (!node) continue;
    const F = node.FinalFields || node.NewFields || {}, Pv = node.PreviousFields || {};
    if (node.LedgerEntryType === "RippleState" && Pv.Balance) {
      const lowIs = F.LowLimit && F.LowLimit.issuer === treasury, highIs = F.HighLimit && F.HighLimit.issuer === treasury; if (!lowIs && !highIs) continue;
      const other = lowIs ? F.HighLimit.issuer : F.LowLimit.issuer, k = canonCurrency(F.Balance.currency) + "." + other;
      const d = (Number(F.Balance.value) - Number(Pv.Balance.value)) * (lowIs ? 1 : -1); out[k] = (out[k] || 0) + d;
    }
    // MPT holdings live in MPToken entries, not trust lines (an issuer clawback moves them with ITS transaction)
    if (node.LedgerEntryType === "MPToken" && F.Account === treasury && (Pv.MPTAmount != null || n.DeletedNode || n.CreatedNode)) {
      const k = "MPT." + F.MPTokenIssuanceID, before = n.CreatedNode ? 0 : Number(Pv.MPTAmount ?? F.MPTAmount ?? 0), after = n.DeletedNode ? 0 : Number(F.MPTAmount ?? 0);
      if (after !== before) out[k] = (out[k] || 0) + (after - before);
    }
    if (node.LedgerEntryType === "AccountRoot" && F.Account === treasury && Pv.Balance != null) out.XRP = (out.XRP || 0) + (Number(F.Balance) - Number(Pv.Balance)) / 1e6;
  }
  return out;
}
/** Unlocked slices should go back on the ladder. Alert when more than `targetShare` of holdings sits spendable. */
export function liquidCheck(liquid, total, { targetShare = 0.10 } = {}) {
  return total > 0 && liquid > targetShare * total ? [{ level: "high", what: `${Math.round(100 * liquid / total)}% of the treasury is spendable (target ${targetShare * 100}%): re-lock unneeded slices` }] : [];
}

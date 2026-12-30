/* On-ledger prices (Price Oracle, XLS-47)
   A price provider writes prices to the ledger; anyone values holdings from those on-ledger prices,
   so valuation rules (dip protection, thresholds) can be recomputed by anyone.
   Use several independent providers and take the median (get_aggregate_price does this). */
// SPDX-License-Identifier: Apache-2.0
// Part of XRPL Building Blocks (open tools for transparent organizations on the XRP Ledger). Standalone: copy this one file.
// Needs: npm install xrpl   (tested with xrpl 5.4.0). Works in Node 18+ and modern browsers.
import * as xrpl from "xrpl";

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
export const assetCode = s => s.length === 3 ? s : xrpl.convertStringToHex(s).padEnd(40, "0");
export const codeName = c => { if (c.length === 3) return c; try { return xrpl.convertHexToString(c).replace(/\0/g, ""); } catch (_) { return c; } };
/** Price → { AssetPrice, Scale } keeping ~6 significant digits (Scale max 10). */
export function toScaled(p) { const scale = Math.max(0, Math.min(10, 6 - Math.ceil(Math.log10(Math.max(p, 1e-9))))); return { AssetPrice: Math.round(p * 10 ** scale), Scale: scale }; }

/** Write up to 10 prices. prices: { XRP: 2.1, HBAR: 0.21, ... } quoted in USD. */
export async function publishPrices(client, providerWallet, prices, { documentId = 1, provider = "provider", quote = "USD" } = {}) {
  let t = Math.floor(Date.now() / 1000);
  try { const l = await client.request({ command: "ledger", ledger_index: "validated" }); if (l.result.ledger.close_time) t = l.result.ledger.close_time + 946684800; } catch (_) {}
  return (await submit(client, providerWallet, { TransactionType: "OracleSet", Account: providerWallet.address, OracleDocumentID: documentId,
    LastUpdateTime: t, Provider: xrpl.convertStringToHex(provider), AssetClass: xrpl.convertStringToHex("currency"),
    PriceDataSeries: Object.entries(prices).slice(0, 10).map(([s, p]) => ({ PriceData: { BaseAsset: assetCode(s), QuoteAsset: quote, ...toScaled(p) } })) })).hash;
}
/** Read one oracle back from the ledger → { XRP: 2.1, ... } */
/** maxAgeSec: refuse prices older than this (default 1 hour), so a stale feed can't be used to dodge the dip rule. */
export async function readPrices(client, account, documentId = 1, { maxAgeSec = 3600, quote = "USD", maxFutureSec = 300 } = {}) {
  const r = await client.request({ command: "ledger_entry", oracle: { account, oracle_document_id: documentId }, ledger_index: "validated" });
  const upd = Number(r.result.node.LastUpdateTime || 0), age = Math.floor(Date.now() / 1000) - upd;
  if (!upd || age > maxAgeSec) throw new Error(`price feed is stale (${upd ? Math.round(age / 60) + " min old" : "no update time"})`);
  if (-age > maxFutureSec) throw new Error("price feed is stamped in the future: refused");
  const out = Object.create(null);
  for (const p of r.result.node.PriceDataSeries || []) { const d = p.PriceData; if (codeName(d.QuoteAsset || "") !== quote) continue;   // only prices in the quote currency asked for
    const v = parseInt(String(d.AssetPrice), 16) / 10 ** Number(d.Scale || 0);
    if (Number.isFinite(v) && v > 0) out[codeName(d.BaseAsset)] = v; }                       // zero, negative or garbage prices are dropped, not trusted
  return out;
}
/** Median of independent prices: one bad feed can't move it unless half the feeds are bad. */
export function medianOf(values) { const v = values.filter(Number.isFinite).sort((a, b) => a - b); if (!v.length) throw new Error("no prices"); const m = v.length >> 1; return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2; }
/** Median across several oracles for one pair (needs at least minProviders independent providers, default 3). */
export async function medianPrice(client, base, quote, oracles, { minProviders = 3, approvedProviders = null, maxAgeSec = 3600, maxSpread = 0.02 } = {}) {
  if (!approvedProviders) throw new Error("pass approvedProviders: the list of independent price providers your organization has vetted");
  const approved = new Set(approvedProviders);
  oracles = [...new Map(oracles.filter(o => approved.has(o.account)).map(o => [o.account, o])).values()];   // vetted, one entry each
  // read each feed ourselves, so stale, future-dated or wrong-currency entries are dropped before the median
  const vals = [];
  for (const o of oracles) { try { const p = (await readPrices(client, o.account, o.documentId || 1, { quote, maxAgeSec }))[base]; if (p > 0) vals.push(p); } catch (_) {} }
  if (vals.length < minProviders) throw new Error(`need at least ${minProviders} fresh prices from independent providers, got ${vals.length}`);
  // the feeds must AGREE: at least minProviders prices within maxSpread of the median, or a colluding pair could drag it
  const m = medianOf(vals), agree = vals.filter(v => Math.abs(v - m) <= maxSpread * m).length;
  if (agree < minProviders) throw new Error(`price feeds disagree (only ${agree} within ${maxSpread * 100}% of the median): not using a price now`);
  return m;
}
/** Value holdings { XRP: 1000, ETH: 3 } with a price map; stablecoins listed in stables count at 1. */
/* Stablecoins count as $1 only by EXACT issuer: holdings keys are "CODE.issuer" for tokens (XRP is "XRP"). A token that
   merely calls itself RLUSD, or a bare "RLUSD" with no issuer, is not valued (listed as missing). */
export const DEFAULT_STABLES = ["RLUSD.rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De", "524C555344000000000000000000000000000000.rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De"];
export function valueHoldings(holdings, prices, stables = DEFAULT_STABLES) {
  let total = 0; const missing = [];
  for (const [s, q] of Object.entries(holdings)) { const p = stables.includes(s) ? 1 : prices[s]; if (!(Number.isFinite(p) && p > 0) || !(typeof q === "number" && Number.isFinite(q) && q >= 0)) missing.push(s); else total += q * p; }   // a negative or unreadable holding is reported, never netted off the total (outside review, Dec 24)
  return { total, missing };
}
/** Dip-protected value: the lower of today's value and the trailing average. */
export const protectedValue = (today, trailingAvg) => { if (!(today >= 0 && trailingAvg >= 0 && Number.isFinite(today) && Number.isFinite(trailingAvg))) throw new Error("today's value and the trailing average must both be known numbers"); return Math.min(today, trailingAvg); };

/* ---------- live prices for checking trades ----------
   liveValuer() makes the valueOf function a gatekeeper service checks trades with. Two rules from real incidents:
   - FRESH: prices are re-read when they're over 2 minutes old (a price read once and reused after the market moved
     is how many lending exploits started).
   - TWO SOURCES: the oracle median must agree with the ledger's own market (an AMM pool against a stablecoin) within
     maxGap (default 5%, never more than 10%). In May 2022 LUNA's feed was clamped at $0.10 while it traded near $0.01:
     every feed agreed, and every feed was wrong. If the two sources disagree, or an asset has no market configured,
     nothing is valued and the trade is refused.
   markets: { XRP: { asset: { currency: "XRP" }, asset2: { currency: RLUSD hex, issuer } }, ... }  (the pool to compare)
   Stablecoins in `stables` count as $1 by exact issuer. Returns an async function: await valueOf(amount) → dollars. */
export const MAX_MARKET_GAP = 0.10;
export function liveValuer(client, { oracles, approvedProviders, markets = {}, quote = "USD", stables = DEFAULT_STABLES, maxGap = 0.05, maxAgeMs = 120e3, minProviders = 3 } = {}) {
  if (!(maxGap > 0 && maxGap <= MAX_MARKET_GAP)) throw new Error(`the oracle-vs-market gap must be above 0 and at most ${MAX_MARKET_GAP * 100}%`);
  if (!(maxAgeMs > 0 && maxAgeMs <= 10 * 60e3)) throw new Error("prices may be reused for at most 10 minutes");
  const cache = new Map();
  async function priceOf(code) {
    const hit = cache.get(code), now = Date.now();
    if (hit && now - hit.at >= 0 && now - hit.at <= maxAgeMs) return hit.p;
    const m = markets[code]; if (!m) throw new Error(`no on-ledger market configured for ${code}: can't cross-check its price`);
    const p = await medianPrice(client, code, quote, oracles, { approvedProviders, minProviders });
    const a = (await client.request({ command: "amm_info", asset: m.asset, asset2: m.asset2, ledger_index: "validated" })).result.amm;
    const qty = x => typeof x === "string" ? Number(x) / 1e6 : Number(x && x.value);
    // pool price of `code` in the stablecoin: whichever side is `code` is the base
    const baseIsFirst = (m.asset.currency === "XRP" && typeof a.amount === "string") || (a.amount && a.amount.currency && codeName(a.amount.currency) === code);
    const spot = baseIsFirst ? qty(a.amount2) / qty(a.amount) : qty(a.amount) / qty(a.amount2);
    if (!(spot > 0 && Number.isFinite(spot))) throw new Error(`the ${code} market has no usable price`);
    if (Math.abs(spot - p) > maxGap * p) throw new Error(`price feeds say ${p} but the ledger's own ${code} market says ${spot.toFixed(6)}: they disagree by more than ${maxGap * 100}%, so nothing is valued now`);
    cache.set(code, { p, at: now }); return p;
  }
  return async function valueOf(amount) {
    if (typeof amount === "string") { if (!/^\d+$/.test(amount)) throw new Error("bad XRP amount"); return Number(amount) / 1e6 * await priceOf("XRP"); }
    if (!amount || typeof amount !== "object") throw new Error("bad amount");
    const code = codeName(amount.currency), v = Number(amount.value);
    if (!(v >= 0 && Number.isFinite(v))) throw new Error("bad amount");
    if (stables.includes(code + "." + amount.issuer) || stables.includes(amount.currency + "." + amount.issuer)) return v;
    if (!markets[code] || !markets[code].asset2) throw new Error(`no on-ledger market configured for ${code}`);
    // anyone can issue a token called "ETH": only the issuer named in the market config gets ETH's price
    const m = markets[code], side = [m.asset, m.asset2].find(x => x && x.currency && codeName(x.currency) === code);
    if (!side || !side.issuer || side.issuer !== amount.issuer) throw new Error(`${code} from ${amount.issuer} isn't the ${code} this treasury prices (${side && side.issuer || "none configured"}): possibly a look-alike token`);
    return v * await priceOf(code);
  };
}

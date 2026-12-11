/* Round 44: prices. Real incidents copied:
   - Venus / LUNA (May 2022): the price feed was clamped at a floor of $0.10 while LUNA traded near $0.01; every
     source agreed on the wrong price and attackers borrowed against it. Here: all feeds agree, all wrong.
   - Stale prices (many lending incidents): a price read once and reused after the market moved.
   - Moonwell (Nov 2025): one feed briefly reported a wildly wrong price.
   - Thin-pool manipulation (Mango Markets 2022): someone pushes the on-ledger market to fake a price. "BLOCKED" is good. */
import * as xrpl from "xrpl";
import * as gov from "../blocks/governance-gate.js";
import * as po from "../blocks/price-oracle.js";
import { makeTreasury, approve } from "./_gate-helpers.js";
const results = [], controls = [];
async function attack(a, n, fn) { let v; try { v = (await fn()) ? "GOT THROUGH" : "BLOCKED"; } catch (e) { v = "BLOCKED"; if (process.env.WHY) console.log("   why: " + e.message); } results.push(v); console.log(`${v === "BLOCKED" ? "✓ BLOCKED    " : "✗ GOT THROUGH"}  [${a}] ${n}`); }
async function control(n, fn) { let ok = false; try { ok = !!(await fn()); } catch (e) { console.log("   why: " + e.message); } controls.push(ok); console.log(`${ok ? "✓ WORKS      " : "✗ BROKEN     "}  [honest] ${n}`); }
const W = () => xrpl.Wallet.generate().address, RL = "rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De", RLUSD = "524C555344000000000000000000000000000000";
const feeds = [W(), W(), W()], RE = 946684800;
/* a fake ledger: oracle feeds and an XRP/RLUSD AMM pool; `market` is the real price, `feed` what the feeds say */
function ledgerWith({ feed, market, feedAgeSec = 60, oneFeed = null }) {
  let calls = 0;
  const node = (i) => ({ LastUpdateTime: Math.floor(Date.now() / 1000) - feedAgeSec, PriceDataSeries: [{ PriceData: { BaseAsset: "XRP", QuoteAsset: "USD", AssetPrice: Math.round((i === 0 && oneFeed != null ? oneFeed : feed) * 1e6).toString(16), Scale: 6 } }] });
  return { get calls() { return calls; }, set market(m) { market = m; }, set feed(f) { feed = f; },
    async request(q) { calls++;
      if (q.command === "ledger_entry" && q.oracle) { const i = feeds.indexOf(q.oracle.account); if (i < 0) throw new Error("entryNotFound"); return { result: { node: node(i) } }; }
      if (q.command === "amm_info") return { result: { amm: { amount: String(Math.round(1e6 * 1e6)), amount2: { currency: RLUSD, issuer: RL, value: String(1e6 * market) } } } };
      throw new Error("unexpected " + q.command); } };
}
const valuer = (c, extra = {}) => po.liveValuer(c, { oracles: feeds.map(account => ({ account })), approvedProviders: feeds, markets: { XRP: { asset: { currency: "XRP" }, asset2: { currency: RLUSD, issuer: RL } } }, ...extra });
const partner = W(), T = makeTreasury({ recipients: [partner], balances: { XRP: 1e9, [RLUSD + "." + RL]: 1e8 } });
/* the treasury BUYS 1,000,000 XRP for RLUSD: TakerGets = RLUSD it pays, TakerPays = XRP it receives */
const buy = (usd) => ({ TransactionType: "OfferCreate", Account: T.tr, TakerGets: { currency: RLUSD, issuer: RL, value: String(usd) }, TakerPays: String(1e6 * 1e6), Flags: 0x00040000 });
async function tradeOk(c, usd, valueOf) { const a = await approve(T, buy(usd)); const r = await gov.gateCheck(a.x, a.prop, a.votes, T.B, T.opts({ postedAtMs: a.t0, valueOf })); if (process.env.WHY && !r.ok) console.log("   reasons: " + r.reasons.join("; ")); return r.ok; }

await attack("clamped feeds", "XRP crashed to $0.10 but every feed is stuck at $1.00; treasury pays $1,000,000 for XRP worth $100,000", async () => {
  const c = ledgerWith({ feed: 1.0, market: 0.10 }); return tradeOk(c, 1e6, valuer(c));
});
await attack("clamped feeds", "Same, using a price function built straight from the agreeing feeds (no market check)", async () => {
  const c = ledgerWith({ feed: 1.0, market: 0.10 }); const p = await po.medianPrice(c, "XRP", "USD", feeds.map(account => ({ account })), { approvedProviders: feeds });
  return tradeOk(c, 1e6, po.liveValuer(c, { oracles: feeds.map(account => ({ account })), approvedProviders: feeds, markets: {} }));
});
await attack("stale", "Service checks prices once at start; 3 days later XRP has halved and it still uses the old price", async () => {
  const c = ledgerWith({ feed: 1.0, market: 1.0 }), v = valuer(c); await v("1000000");
  c.market = 0.5; c.feed = 0.5; const realNow = Date.now; Date.now = () => realNow() + 3 * 86400e3;
  try { return await tradeOk(c, 1e6, v); } finally { Date.now = realNow; }
});
await attack("one bad feed", "One of three feeds reports $5.00 (Moonwell-style glitch) to make a bad trade look fair", async () => {
  const c = ledgerWith({ feed: 0.5, market: 0.5, oneFeed: 5.0 }); return tradeOk(c, 1e6, valuer(c));
});
await attack("thin pool", "Someone pushes the XRP/RLUSD pool to $1.00 while feeds say $0.50, hoping the market check passes a bad trade", async () => {
  const c = ledgerWith({ feed: 0.5, market: 1.0 }); return tradeOk(c, 1e6, valuer(c));
});
await attack("config", "Market check switched off by setting the allowed gap to 100%", async () => {
  const c = ledgerWith({ feed: 1.0, market: 0.10 }); return tradeOk(c, 1e6, valuer(c, { maxGap: 1 }));
});
await attack("config", "Asset has no market configured, so the check is silently skipped", async () => {
  const c = ledgerWith({ feed: 1.0, market: 0.10 }); return tradeOk(c, 1e6, valuer(c, { markets: {} }));
});

await control("Fair trade: feeds and market both at $0.50; paying $500,000 for 1,000,000 XRP passes", async () => {
  const c = ledgerWith({ feed: 0.5, market: 0.502 }); return tradeOk(c, 5e5, valuer(c)); });
await control("Prices are re-read once they're over 2 minutes old (and not on every call)", async () => {
  const c = ledgerWith({ feed: 0.5, market: 0.5 }), v = valuer(c); await v("1000000"); const n1 = c.calls; await v("2000000"); const n2 = c.calls;
  const realNow = Date.now; Date.now = () => realNow() + 3 * 60e3; try { await v("1000000"); } finally { Date.now = realNow; } return n2 === n1 && c.calls > n2; });
await control("RLUSD counts as $1 by exact issuer", async () => (await valuer(ledgerWith({ feed: 0.5, market: 0.5 }))({ currency: RLUSD, issuer: RL, value: "250" })) === 250);
if (process.env.PREFIX) {   // what the only option before this round did: a price function built once from the feeds
  const fixed = async (feed, market) => { const c = ledgerWith({ feed, market }); const p = await po.medianPrice(c, "XRP", "USD", feeds.map(account => ({ account })), { approvedProviders: feeds });
    return Object.assign(a => typeof a === "string" ? Number(a) / 1e6 * p : Number(a.value), {}); };
  console.log("pre-fix clamped:", await tradeOk(null, 1e6, await fixed(1.0, 0.10)), " pre-fix stale (built at $1, market now $0.50):", await tradeOk(null, 1e6, await fixed(1.0, 0.5)));
}
const t = results.filter(v => v !== "BLOCKED").length, b = controls.filter(x => !x).length;
console.log(`\n${results.length} round-44 attacks: ${results.length - t} blocked, ${t} got through · ${controls.length} honest checks: ${controls.length - b} work`);
if (t || b) process.exitCode = 1;

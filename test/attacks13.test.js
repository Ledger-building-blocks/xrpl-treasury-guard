/* Round 13: bleeding the treasury through many slightly-bad trades, and fooling board members with the plain-words
   summary they read before signing (what it leaves out). "BLOCKED" is good. */
import * as xrpl from "xrpl";
import * as gov from "../blocks/governance-gate.js";
import * as bm from "../blocks/board-multisig.js";
import { makeTreasury, approve } from "./_gate-helpers.js";

const W = () => xrpl.Wallet.generate();
const results = [], controls = [];
async function attack(area, name, fn) {
  let v; try { v = (await fn()) ? "GOT THROUGH" : "BLOCKED"; } catch (e) { v = "BLOCKED"; if (process.env.WHY) console.log("      why: " + e.message.slice(0, 180)); }
  results.push(v); console.log(`${v === "BLOCKED" ? "✓ BLOCKED    " : "✗ GOT THROUGH"}  [${area}] ${name}`);
}
async function control(name, fn) { let ok = false, why = ""; try { ok = !!(await fn()); } catch (e) { why = " (" + e.message + ")"; } controls.push(ok); console.log(`${ok ? "✓ WORKS      " : "✗ BROKEN     "}  [honest] ${name}${ok ? "" : why}`); }

const RL = { currency: "524C555344000000000000000000000000000000", issuer: "rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De" }, RLKEY = RL.currency + "." + RL.issuer;
const partner = W().address, thief = W().address;
const T = makeTreasury({ recipients: [partner], balances: { XRP: 1_000_000, [RLKEY]: 2_000_000 } }), tr = T.tr;
const valueOf = a => typeof a === "string" ? Number(a) / 1e6 * 2 : a.currency === RL.currency && a.issuer === RL.issuer ? Number(a.value) : 0;
const trade = (xrp, rlusd) => ({ TransactionType: "OfferCreate", Account: tr, TakerGets: String(xrp * 1e6), TakerPays: { ...RL, value: String(rlusd) }, Flags: 0x00020000 });
const check = async (tx, extra = {}, n = 5) => { const a = await approve(T, tx, { n }); const r = await gov.gateCheck(a.x, a.prop, a.votes, T.B, T.opts({ postedAtMs: a.t0, valueOf, lastSignerChangeMs: 0, ...extra }));
  if (process.env.WHY && !r.ok) console.log("      why: " + r.reasons.join(" | ").slice(0, 200)); return r.ok; };

/* 1. death by a thousand trades */
await attack("trades", "Tenth 'nearly fair' trade this month (each one loses ~1.9% to the attacker's market maker; 200% of the XRP already traded)", () =>
  check(trade(200000, 392400), { spending: { balances: { XRP: 1e6, [RLKEY]: 2e6 }, spent30d: {}, traded30d: { XRP: 2_000_000 }, recipients: new Set([partner]) } }));
await attack("trades", "A single trade that loses 1.9% (just inside the old 2% tolerance)", () => check(trade(100000, 196200)));

/* 2. the plain-words summary a board member reads before signing */
await attack("summary", "Summary of a payout hides its destination tag (money lands in the attacker's exchange account)", async () =>
  !/666/.test(bm.describeTx({ TransactionType: "Payment", Account: tr, Destination: partner, DestinationTag: 666, Amount: "1000000" })));
await attack("summary", "Summary says '1000 USD' without saying WHOSE USD (a worthless look-alike token)", async () =>
  !bm.describeTx({ TransactionType: "Payment", Account: tr, Destination: partner, Amount: { currency: "USD", issuer: thief, value: "1000" } }).includes(thief));
await attack("summary", "Signer-list change summary doesn't say who is added or removed", async () => {
  const s = bm.describeTx({ TransactionType: "SignerListSet", Account: tr, ...gov.gateSignerList({ board: [...T.B.slice(0, 6), thief], gatekeeper: T.g.address, recovery: T.rec }) });
  return !s.includes(thief);
});
await attack("summary", "Turning OFF deposit protection is summarized as a harmless 'change account settings'", async () =>
  /^Change account settings$/.test(bm.describeTx({ TransactionType: "AccountSet", Account: tr, ClearFlag: 9 })));
await attack("summary", "A partial-payment flag on a payout isn't mentioned", async () =>
  !/partial/i.test(bm.describeTx({ TransactionType: "Payment", Account: tr, Destination: partner, Amount: "1000000", SendMax: "1000000", Flags: 0x00020000 })));

/* honest */
await control("A fair trade (within 1%) when 20% of the XRP was traded this month", () =>
  check(trade(100000, 199000), { spending: { balances: { XRP: 1e6, [RLKEY]: 2e6 }, spent30d: {}, traded30d: { XRP: 200000 }, recipients: new Set([partner]) } }));
await control("Summary of a plain payout reads clearly", async () =>
  bm.describeTx({ TransactionType: "Payment", Account: tr, Destination: partner, Amount: "5000000" }).startsWith("Send 5 XRP"));

const through = results.filter(v => v !== "BLOCKED").length, broken = controls.filter(x => !x).length;
console.log(`\n${results.length} round-13 attacks: ${results.length - through} blocked, ${through} got through · ${controls.length} honest checks: ${controls.length - broken} work`);
if (through || broken) process.exitCode = 1;

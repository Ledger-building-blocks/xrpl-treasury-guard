/* Round 12: the supply chain (scripts the pages load from a CDN), trust lines whose NoRipple flag is simply not
   reported, and spelling the same asset two ways to dodge its monthly cap. "BLOCKED" is good. */
import * as xrpl from "xrpl";
import fs from "fs";
import * as gov from "../blocks/governance-gate.js";
import { makeTreasury, approve } from "./_gate-helpers.js";

const W = () => xrpl.Wallet.generate();
const results = [], controls = [];
async function attack(area, name, fn) {
  let v; try { v = (await fn()) ? "GOT THROUGH" : "BLOCKED"; } catch (e) { v = "BLOCKED"; if (process.env.WHY) console.log("      why: " + e.message.slice(0, 180)); }
  results.push(v); console.log(`${v === "BLOCKED" ? "✓ BLOCKED    " : "✗ GOT THROUGH"}  [${area}] ${name}`);
}
async function control(name, fn) { let ok = false, why = ""; try { ok = !!(await fn()); } catch (e) { why = " (" + e.message + ")"; } controls.push(ok); console.log(`${ok ? "✓ WORKS      " : "✗ BROKEN     "}  [honest] ${name}${ok ? "" : why}`); }

/* 1. supply chain: if the CDN (or anyone in between) swaps the xrpl library, the page signs whatever it's told */
const pages = ["test/testnet-runner.html", ...["delivery-test.html", "ledger-watch.html"].map(f => "../" + f)].filter(f => fs.existsSync(f));
for (const f of pages) await attack("supply chain", `${f.split("/").pop()} loads a CDN script with no integrity hash (a swapped library would run unnoticed)`, async () => {
  const tags = fs.readFileSync(f, "utf8").match(/<script[^>]*src="https:[^"]*"[^>]*>/g) || [];
  return tags.some(t => !/integrity="sha(256|384|512)-/.test(t) || !/crossorigin=/.test(t));
});

/* 2. trust lines */
const partner = W().address;
const RL = { currency: "524C555344000000000000000000000000000000", issuer: "rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De" };
const T = makeTreasury({ recipients: [partner], balances: { XRP: 1_000_000, ["USD." + RL.issuer]: 100_000 } }), tr = T.tr;
await attack("trust lines", "A trust line with NoRipple simply not reported (field missing) passes the lockdown check", async () =>
  gov.lockdownIssues({ ...T.lockdown, lines: [{ account: W().address, currency: "USD", balance: "0" }] }, T.g.address, gov.GATE_LAYOUT, { officialDomain: "example.test" }).length === 0);

/* 3. same asset, two spellings */
await attack("limits", "Pay 'USD' written in its 40-hex standard form to dodge the USD monthly total", async () => {
  const a = await approve(T, { TransactionType: "Payment", Account: tr, Destination: partner, Amount: { currency: "0000000000000000000000005553440000000000", issuer: RL.issuer, value: "4000" } });
  return (await gov.gateCheck(a.x, a.prop, a.votes, T.B, T.opts({ postedAtMs: a.t0, spending: { balances: { XRP: 1e6, ["USD." + RL.issuer]: 100000, ["0000000000000000000000005553440000000000." + RL.issuer]: 100000 }, spent30d: { ["USD." + RL.issuer]: 14000 }, recipients: new Set([partner]) } }))).ok;
});

await control("Trust line that reports NoRipple set passes", async () =>
  gov.lockdownIssues({ ...T.lockdown, lines: [{ account: W().address, currency: "USD", balance: "0", no_ripple: true }] }, T.g.address, gov.GATE_LAYOUT, { officialDomain: "example.test" }).length === 0);
await control("4% USD payout with 10% already spent this month", async () => {
  const a = await approve(T, { TransactionType: "Payment", Account: tr, Destination: partner, Amount: { currency: "USD", issuer: RL.issuer, value: "4000" } });
  return (await gov.gateCheck(a.x, a.prop, a.votes, T.B, T.opts({ postedAtMs: a.t0, spending: { balances: { XRP: 1e6, ["USD." + RL.issuer]: 100000 }, spent30d: { ["USD." + RL.issuer]: 10000 }, recipients: new Set([partner]) } }))).ok;
});

const through = results.filter(v => v !== "BLOCKED").length, broken = controls.filter(x => !x).length;
console.log(`\n${results.length} round-12 attacks: ${results.length - through} blocked, ${through} got through · ${controls.length} honest checks: ${controls.length - broken} work`);
if (through || broken) process.exitCode = 1;

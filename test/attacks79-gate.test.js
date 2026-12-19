/* Round 79, treasury side: a server's first answer to a submit is only a forecast. A release is "done" only when a
   validated ledger shows it succeeded: the transaction can still fail after being accepted, and a "try again later"
   answer can still go through (read as refused, it gets proposed and paid a second time). "BLOCKED" is good. */
import * as xrpl from "xrpl";
import * as gov from "../blocks/governance-gate.js";
import * as bm from "../blocks/board-multisig.js";
import { makeTreasury, approve } from "./_gate-helpers.js";
const results = [], controls = [];
async function attack(a, n, fn) { let v; try { v = (await fn()) ? "GOT THROUGH" : "BLOCKED"; } catch (e) { v = "BLOCKED"; if (process.env.WHY) console.log("   why: " + e.message); } results.push(v); console.log(`${v === "BLOCKED" ? "✓ BLOCKED    " : "✗ GOT THROUGH"}  [${a}] ${n}`); }
async function control(n, fn) { let ok = false; try { ok = !!(await fn()); } catch (e) { console.log("   why: " + e.message); } controls.push(ok); console.log(`${ok ? "✓ WORKS      " : "✗ BROKEN     "}  [honest] ${n}`); }
const W = () => xrpl.Wallet.generate();
const fast = async fn => { const realT = globalThis.setTimeout; globalThis.setTimeout = (f, ms) => realT(f, Math.min(ms || 0, 1)); try { return await fn(); } finally { globalThis.setTimeout = realT; } };

/* ---------- treasury releases: the first answer is only a forecast ---------- */
const partner = W().address;
async function gated(set) {
  const T = makeTreasury({ recipients: [partner] }); set(T.ledger);
  const a = await approve(T, { TransactionType: "Payment", Account: T.tr, Destination: partner, Amount: "1000000" });
  return gov.submitGated(T.ledger, a.x, T.board.slice(0, 4), T.services(), T.g.public, { proposal: a.prop, votes: a.votes, board: T.B, opts: T.opts({ postedAtMs: a.t0 }), timeoutMs: 3000, confirm: { tries: 6, waitMs: 1 } }); }
await attack("forecast", "The server accepts a treasury release, which then FAILS in the validated ledger: reported as released", async () => (await gated(L => { L.finalCode = "tecUNFUNDED_PAYMENT"; })).ok);
await attack("forecast", "The server accepts a release that then never reaches any ledger and expires: reported as released", async () => {
  const r = await gated(L => { L.neverValidates = true; const rq = L.request.bind(L); let n = 0; L.request = q => { if (q.command === "ledger" && ++n > 2) L.index += 50; return rq(q); }; }); return r.ok; });
await attack("forecast", "The server accepts a release and then goes quiet about it: reported as released, or as refused", async () => {
  let r, e; try { r = await gated(L => { L.neverValidates = true; }); } catch (x) { e = x; } return r ? true : !(e.unknownOutcome && e.hash); });
await attack("forecast", "The server says \"queued, try later\" and the release then goes through: reported as refused (so it gets proposed and paid again)", async () => {
  const r = await gated(L => { L.firstAnswer = "terQUEUED"; }); return !r.ok; });
await attack("forecast", "The release is sent twice; the second answer is \"already have it\": reported as refused though it went through", async () => {
  const r = await gated(L => { L.firstAnswer = "tefALREADY"; }); return !r.ok; });
const ms = (first, final) => ({ autofill: async t => ({ ...t, Fee: "12", Sequence: 7, LastLedgerSequence: 99999 }), submit: async () => ({ result: { engine_result: first } }),
  request: async q => q.command === "tx" && final ? { result: { validated: true, meta: { TransactionResult: final } } } : q.command === "ledger" ? { result: { ledger_index: 5, validated: true } } : (() => { throw new Error("txnNotFound"); })() });
const boardTx = () => ({ TransactionType: "AccountSet", Account: W().address });
await attack("forecast", "A board-signed transaction is \"queued\" and then goes through: reported as refused", async () => !(await fast(() => bm.multisignAndSubmit(ms("terQUEUED", "tesSUCCESS"), boardTx(), [W(), W()]))).hash);
await attack("forecast", "A board-signed transaction the server forecast as failing (tec) goes through after all: reported as refused", async () => !(await fast(() => bm.multisignAndSubmit(ms("tecPATH_DRY", "tesSUCCESS"), boardTx(), [W()]))).hash);
await attack("not final", "Changing the board's signer list is answered from a ledger that isn't validated: reported as done", async () => {
  const c = { autofill: async t => ({ ...t, Fee: "12", Sequence: 7, LastLedgerSequence: 99 }), submitAndWait: async () => ({ result: { hash: "H", validated: false, meta: { TransactionResult: "tesSUCCESS" } } }) };
  await bm.setSignerList(c, W(), [W().address, W().address, W().address], 2); return true; });
/* ---------- honest use ---------- */
await control("A treasury release that validates as a success is reported as released, with its hash", async () => { const r = await gated(() => {}); return r.ok === true && r.validated === true && /^[0-9A-F]{64}$/.test(r.hash); });
await control("A release without enough board signatures is still reported as refused right away", async () => {
  const T = makeTreasury({ recipients: [partner] }), a = await approve(T, { TransactionType: "Payment", Account: T.tr, Destination: partner, Amount: "1000000" });
  return (await gov.submitGated(T.ledger, a.x, T.board.slice(0, 3), T.services(), T.g.public, { proposal: a.prop, votes: a.votes, board: T.B, opts: T.opts({ postedAtMs: a.t0 }), timeoutMs: 300 })).refused === "tefBAD_QUORUM"; });
await control("A board-signed transaction that validates returns its hash; one that fails for good says so", async () => !!(await bm.multisignAndSubmit(ms("tesSUCCESS", "tesSUCCESS"), boardTx(), [W()])).hash && (await bm.multisignAndSubmit(ms("tefBAD_QUORUM", null), boardTx(), [W()])).refused === "tefBAD_QUORUM");

const through = results.filter(r => r !== "BLOCKED").length, broken = controls.filter(c => !c).length;
console.log(`\nRound 79 (treasury): ${results.length} attacks: ${results.length - through} blocked, ${through} got through · ${controls.length} honest checks: ${controls.length - broken} work`);
if (through || broken) process.exit(1);

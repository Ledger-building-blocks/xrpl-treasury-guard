/* Round 80: an error is only a claim. A second, outside review pointed out that retry decisions leaned on the wording
   of error messages. Followed up, that turned into a way to pay twice with an honest server: the xrpl library reports
   "the latest ledger is past this transaction's LastLedgerSequence" WITHOUT looking the transaction up, and a payment
   can land in the very last ledger it was allowed in. Read as "never applied", it gets sent again.
   Now every submit asks the validated ledger about the exact transaction before it says what happened.
   "BLOCKED" is good. */
import fs from "node:fs";
import * as xrpl from "xrpl";
import * as bm from "../blocks/board-multisig.js";
const results = [], controls = [];
async function attack(a, n, fn) { let v; try { v = (await fn()) ? "GOT THROUGH" : "BLOCKED"; } catch (e) { v = "BLOCKED"; if (process.env.WHY) console.log("   why: " + e.message); } results.push(v); console.log(`${v === "BLOCKED" ? "✓ BLOCKED    " : "✗ GOT THROUGH"}  [${a}] ${n}`); }
async function control(n, fn) { let ok = false; try { ok = !!(await fn()); } catch (e) { console.log("   why: " + e.message); } controls.push(ok); console.log(`${ok ? "✓ WORKS      " : "✗ BROKEN     "}  [honest] ${n}`); }
const W = () => xrpl.Wallet.generate();
const LIB = last => `The latest ledger sequence ${last + 1} is greater than the transaction's LastLedgerSequence (${last}).\nPreliminary result: tesSUCCESS`;

/* a pretend server: submitAndWait throws `says`; the validated ledger holds what really happened */
function server({ says, landed = null, ledger = 100, last = 99, lateBy = 0, half = false }) {
  let looks = 0; const sent = [];
  return { sent, pause: async () => { ledger += 20; }, autofill: async t => ({ ...t, Fee: "12", Sequence: 7, LastLedgerSequence: last }),
    submitAndWait: async blob => { sent.push(blob); throw new Error(typeof says === "function" ? says() : says); },
    request: async q => {
      if (q.command === "tx") { looks++; if (!landed || looks <= lateBy) { const e = new Error("txnNotFound"); e.data = { error: "txnNotFound" }; throw e; }
        return { result: { hash: q.transaction, validated: !half, meta: { TransactionResult: landed, AffectedNodes: [] } } }; }
      if (q.command === "ledger") return { result: { ledger_index: ledger, validated: true } };
      throw new Error("not mocked " + q.command); } };
}
const signers = () => [W().address, W().address, W().address];
const setList = c => bm.setSignerList(c, W(), signers(), 2);
const outcome = async c => { try { await setList(c); return { ok: true }; } catch (e) { return { ok: false, e }; } };

await attack("landed", "The library says \"past its last ledger\" but the transaction landed in that very last ledger: reported as failed (and so sent again)", async () => !(await outcome(server({ says: LIB(99), landed: "tesSUCCESS" }))).ok);
await attack("landed", "The error names a refusal code (tefPAST_SEQ) though the transaction is in a validated ledger: reported as failed", async () => !(await outcome(server({ says: "tefPAST_SEQ", landed: "tesSUCCESS" }))).ok);
await attack("landed", "It validated between the two questions (not there, ledger passed, then there): reported as never applied", async () => !(await outcome(server({ says: LIB(99), landed: "tesSUCCESS", lateBy: 1 }))).ok);
await attack("landed", "It landed but failed on the ledger (fee spent): reported as \"never applied\" instead of the ledger's real result", async () => { const r = await outcome(server({ says: LIB(99), landed: "tecUNFUNDED_PAYMENT" })); return r.ok || r.e.notApplied || !/tecUNFUNDED_PAYMENT/.test(r.e.message); });
await attack("wording", "\"Already have it\" (tefALREADY) with nothing validated yet: read as a final refusal", async () => { const r = await outcome(server({ says: "tefALREADY", ledger: 90 })); return r.ok || !r.e.unknownOutcome; });
await attack("wording", "A local refusal (telINSUF_FEE_P) while the transaction can still be relayed: read as a final refusal", async () => { const r = await outcome(server({ says: "telINSUF_FEE_P", ledger: 90 })); return r.ok || !r.e.unknownOutcome || r.e.notApplied; });
await attack("wording", "The error text mentions LastLedgerSequence but no validated ledger is past it yet: read as never applied", async () => { const r = await outcome(server({ says: LIB(99), ledger: 95 })); return r.ok || !r.e.unknownOutcome || r.e.notApplied; });
await attack("wording", "A vague message that happens to contain \"temporarily\": read as a malformed-transaction refusal", async () => { const r = await outcome(server({ says: "server temporarily unavailable", ledger: 90 })); return r.ok || !r.e.unknownOutcome; });
await attack("wording", "The lookup answers with a result that isn't from a validated ledger: accepted as what happened", async () => (await outcome(server({ says: "WebSocket closed", landed: "tesSUCCESS", half: true, ledger: 90 }))).ok);
await attack("wording", "The ledger question can't be answered at all (server down): read as never applied", async () => { const c = server({ says: LIB(99) }); c.request = async () => { throw new Error("NotConnectedError"); }; const r = await outcome(c); return r.ok || !r.e.unknownOutcome; });

/* ---- honest use ---- */
await attack("wording", "The server sends it on and then calls it malformed (tem): reported as never applied, and so sent again", async () => !(await outcome(server({ says: "temMALFORMED", ledger: 90, landed: "tesSUCCESS", lateBy: 1 }))).ok);
await control("A malformed transaction (tem) is a plain refusal: never applied, nothing to look up", async () => { const r = await outcome(server({ says: "Transaction failed, temBAD_FEE: bad fee", ledger: 90 })); return !r.ok && r.e.notApplied === true && !r.e.unknownOutcome; });
await control("Not on the ledger and its last ledger has passed: a definite \"never applied\", safe to send a new one", async () => { const r = await outcome(server({ says: LIB(99) })); return !r.ok && r.e.notApplied === true && !r.e.unknownOutcome; });
await control("A dropped connection is an unknown outcome with the hash to look up", async () => { const r = await outcome(server({ says: "WebSocket closed", ledger: 90 })); return !r.ok && r.e.unknownOutcome === true && /^[0-9A-F]{64}$/.test(r.e.hash); });
await control("Every block that submits carries the same check, word for word", async () => {
  const texts = fs.readdirSync(new URL("../blocks/", import.meta.url)).filter(f => f.endsWith(".js")).map(f => fs.readFileSync(new URL("../blocks/" + f, import.meta.url), "utf8")).filter(s => s.includes("async function afterError("))
    .map(s => s.slice(s.indexOf("async function afterError("), s.indexOf("look it up before retrying)`; throw e;\n}", s.indexOf("async function afterError("))));
  return texts.length >= 1 && new Set(texts).size === 1 && !fs.readdirSync(new URL("../blocks/", import.meta.url)).some(f => f.endsWith(".js") && /LastLedgerSequence\/i\.test/.test(fs.readFileSync(new URL("../blocks/" + f, import.meta.url), "utf8"))); });

const through = results.filter(r => r !== "BLOCKED").length, broken = controls.filter(c => !c).length;
console.log(`\nRound 80 (submits): ${results.length} attacks: ${results.length - through} blocked, ${through} got through · ${controls.length} honest checks: ${controls.length - broken} work`);
if (through || broken) process.exit(1);

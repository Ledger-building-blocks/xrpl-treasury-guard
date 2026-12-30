/* Round 85, second part: what the public can see during the waiting period. The memo that starts the clock held only the
   proposal's id, so nobody outside the board could tell who was about to be paid, how much, or why.
   "BLOCKED" is good: the trick didn't work. */
import * as xrpl from "xrpl"; import * as gov from "../blocks/governance-gate.js"; import { makeTreasury } from "./_gate-helpers.js";
const results = [], controls = [];
async function attack(n, fn) { let v; try { v = (await fn()) ? "GOT THROUGH" : "BLOCKED"; } catch (e) { v = "GOT THROUGH"; console.log("   error: " + e.message); } results.push(v); console.log(`${v === "BLOCKED" ? "✓ BLOCKED    " : "✗ GOT THROUGH"}  [public notice] ${n}`); }
async function control(n, fn) { let ok = false; try { ok = !!(await fn()); } catch (e) { console.log("   why: " + e.message); } controls.push(ok); console.log(`${ok ? "✓ WORKS      " : "✗ BROKEN     "}  [honest] ${n}`); }
const T = makeTreasury(), payee = xrpl.Wallet.generate().address, member = T.B[0], T0 = Date.now() - 80 * 3600e3, date = Math.floor(T0 / 1000) - 946684800;
const hex = o => xrpl.convertStringToHex(typeof o === "string" ? o : JSON.stringify(o)), memo = o => [{ Memo: { MemoData: hex(o) } }];
const textOf = m => xrpl.convertHexToString(m[0].Memo.MemoData);
const pay = { TransactionType: "Payment", Account: T.tr, Destination: payee, Amount: "25000000" };
const make = (tx = pay, reason = "Roof repair, invoice 1182") => gov.createProposal(tx, { reason, nowMs: T0 });
/* what the gatekeeper's own reader says when this memo is what's on the ledger */
const postedAt = (id, memos) => gov.proposalPostedAt({ request: async () => ({ result: { transactions: [{ tx_json: { Account: member, TransactionType: "AccountSet", Memos: memos, date }, meta: { TransactionResult: "tesSUCCESS" }, validated: true }] } }) }, member, id);
const counts = async (id, memos) => (await postedAt(id, memos)) != null;

await attack("Post only the proposal's number: the wait starts and nobody can see what it's for", async () => { const p = await make(); return counts(p.id, memo({ t: "gov-proposal", p: p.id })); });
await attack("Post the number of a big payout with the details of a small one", async () => { const big = await make({ ...pay, Amount: "900000000000" }), small = await make(); return counts(big.id, memo(textOf(gov.proposalMemo(small)).replace(small.id, big.id))); });
await attack("Post it with someone else's address as the payee", async () => { const p = await make(); return counts(p.id, memo(textOf(gov.proposalMemo(p)).replace(payee, xrpl.Wallet.generate().address))); });
await attack("Post it with a nicer-sounding reason than the one the board approved", async () => { const p = await make(pay, "Consulting"); return counts(p.id, memo(textOf(gov.proposalMemo(p)).replace("Consulting", "Food bank "))); });
await attack("Write the reason twice, so a reader sees one and the program reads the other", async () => { const p = await make(pay, "Consulting"); return counts(p.id, memo(textOf(gov.proposalMemo(p)).replace('"reason"', '"reason":"Food bank","reason"'))); });
await attack("Add a misleading note beside the real details", async () => { const p = await make(); return counts(p.id, memo(textOf(gov.proposalMemo(p)).replace(/}$/, ',"note":"cancelled, ignore"}'))); });
await attack("Leave the details out of the amount only", async () => { const p = await make(), o = JSON.parse(textOf(gov.proposalMemo(p))); delete o.tx.Amount; return counts(p.id, memo(o)); });
for (const [what, reason] of [["that turn text around", "Pay \u202Etnalp"], ["that can't be seen", "Roof\u200B repair"], ["that can't be seen (word joiner)", "Roof\u2060 repair"]])
  await attack(`A reason with characters ${what}`, async () => { try { await make(pay, reason); return true; } catch { return false; } });
await attack("A blank reason", async () => { try { await make(pay, "   "); return true; } catch { return false; } });
await attack("A reason so long that it can't be posted is only found out after the vote", async () => { try { await make(pay, "x".repeat(1500)); return true; } catch (e) { return !/too long to publish/.test(e.message); } });

await control("The posted memo counts, and anyone can read the payee, the amount and the reason from it", async () => { const p = await make(), m = gov.proposalMemo(p), r = await gov.readProposal(m[0]), t = textOf(m);
  return (await counts(p.id, m)) && t.includes(payee) && t.includes("25000000") && t.includes("Roof repair, invoice 1182") && r.id === p.id && r.tx.Destination === payee && r.kind === "payout"; });
await control("Changing the whole board (11 signers) fits, with room for a reason, and reads back exactly", async () => { const tx = { TransactionType: "SignerListSet", Account: T.tr, SignerQuorum: T.list.SignerQuorum, SignerEntries: T.list.SignerEntries }, p = await make(tx, "Two seats changed hands after the spring vote. " + "Minutes are on the website. ".repeat(6)), m = gov.proposalMemo(p), r = await gov.readProposal(m[0]);
  return (await counts(p.id, m)) && JSON.stringify(r.tx.SignerEntries) === JSON.stringify(tx.SignerEntries); });
await control("A change to the list of approved payees shows the addresses in plain text", async () => { const add = Array.from({ length: 8 }, () => xrpl.Wallet.generate().address), p = await make({ TransactionType: "AccountSet", Account: T.tr, Memos: gov.recipientsMemo({ add }) }, "Spring vendors"), m = gov.proposalMemo(p);
  return (await counts(p.id, m)) && add.every(a => textOf(m).includes(a)); });
await control("A disaster payout, a trade and a token payout all publish and read back", async () => { const tok = v => ({ currency: "USD", issuer: payee, value: v });
  const all = [await gov.createProposal(pay, { reason: "Flood relief", disasterDeclaration: "FEMA-DR-4999", nowMs: T0 }), await make({ TransactionType: "OfferCreate", Account: T.tr, TakerGets: "1000000", TakerPays: tok("2.5"), Flags: 0x00080000 }), await make({ ...pay, Amount: tok("12.75") }), await make(pay, "Café roof — überdachung 屋根 🏠")];
  for (const p of all) if (!(await counts(p.id, gov.proposalMemo(p)))) return false; return true; });

const got = results.filter(r => r !== "BLOCKED").length, bad = controls.filter(c => !c).length;
console.log(`\n${results.length} public-notice attacks: ${results.length - got} blocked, ${got} got through · ${controls.length} honest checks: ${controls.length - bad} work`);
if (got || bad) process.exit(1);

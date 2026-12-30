/* Round 85: five AIs read the gate side by side (Dec 29, 2026). Every claim was tried against the code before anything
   was changed; the ones that worked are here. "BLOCKED" is good. */
import * as xrpl from "xrpl";
import * as gov from "../blocks/governance-gate.js";
import { makeTreasury, approve } from "./_gate-helpers.js";
const results = [], controls = [];
async function attack(a, n, fn) { let v; try { v = (await fn()) ? "GOT THROUGH" : "BLOCKED"; } catch (e) { v = "BLOCKED"; if (process.env.WHY) console.log("   why: " + e.message); } results.push(v); console.log(`${v === "BLOCKED" ? "✓ BLOCKED    " : "✗ GOT THROUGH"}  [${a}] ${n}`); }
async function control(n, fn) { let ok = false; try { ok = !!(await fn()); } catch (e) { console.log("   why: " + e.message); } controls.push(ok); console.log(`${ok ? "✓ WORKS      " : "✗ BROKEN     "}  [honest] ${n}`); }
const W = () => xrpl.Wallet.generate().address, H = 3600e3, now = Date.now(), partner = W(), sec = ms => Math.floor(ms / 1000) - 946684800;
const pay = T => ({ TransactionType: "Payment", Account: T.tr, Destination: partner, Amount: "1000000" });
const has = (r, re) => r.reasons.some(x => re.test(x));

/* ---------- a proposal with a broken date ---------- */
async function dated(createdMs, { postedH = 26, voteH = 25, mk = pay } = {}) {
  const T = makeTreasury({ recipients: [partner] }), tx = mk(T);
  // createProposal refuses a broken date now, but nobody has to use it: the record is also written by hand, with a matching id
  let prop; try { prop = await gov.createProposal(tx, { reason: "test", nowMs: createdMs }); }
  catch (_) { prop = await gov.createProposal(tx, { reason: "test", nowMs: now }); prop.createdMs = createdMs; const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(["v2", prop.essentials, "test", "", createdMs]))); prop.id = [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("").toUpperCase(); }
  const votes = T.B.slice(0, 5).map((m, i) => ({ member: m, proposalId: prop.id, approve: true, atMs: now - voteH * H + i }));
  return gov.gateCheck(await T.ledger.autofill(gov.withProposal(tx, prop), 5), prop, votes, T.B, T.opts({ postedAtMs: now - postedH * H, nowMs: now, currentLedger: 1000 }));
}
for (const [label, v] of [["NaN", NaN], ["the text \"soon\"", "soon"], ["an empty object", {}]])
  await attack("broken date", `The proposal's date is ${label}: the 72-hour public wait is skipped and the payout runs after a day`, async () => !has(await dated(v), /isn't a real date/));
await attack("broken date", "The same, with votes cast BEFORE the proposal was public", async () => !has(await dated(NaN, { postedH: 25, voteH: 100 }), /isn't a real date/));
await attack("broken date", "The 7-day wait for changing who can sign is skipped the same way", async () => !has(await dated(NaN, { mk: T => ({ TransactionType: "AccountSet", Account: T.tr, ClearFlag: 10 }) }), /waiting period|date/));
await control("A proposal with a real date still runs after its wait", async () => (await dated(now - 100 * H, { postedH: 100, voteH: 90 })).ok);
await control("and is still refused before it", async () => has(await dated(now - 30 * H, { postedH: 30, voteH: 29 }), /waiting period/));

/* ---------- the proposal's id ---------- */
await attack("proposal id", "The reason and the disaster declaration are swapped around without the id changing", async () => {
  const T = makeTreasury({}), a = await gov.createProposal(pay(T), { reason: "A|B", nowMs: now }), b = await gov.createProposal(pay(T), { reason: "A", disasterDeclaration: "B|", nowMs: now });
  return a.id === b.id; });

/* ---------- limits set to zero ---------- */
const tradeCheck = async limits => { const usd = { currency: "USD", issuer: W(), value: "200" };
  const T = makeTreasury({ balances: { XRP: 1000 } }), a = await approve(T, { TransactionType: "OfferCreate", Account: T.tr, TakerGets: "200000000", TakerPays: usd, Flags: 0x00020000 }, { t0: now - 200 * H });
  return gov.gateCheck(await T.ledger.autofill(a.x, 5), a.prop, a.votes, T.B, T.opts({ postedAtMs: a.t0, nowMs: now, currentLedger: 1000, limits, valueOf: () => 200, spending: { balances: { XRP: 1000 }, spent30d: {}, traded30d: {}, recipients: new Set() } })); };
await attack("zero limit", "Trading is switched off with maxTradeShare 0, and a trade of 20% still passes", async () => (await tradeCheck({ maxTradeShare: 0 })).ok);
await control("The same trade passes under the standard limit", async () => (await tradeCheck()).ok);

/* ---------- a pretend ledger with a history ---------- */
const A = W(), OK = { TransactionResult: "tesSUCCESS" }, NOW_L = 90000000;
const entry = (tx, agoH, extra = {}) => ({ validated: true, ledger_index: NOW_L - agoH * 900, meta: OK, tx_json: { Account: A, date: sec(now - agoH * H), ...tx }, ...extra });
const paid = (xrp, agoH) => entry({ TransactionType: "Payment", Destination: partner, Amount: String(xrp * 1e6) }, agoH);
const history = (txs, { minAgoH = 24 * 400 } = {}) => ({ async request(q) {
  if (q.command === "account_tx") return { result: { account: q.account, ledger_index_min: NOW_L - minAgoH * 900, ledger_index_max: NOW_L, transactions: txs } };
  if (q.command === "ledger") return { result: { validated: true, ledger_index: q.ledger_index, ledger: { close_time: sec(now - (NOW_L - q.ledger_index) / 900 * H) } } };
  throw new Error("not mocked: " + q.command); } });
const refuses = async p => { try { await p; return false; } catch (e) { if (process.env.WHY) console.log("   " + e.message); return true; } };
await attack("cut-off history", "The server keeps only 5 days: a payout from 20 days ago is missing from the 30-day total", async () => !(await refuses(gov.outflowFromLedger(history([paid(10, 50)], { minAgoH: 120 }), A, 30, now))));
await attack("cut-off history", "The same for trades", async () => !(await refuses(gov.tradedFromLedger(history([], { minAgoH: 120 }), A, 30, now))));
await attack("cut-off history", "The same for \"has this proposal already run?\", so it could be run twice", async () => !(await refuses(gov.executedOnLedger(history([], { minAgoH: 120 }), A, "X".repeat(8), { sinceMs: now - 20 * 24 * H }))));
await attack("cut-off history", "A board member looks silent only because the server's history is short, so their seat can be refilled", async () => (await gov.lapsedMembers(history([], { minAgoH: 120 }), [A], W(), now).catch(() => [])).length === 1);
await control("With enough history the total is right", async () => (await gov.outflowFromLedger(history([paid(10, 50), paid(5, 100)]), A, 30, now)).XRP === 15);
await control("A young account, whose history starts with its creation, is read normally", async () => (await gov.outflowFromLedger(history([paid(10, 50), { ...entry({ TransactionType: "Payment", Account: partner, Destination: A, Amount: "9" }, 60), meta: { ...OK, AffectedNodes: [{ CreatedNode: { LedgerEntryType: "AccountRoot", NewFields: { Account: A } } }] } }], { minAgoH: 120 }), A, 30, now)).XRP === 10);
await attack("cut-off history", "A payout listed with no date is left out of the 30-day total", async () => { const p = paid(10, 50); delete p.tx_json.date; return !(await refuses(gov.outflowFromLedger(history([p]), A, 30, now))); });
await attack("cut-off history", "A trust line that can leak money is on page 21, past where the check stops", async () => { const T = makeTreasury({});
  const c = { async request(q) { if (q.command === "account_info") return { result: { account_data: { Account: q.account, Flags: T.lockdown.flags, signer_lists: [T.list] } } };
    if (q.command === "account_objects") return { result: { account_objects: [] } };
    if (q.command === "account_lines") { const n = q.marker || 0; return { result: { lines: [{ account: A, currency: "USD", balance: "0", no_ripple: n < 20 }], marker: n < 20 ? n + 1 : undefined } }; } throw new Error("not mocked " + q.command); } };
  return !(await refuses(gov.readLockdown(c, T.tr))); });

/* ---------- order inside one ledger ---------- */
const memo = o => gov.recipientsMemo(o);
await attack("same ledger", "A recipient is approved and then removed inside one ledger, and still counts as approved", async () => {
  const add = entry({ TransactionType: "AccountSet", Memos: memo({ add: [partner] }) }, 240, { meta: { ...OK, TransactionIndex: 3 } }), rem = entry({ TransactionType: "AccountSet", Memos: memo({ remove: [partner] }) }, 240, { meta: { ...OK, TransactionIndex: 9 } });
  return (await gov.recipientsFromLedger(history([rem, add]), A, { nowMs: now })).has(partner); });
await control("Removed and then approved again inside one ledger counts as approved", async () => {
  const rem = entry({ TransactionType: "AccountSet", Memos: memo({ remove: [partner] }) }, 240, { meta: { ...OK, TransactionIndex: 3 } }), add = entry({ TransactionType: "AccountSet", Memos: memo({ add: [partner] }) }, 240, { meta: { ...OK, TransactionIndex: 9 } });
  return (await gov.recipientsFromLedger(history([add, rem]), A, { nowMs: now })).has(partner); });
await attack("same ledger", "Four votes slipped into the ledger the proposal was posted in, ahead of it", async () => {
  const T = makeTreasury({ recipients: [partner] }), t0 = now - 100 * H, a = await approve(T, pay(T), { t0 });
  return (await gov.gateCheck(await T.ledger.autofill(a.x, 5), a.prop, a.votes.map(v => ({ ...v, atMs: t0 })), T.B, T.opts({ postedAtMs: t0, nowMs: now, currentLedger: 1000 }))).ok; });

/* ---------- one key behind several seats ---------- */
async function keyed(keys) {
  const T = makeTreasury({ recipients: [partner] }), t0 = now - 100 * H, a = await approve(T, pay(T), { t0, n: 4 });
  return gov.gateCheck(await T.ledger.autofill(a.x, 5), a.prop, a.votes, T.B, T.opts({ postedAtMs: t0, nowMs: now, currentLedger: 1000, signerKeys: keys(T.B) }));
}
await attack("shared key", "Four board accounts all use one regular key: one stolen key casts four votes", async () => { const k = W(); return (await keyed(B => Object.fromEntries(B.slice(0, 4).map(b => [b, k])))).ok; });
await attack("shared key", "One member's regular key is another member's own key", async () => (await keyed(B => ({ [B[1]]: B[0] }))).ok);
await attack("shared key", "A service never looks at the members' keys", async () => !/signerKeys/.test(gov.GateService.prototype.readFacts.toString()));
await control("Four members with four different regular keys count as four", async () => (await keyed(B => Object.fromEntries(B.slice(0, 4).map(b => [b, W()])))).ok);

/* ---------- a payout escrow the board approved ---------- */
async function withEscrow(signers) {
  const T = makeTreasury({ recipients: [partner] }), a = await approve(T, pay(T), { t0: now - 100 * H });
  const c = { async request(q) { if (q.command === "account_info") return { result: { account_data: { Account: q.account, Flags: q.account === T.tr ? T.lockdown.flags : 0, Domain: xrpl.convertStringToHex("example.test"), ...(q.account === T.tr ? { signer_lists: [T.list] } : {}) } } };
    if (q.command === "account_lines") return { result: { lines: [] } };
    if (q.command === "account_objects") return { result: { account_objects: q.type ? [] : [{ LedgerEntryType: "Escrow", Account: T.tr, Destination: partner, Amount: "5", PreviousTxnID: "E".repeat(64) }] } };
    if (q.command === "tx") return { result: { validated: true, meta: OK, tx_json: { TransactionType: "EscrowCreate", Account: T.tr, Signers: signers(T).map(s => ({ Signer: { Account: s } })) } } };
    throw new Error("not mocked " + q.command); } };
  return gov.gateCheck(await T.ledger.autofill(a.x, 5), a.prop, a.votes, T.B, T.opts({ postedAtMs: a.t0, nowMs: now, currentLedger: 1000, lockdown: await gov.readLockdown(c, T.tr) }));
}
await control("After the board pays someone through an escrow, the treasury can still pay others while it is open", async () => (await withEscrow(T => [T.g.address, ...T.B.slice(0, 4)])).ok);
await attack("setup escrow", "An escrow left behind at setup, never signed by the gatekeeper, no longer stops the treasury", async () => (await withEscrow(T => T.B.slice(0, 5))).ok);

/* ---------- sending ---------- */
async function release(tweak) { const T = makeTreasury({ recipients: [partner] }), a = await approve(T, pay(T), { t0: now - 100 * H }), seen = {}; tweak(T, seen);
  return { T, seen, r: await gov.submitGated(T.ledger, a.x, T.board.slice(0, 5), T.services(), T.g, { proposal: a.prop, votes: a.votes, board: T.B, opts: T.opts({ postedAtMs: a.t0, nowMs: now }), confirm: { tries: 2, waitMs: 1 }, onSigned: s => { seen.signed = s; } }) }; }
await control("The connection drops after the release was sent: its real outcome is found instead of an error with no hash", async () => { const { r } = await release(T => { const s = T.ledger.submit.bind(T.ledger); T.ledger.submit = async b => { await s(b); throw new Error("timeout"); }; }); return r.ok && r.hash; });
await control("The caller is given the hash before anything is sent, so it can be saved", async () => { const { seen, r } = await release(() => {}); return seen.signed && seen.signed.hash === r.hash && seen.signed.lastLedger > 0; });
await attack("sending", "The server has dropped the ledgers the release could be in, and it is reported as never having happened", async () => { try {
  const { r } = await release(T => { T.ledger.request = async q => { if (q.command === "tx") throw Object.assign(new Error("txnNotFound"), { data: { error: "txnNotFound", searched_all: false } }); return { result: { validated: true, ledger_index: 99999 } }; }; }); return r.refused === "tefMAX_LEDGER"; } catch (e) { return !(e.unknownOutcome && e.hash); } });

const got = results.filter(r => r !== "BLOCKED").length, bad = controls.filter(c => !c).length;
console.log(`\n${results.length} round-85 attacks: ${results.length - got} blocked, ${got} got through · ${controls.length} honest checks: ${controls.length - bad} work`);
if (got || bad) process.exit(1);

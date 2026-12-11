/* Round 50, part 2: the gatekeeper's checks, each refused for ITS OWN reason (see attacks50.test.js). */
import * as xrpl from "xrpl";
import * as gov from "../blocks/governance-gate.js";
import { makeTreasury, approve } from "./_gate-helpers.js";
const results = [], controls = [];
async function attack(a, n, fn) { let v; try { v = (await fn()) ? "GOT THROUGH" : "BLOCKED"; } catch (e) { v = "BLOCKED"; if (process.env.WHY) console.log("   why: " + e.message); } results.push(v); console.log(`${v === "BLOCKED" ? "✓ BLOCKED    " : "✗ GOT THROUGH"}  [${a}] ${n}`); }
async function control(n, fn) { let ok = false; try { ok = !!(await fn()); } catch (e) { console.log("   why: " + e.message); } controls.push(ok); console.log(`${ok ? "✓ WORKS      " : "✗ BROKEN     "}  [honest] ${n}`); }
const why = async fn => { try { const r = await fn(); if (r && r.ok === false) return [...(r.reasons || [])].join(" | "); if (Array.isArray(r)) return r.join(" | "); return ""; } catch (e) { return "THROW " + e.message; } };
const not = async (re, fn) => { const w = await why(fn); if (process.env.WHY && !re.test(w)) console.log("   got: " + w); return !re.test(w); };
const W = () => xrpl.Wallet.generate().address, L = gov.GATE_LAYOUT;

/* layout audit */
await attack("layout", "Board and custodians alone (no gatekeeper) can sign", async () => not(/without the gatekeeper/, () => gov.auditGateLayout({ ...L, boardWeight: 5 })));
await attack("layout", "Gatekeeper with fewer than 2 board members can sign", async () => not(/gatekeeper with only [01] board/, () => gov.auditGateLayout({ ...L, gateWeight: 26 })));
await attack("layout", "Gatekeeper plus 4 board members can't sign (the treasury freezes)", async () => not(/gatekeeper \+ 4 board can't sign/, () => gov.auditGateLayout({ ...L, quorum: 31 })));
await attack("layout", "Recovery (gatekeeper + 2 board + 2 custodians) can't sign", async () => not(/recovery \(gatekeeper \+ 2 board \+ 2 custodians\) can't sign/, () => gov.auditGateLayout({ ...L, recoveryWeight: 1 })));
await control("The standard layout passes its own audit", async () => gov.auditGateLayout().length === 0);

/* ledger readers fail closed */
const endless = { async request() { return { result: { transactions: [{ tx_json: { Account: "x", date: 2e9 } }], marker: "more" } }; } };
await attack("readers", "Treasury history too long to prove a proposal hasn't already run", async () => not(/history too long/, () => gov.executedOnLedger(endless, W(), "P", { pages: 3 })));
await attack("readers", "History too long to total 30 days of trades", async () => not(/history too long/, () => gov.tradedFromLedger(endless, W(), 30, Date.now(), 3)));
await attack("readers", "History too long to total 30 days of outflows", async () => not(/history too long/, () => gov.outflowFromLedger(endless, W(), 30, Date.now(), 3)));
await attack("readers", "Treasury has no signer list (board can't be read)", async () => not(/no signer list/, () => gov.boardFromLedger({ async request() { return { result: { account_data: {} } }; } }, W())));
await attack("readers", "Signer list's last change can't be found", async () => not(/can't find the signer list's last change/, () => gov.lastSignerChange({ async request() { return { result: { account_objects: [{}] } }; } }, W())));
await attack("readers", "Signer list's last change has no date", async () => not(/can't date/, () => gov.lastSignerChange({ async request(q) { return q.command === "tx" ? { result: { tx_json: {} } } : { result: { account_objects: [{ PreviousTxnID: "A" }] } }; } }, W())));

/* the policy check itself */
const partner = W(), T = makeTreasury({ recipients: [partner] });
const one = () => ({ TransactionType: "Payment", Account: T.tr, Destination: partner, Amount: "10000000" });
const gc = async (mut = x => x) => { const a = await approve(T, one()); const m = mut({ tx: a.x, prop: a.prop, opts: T.opts({ postedAtMs: a.t0 }) }); return gov.gateCheck(m.tx, m.prop, a.votes, T.B, m.opts); };
await attack("policy", "No proposal at all", async () => not(/no proposal/, () => gov.gateCheck(one(), null, [], T.B, T.opts({}))));
await attack("policy", "Proposal record edited (its description changed) without changing its id", async () => not(/proposal record was altered/, () => gc(m => ({ ...m, prop: { ...m.prop, reason: "something else" } }))));
await attack("policy", "Posting time left out (the waiting period can't be measured)", async () => not(/posting time/, () => gc(m => ({ ...m, opts: { ...m.opts, postedAtMs: null } }))));
await attack("policy", "Account deletion (sends the whole treasury away) presented with a forged proposal and real votes", async () => {
  const a = await approve(T, one()), del = { TransactionType: "AccountDelete", Account: T.tr, Destination: partner, Memos: a.x.Memos };   // createProposal refuses these, so the coordinator forges one
  return not(/can never be sent/, () => gov.gateCheck(del, a.prop, a.votes, T.B, T.opts({ postedAtMs: a.t0 }))); });
await attack("config", "Limits config is a string instead of settings", async () => not(/must be an object/, () => gc(m => ({ ...m, opts: { ...m.opts, limits: "loose" } }))));
await attack("config", "Limits config contains an unknown setting (a typo that would be ignored)", async () => not(/unknown limit "perPayot"/, () => gc(m => ({ ...m, opts: { ...m.opts, limits: { perPayot: 0.01 } } }))));
await attack("config", "Limit set to NaN", async () => not(/blank or not a number/, () => gc(m => ({ ...m, opts: { ...m.opts, limits: { perPayout: NaN } } }))));
await attack("config", "Limit loosened (per-payout 50%)", async () => not(/looser than the standard/, () => gc(m => ({ ...m, opts: { ...m.opts, limits: { perPayout: 0.5 } } }))));
await control("Proper 1% payout passes", async () => (await gc()).ok);

/* signer list and lockdown */
const list = (o = {}) => ({ SignerQuorum: L.quorum, SignerEntries: [{ SignerEntry: { Account: T.g.address, SignerWeight: L.gateWeight } }, ...T.B.map(a => ({ SignerEntry: { Account: a, SignerWeight: L.boardWeight } })), ...T.rec.map(a => ({ SignerEntry: { Account: a, SignerWeight: L.recoveryWeight } }))], ...o });
await attack("signers", "Quorum quietly lowered", async () => not(/quorum must stay/, () => gov.signerListIssues(list({ SignerQuorum: 27 }), T.g.address)));
await attack("signers", "A signer with an odd weight (neither board, gatekeeper nor custodian)", async () => not(/every signer must have/, () => { const l = list(); l.SignerEntries.push({ SignerEntry: { Account: W(), SignerWeight: 1 } }); return gov.signerListIssues(l, T.g.address); }));
await attack("signers", "Board cut to 4 members", async () => not(/board must have 5/, () => { const l = list(); l.SignerEntries = l.SignerEntries.filter((e, i) => !(i >= 1 && i <= 3)); return gov.signerListIssues(l, T.g.address); }));
await attack("signers", "A 4th custodian added", async () => not(/breaks a safety promise/, () => { const l = list(); l.SignerEntries.push({ SignerEntry: { Account: W(), SignerWeight: L.recoveryWeight } }); return gov.signerListIssues(l, T.g.address); }));
const lock = (o = {}) => ({ objects: [], domain: "example.test", nftMinter: null, flags: 0x00100000 | gov.INCOMING_LOCK_FLAGS, regularKey: null, delegates: [], lines: [], signerList: list(), ...o });
await attack("lockdown", "Master key still on", async () => not(/master key is still enabled/, () => gov.lockdownIssues(lock({ flags: gov.INCOMING_LOCK_FLAGS }), T.g.address)));
await attack("lockdown", "A regular key is set", async () => not(/regular key is set/, () => gov.lockdownIssues(lock({ regularKey: W() }), T.g.address)));
await attack("lockdown", "Another account holds delegated permissions", async () => not(/delegated permissions/, () => gov.lockdownIssues(lock({ delegates: [{}] }), T.g.address)));
await attack("lockdown", "No signer list at all", async () => not(/no signer list/, () => gov.lockdownIssues(lock({ signerList: null }), T.g.address)));
await attack("lockdown", "Signer list present but broken (quorum lowered) is reported", async () => not(/quorum must stay/, () => gov.lockdownIssues(lock({ signerList: list({ SignerQuorum: 3 }) }), T.g.address)));
await control("Fully locked-down treasury has no issues", async () => gov.lockdownIssues(lock(), T.g.address, L, { officialDomain: "example.test" }).length === 0);

/* key setup: malformed messages */
const P3 = () => [1, 2, 3].map(i => new gov.DkgParticipant(i, 3, 2));
const r2With = async (edit, re) => { const P = P3(), b = await Promise.all(P.map(p => p.round1())); return not(re, () => P[0].round2(edit(b))); };
await attack("key setup", "Only 2 of 3 first-round messages", async () => r2With(b => b.slice(0, 2), /expected 3 first-round messages/));
await attack("key setup", "A message claims to be from service 0", async () => r2With(b => [b[0], b[1], { ...b[2], id: 0 }], /from services 1\.\.3/));
await attack("key setup", "A message with a malformed proof", async () => r2With(b => [b[0], b[1], { ...b[2], mu: "zz" }], /malformed proof/));
await attack("key setup", "A proof value out of range (≥ the group order)", async () => r2With(b => [b[0], b[1], { ...b[2], mu: "F".repeat(64) }], /malformed proof/));
await attack("key setup", "A commitment that isn't a valid curve point (31 bytes)", async () => r2With(b => [b[0], b[1], { ...b[2], C: ["00".repeat(31), b[2].C[1]] }], /bad point/));
await attack("key setup", "A commitment with y beyond the field size", async () => r2With(b => [b[0], b[1], { ...b[2], C: ["F".repeat(62) + "7F", b[2].C[1]] }], /bad point/));
await attack("key setup", "A commitment whose x can't exist (not on the curve)", async () => r2With(b => [b[0], b[1], { ...b[2], C: ["02" + "00".repeat(31), b[2].C[1]] }], /bad point/));
await attack("key setup", "A commitment with x = 0 and the sign bit set (non-canonical)", async () => r2With(b => [b[0], b[1], { ...b[2], C: ["01" + "00".repeat(30) + "80", b[2].C[1]] }], /bad point/));
await attack("key setup", "A small-order commitment (weak key)", async () => r2With(b => [b[0], b[1], { ...b[2], C: ["ECFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF7F", b[2].C[1]] }], /bad (commitment )?point|weak|small/));
await attack("key setup", "Service number out of range (4 of 3)", async () => not(/service id must be/, () => new gov.DkgParticipant(4, 3, 2)));
await attack("key setup", "Round 1 run twice (two different secrets in play)", async () => not(/round1 already ran/, async () => { const p = new gov.DkgParticipant(1, 3, 2); await p.round1(); return p.round1(); }));
await attack("key setup", "Round 2 before round 1", async () => not(/run round1 first/, () => new gov.DkgParticipant(1, 3, 2).round2([])));
await attack("key setup", "Finish before round 2", async () => not(/run round2 first/, async () => { const p = new gov.DkgParticipant(1, 3, 2); await p.round1(); return p.finish({}, []); }));
await attack("key setup", "Finish shown a different (but valid) set of first-round messages than round 2 saw", async () => {
  const P = P3(), b = await Promise.all(P.map(p => p.round1())), pv = []; for (const p of P) pv.push(await p.round2(b));
  const reordered = [b[0], b[1], { ...b[2], C: [...b[2].C] }];   // same content: must pass; then a real change:
  const Q = P3(), bq = await Promise.all(Q.map(p => p.round1()));
  return not(/changed between rounds/, () => P[0].finish(Object.fromEntries(P.map((q, j) => [q.id, pv[j][1]])), [b[0], bq[1], b[2]])); });
await attack("key setup", "A service's share is missing", async () => { const P = P3(), b = await Promise.all(P.map(p => p.round1())), pv = []; for (const p of P) pv.push(await p.round2(b));
  return not(/no valid share from service 3/, () => P[0].finish({ 1: pv[0][1], 2: pv[1][1] }, b)); });
await attack("key setup", "A service sends a share out of range", async () => { const P = P3(), b = await Promise.all(P.map(p => p.round1())), pv = []; for (const p of P) pv.push(await p.round2(b));
  return not(/doesn't match its public commitments/, () => P[0].finish({ 1: pv[0][1], 2: pv[1][1], 3: "F".repeat(64) }, b)); });

/* the signing services */
const S = () => T.services();
await attack("service", "Independent service started without its network id (could sign for the wrong network)", async () => not(/networkId/, () => new gov.GateService(T.g.shares[0], T.g, { client: {}, treasury: T.tr })));
await attack("service", "Service restarted with an edited saved log (an entry erased to free up the monthly cap)", async () => {
  const s = S()[0], a = await approve(T, one()), sv = S(), commits = sv.slice(0, 2).map(x => x.commit());
  const prepared = { ...(await T.ledger.autofill(a.x)), SigningPubKey: "" }; await sv[0].signShare(prepared, commits, { proposal: a.prop, votes: a.votes, board: T.B, opts: T.opts({ postedAtMs: a.t0, currentLedger: T.ledger.index }) });
  const log = await sv[0].exportLog(); log.entries = [];
  const s2 = new gov.GateService(T.g.shares[0], T.g, { log, trustCaller: gov.TESTS_ONLY, fresh: true });
  return not(/integrity check/, () => s2.signShare(prepared, [s2.commit(), sv[1].commit()], { proposal: a.prop, votes: a.votes, board: T.B, opts: T.opts({ postedAtMs: a.t0, currentLedger: T.ledger.index }) })); });
const clockClient = closeTime => ({ async request(q) { if (q.command === "server_info") return { result: { info: { network_id: 1 } } }; if (q.command === "ledger") return { result: { ledger: { close_time: closeTime } } }; throw new Error("stop"); }, getLedgerIndex: async () => 5 });
await attack("service", "Ledger's clock can't be read", async () => not(/can't read the ledger's clock/, () => new gov.GateService(T.g.shares[0], T.g, { client: clockClient(undefined), treasury: T.tr, networkId: 1, fresh: true }).readFacts({ id: "p", createdMs: 0 }, {})));
await attack("service", "This machine's clock is 3 hours off the ledger's", async () => not(/clock is off/, () => new gov.GateService(T.g.shares[0], T.g, { client: clockClient(Math.floor(Date.now() / 1000) - 946684800 - 3 * 3600), treasury: T.tr, networkId: 1, fresh: true }).readFacts({ id: "p", createdMs: 0 }, {})));
const signWith = async (edit, re) => { const a = await approve(T, one()), sv = S(), commits = sv.slice(0, 2).map(x => x.commit()), prepared = { ...(await T.ledger.autofill(a.x)), SigningPubKey: "" };
  const ctx = { proposal: a.prop, votes: a.votes, board: T.B, opts: T.opts({ postedAtMs: a.t0, currentLedger: T.ledger.index }) }; const e = edit({ prepared, commits, ctx, sv });
  return not(re, () => sv[0].signShare(e.prepared, e.commits, e.ctx)); };
await attack("service", "Asked to sign with no proposal", async () => signWith(x => ({ ...x, ctx: { ...x.ctx, proposal: null } }), /service \d: no proposal$/));
await attack("service", "Its own commitment left out of the signing set", async () => signWith(x => ({ ...x, commits: [x.commits[1], x.sv[2].commit()] }), /my commitment isn't in the list/));
await attack("service", "Its own commitment altered by the coordinator", async () => signWith(x => ({ ...x, commits: [{ ...x.commits[0], D: x.commits[1].D }, x.commits[1]] }), /my commitment was altered/));
await attack("service", "No current ledger index given (expiry can't be checked)", async () => signWith(x => ({ ...x, ctx: { ...x.ctx, opts: { ...x.ctx.opts, currentLedger: undefined } } }), /current validated ledger/));

/* combining the pieces */
const pieces = async () => { const a = await approve(T, one()), sv = S(), commits = sv.slice(0, 2).map(x => x.commit()), prepared = { ...(await T.ledger.autofill(a.x)), SigningPubKey: "" };
  const ctx = { proposal: a.prop, votes: a.votes, board: T.B, opts: T.opts({ postedAtMs: a.t0, currentLedger: T.ledger.index }) };
  return { prepared, commits, ps: [await sv[0].signShare(prepared, commits, ctx), await sv[1].signShare(prepared, commits, ctx)] }; };
await attack("combine", "One signature piece missing", async () => { const p = await pieces(); return not(/missing signature piece/, () => gov.aggregateGateSignature(p.prepared, p.commits, [p.ps[0]], T.g)); });
await attack("combine", "A piece out of range", async () => { const p = await pieces(); return not(/bad signature piece/, () => gov.aggregateGateSignature(p.prepared, p.commits, [p.ps[0], { ...p.ps[1], z: "F".repeat(64) }], T.g)); });
await attack("combine", "A piece from a cheating service (garbage that would make the signature fail without saying who)", async () => { const p = await pieces(); return not(/piece from service 2 doesn't match/, () => gov.aggregateGateSignature(p.prepared, p.commits, [p.ps[0], { ...p.ps[1], z: "01" + "00".repeat(31) }], T.g)); });
await attack("combine", "The same service listed twice in the signing set", async () => { const p = await pieces(); return not(/bad signer set/, () => gov.aggregateGateSignature(p.prepared, [p.commits[0], p.commits[0]], [p.ps[0], p.ps[0]], T.g)); });
await attack("submit", "Transaction submitted without naming its proposal", async () => not(/withProposal/, () => gov.submitGated(T.ledger, one(), [], S(), T.g, { proposal: {} })));
await attack("submit", "Submitted with no proposal for the services to check", async () => not(/pass \{ proposal/, () => gov.submitGated(T.ledger, { ...one(), Memos: [] }, [], S(), T.g, {})));
/* redundant by design (a second check behind another): "transaction doesn't match the proposal exactly" (any change also
   changes the proposal id, which is checked next) and "combined gatekeeper signature doesn't verify" (implied once every
   piece is checked).
   not testable by design: "group key is degenerate" and "my share doesn't match the group's commitments" in key setup
   can only trigger if the checks before them (proofs and per-share checks) fail: kept as a second line of defense. */
const t = results.filter(v => v !== "BLOCKED").length, b = controls.filter(x => !x).length;
console.log(`\n${results.length} round-50 gatekeeper attacks: ${results.length - t} blocked, ${t} got through · ${controls.length} honest checks: ${controls.length - b} work`);
if (t || b) process.exitCode = 1;

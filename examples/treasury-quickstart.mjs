// SPDX-License-Identifier: Apache-2.0
/* Treasury guard quickstart: a guarded treasury on the XRP Ledger TEST network, start to finish.
   Run:  npm install   then   node examples/treasury-quickstart.mjs
   Test network only. No real money. Nothing here has been audited.

   What it shows, in order:
     1. make a treasury             4. lock the treasury down
     2. hand it to a board          5. a payout asked for too early is refused
     3. the whole board alone       6. the same payout, after the wait, is paid
        is refused by the ledger                                                  */
import * as xrpl from "xrpl";
import * as G from "../blocks/governance-gate.js";

const TESTNET = "wss://s.altnet.rippletest.net:51233", EXPLORER = "https://testnet.xrpl.org";
const HOUR = 3600e3, sleep = ms => new Promise(r => setTimeout(r, ms));
const step = (n, text) => console.log(`\n${n}. ${text}`);
const link = hash => console.log(`   ${EXPLORER}/transactions/${hash}`);

const client = new xrpl.Client(TESTNET);
await client.connect();
// sign with one key, send, and wait until the ledger has confirmed it
async function send(wallet, tx) {
  const r = await client.submitAndWait(wallet.sign(await client.autofill(tx)).tx_blob);
  if (r.result.meta.TransactionResult !== "tesSUCCESS") throw new Error(r.result.meta.TransactionResult);
  return r.result.hash;
}

try {
  step(1, "Make a treasury and someone to pay (free Testnet faucet)");
  const treasury = (await client.fundWallet()).wallet, payee = (await client.fundWallet()).wallet;
  console.log(`   treasury ${treasury.address}\n   payee    ${payee.address}`);

  step(2, "Hand control to 7 board members, 3 recovery keys and 1 gatekeeper");
  const board = Array.from({ length: 7 }, () => xrpl.Wallet.generate());
  const recovery = Array.from({ length: 3 }, () => xrpl.Wallet.generate().address);
  const gatekeeper = G.createGatekeeper();   // a 2-of-3 threshold key: the whole key never exists in one place
  const signers = G.gateSignerList({ board: board.map(b => b.address), gatekeeper: gatekeeper.address, recovery });
  link(await send(treasury, { TransactionType: "SignerListSet", Account: treasury.address, ...signers }));

  step(3, "Attack: all 7 board members sign a payment without the gatekeeper");
  const payout = { TransactionType: "Payment", Account: treasury.address, Destination: payee.address, Amount: xrpl.xrpToDrops("1") };
  const sevenSigned = xrpl.multisign(await (async () => { const tx = await client.autofill(payout, 7); return board.map(b => b.sign(tx, true).tx_blob); })());
  const answer = (await client.submit(sevenSigned)).result.engine_result;
  if (answer !== "tefBAD_QUORUM") throw new Error("expected the ledger to refuse, got " + answer);
  console.log(`   refused by the ledger itself: ${answer} (not enough signing weight without the gatekeeper)`);

  step(4, "Lock the treasury down: no incoming checks, tokens or channels, and its own key switched off for good");
  for (const flag of [9, 12, 13, 14, 15]) await send(treasury, { TransactionType: "AccountSet", Account: treasury.address, SetFlag: flag });
  await send(treasury, { TransactionType: "AccountSet", Account: treasury.address, Domain: xrpl.convertStringToHex("example.test") });
  link(await send(treasury, { TransactionType: "AccountSet", Account: treasury.address, SetFlag: 4 }));   // 4 = disable the master key
  let lockdown;
  for (let i = 0; i < 10; i++) { lockdown = await G.readLockdown(client, treasury.address); if (lockdown.flags & 0x00100000) break; await sleep(1500); }
  const issues = G.lockdownIssues(lockdown, gatekeeper.address, G.GATE_LAYOUT, { officialDomain: "example.test", allowedPreauth: [] });
  if (issues.length) throw new Error("not locked down: " + issues.join("; "));
  console.log("   lockdown check: no issues");

  // what the gatekeeper is told about the treasury when it decides
  const info = await client.request({ command: "account_info", account: treasury.address, ledger_index: "validated" });
  const facts = postedAtMs => ({ postedAtMs, gatekeeper: gatekeeper.address, lockdown, treasury: treasury.address, officialDomain: "example.test",
    spending: { balances: { XRP: Number(info.result.account_data.Balance) / 1e6 }, spent30d: {}, recipients: new Set([payee.address]) } });
  // atMs is the time each vote was cast. A vote with no time doesn't count.
  const fourYes = (proposal, castAt) => board.slice(0, 4).map((b, i) => ({ member: b.address, proposalId: proposal.id, approve: true, atMs: castAt + i * 1000 }));
  const boardAddresses = board.map(b => b.address);

  step(5, "Attack: propose a payout, get 4 yes votes, and ask the gatekeeper to co-sign straight away");
  const fresh = await G.createProposal(payout, { reason: "Quickstart payout: 1 test XRP", nowMs: Date.now() });
  const early = await G.gateCheck(G.withProposal(payout, fresh), fresh, fourYes(fresh, Date.now() - 5000), boardAddresses, facts(Date.now()));
  if (early.ok) throw new Error("expected the gatekeeper to refuse");
  console.log(`   refused by the gatekeeper: ${early.reasons.join("; ")}`);

  step(6, "The honest path: the same payout, 80 hours after it was proposed");
  // The quickstart back-dates the proposal so you don't wait three days. In real use the clock is the ledger's own
  // timestamp on the posted proposal (see proposalMemo and proposalPostedAt), which nobody can back-date.
  const postedAt = Date.now() - 80 * HOUR;
  const proposal = await G.createProposal(payout, { reason: "Quickstart payout: 1 test XRP", nowMs: postedAt });
  // In real use these three services run on three machines run by different people. TESTS_ONLY lets them trust the facts
  // handed to them here; a real service reads the votes and the treasury's state from the ledger itself.
  const services = gatekeeper.shares.map(share => new G.GateService(share, gatekeeper.public, { fresh: true, trustCaller: G.TESTS_ONLY }));
  const paid = await G.submitGated(client, G.withProposal(payout, proposal), board.slice(0, 4), [services[0], services[2]], gatekeeper.public,
    { proposal, votes: fourYes(proposal, postedAt + HOUR), board: boardAddresses, opts: facts(postedAt) });
  if (!paid.ok) throw new Error("expected the payout to go through: " + JSON.stringify(paid));
  console.log("   paid: 4 board members and 2 of the gatekeeper's 3 services signed");
  link(paid.hash);

  console.log(`\nDone. Two refusals, one payment. See the treasury: ${EXPLORER}/accounts/${treasury.address}`);
} finally {
  await client.disconnect();
}

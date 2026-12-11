/* Shared test setup: a locked-down treasury with a 7-member board, a 2-of-3 threshold gatekeeper and 3 custodians,
   plus a fake ledger that checks signer weights and verifies every signature the way rippled does. */
import * as xrpl from "xrpl";
import { verify } from "ripple-keypairs";
import * as gov from "../blocks/governance-gate.js";

export function makeTreasury({ recipients = [], balances = { XRP: 1e9 }, gate = null } = {}) {
  const W = () => xrpl.Wallet.generate();
  const tr = W().address, board = Array.from({ length: 7 }, W), B = board.map(b => b.address), rec = [W(), W(), W()].map(r => r.address);
  const g = gate ? { ...gate.gate, public: gate.gate.public, shares: gate.shares } : gov.createGatekeeper(), list = gov.gateSignerList({ board: B, gatekeeper: g.address, recovery: rec });
  const lockdown = { account: tr, flags: (0x00100000 | 0x3D000000), regularKey: null, signerList: list, delegates: [], objects: [], domain: "example.test", nftMinter: null };
  const opts = (extra = {}) => ({ spending: { balances, spent30d: {}, recipients: new Set(recipients) }, gatekeeper: g.address, lockdown, treasury: tr, officialDomain: "example.test", ...extra });
  const weight = Object.fromEntries(list.SignerEntries.map(e => [e.SignerEntry.Account, e.SignerEntry.SignerWeight])); let seq = 1;
  const ledger = { submitted: [], index: 1000,
    async autofill(tx, n = 0) { return { ...tx, Sequence: seq++, Fee: String(12 * (1 + n)), LastLedgerSequence: this.index + 20 }; },
    async getLedgerIndex() { return this.index; },
    async submit(blob) {
      const d = xrpl.decode(blob); let w = 0;
      for (const { Signer: S } of d.Signers || []) {
        const msg = xrpl.encodeForMultiSigning({ ...d, Signers: undefined, SigningPubKey: "" }, S.Account);
        let ok = false; try { ok = xrpl.deriveAddress(S.SigningPubKey) === S.Account && verify(msg, S.TxnSignature, S.SigningPubKey); } catch (_) {}
        if (!ok) return { result: { engine_result: "tefBAD_SIGNATURE" } };
        w += weight[S.Account] || 0;
      }
      this.submitted.push(d);
      return { result: { engine_result: w >= list.SignerQuorum ? "tesSUCCESS" : "tefBAD_QUORUM" } };
    } };
  const services = () => g.shares.map(s => new gov.GateService(s, g.public, { fresh: true, trustCaller: gov.TESTS_ONLY }));
  return { tr, board, B, rec, g, list, lockdown, opts, ledger, services };
}
/** A proposal posted at t0 with the first `n` board members voting yes. */
export async function approve(T, tx, { n = 5, t0 = Date.now() - 200 * 3600e3, disaster = null } = {}) {
  const prop = await gov.createProposal(tx, { reason: "test", nowMs: t0, disasterDeclaration: disaster });
  return { x: gov.withProposal(tx, prop), prop, votes: T.B.slice(0, n).map(m => ({ member: m, proposalId: prop.id, approve: true })), t0 };
}

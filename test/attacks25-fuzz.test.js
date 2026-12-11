/* Round 25: fuzzing the gatekeeper's threshold signing (garbled commitments, pieces and points) and XRPL address
   formats (X-addresses that hide a destination tag). A signature must either verify for the exact transaction or not
   be produced at all; a mangled input must never yield a signature for something else. */
import * as xrpl from "xrpl";
import { verify } from "ripple-keypairs";
import * as gov from "../blocks/governance-gate.js";
import { makeTreasury, approve } from "./_gate-helpers.js";
let seed = Number(process.env.SEED || 25);
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }, pick = a => a[Math.floor(rnd() * a.length)];
const holes = new Map(), hole = (k, ex) => { if (!holes.has(k)) holes.set(k, ex); };
const partner = xrpl.Wallet.generate().address;
const T = makeTreasury({ recipients: [partner], balances: { XRP: 1e6 } });
const flip = h => { const i = Math.floor(rnd() * h.length), d = "0123456789ABCDEF".replace(h[i].toUpperCase(), ""), c = d[Math.floor(rnd() * d.length)]; return h.slice(0, i) + c + h.slice(i + 1); };   // always a DIFFERENT character
const BADPTS = ["01" + "00".repeat(31), "00".repeat(32), "EC" + "FF".repeat(30) + "7F", "ED" + "FF".repeat(30) + "7F", "26E8958FC2B227B045C3F489F2EF98F0D5DFAC05D3C63339B13802886D53FC05"];
let signed = 0, refused = 0;
for (let i = 0; i < 150; i++) {
  const a = await approve(T, { TransactionType: "Payment", Account: T.tr, Destination: partner, Amount: String(1e6 + i) });
  const ctx = { proposal: a.prop, votes: a.votes, board: T.B, opts: T.opts({ postedAtMs: a.t0, currentLedger: 1000 }) };
  const S = T.services(), p = await T.ledger.autofill(a.x, 5), other = { ...p, Destination: xrpl.Wallet.generate().address };
  const commits = [S[0].commit(), S[1].commit()], mode = pick(["none", "flipD", "flipE", "badpt", "swap", "dupe", "id0", "bigid", "flipZ", "zeroZ", "bigZ", "otherMsg"]);
  let c = commits.map(x => ({ ...x }));
  if (mode === "flipD") c[1].D = flip(c[1].D); if (mode === "flipE") c[1].E = flip(c[1].E); if (mode === "badpt") c[1].D = pick(BADPTS);
  if (mode === "swap") [c[0].D, c[1].D] = [c[1].D, c[0].D]; if (mode === "dupe") c = [c[0], { ...c[0] }]; if (mode === "id0") c[1].id = 0; if (mode === "bigid") c[1].id = 2 ** 40;
  let pieces = [], sig = null;
  try { for (const s of S.slice(0, 2)) pieces.push(await s.signShare(p, c, ctx)); } catch (_) { refused++; continue; }
  if (mode === "flipZ") pieces[1].z = flip(pieces[1].z); if (mode === "zeroZ") pieces[1].z = "00".repeat(32); if (mode === "bigZ") pieces[1].z = "FF".repeat(32);
  const target = mode === "otherMsg" ? other : p;
  try { sig = await gov.aggregateGateSignature(target, c, pieces, T.g.public); } catch (_) { refused++; continue; }
  signed++;
  const ok = m => { try { return verify(xrpl.encodeForMultiSigning({ ...m, SigningPubKey: "" }, T.g.address), sig.TxnSignature, sig.SigningPubKey); } catch (_) { return false; } };
  if (!ok(target)) hole("a signature came out that doesn't verify (" + mode + ")", mode);
  if (target !== p || ok(other)) if (ok(other) && mode !== "otherMsg") hole("signature also valid for a different transaction", mode);
  if (mode === "otherMsg") hole("pieces made for one transaction were combined into a signature for another", mode);
  if (["flipD", "flipE", "badpt", "swap", "dupe", "id0", "bigid", "flipZ", "zeroZ", "bigZ"].includes(mode)) hole("a signature was produced from mangled input: " + mode, mode);
}
/* X-addresses: an X-address packs an account AND a destination tag into one string */
const exch = xrpl.Wallet.generate().address, T2 = makeTreasury({ recipients: [`${exch}:1001`, partner], balances: { XRP: 1e6 } });
for (const [dest, label] of [[xrpl.classicAddressToXAddress(exch, 666, false), "exchange X-address with the attacker's tag"], [xrpl.classicAddressToXAddress(partner, 5, false), "partner X-address with a hidden tag"], [xrpl.classicAddressToXAddress(exch, 1001, true), "Testnet X-address"]]) {
  const a = await approve(T2, { TransactionType: "Payment", Account: T2.tr, Destination: dest, Amount: "1000000" });
  if ((await gov.gateCheck(a.x, a.prop, a.votes, T2.B, T2.opts({ postedAtMs: a.t0 }))).ok) hole("payout to an " + label + " passed", dest);
}
for (const [k, ex] of holes) console.log(`✗ HOLE: ${k}`);
console.log(`\nround-25 fuzz: 150 signing sessions (${signed} signed, ${refused} refused), 3 X-address payouts — ${holes.size} kind${holes.size === 1 ? "" : "s"} of hole`);
if (holes.size) process.exitCode = 1;

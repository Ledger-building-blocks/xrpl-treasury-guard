/* Round 32: does the gate's idea of "the same transaction" match the ledger's? Take an approved transaction, rewrite
   it many random ways (other spellings of numbers, codes, tags, flags, addresses), and look for any rewrite the gate
   still accepts but that turns into DIFFERENT ledger bytes (outside the signing fields). */
import * as xrpl from "xrpl";
import * as gov from "../blocks/governance-gate.js";
import { makeTreasury, approve } from "./_gate-helpers.js";
let seed = Number(process.env.SEED || 32);
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }, pick = a => a[Math.floor(rnd() * a.length)];
const partner = xrpl.Wallet.generate().address, ISS = xrpl.Wallet.generate().address;
const T = makeTreasury({ recipients: [partner, `${partner}:7`], balances: { XRP: 1e6, ["USD." + ISS]: 1e6 } });
const base = [
  { TransactionType: "Payment", Account: T.tr, Destination: partner, Amount: "1000000" },
  { TransactionType: "Payment", Account: T.tr, Destination: partner, DestinationTag: 7, Amount: { currency: "USD", issuer: ISS, value: "100" } },
  { TransactionType: "TrustSet", Account: T.tr, LimitAmount: { currency: "USD", issuer: ISS, value: "1000000" }, Flags: 0x00020000 }];
const rewrites = [
  tx => ({ ...tx, Amount: typeof tx.Amount === "string" ? pick(["1000000.0", "01000000", "1e6", " 1000000", "0x0F4240"]) : { ...tx.Amount, value: pick(["100.0", "1e2", "100.00000000000000001", "0100"]) } }),
  tx => tx.Amount && typeof tx.Amount === "object" ? { ...tx, Amount: { ...tx.Amount, currency: pick(["0000000000000000000000005553440000000000", "usd", "USD "]) } } : tx,
  tx => ({ ...tx, Destination: tx.Destination ? pick([xrpl.classicAddressToXAddress(partner, false, false), xrpl.classicAddressToXAddress(partner, 7, false), " " + partner]) : tx.Destination }),
  tx => ({ ...tx, DestinationTag: pick(["7", 7.0, 4294967303]) }),
  tx => ({ ...tx, Flags: pick([undefined, 0, "0", 0x80000000, (tx.Flags || 0) | 0x80000000]) }),
  tx => ({ ...tx, LimitAmount: tx.LimitAmount ? { ...tx.LimitAmount, value: pick(["1e6", "1000000.0"]) } : undefined }),
  tx => Object.fromEntries(Object.entries(tx).reverse()),
];
const strip = b => { const d = xrpl.decode(b); if (d.Flags === 0) delete d.Flags; for (const k of ["Sequence", "Fee", "LastLedgerSequence", "SigningPubKey", "TxnSignature", "Signers", "NetworkID", "Memos"]) delete d[k]; return JSON.stringify(Object.keys(d).sort().map(k => [k, d[k]])); };
const enc = tx => { try { return xrpl.encode(Object.fromEntries(Object.entries({ ...tx, Sequence: 1, Fee: "12", SigningPubKey: "" }).filter(([, v]) => v !== undefined))); } catch (_) { return null; } };
const holes = new Map(); let accepted = 0, tried = 0;
for (const tx of base) {
  const a = await approve(T, tx, { n: 5 }), orig = enc(a.x);
  for (let i = 0; i < 300; i++) {
    let m = { ...a.x }; for (let j = 0; j < 1 + Math.floor(rnd() * 3); j++) m = pick(rewrites)(m); m.Memos = a.x.Memos;
    tried++;
    let ok = false; try { ok = (await gov.gateCheck(m, a.prop, a.votes, T.B, T.opts({ postedAtMs: a.t0, lastSignerChangeMs: 0 }))).ok; } catch (_) {}
    if (!ok) continue; accepted++;
    const b = enc(m); if (b && orig && strip(b) !== strip(orig)) { const k = JSON.stringify(Object.keys(m).filter(k => JSON.stringify(m[k]) !== JSON.stringify(a.x[k]))); if (!holes.has(k)) holes.set(k, m); }
  }
}
for (const [k, m] of holes) console.log(`✗ HOLE: rewrite of ${k} accepted by the gate but different on the ledger (Flags=${JSON.stringify(m.Flags)})`);
console.log(`\nround-32 fuzz: ${tried} rewrites, ${accepted} accepted by the gate — ${holes.size} kind${holes.size === 1 ? "" : "s"} of mismatch`);
if (holes.size) process.exitCode = 1;

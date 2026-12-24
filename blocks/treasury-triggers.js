/* Front-running-resistant treasury buys

   v2 (recommended): nobody can know the trigger early, not even the board.
   1. commitRound(): a fresh 32-byte secret is committed on the ledger as a hash, and the secret is split 4-of-7
      among board members (Shamir), so no single member can compute anything alone.
   2. The trigger is derived from that secret AND the hash of a FUTURE ledger (commit ledger + delay), which
      nobody can predict when the commitment is made.
   3. When that ledger closes, an automated buyer (separate wallet, capped balance) rebuilds the secret from
      3 shares, computes the trigger and places capped-price orders immediately: there's no window to tip anyone off.
   4. After the buy, the secret is revealed; verifyRound() lets anyone recompute the same trigger from public data.

   v1 functions (nextTrigger / verifyReveal) are kept below for compatibility.
   No fixed buy schedule. Each batch fires when waiting cash crosses a trigger drawn at random from a floor band,
   scaling with recent inflow, capped. Big batches split into random-size orders at random gaps.
   The trigger is COMMITTED as a hash before the buy and REVEALED after, so anyone can verify it was fixed in advance
   without being able to see it early. The same commit-reveal picks unannounced audit sites fairly. */
const C = globalThis.crypto;
export const DEFAULTS = { floor: [8000, 12000], inflowShare: [0.02, 0.05], cap: 250000, splitAbove: 50000, parts: [3, 6], gapMinutes: [2, 30] };
export function randInt(lo, hi) { const a = new Uint32Array(1); C.getRandomValues(a); return lo + Math.floor(a[0] / 2 ** 32 * (hi - lo + 1)); }
const hex = n => { const a = new Uint8Array(n); C.getRandomValues(a); return [...a].map(b => b.toString(16).padStart(2, "0")).join(""); };
export async function sha256Text(s) { const d = await C.subtle.digest("SHA-256", new TextEncoder().encode(s)); return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, "0")).join(""); }

/** Draw the next trigger. Publish { commit } now; keep { amount, salt } private until after the buy. */
export async function nextTrigger(inflow30d, o = DEFAULTS) {
  const floor = randInt(o.floor[0], o.floor[1]);
  const share = o.inflowShare[0] + randInt(0, 1e6) / 1e6 * (o.inflowShare[1] - o.inflowShare[0]);
  const amount = Math.min(o.cap, Math.max(floor, Math.round((inflow30d || 0) * share)));
  const salt = hex(16);
  return { amount, salt, commit: await sha256Text(amount + ":" + salt) };
}
/** Anyone can check a revealed trigger against the earlier commitment. */
export async function verifyReveal(commit, amount, salt) { return (await sha256Text(amount + ":" + salt)) === commit; }
/** Split a large buy into random-size orders at random gaps. */
export function splitOrder(total, o = DEFAULTS) {
  if (!(total > 0) || !Number.isFinite(total)) throw new Error("buy total must be a positive number");
  if (total <= o.splitAbove) return [{ usd: +total.toFixed(2), afterMin: 0 }];
  const n = randInt(o.parts[0], o.parts[1]), w = Array.from({ length: n }, () => randInt(50, 150)), sum = w.reduce((a, b) => a + b, 0);
  let left = total;
  return w.map((x, i) => { const usd = i === n - 1 ? +left.toFixed(2) : +(total * x / sum).toFixed(2); left -= usd; return { usd, afterMin: i ? randInt(o.gapMinutes[0], o.gapMinutes[1]) : 0 }; });
}
/** Provably fair random pick (e.g. audit sites). On its own this is only fair if nobody can try many seeds: use
    commitPick / pickMemo / verifyPickOnLedger below, which make the publisher commit once, on the ledger, in advance. */
export async function fairPick(items, k, seed, publicEntropy) {
  const scored = await Promise.all(items.map(async it => ({ it, s: await sha256Text(seed + ":" + publicEntropy + ":" + it) })));
  return scored.sort((a, b) => a.s < b.s ? -1 : 1).slice(0, k).map(x => x.it);
}

/* ---------------- v2: secret + future ledger hash ---------------- */
const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
(() => { let x = 1; for (let i = 0; i < 255; i++) { EXP[i] = x; LOG[x] = i; x ^= (x << 1) ^ (x & 0x80 ? 0x11b : 0); x &= 0xff; } for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]; })();
const gmul = (a, b) => (a && b) ? EXP[LOG[a] + LOG[b]] : 0, gdiv = (a, b) => a ? EXP[(LOG[a] + 255 - LOG[b]) % 255] : 0;
const toHex = b => [...b].map(x => x.toString(16).padStart(2, "0")).join("");
const fromHex = h => Uint8Array.from(h.match(/../g).map(x => parseInt(x, 16)));
async function sha256Bytes(bytes) { return new Uint8Array(await C.subtle.digest("SHA-256", bytes)); }
function split(secret, n, k) {
  const sh = Array.from({ length: n }, (_, i) => ({ x: i + 1, y: new Uint8Array(secret.length) })), cs = new Uint8Array(k);
  for (let b = 0; b < secret.length; b++) { cs[0] = secret[b]; C.getRandomValues(cs.subarray(1));
    for (const s of sh) { let y = 0, xp = 1; for (let j = 0; j < k; j++) { y ^= gmul(cs[j], xp); xp = gmul(xp, s.x); } s.y[b] = y; } }
  return sh.map(s => ({ x: s.x, y: toHex(s.y) }));
}
export function combine(shares) {
  // outside review (Dec 24): the same share handed in twice used to give back a plausible-looking WRONG secret
  if (!Array.isArray(shares) || shares.length < 2 || shares.some(s => !s || !Number.isInteger(s.x) || s.x < 1 || s.x > 255 || typeof s.y !== "string" || !/^([0-9a-f]{2})+$/i.test(s.y) || s.y.length !== shares[0].y.length)) throw new Error("combine needs at least two well-formed shares of the same length");
  if (new Set(shares.map(s => s.x)).size !== shares.length) throw new Error("the same share was given more than once: every share must have a different number");
  const ys = shares.map(s => fromHex(s.y)), out = new Uint8Array(ys[0].length);
  for (let b = 0; b < out.length; b++) { let acc = 0;
    for (let i = 0; i < shares.length; i++) { let num = 1, den = 1; for (let j = 0; j < shares.length; j++) if (i !== j) { num = gmul(num, shares[j].x); den = gmul(den, shares[i].x ^ shares[j].x); } acc ^= gmul(ys[i][b], gdiv(num, den)); }
    out[b] = acc; }
  return toHex(out);
}
export const ROUND_DEFAULTS = { ...DEFAULTS, delayLedgers: [20, 200], signers: 7, quorum: 4, maxSlippage: 0.01 };   // matches a 4-of-7 board

/** Start a round. Publish { commit, targetLedger } on the ledger (e.g. in a memo); give shares[i] to board member i; discard secret. */
/* The target ledger is sealed into the commitment too, so nobody can later claim a different (luckier) ledger. */
const commitOf = async (secretBytes, inflow30d, targetLedger) => toHex(await sha256Bytes(new TextEncoder().encode(toHex(secretBytes) + "|" + Math.round(inflow30d) + "|" + targetLedger)));
/** Post this memo on the ledger (from the treasury or a board account) to publish a round, BEFORE its target ledger. */
export const roundMemo = ({ commit, targetLedger }) => [{ Memo: { MemoData: toHex(new TextEncoder().encode(JSON.stringify({ t: "buy-round", c: commit, L: targetLedger }))).toUpperCase() } }];
/** inflow30d is REQUIRED and committed too, so nobody can change the inflow figure later to steer the buy size. */
export async function commitRound(currentLedger, o = ROUND_DEFAULTS, inflow30d) {
  if (!Number.isFinite(inflow30d)) throw new Error("commitRound needs the 30-day inflow figure, so it can be committed");
  const secret = new Uint8Array(32); C.getRandomValues(secret);
  const targetLedger = currentLedger + randInt(o.delayLedgers[0], o.delayLedgers[1]);   // random delay: also unknown in advance
  const commit = await commitOf(secret, inflow30d, targetLedger);
  const shares = split(secret, o.signers, o.quorum);
  secret.fill(0);
  return { commit, targetLedger, inflow30d: Math.round(inflow30d), shares };
}
/** Deterministic: the same secret + ledger hash + 30-day inflow always give the same trigger, so anyone can recompute it. */
export async function triggerFrom(secretHex, ledgerHash, inflow30d, o = ROUND_DEFAULTS) {
  const h = await sha256Bytes(new TextEncoder().encode(secretHex.toLowerCase() + ":" + ledgerHash.toUpperCase()));
  const u32 = i => ((h[i] << 24) | (h[i + 1] << 16) | (h[i + 2] << 8) | h[i + 3]) >>> 0;   // unsigned, 0 .. 2^32-1
  const u1 = u32(0) / 2 ** 32, u2 = u32(4) / 2 ** 32;
  const floor = Math.round(o.floor[0] + u1 * (o.floor[1] - o.floor[0]));
  const share = o.inflowShare[0] + u2 * (o.inflowShare[1] - o.inflowShare[0]);
  return Math.min(o.cap, Math.max(floor, Math.round((inflow30d || 0) * share)));
}
/** The buyer: rebuild the secret from a quorum of shares, check it against the commitment, compute the trigger. */
/* Tries every group of `quorum` shares, so one member handing in a bad share can't block the round (and is named). */
function* groupsOf(arr, k, s = 0, pick = []) { if (pick.length === k) { yield pick; return; } for (let i = s; i < arr.length; i++) yield* groupsOf(arr, k, i + 1, [...pick, arr[i]]); }
export async function openRound({ commit, shares, ledgerHash, inflow30d, targetLedger }, o = ROUND_DEFAULTS) {
  if (!Number.isInteger(targetLedger)) throw new Error("openRound needs the round's target ledger");
  const uniq = [...new Map(shares.map(s => [s.x, s])).values()];   // one share per member
  if (uniq.length < o.quorum) throw new Error(`need ${o.quorum} board shares, have ${uniq.length}`);
  for (const g of groupsOf(uniq, o.quorum)) {
    let secretHex; try { secretHex = combine(g); } catch (_) { continue; }
    if (await commitOf(fromHex(secretHex), inflow30d, targetLedger) !== commit) continue;
    const used = new Set(g.map(s => s.x));
    return { secretHex, amount: await triggerFrom(secretHex, ledgerHash, inflow30d, o), badShares: uniq.filter(s => !used.has(s.x) && combine([...g.slice(0, o.quorum - 1), s]) !== secretHex).map(s => s.x) };
  }
  throw new Error("shares, inflow figure or target ledger don't match the published commitment");
}
/** Anyone, after the reveal: did the buy use the committed secret and the right ledger? */
export async function verifyRound({ commit, secretHex, ledgerHash, inflow30d, amount, targetLedger }, o = ROUND_DEFAULTS) {
  if (await commitOf(fromHex(secretHex), inflow30d, targetLedger) !== commit) return { ok: false, reason: "revealed secret or inflow figure doesn't match the commitment" };
  const expect = await triggerFrom(secretHex, ledgerHash, inflow30d, o);
  return expect === amount ? { ok: true } : { ok: false, reason: `trigger should have been ${expect}, buy used ${amount}` };
}
/** The check to use: fetches the hash of the COMMITTED target ledger itself, so a buyer can't shop for a better ledger. */
/* commitTxHash: the transaction that published the round (roundMemo). It must be validated, carry this commitment
   and target, and sit at least the minimum delay BEFORE the target ledger, or the buyer could have known the hash. */
/* ---------- no grinding ----------
   Commit-reveal is only fair if the publisher gets ONE try. Otherwise an insider commits many rounds (or quietly drops
   unlucky ones and starts again) and reveals whichever outcome suits: the "last revealer" problem of on-chain
   randomness. So the verifier requires: the commitment came from the pinned publisher account; no other round of the
   same kind from that account was open at the same time; and every earlier round was revealed on the ledger. */
const memoOf = (tx, kind) => { for (const mm of (tx && tx.Memos) || []) { try { const j = JSON.parse(new TextDecoder().decode(fromHex(mm.Memo.MemoData))); if (j.t === kind) return j; } catch (_) {} } return null; };
const memoHex = obj => [{ Memo: { MemoData: toHex(new TextEncoder().encode(JSON.stringify(obj))).toUpperCase() } }];
/** Post after the buy: reveals the round's secret so anyone can check it (and so the next round is allowed). */
export const revealMemo = ({ commit, secretHex, kind = "buy" }) => memoHex({ t: kind + "-reveal", c: commit, s: secretHex });
async function publisherHistory(client, publisher, maxPages = 20) {
  const out = []; let marker;
  for (let i = 0; i < maxPages; i++) {
    const r = (await client.request({ command: "account_tx", account: publisher, limit: 200, marker })).result;
    for (const t of r.transactions || []) { const tx = t.tx_json || t.tx || {}; if (tx.Account !== publisher || (t.meta && t.meta.TransactionResult !== "tesSUCCESS") || t.validated === false) continue;
      out.push({ L: t.ledger_index ?? tx.ledger_index, hash: t.hash || tx.hash, tx }); }
    marker = r.marker; if (!marker) return out;
  }
  // outside round (Dec 22): past the read limit (strangers can fill any history), the publisher's own chain is read
  // (own-newest.js, loaded only here; without it this fails closed as before)
  const ownNewestOr = (await import("./own-newest.js")).ownNewestOr;
  const own = await ownNewestOr(client, publisher, "publisher's history is too long to check completely");
  return own.filter(t => t.meta.TransactionResult === "tesSUCCESS").map(t => ({ L: t.ledger_index, hash: t.hash, tx: t.tx_json }));
}
async function oneTryOnly(client, publisher, kind, myCommit, myCommitLedger, myTarget) {
  const hist = await publisherHistory(client, publisher), rounds = [], reveals = new Set();
  for (const h of hist) { const m = memoOf(h.tx, kind + "-round"); if (m) rounds.push({ c: m.c, L0: h.L, L: m.L }); const rv = memoOf(h.tx, kind + "-reveal"); if (rv) reveals.add(rv.c); }
  for (const r of rounds) {
    if (r.c === myCommit) continue;
    if (r.L0 <= myTarget && myCommitLedger <= r.L) return `another ${kind} round (${String(r.c).slice(0, 8)}…) was open at the same time: whoever runs several at once can pick the luckiest`;
    if (r.L0 < myCommitLedger && !reveals.has(r.c)) return `an earlier ${kind} round (${String(r.c).slice(0, 8)}…) was never revealed: skipping unlucky rounds would let someone re-draw`;
  }
  return null;
}
export async function verifyRoundOnLedger(client, { publisher, commit, targetLedger, secretHex, ledgerHash, inflow30d, amount, commitTxHash }, o = ROUND_DEFAULTS) {
  if (!commitTxHash) return { ok: false, reason: "need the transaction that published the round's commitment" };
  if (!publisher) return { ok: false, reason: "need the publisher account (the treasury or board account that posts rounds), built into your checker" };
  const ct = (await client.request({ command: "tx", transaction: commitTxHash })).result || {}, cx = ct.tx_json || ct;
  if (!ct.validated || (ct.meta && ct.meta.TransactionResult !== "tesSUCCESS")) return { ok: false, reason: "the commitment transaction isn't validated" };
  if (cx.Account !== publisher) return { ok: false, reason: `the round was published by ${cx.Account}, not by ${publisher}` };
  const once = await oneTryOnly(client, publisher, "buy", commit, ct.ledger_index, targetLedger);
  if (once) return { ok: false, reason: once };
  let m = null; for (const mm of cx.Memos || []) { try { const j = JSON.parse(new TextDecoder().decode(fromHex(mm.Memo.MemoData))); if (j.t === "buy-round") m = j; } catch (_) {} }
  if (!m || m.c !== commit || m.L !== targetLedger) return { ok: false, reason: "the published commitment names a different round or target ledger" };
  if (!(ct.ledger_index <= targetLedger - o.delayLedgers[0])) return { ok: false, reason: `the commitment was published in ledger ${ct.ledger_index}, too close to (or after) target ledger ${targetLedger}` };
  const r = await client.request({ command: "ledger", ledger_index: targetLedger });
  const real = (r.result.ledger_hash || (r.result.ledger && r.result.ledger.ledger_hash) || "").toUpperCase();
  if (!real) return { ok: false, reason: "couldn't read the target ledger" };
  if (ledgerHash && ledgerHash.toUpperCase() !== real) return { ok: false, reason: `buy used ledger hash ${ledgerHash.slice(0, 8)}…, but ledger ${targetLedger} is ${real.slice(0, 8)}…` };
  return verifyRound({ commit, secretHex, ledgerHash: real, inflow30d, amount, targetLedger }, o);
}
/** Highest price the buyer may pay: the on-ledger oracle price plus a small allowance. */
export const maxPrice = (oraclePrice, o = ROUND_DEFAULTS) => { if (!(Number(oraclePrice) > 0) || !Number.isFinite(Number(oraclePrice))) throw new Error("no valid oracle price: don't buy"); return +(oraclePrice * (1 + o.maxSlippage)).toFixed(8); };

/* ---------- audit picks with the same protection ----------
   commitPick: make a secret seed and commit to it, to the exact list of sites and to a future ledger. Post pickMemo()
   from the publisher account BEFORE the target ledger; after it closes, the picks are fairPick(items, k, seed, hash of
   the target ledger), and anyone can check them with verifyPickOnLedger. Reveal with revealMemo({ kind: "pick" }). */
const pickCommitOf = async (seed, itemsHash, k, L) => sha256Text([seed, itemsHash, k, L].join("|"));
export const itemsHashOf = items => sha256Text(JSON.stringify(items));
export async function commitPick(items, k, currentLedger, o = ROUND_DEFAULTS) {
  if (!(Number.isInteger(k) && k >= 1 && k <= items.length)) throw new Error("k must be between 1 and the number of sites");
  const seed = hex(32), targetLedger = currentLedger + randInt(o.delayLedgers[0], o.delayLedgers[1]), itemsHash = await itemsHashOf(items);
  return { seed, k, targetLedger, itemsHash, commit: await pickCommitOf(seed, itemsHash, k, targetLedger) };
}
export const pickMemo = ({ commit, targetLedger, itemsHash, k }) => memoHex({ t: "pick-round", c: commit, L: targetLedger, ih: itemsHash, k });
export async function verifyPickOnLedger(client, { publisher, commitTxHash, seed, items, k, picked }, o = ROUND_DEFAULTS) {
  if (!publisher || !commitTxHash) return { ok: false, reason: "need the pinned publisher account and the transaction that published the pick" };
  const ct = (await client.request({ command: "tx", transaction: commitTxHash })).result || {}, cx = ct.tx_json || ct;
  if (!ct.validated || (ct.meta && ct.meta.TransactionResult !== "tesSUCCESS")) return { ok: false, reason: "the pick's commitment isn't validated" };
  if (cx.Account !== publisher) return { ok: false, reason: `the pick was published by ${cx.Account}, not by ${publisher}` };
  const m = memoOf(cx, "pick-round"); if (!m) return { ok: false, reason: "that transaction doesn't publish a pick" };
  const ih = await itemsHashOf(items);
  if (m.ih !== ih || m.k !== k) return { ok: false, reason: "the list of sites or the number picked differs from what was published" };
  if (await pickCommitOf(seed, ih, k, m.L) !== m.c) return { ok: false, reason: "the revealed seed doesn't match the commitment" };
  if (!(ct.ledger_index <= m.L - o.delayLedgers[0])) return { ok: false, reason: "the pick was published too close to its target ledger" };
  const once = await oneTryOnly(client, publisher, "pick", m.c, ct.ledger_index, m.L); if (once) return { ok: false, reason: once };
  const r = await client.request({ command: "ledger", ledger_index: m.L }), real = (r.result.ledger_hash || (r.result.ledger && r.result.ledger.ledger_hash) || "").toUpperCase();
  if (!real) return { ok: false, reason: "couldn't read the target ledger" };
  const expect = await fairPick(items, k, seed, real);
  return JSON.stringify(expect) === JSON.stringify(picked) ? { ok: true, picked: expect } : { ok: false, reason: `the picks should have been ${expect.join(", ")}` };
}

/* Round 82 (go-public sweep, Dec 23): garbage in. Every exported function of every block was called with hostile
   arguments and hostile servers (missing values, huge strings, NaN, huge numbers, objects built to poison
   Object.prototype, servers that throw, hang, loop or answer junk). One thing fell out: the board layout audit looped
   over whatever counts it was given, so one huge number (a typo, a bad config file) ran the program out of memory
   instead of giving an answer. Tested first on the code as it was. "BLOCKED" is good. */
import { spawnSync } from "node:child_process";
import * as bm from "../blocks/board-multisig.js";
const results = [], controls = [];
async function attack(a, n, fn) { let v; try { v = (await fn()) ? "GOT THROUGH" : "BLOCKED"; } catch (e) { v = "BLOCKED"; if (process.env.WHY) console.log("   why: " + e.message); } results.push(v); console.log(`${v === "BLOCKED" ? "✓ BLOCKED    " : "✗ GOT THROUGH"} [${a}] ${n}`); }
async function control(n, fn) { let ok = false; try { ok = !!(await fn()); } catch (e) { console.log("   why: " + e.message); } controls.push(ok); console.log(`${ok ? "✓ WORKS      " : "✗ BROKEN     "} [honest] ${n}`); }
// run the call in its own small process: an answer (or an ordinary refusal) within 10 seconds, or it got through
const quick = args => { const r = spawnSync(process.execPath, ["--max-old-space-size=256", "--input-type=module", "-e",
  `import * as bm from ${JSON.stringify(new URL("../blocks/board-multisig.js", import.meta.url).href)}; try { bm.auditLayout(${args}); console.log("answered"); } catch (e) { console.log(e instanceof RangeError ? "crashed" : "refused"); }`],
  { timeout: 10000, encoding: "utf8" }); return r.status === 0 && /answered|refused/.test(r.stdout) ? r.stdout.trim() : "died"; };

await attack("garbage", "A board count of 9,007,199,254,740,992 runs the layout audit out of memory", async () => quick("undefined, 2 ** 53, 2 ** 53") === "died");
await attack("garbage", "A recovery count of a billion does the same", async () => quick("undefined, 5, 1e9") === "died");
await attack("garbage", "Infinity as a count never finishes", async () => quick("undefined, Infinity, 3") === "died");
for (const [what, args] of [["a negative count", [undefined, -1, 3]], ["a fractional count", [undefined, 2.5, 3]], ["NaN as a count", [undefined, NaN, 3]], ["text as a count", [undefined, "5", 3]],
  ["more than 32 signers in all", [undefined, 20, 13]], ["no weights at all", [null, 5, 3]], ["a quorum of zero", [{ boardWeight: 3, recoveryWeight: 2, quorum: 0 }, 5, 3]], ["a NaN weight", [{ boardWeight: NaN, recoveryWeight: 2, quorum: 9 }, 5, 3]]])
  await attack("garbage", `The audit answers "no problems" (or anything at all) for ${what}`, async () => { bm.auditLayout(...args); return true; });
await control("The standard 5 board + 3 recovery layout still passes its own audit", async () => bm.auditLayout().length === 0);
await control("A bad layout is still reported (recovery keys alone can sign)", async () => bm.auditLayout({ boardWeight: 3, recoveryWeight: 5, quorum: 9 }).some(p => /recovery keys alone/.test(p)));
await control("The largest real layout (32 signers) is audited", async () => Array.isArray(bm.auditLayout({ boardWeight: 3, recoveryWeight: 2, quorum: 30 }, 20, 12, 10, 1)));

const through = results.filter(r => r !== "BLOCKED").length, broken = controls.filter(c => !c).length;
console.log(`\nRound 82 (garbage in): ${results.length} attacks: ${results.length - through} blocked, ${through} got through · ${controls.length} honest checks: ${controls.length - broken} work`);
if (through || broken) process.exit(1);

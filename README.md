# XRPL Treasury Guard

[![tests](https://github.com/Ledger-building-blocks/xrpl-treasury-guard/actions/workflows/test.yml/badge.svg)](https://github.com/Ledger-building-blocks/xrpl-treasury-guard/actions/workflows/test.yml)

> **Status: Testnet only. Not audited.** These blocks have been attacked on purpose, many times, and every hole found was fixed and written up in the changelog. That is not a security audit, and no outside auditor has reviewed this code yet. Don't put real money through it.

A shared treasury on the XRP Ledger that no small group of people, and no single stolen key, can drain.

## Try it

- **In your browser:** [live Testnet demo](https://ledger-building-blocks.github.io/xrpl-building-blocks/demo.html). A treasury is set up on the test network, two attempts to drain it are refused, and one honest payout goes through.
- **On your computer:** the [5-minute Testnet quickstart](docs/quickstart.md) runs the same flow as code you can read and change.

## Why this exists

The biggest crypto thefts weren't clever math; they were a handful of keys, or the people holding them, getting compromised (Ronin, Harmony, Multichain, Bybit). A treasury that holds money for others needs more than "3 of 5 board members sign": it needs rules about *what* they can sign, a delay so the public can see what's coming, and a second key that only signs things that follow the rules. This add-on is that set of rules, written so the treasury can't quietly break them.

## What's inside

| File | What it does |
|---|---|
| `blocks/governance-gate.js` | **Propose → vote → wait → sign.** Votes cast before the proposal was public don't count, and once the deciding vote is in, the approved proposal stays public for up to 24 hours more before it can run. A gatekeeper key, split 2 of 3 among independent services (created together, so the whole key never exists anywhere), co-signs only an exact match to a proposal that was published, voted on and waited out. If one service goes silent or sabotages, the release moves on to the other two after a time limit and reports which service failed. Caps on every payout, trade and lock; a 7-day cooling period for new recipients; a lockdown check that also finds anything left behind during setup. |
| `blocks/board-multisig.js` | Board signing on a weighted signer list: replacing a member, turning off the master key, surviving the loss of several members while recovery keys alone can never sign, heartbeats, a "no more than two keyholders per region" check, and plain-words signing summaries with a fingerprint to compare on a second device. |
| `blocks/treasury-vault.js` | Time-locked slices that unlock one at a time, a calculator for the most anyone could reach in N days, and public alerts for risky activity (including money leaving through other people's transactions). |
| `blocks/treasury-triggers.js` | Buys nobody can predict or rig: the trigger comes from a secret split among board members plus a future ledger hash, committed once on the ledger and checkable by anyone afterward. Also a provably fair random pick (e.g. which sites get audited). |
| `blocks/price-oracle.js` | On-ledger prices: median across vetted providers, re-read when stale, and cross-checked against the ledger's own market before any trade is valued. |

## Quick start

```js
import * as gate from "./blocks/governance-gate.js";

// 1. A board member proposes. gate.proposalMemo(proposal) puts who is paid, how much and why on the ledger in plain text,
//    for good (so no private details in the reason). gate.readProposal(memo) lets anyone read it back and check it
const proposal = await gate.createProposal(tx, { reason: "Pay the well contractor, milestone 2" });
// 2. Board members vote on the ledger; 3. the waiting period passes;
// 4. each gatekeeper service checks everything itself before it co-signs:
const verdict = await gate.gateCheck(tx, proposal, votes, board, options);
if (!verdict.ok) console.log(verdict.reasons);   // every rule it broke, in plain words
```

Set up a treasury with `gateSignerList()` and check it with `readLockdown()` + `lockdownIssues()` **before** putting any money in.

## How it's been tested

`npm test` runs this add-on's own share of the attack rounds: **426 attacks, all blocked**, and 106 checks that honest use still works. Among them:

- Draining attempts and copies of real incidents.
- Random-input stress tests.
- A mutation sweep that switches rules off one at a time to confirm a test notices. Coverage of every rule is still being filled in.
- Races, setup time bombs and config mistakes.

## Where this can go next

- Hardware security modules or secure enclaves for the gatekeeper services.
- On-ledger governance with native Smart Escrows when they arrive.
- A ready-made dashboard showing proposals, votes and waiting periods to the public.
- Policies for public bodies (town budgets, grant programs) as well as nonprofits.

## Part of XRPL Building Blocks

This add-on is one piece of [XRPL Building Blocks](https://github.com/Ledger-building-blocks/xrpl-building-blocks), open tools for putting real-world money flows on the XRP Ledger so anyone can follow a dollar. That repository has every add-on together, the full attack suite, a live Testnet demo, a Testnet test page and the threat model. The watchdog that reads the ledger for warning signs is [Ledger Watch](https://github.com/Ledger-watch/ledger-watch).

**Status:** this is the core, not the finished building. It's tested hard but not yet audited by an outside firm. Use it on Testnet first. Ideas, issues and forks are welcome.

## How this was built

This project was built with AI assistance: the code, tests and attack rounds were written with Anthropic's Claude, directed and reviewed by the maintainer. Every claim in this README is backed by a test you can run yourself with `npm test`. That's the point: you shouldn't have to trust who wrote it, only what the tests show.

## License

Apache-2.0. See `LICENSE`.

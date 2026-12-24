# Changelog

Every fix here was found by a round of deliberate attacks against the code, run after the previous round's fixes. Holes are listed only after they're fixed, and each fix comes with a test that proves it.

## Packaging: the README's test counts now check themselves

- `npm test` now runs `scripts/run-tests.mjs`, which runs every test file, counts the attacks blocked and the honest-use checks that ran, and fails if the README states different numbers. An outside reviewer found several READMEs had fallen behind the tests; with this, a README that is off fails the build.
- README counts corrected to what the tests run. `package.json` has a description and homepage.

## Packaging: a way in for new readers (no change to any block)

- **Status line.** The README now says at the top that this is Testnet only and has not been audited.
- **5-minute quickstart.** `docs/quickstart.md` and `examples/treasury-quickstart.mjs` set up a guarded treasury on Testnet, show two refusals and one honest payout, and say plainly what the quickstart shortens (the wait is back-dated, the votes are handed over, the gatekeeper runs in one process).
- **One claim softened.** The README said the mutation sweep switched off each rule. That was not verified for every rule, so it now says coverage is still being filled in.
- A live browser demo of the same flow is in the main repository: https://ledger-building-blocks.github.io/xrpl-building-blocks/demo.html

## Round 82 (December 2026): garbage in

A sweep before more add-ons are opened up: every exported function of every block was called with hostile arguments and hostile servers. About 7,000 calls. No function hung, poisoned `Object.prototype`, or answered "yes" to garbage where that would matter.

One thing fell out. `auditLayout` in `blocks/board-multisig.js` looped over whatever counts it was given, so a huge or endless number (a typo, a bad config file) ran the program out of memory instead of giving an answer, and a negative, fractional or missing number got an answer that meant nothing. It now takes only whole counts from 0 to 32 (32 signers in all, the ledger's own limit), whole weights and a quorum of at least 1, and refuses anything else with an ordinary error. 11 attacks; 10 got through before the fix.

## Round 81 (December 2026): a stranger can fill your history

Measured on Testnet: DepositAuth and the DisallowIncoming flags block a stranger's checks, trust lines and payment channels, but not their escrows or credentials, which still land in your account's history for only the fee. A check that reads the whole history and stops at a page limit could be stopped for everyone that way. 16 attacks; 12 got through before the fix.

The fix is a second way to read an account's own transactions (`blocks/own-chain.js`, `blocks/own-newest.js`). An account that turns on AccountTxnID tracking (SetFlag 5) as its first transaction links every later transaction of its own to the one before it. When a history is too long to page, the blocks walk that chain backwards from the live account, recompute every hash, require each sequence to be one below the last, and stop only at the transaction that started the chain. A stranger's transactions are not on it, so a flood no longer matters. An account that never started the chain still fails closed, as before.

Now read this way when the history is long: whether a proposal ran and when it was posted, votes, recipients, trades and outflows in the governance gate; lapsed board members (a walked chain proves silence; an unreadable one still counts the member as present); the official address list; a publisher's history in the treasury triggers; proof history, a reused escrow secret and earlier attestations in proof escrow; and a payer's earlier payment for the same proof.

Two checks depend on transactions that other people sent, which aren't on the account's own chain. When the history is too long to search, they refuse rather than guess: a second escrow for the same delivery once another escrow has closed, and the partner's side of the payout check.

Mutation checks: each new fallback and the chain's hash and start checks were switched off one at a time; a test failed every time.

## Round 80 (December 2026): an error is only a claim

A second outside review said that retry decisions leaned on the wording of error messages. Followed up, that turned into a way to pay twice with an honest server. 15 attacks; 13 got through before the fix.

| What was tried | Got through before the fix | What blocks it now |
|---|---|---|
| A payment lands in the very last ledger it was allowed in; the xrpl library, which doesn't look the transaction up at that point, reports it as expired; read as never applied, it is sent again | Yes | After any error, the validated ledger is asked about the exact transaction. Found there, that result is the answer |
| An error worded like a refusal (`tefPAST_SEQ`, `tefALREADY`, a local `tel` code) while the transaction is validated or can still be relayed | Yes | Wording alone no longer decides anything: only "not on the ledger and past its last ledger" or a malformed (`tem`) transaction counts as never applied |
| A vague message containing "temporarily" read as a `tem` refusal (the old check ignored upper and lower case) | Yes | The code must be the exact upper-case result code |
| A payout's proof freed for a second payment, or a gift-split batch marked safe to re-send one by one, on wording alone | Yes | The proof stays claimed, and the fallback stays off, unless the ledger shows the first transaction can never apply |

Also in this round, from the same review: the READMEs of Proof Escrow, Delivery Codes and Donor Cards now say plainly which records live in memory and have to be saved by the application.

## Round 79 (December 2026): "paid" and "done" must mean final

An outside review of the public code pointed at three weaknesses. Each was reproduced first, then fixed. 22 attacks; 20 got through before the fixes.

| What was tried | Got through before the fix | What blocks it now |
|---|---|---|
| Two payments for the same delivery (one payer or two funders) both checked before either lands, then both paid | Yes | `settlePayout()` claims the proof in one atomic step before paying, so only one payment for a proof can be in flight |
| A payment handed to settle without ever being checked, or swapped for another after the check | Yes | `settlePayout()` runs the whole check itself, at the moment of payment, on the exact payment it then sends |
| A signed payment with no expiry, held back and sent much later | Yes | The check refuses a payment without `LastLedgerSequence` |
| The connection drops after sending, and a fresh payment for the same proof is settled | Yes | The proof stays claimed until someone looks the first payment up |
| A treasury release the server accepted, which then fails or never reaches a ledger: reported as released | Yes | `submitGated()` reports success only once a validated ledger shows it |
| A release or board transaction the server answered with "queued" or "already have it", which then goes through: reported as refused | Yes | Only a refusal that can never turn into success is reported straight away; anything else waits for the validated answer |
| A submit answer that isn't from a validated ledger, read as final (payouts, escrow lock and release, signer-list changes, gift-split batches) | Yes | Refused as an unknown outcome, with the transaction hash to look up |

**Changed for callers:** `settlePayout(client, presigned, options)` now needs the same options as `verifyPayout()` (`proofIssuer`, `confirm`), plus an optional `claims` store. A facilitator that restarts, or runs as more than one process, should pass its own store whose `claim(id)` is a single "insert if absent" kept on disk or in a database. `submitGated()` and `multisignAndSubmit()` now return only after the validated ledger has answered.

**Limit, stated plainly:** two separate facilitators that share no store can still both pay for one proof at the same moment. The second payment shows on the ledger afterwards, but it isn't prevented. Funders who don't share a facilitator should use the escrow path, where the money for a delivery is locked once.

## Round 77 (December 2026): future XRPL changes

The XRP Ledger keeps adding features through amendments (vaults and lending are next). A check written against today's list of ledger objects silently ignores tomorrow's. 5 attacks; 4 got through before the fix and all are blocked now (`test/attacks77.test.js`).

- **Unknown objects.** The treasury's lockdown check only looked for the object types it knew were risky, so a Vault (XLS-65), a Loan (XLS-66) or any object type a future amendment adds passed without comment. Now only a short list of types known to be harmless passes; anything else is flagged until someone checks what it can do with the treasury's money.
- **NFT buy offers.** A buy offer from the treasury (anyone holding that NFT can take the money behind it) wasn't flagged. It is now.
- Already safe: a new transaction type (like VaultWithdraw) is refused outright, because the gate only allows the types it knows.

## Round 76 (December 2026): the build and publish setup

The code can be perfect and still be poisoned on its way to users (the April 2025 xrpl.js package backdoor is exactly this). The setup was already right, but nothing checked it, so 7 kinds of tampering would have gone unnoticed. A new check (`test/attacks76.test.js`, also in every add-on repository) now runs with every test and fails on any of them:

- a dependency not pinned to one exact version, or an install script in package.json;
- a lockfile entry without an integrity hash, or downloaded from anywhere but the npm registry;
- a test workflow that isn't read-only, uses secrets, runs on `pull_request_target`, installs with scripts on, keeps the checkout token, or uses a third-party action.

Also this round: every repository now runs its full test suite automatically on each push (read-only), and GitHub's dependency alerts, secret scanning with push protection and private vulnerability reporting are on.

## Round 75 (December 2026): fee spikes and unknown outcomes

4 attacks on how transactions are sent; all 4 got through before the fix and are blocked now (`test/attacks75.test.js`).

- **Fee spikes.** Every block let the server fill in the fee and paid it, however high, so a congested network or a lying server could charge 1.9 XRP for a transaction that normally costs 0.00001 XRP. Every block now refuses a fee above 0.5 XRP (`MAX_FEE_DROPS`).
- **Unknown outcomes.** If the connection dropped right after a transaction was sent, the error looked like an ordinary failure, so an app could retry and pay or lock money twice. The error is now marked `unknownOutcome: true` and carries the transaction's `hash`, so the app can look it up before trying again. Definite refusals (tem/tef/tel codes, an expired transaction) are not marked.

## Round 74 (December 2026): vote timing and buried votes

3 governance tricks; all 3 got through before the fix and are blocked now (`test/attacks74.test.js`).

- **Last-second approvals.** A proposal could sit with no votes for its whole waiting period, then get its approvals in the last minutes and run at once, so nobody could react to the approval itself (the Beanstalk pattern). Once the deciding vote is in, the approved proposal now stays public for a third of its waiting time (up to 24 hours) before it can run, like a governance timelock.
- **Votes arranged out of sight.** Votes cast on a proposal's id before the proposal was posted publicly counted. They don't anymore.
- **Buried votes.** Anyone could send a board member hundreds of tiny payments so that member's votes fell off the first page the gate read. Every page is read now.

## Round 73 (December 2026): knocking the gatekeeper offline

4 ways to stall a treasury release without stealing anything; 2 got through before the fix and all 4 are blocked now (`test/attacks73.test.js`).

- **A silent service.** The 2-of-3 gatekeeper already worked around a service that refused or sent a bad signature piece, but one that simply never answered hung the release forever. Every call to a service now has a time limit (`timeoutMs`, default 30 seconds), after which the other two are tried.
- **Who failed?** When services failed, the error only named the last problem. Each failure is now recorded against the service that caused it, and `onServiceProblem` reports it even when the release succeeds anyway, so the board knows which machine to fix.
- Already safe: a "queued" network result followed by a retry doesn't pay twice, and a service that stalls on its commitment is skipped.

## Round 67 (December 2026): "an error means it didn't happen", everywhere else

The round-66 bug (reading a vague error as "nothing happened") was looked for in every block. It turned up in two more places; all 4 attacks got through before the fix and are blocked now (`test/attacks67.test.js`).

- **Treasury guard: a hidden delegation.** The lockdown check reads whether another account may send payments for the treasury (Permission Delegation). Almost any error from that lookup was read as "this network has no delegations". Now only the server's exact "unknown type" answer counts, and delegations are also looked for among the treasury's own ledger objects.
- **Donor cards: two cards for one donor.** If the first mint landed but the wait timed out, the code minted a second card. It now retries only when the ledger definitely refused the first mint.

## 0.1.0 — first release (December 2026)

The core of this add-on (governance-gate, board-multisig, treasury-vault, treasury-triggers, price-oracle), after 61 rounds of attacks on the whole collection.

- Every round (what was tried, how much got through before the fix, and what now blocks it) is in [`docs/threat-model.md`](docs/threat-model.md), under "Attacks we ran, and what we fixed".
- This repository's own tests (`npm test`) are the rounds that target these blocks; the full suite (613 attacks, all blocked, plus 137 honest-use checks) is in [xrpl-building-blocks](https://github.com/Ledger-building-blocks/xrpl-building-blocks).

Future rounds are added at the top of this file.

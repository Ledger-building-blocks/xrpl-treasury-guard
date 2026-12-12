# Changelog

Every fix here was found by a round of deliberate attacks against the code, run after the previous round's fixes. Holes are listed only after they're fixed, and each fix comes with a test that proves it.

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

# Changelog

Every fix here was found by a round of deliberate attacks against the code, run after the previous round's fixes. Holes are listed only after they're fixed, and each fix comes with a test that proves it.

## Round 85 (December 2026): five AIs read the vote gate side by side

20 attacks on the gate; 19 got through before the fixes, all are blocked now, with 10 honest checks beside them. 12 more on the new public notice.

**Behaviour changes to know about**

- **Proposal ids are different** (version 2: every field is kept apart, so two proposals can't share an id). Votes on proposals opened before this don't carry over.
- **A vote in the same ledger as the proposal doesn't count.** Nobody can show it came after.
- **Two seats that share a signing key count as one yes.** Pass `signerKeysFromLedger` so the gate can see the keys.
- **A history that was cut off, or lines that weren't all read, means no.** The gate used to decide on what it had.

**Also fixed**

- A date that isn't a real date switched off the waiting period. It is refused.
- A limit of zero was read as "no limit". It means zero.
- A payout escrow the gatekeeper itself had signed blocked later payouts. It doesn't any more.
- A dropped connection after sending could lead to paying twice. The sender now looks the payment up by its hash until its last ledger has passed, and hands over the signed payment first (`onSigned`).

**Sending**

- **"Refused" is one server's word.** A server could pass a payment on and then answer that it was malformed. That was read as "never sent", so it could be sent again. And when the look-up afterwards failed, that counted as "not there". Now the ledger itself is waited for (about a minute) until the transaction is found or can no longer land.

**The public can now read what is proposed**

The memo that starts the waiting period used to hold only the proposal's id. Anyone could see that something was coming, but not who would be paid, how much, or why, so the wait didn't give people much to object to. Now:

- The memo holds the whole proposal in plain text. `readProposal(memo)` reads one back and checks it.
- The clock starts only if the posted details add up to the id the board votes on. A bare id, another payee, a nicer reason, a second "reason" or an extra note doesn't count as posted (12 attacks blocked, 4 honest checks).
- A proposal too long for the ledger's memo space is refused when it's created, and so is a reason with hidden or text-reversing characters.
- **It stays on the ledger for good.** Keep private people's names and details out of the reason.

## Round 84 (December 2026): the first outside review by a second AI

A second AI (not the one that wrote this code) was given the add-ons cold and asked to break them. It read the code, wrote its own attacks, ran them, and then switched checks off one at a time to see whether the tests noticed. **Its attacks got through in every add-on it tried** (21 in the first three, with full reports; more in the next three, from its summaries). None moved money on its own (the ledger refused the malformed ones, and other layers stood behind the rest), but each was a place where a check said yes without the facts. All are fixed, and each is now a test that fails on the old code.

**Treasury gate (6 holes)**

- **Votes with no ledger time.** A vote handed to `gateCheck` without the time it was cast skipped both the "cast before the proposal was public" rule and the stay-public period, silently. A vote without its time no longer counts. (The real services always read votes, with their times, from the ledger themselves.)
- **A yes taken back in the same ledger still counted.** Two votes from one member in one ledger share a timestamp and were read in the wrong order. Votes now carry their sequence number, and a tie that can't be ordered is not a yes.
- **The trust line's token was never looked at.** The gate would sign an unlimited line to any token. A line may now only be opened to a token on the treasury's approved list (`allowedTrustLines`); closing a line is always allowed.
- **One account, two seats.** A signer list naming the same account twice passed the "5 to 7 board members" count.
- **A negative fee passed the fee cap.** The fee must now be a plain whole number of drops. The same fix went into every block's sending code.
- **A flood of requests pushed out a waiting signing round.** A full pool now refuses new requests instead of dropping the oldest.

**Proof escrow and proof-gated payouts (10 holes)**

- **A payout was tied to its proof and its partner, but never to an amount.** 1000 XRP could be settled against a proof worth 10. `verifyPayout` and `settlePayout` now need `payoutLimit`: the most this proof may pay, in a stated asset. **This changes how the block is called.**
- **A proof with no photo skipped every photo check without a word.** `checkDelivery` now refuses one unless the checker passes `requirePhoto: false`, and its answer says whether a photo was compared. **This changes the default.**
- **A value of 1e999, and a self-reported mark written as text.** The proof record is JSON anyone can mint; its value must be a real number and its mark exactly 0 or absent.
- **Release:** two checkers with the same share number crashed it; a lowercase condition never released (and blamed the checkers); a bad share posted later hid a good one. All three fixed.
- **The lock-time scan for a reused secret stopped at 50 pages and locked anyway.** It now refuses.
- **A payout value of NaN got the easier checker tier.** An amount that can't be read is treated as large.
- **An unexpected destination tag was accepted.** A tag the facilitator didn't state is refused.

**Gift split (5 holes)**

- **A gift that isn't a number.** The co-signer compared amounts with "<", and text, a missing value or 1e999 compares false with everything, so "the gift is too small" never fired and the program wallet agreed to pay out against no valid gift.
- **A negative "gift" cancelled a real one.**
- **A total of 1e999 split into NaN and Infinity.**
- **A minimum of NaN in the rules switched the gift requirement off.**
- Amounts are now plain positive numbers or the co-signer refuses, and the last comparison is written so that anything that isn't a real "enough" is a no.

**Delivery codes (recipient codes and pallet codes)**

- **Times given as text.** A code's lifetime or issue time passed as text got through the range checks ("1000" > 0 is true) and was then joined to the time instead of added, so the expiry landed thousands of years out and the 72-hour limit stopped applying. Times must now be real numbers, and "expired" is written so that anything that isn't a real time is expired.
- **Delivery 123 and delivery "123" were two keys**, so one delivery could hold two live codes. The id is now one text key.
- **A broken seal was flagged and then forgotten.** After a broken-seal pickup the drop went through as delivered, and a broken-seal drop was recorded as the pallet's one drop-off. A broken seal now puts the pallet on hold until a person decides (`resolveHold`). **This changes behaviour.**

**Donor cards**

- **A back-dated card gift cleared at once.** The 120-day clearing clock ran from whatever date the caller gave. It now also counts from when the gift was recorded, unless the caller states that the processor confirmed the date (`CHARGE_DATE_VERIFIED`). **This changes behaviour.**
- **A donor revoked for fraud could come back through the lost-wallet path**, which never read why the old card was revoked. The appeal rule now applies there too. A revoked card no longer takes gifts.
- **A registry rebuilt by hand from saved data forgot which gifts were already counted.** It now rebuilds that memory itself.
- One of the reviewer's findings was checked and **not accepted**: it said the donor-side offer check tests the wrong flag for a sell offer. The ledger's own definitions give that flag the value the check uses. The check had no tests, though, and now has one for each rule.

**Official addresses**

- **A revoked address could come back to life.** The finder of the newest official list read only the first memo of each transaction, took the first list in whatever order the server sent the history, and accepted entries that weren't validated or carried no result. Now every memo and every page is read, the newest list is chosen by its place on the ledger, and only a validated success counts.
- An empty expected domain used to "match" an account with no Domain at all.
- The two headline checks (listed in the organization's file; the account's Domain matches) each have their own tests now; before, every test passed both at once, so either could have been deleted unnoticed.

**The checks nobody was watching**

The reviewer's sweep found that an add-on's own tests often didn't notice when a single check was switched off: 14 of 19 in proof escrow (the check that ties a release to the escrow's condition among them), 12 of 17 in gift split, 1 of 12 in the treasury gate. The full suite in the main repository covered more, but each add-on is published on its own, and that is how people will run it. Each of those checks now has its own test in the add-on that carries it, and the flood-proof history reader (`own-chain.js`) has a test file of its own. Re-running the sweep: every one of the reviewer's cases is now noticed; in gift split, 47 of 48 checks are noticed and the last gives the same answer either way.

About 670 new attacks across the add-ons, counting the second part from the full reports. On the code as it was, nearly 300 of them got through.

**Board, vault, prices and buy rounds (from the full report)**

- **The summary a signer confirms hid weight changes.** For a new signer list it named who was added or removed, never whose weight changed. A proposal that kept every member and gave one of them the whole quorum read "adds nobody; removes nobody". The summary now names every weight change, the old quorum, any key that can sign alone, and an account listed twice.
- **The succession list builder took any quorum**: one the recovery keys could reach by themselves, or one nobody could ever reach. Both are refused now, along with weights and quorums that aren't whole numbers.
- `canSign` counted an account listed twice as two signers. Each account counts once.
- **A negative holding was counted as negative money** in the treasury's value. A negative or unreadable holding is now reported as missing.
- **The watcher only sized up payments.** One escrow of 90% of the treasury to a listed partner raised nothing. Escrows, checks and payment channels are sized the same way now.
- The escrow ladder planner accepted 2.5 rungs (and planned more than the total) and 0 rungs (and locked nothing). Its settings are checked.
- `combine` gave back a wrong secret, silently, when the same share was handed in twice. It refuses repeated or malformed shares.
- The rule that a plain signer list's quorum must be a majority could be deleted without any test noticing. It has tests now.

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

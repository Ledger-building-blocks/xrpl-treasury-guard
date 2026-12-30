# 5-minute Testnet quickstart: a guarded treasury

**Testnet only. Not audited.** This uses the XRP Ledger test network and free faucet money. Nothing here touches real funds.

You will set up a treasury, watch two attempts to take money out get refused, and watch one honest payout go through. Every step prints a link to the public ledger record.

Don't want to install anything? The same flow runs in your browser: [live demo](https://ledger-building-blocks.github.io/xrpl-building-blocks/demo.html).

## Run it

You need [Node.js](https://nodejs.org) 22, the version the tests run on.

```
git clone https://github.com/Ledger-building-blocks/xrpl-treasury-guard.git
cd xrpl-treasury-guard
npm install
node examples/treasury-quickstart.mjs
```

It takes one to two minutes. If the faucet is busy, run it again.

## What you'll see

| Step | What happens | Who decides |
|---|---|---|
| 1 | Two fresh wallets: a treasury and a payee | |
| 2 | The treasury gets a signer list: 7 board members, 3 recovery keys, 1 gatekeeper | |
| 3 | **All 7 board members sign a payment without the gatekeeper. Refused** (`tefBAD_QUORUM`) | The ledger itself |
| 4 | The treasury's own key is switched off and incoming checks, tokens and channels are blocked | |
| 5 | **A payout is proposed, 4 members vote yes, and they ask for a co-signature right away. Refused** ("waiting period not over") | The gatekeeper |
| 6 | The same payout 80 hours after it was proposed: 4 board members and 2 of the gatekeeper's 3 services sign. **Paid** | Board + gatekeeper |

Step 3 is the point of the design. The signing weights are set so the board can never reach the total alone, so "the board got together and signed" is not something the ledger will accept. The gatekeeper can't act alone either: it is one signer, and it only co-signs what was proposed in public, voted on, and left to wait.

## What the quickstart shortens

Read these before you take the quickstart as proof of anything.

- **The wait is back-dated.** Step 6 creates a proposal dated 80 hours ago so you don't wait three days. In real use the clock starts at the ledger's own timestamp on the posted proposal (`proposalMemo`, `proposalPostedAt`), which nobody can back-date. That posting shows the payee, the amount and the reason in plain text; one that shows only an id, or details that don't match it, doesn't start the clock.
- **The votes are handed over.** In real use each board member posts a vote from their own wallet (`voteMemo`) and the gatekeeper reads them from the ledger (`votesFromLedger`).
- **The gatekeeper runs in one process.** In real use its three services run on three machines run by different people, and each one reads the treasury's state from the ledger itself. The quickstart passes `trustCaller: TESTS_ONLY`, which tells them to trust what the script hands them. Never use that flag outside a test.

## Change one thing

Open `examples/treasury-quickstart.mjs` and try:

- Step 5 with `board.slice(0, 3)` in `fourYes`: three votes instead of four.
- Step 6 with a different `Destination` than the one proposed: the gatekeeper compares the payment to the proposal exactly.
- Step 6 with only one gatekeeper service: one share can't produce a signature.

Each should stop with a message that says why.

## Where to go next

- `blocks/governance-gate.js` starts with a plain-words description of the rules.
- `docs/threat-model.md` lists every attack round, what it tried and what was fixed.
- Found a problem? Please report it privately through the repository's Security tab.

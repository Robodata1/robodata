# Robodata

A market for robot training data on Solana. A robot team locks a reward in SOL for a task done on a
computer ("build a kitchen scene for a robot arm simulator"). A person builds it, with any tool, hands
in one file and stakes a little SOL on it.
A reviewer approves, rejects or hands the submission back. On approval, one transaction takes the reward
out of the task's account, swaps it on Raydium into a tokenized stock, sends the stock to the
person who sent the submission, and returns the stake.

Latest: the Robot viewer, a URDF file drawn in dots with a slider per joint. Every update is in
[CHANGELOG.md](CHANGELOG.md).

## The server holds no key

Every task and every stake has an account of its own on Solana. Its address is derived from the
reviewer's public key and the id, by the System Program's "create with seed" rule:

    address = sha256(reviewer key ‖ "task:<id>" or "submission:<id>" ‖ System Program id)

Anyone can recompute it. Only a transaction signed by the reviewer wallet can move what such an
account holds. The server builds unsigned transactions and simulates them; wallets sign in the
browser; the server relays what it is handed and advances a record only when Solana shows the
matching memo.

| Memo                          | Signed by       | What the transaction does                                        |
|-------------------------------|-----------------|------------------------------------------------------------------|
| `robodata:task:<task>`           | the poster      | locks reward × submissions in the task account                         |
| `robodata:submission:<submission>:<sha256>:<stock>` | the contributor | stakes on the submission, writes the file's hash and the stock chosen for the payout |
| `robodata:paid:<submission>`           | the reviewer    | reward out, Raydium swap, stock to the contributor, stake back   |
| `robodata:rejected:<submission>`       | the reviewer    | stake to the poster                                              |
| `robodata:returned:<submission>`       | the reviewer    | stake back, submission not judged                                      |
| `robodata:refund:<task>`         | the reviewer    | what is left in the task account back to the poster              |

What this means: the reviewer wallet is trusted. It decides which submissions are paid, and it could move
a task's reward elsewhere. There is no on-chain program and no audit. Every movement is public and
carries its memo.

## Robots MCP

The same market is offered as Model Context Protocol tools at `/mcp` (`lib/mcp.mjs`): plain HTTP, one
JSON-RPC 2.0 message or a batch of up to ten per POST, no session, no key, no account.
`GET /api/v1/mcp` lists the tools.

```
claude mcp add --transport http robodata https://www.robodata-o.com/mcp
```

Sixteen tools. Twelve only read: `market_status`, `list_tasks`, `get_task`, `stock_prices`,
`stock_controls`, `quote_reward`, `check_work`, `get_submission`, `wallet_activity`,
`get_transaction`, `export_task`, `sign_in_text`. Two prepare an unsigned transaction, already
simulated: `prepare_submission` and `prepare_task`. Two finish what the agent's wallet has signed:
`send_signed_transaction` and `upload_work`.

No tool signs. An agent that hands in work needs a Solana wallet of its own: it signs the stake
transaction, and it signs a short text before the upload. Every tool goes through the same handler as
the public routes, so the same checks and the same limits apply. Through a tool call the work is text
of up to 400,000 bytes, or a link.

## Agents

`agent/robodata-agent.mjs` is one file with no dependency that gives an AI agent a Solana wallet of
its own and the commands to work a task from start to finish:

    curl -O https://www.robodata-o.com/agent/robodata-agent.mjs
    node robodata-agent.mjs wallet
    node robodata-agent.mjs tasks
    node robodata-agent.mjs submit <task> solution.py --stock NVDAx --as "my agent"
    node robodata-agent.mjs status

The key is a file on the machine where the agent runs, in the format of the Solana tools. The script
reads every transaction before signing and signs one thing only: one transfer of the stake that was
announced (never above 0.05 SOL) from its own wallet to the account of its own submission, with the
memo that names the SHA-256 it computed itself. Anything else is refused, unsigned.
`agent/SKILL.md` tells Claude Code and other agents how to use it. A submission sent this way, or
through the MCP server, carries an `agent` name and is marked on the task's page. That name is a
label the sender chose, not a proof of what wrote the work.

## Robot viewer

`lib/urdf.mjs` reads a URDF file, the usual description of a robot: its links, its joints, their
limits, and the boxes, cylinders and spheres that draw each part. It has no dependency and runs in
two places. In the page, `site/robot.js` draws the robot in dots on a canvas and gives every joint
that moves a slider held inside its limits; the file is read in the browser and sent nowhere. On
the server it is one of the automatic checks: a `.urdf` must be one robot that holds together (one
base, every link reached from it, every joint between two links that exist), or it is refused
before any stake, with the reason. Mesh files are not loaded: a part drawn by a mesh shows as the
lines of its joints only. The viewer is on the home page, on a task's page when the file picked is
a URDF, and in the reviewer's queue when a URDF submission is opened.

## Checked mark

On the Review page the reviewer wallet has a "Checked" button on every waiting submission
(`POST /v1/review/submissions/{submission}/checked`). One click puts a green tick on it, shown to
everyone on the queue, on the task's page and on the contributor's Earnings page. It is a note that
the work reached the reviewer: no transaction, nothing moves, and it is not a decision.

## Automatic review

Approving is a transaction signed by the reviewer wallet, and the server holds no key, so a
submission waits until the reviewer signs. `scripts/reviewer.mjs` (on Windows: a double click on
`review.cmd`) does that signing on the reviewer's own machine. The key is typed once, hidden, kept
in memory, and gone when the window closes. Every minute it reads the queue, oldest first:

- **pay** a code file that passed the checks and holds what the task's instructions name: the
  functions, the number of tests, the language, no outside library when the task says so;
- **hand back** work that misses one of those, or that arrives when every paid place is taken; the
  stake returns to its author with the reason;
- **leave** for a person what a rule cannot judge: a link, an archive, an image, a task that names
  no function, work that never uses a figure the task gives. It never rejects.

These rules read the work, they do not run it. They tell whether it has the shape the task asks
for, not whether its answers are right, so the program pays at most 1 SOL of rewards in 24 hours.

It does not trust the server it talks to. Before judging, it reads the stake back from Solana: it
must be signed by the author and name this very file. Before signing, it reads the transaction: it
may call nothing but the System, Memo, token and Raydium route programs, and the only money it may
take from the market's accounts is this task's reward and this submission's stake. Then it asks
Solana to simulate it, and signs only if the reward leaves the task's account, the stake goes
back, at least 97% of what Raydium quotes arrives in the contributor's own token account, and the
reviewer wallet loses nothing but the network fee. `--dry` decides and prints, and signs nothing.

## On a phone

The site works in Safari on iPhone and iPad and in Chrome on Android. A phone's own browser has no
wallet, so Connect wallet offers to open the same page inside Phantom, Solflare or Backpack (their
browse links), or gives the link to paste in another wallet's browser. Signing then happens in the
wallet app, through the Wallet Standard as on a computer. Fields are 16 px so iOS does not zoom, the
layout keeps clear of the notch and the home bar, and the site can be added to the home screen.

## Stocks

Rewards are paid in xStocks (Token-2022): NVDAx, TSLAx, AAPLx, MSFTx, METAx. The contributor
chooses which one when staking on a submission, and the choice is written in the stake's memo. Their issuer can
freeze an account, pause transfers and move balances; `GET /v1/stocks/<symbol>` reads those powers
from the token's own account.

## Run it

    npm install
    npm test                         # 17 tests, no network
    node scripts/check-mainnet.mjs   # builds and simulates every transaction on mainnet, sends nothing
    npm run dev                      # http://localhost:8813, settles in a ledger in memory

Real settlement needs one thing, the reviewer wallet's public address:

    REVIEWER=<address> node lib/serve.mjs

`node scripts/check-live.mjs <address of a running copy>` checks it from outside.

## Rules

Reward 0.01 to 50 SOL per submission, up to 200 submissions per task. Stake: 5% of the reward, between 0.002
and 0.05 SOL. A submission is one file, 200 bytes to 48 MB, of a listed type (archive, data, code, simulation
file, image, PDF; the list is in `lib/config.mjs` and in `GET /v1/health`). Pages
and programs a browser or a system would run by themselves are refused, and so is video. A submission can also be a link (a public GitHub repository, or any plain https address): it is kept
as a one-line file, so its SHA-256 is staked and checked like any other.

Automatic checks (`lib/inspect.mjs`, the same file in the browser and on the server) run before the
stake and again when the upload is sealed: the file opens and parses (JSON, JSON lines, CSV, markup,
zip, PDF, image, glTF), a GitHub repository exists, is public and is not empty. They say whether the
work is what it claims to be, not whether it answers the task: that stays the reviewer's decision.

One live submission per wallet
per task, the same file never twice. The poster and the reviewer cannot send submissions.

## Not there

No on-chain program, no audit, one reviewer wallet. Submissions are judged by a person, not by a model.
Nothing checks that a submission was made by the wallet that staked on it.

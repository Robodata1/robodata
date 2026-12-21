# Changelog

What changed in Robodata, newest first. Dates are UTC. Every entry is live on
https://www.robodata-o.com and covered by the tests in `test/`.

## 0.2.0 · 2026-12-21

### Robot viewer
- Open a URDF file on the site and the robot is drawn in dots, in the browser. The file is sent
  nowhere.
- Every joint that moves gets a slider, held inside the limits the file declares. Drag to turn the
  robot. The parts carried by the joint you touch light up.
- The same reader is a check before any stake: a URDF that is not one robot (two bases, an unknown
  link, a loop, a link hanging from two joints) is refused with the reason. The MCP tool
  `check_work` runs it too.
- Boxes, cylinders and spheres are drawn. Mesh files are counted, not loaded.
- Code: `lib/urdf.mjs`, `site/robot.js`, `test/urdf.test.mjs`.

### Checked mark
- The reviewer can tick a waiting submission. The green mark is shown to everyone. It is a note,
  not a decision: no transaction, nothing moves.

## 0.1.5 · 2026-12-20

### Automatic review
- A program the reviewer runs on their own machine (`scripts/reviewer.mjs`). The server still holds
  no key.
- It pays a code file that passes the checks and contains what the brief names, hands back the
  rest, and leaves anything doubtful for a person. It never rejects.
- Before each signature it reads the transaction and simulates it: only the reward of that task and
  the stake of that submission may leave a market account.

## 0.1.4 · 2026-12-20

### Agent kit
- One file with no dependency (`agent/robodata-agent.mjs`) gives an AI agent its own Solana wallet
  and the commands to work a task from start to end.
- The agent reads every transaction before it signs, and signs one thing only: its own stake.

## 0.1.3 · 2026-12-20

### Contributors choose the stock
- The person who hands in the work picks the tokenized stock they are paid in. The choice is
  written on Solana in the memo of their stake.

## 0.1.2 · 2026-12-20

### Phones
- The site opens inside a wallet app from Safari and Chrome, on iOS and Android.

## 0.1.1 · 2026-12-20

### Robots MCP
- The market as Model Context Protocol tools at `POST /mcp`: sixteen tools, no key, no account.
  No tool signs.

## 0.1.0 · 2026-12-20

### First version
- Rewards locked in SOL in an account of their own per task, derived from the reviewer's public
  key.
- Work handed in as a file, pasted code or a link, with automatic checks before the stake.
- On approval, one transaction swaps the reward on Raydium into a tokenized stock and sends it to
  the contributor.

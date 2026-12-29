# pfbot

A local desk for copy-trading pump.fun wallets on Solana. It watches wallets you choose, can copy their first buy of a coin, tracks held coins with live market caps, and gives you manual Buy/Sell.

> **Warning.** With `PUMP_LIVE=1`, this app signs and sends real transactions with real SOL. Memecoin trading loses money far more often than not. This is a personal tool shared as is, with no warranty and no support. Run it on your own machine only: it has no login, so **never deploy it** to a public host.

![Desk: held coins with live P/L, quick sell buttons, copy setup](screenshots/desk.png)

<table>
  <tr>
    <td><img src="screenshots/live-feed.png" alt="Live feed of watched wallets' buys and the bot's exits"></td>
    <td><img src="screenshots/wallets.png" alt="Wallets tab: watched wallets, copy mode, score and our copies' results"></td>
  </tr>
  <tr>
    <td align="center">Live feed</td>
    <td align="center">Wallets</td>
  </tr>
</table>

<table>
  <tr>
    <td><img src="screenshots/accounts.png" alt="Accounts tab: extra wallets with balances and coins, transfers, bot and treasury"></td>
    <td><img src="screenshots/settings.png" alt="Settings tab: switches that turn rules off without a restart"></td>
  </tr>
  <tr>
    <td align="center">Accounts</td>
    <td align="center">Settings</td>
  </tr>
</table>

![Settings: copy rules and every setting with its value, .env name and what it does](screenshots/settings-rules.png)

<sub>Screenshots use made-up wallets, coins and trades, with trading off.</sub>

## Setup

```bash
cp .env.example .env   # then fill in your own RPC, API keys and wallet
npm install
npm test
npm run dev
```

Open http://localhost:3000. With `PUMP_LIVE` unset, Buy and Sell only return a quote, so you can try the desk without sending anything. Every setting is listed, commented at its default, in `.env.example` (rebuilt by `node scripts/organize-env.mjs --example`).

## What it does

- **Wallet copies.** Copies a watched wallet's first buy of a coin, on pump.fun or off it (LaunchLab, Meteora, Raydium through Jupiter). `COPY_MAX_GAP_PCT` caps our price against the wallet's fill, `COPY_MAX_LATE_MS` skips copies sent too late. Exits: stop loss, trail, take profit, or by hand; the wallet's own sells are ignored unless listed in `COPY_RED_EXIT` / `COPY_ADD_EXIT`. Copied wallets' transactions stream whole from Helius Enhanced WebSockets.
- **Live market caps.** One RPC websocket subscribes to each held coin's bonding curve or pool, so the cap moves within about a second. A 2 s poll backs it up.
- **Coin facts.** Dev share, authorities, X handle, top holders, snipers and bundles (GeckoTerminal, GMGN, RPC). Warnings are display only.
- **Wallet tools.** Per-wallet P/L and call-outs from `gmgn-cli`, a check of a wallet's recent first buys, and extra encrypted wallets (Accounts tab) with fund, sweep and group buys through Jito bundles.
- **Launch tab.** Create a pump.fun coin with a dev buy in one Jito bundle.
- **Feeds (display only).** BNB and Base wallet feeds, a Tech tab for new coins with a real website, and a same-name ("vamp") check.
- `BLOCK_MINTS` (comma list) adds coins that are never bought. Selling them still works.

## Wallet keys

The trading key (`WALLET_SECRET`) stays in `.env` and is read only on the server. Accounts tab wallets live in `secrets/wallets.json`, encrypted with AES-256-GCM under `WALLETS_PASSPHRASE`. Saves are atomic, refuse to drop a wallet, and keep backups in `secrets/backups/`; every new key also goes to the append-only `secrets/keys.jsonl`. To find and restore a missing key: `node --experimental-strip-types --env-file=.env scripts/restore-keys.mjs` (add `--write` to restore). `.env`, `secrets/` and `data/` are git-ignored. Keep `WALLETS_PASSPHRASE` and `WALLET_SECRET` in a password manager: without them nothing here opens.

## Stack

Next.js (App Router) + TypeScript, `@solana/web3.js`, Helius RPC and Sender, Jupiter, Jito. Tests use Node's built-in runner (`npm test`).

## License

MIT, see [LICENSE](LICENSE).

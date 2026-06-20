# Tokenized Stock Portfolio Tracker — Robinhood Chain Testnet

A web app that connects your wallet and shows your **on-chain tokenized-stock
holdings** on the **Robinhood Chain Testnet** (chainId `46630`): connect MetaMask →
read ERC-20 stock-token balances (TSLA, AMZN, PLTR, NFLX, AMD) → fetch live USD
prices → compute portfolio value → show on-chain transaction history.

Built incrementally and modularly — each layer of the stack (wallet, chain reads,
contracts, pricing, backend, database) implemented and verified before moving to the
next. This README is the run-from-scratch guide and architecture overview.

---

## Architecture

```
                          ┌─────────────── MetaMask ──────────────┐
                          │  (keys + signing, EIP-1193 provider)   │
                          └───────────────────┬────────────────────┘
                                              │ JSON-RPC (chain reads: balances, logs)
                                              ▼
  Browser ── React + Vite (http://localhost:5173) ─────► Robinhood Chain Testnet (46630)
     │                                                     (Arbitrum-style optimistic L2)
     │  /api/*  (same-origin; Vite dev-proxy forwards to backend)
     ▼
  FastAPI backend (http://localhost:8000)
     ├─ GET /api/prices   → proxies Finnhub server-side (API key stays off the browser)   [M6a]
     └─ GET /api/history  → indexes on-chain Transfer logs → PostgreSQL → fast queries     [M6b]
                                              │
                                              ▼
                                  PostgreSQL (Docker, :5432)
```

- **Single source of truth:** [`contracts/tokens.json`](./contracts/tokens.json) — the
  verified token registry. The **frontend** imports it via `contracts/tokens.js`; the
  **backend** reads the same JSON directly. Add/remove tokens there and both sides pick
  it up — nothing is hardcoded.
- **Chain reads stay trustless** (balances, events come straight from the chain via
  MetaMask's RPC). Only the **off-chain price** goes through the backend.

**Stack:** React + Vite · ethers.js v6 · FastAPI + uvicorn · PostgreSQL (Docker) ·
MetaMask · Finnhub (price API).

---

## How it's built

The app was built in incremental stages, each adding one layer of the stack:

| # | Stage | Focus |
|---|--------|---------|
| 1 | Wallet connection | Wallets ↔ dApps via `window.ethereum` (EIP-1193); provider vs signer |
| 2 | Read ETH balance | Reading chain state; wei vs ether (BigInt, no floats for money) |
| 3 | Read stock-token balances | ERC-20 standard, ABIs, `eth_call`; verify addresses not symbols |
| 4 | Live USD prices | The oracle pattern + trust boundary; why price is off-chain here |
| 5 | Portfolio value | `balance × price`; hybrid trustless×trusted value; floats are display-only |
| 6a | Backend price proxy | A backend's job #1 — **hide a secret** (key off the browser) |
| 6b | Transaction history | A backend's job #2 — **index/cache** slow on-chain data into Postgres |

---

## Run from scratch

Prerequisites: **Node.js** (npm), **Python 3.12**, **Docker**, and **MetaMask** in
your browser.

### 1. Start PostgreSQL (for Module 6b history)

```bash
docker run --name rh-postgres \
  -e POSTGRES_USER=rh -e POSTGRES_PASSWORD=rhpass -e POSTGRES_DB=robinhood \
  -p 5432:5432 -d postgres:16
```

### 2. Start the backend (FastAPI, :8000)

```bash
cd backend
python3.12 -m venv venv
source venv/bin/activate
pip install -r requirements.txt

cp .env.example .env        # then edit .env — see "Environment & secrets" below
uvicorn main:app --reload --port 8000
```

Tables are created automatically on startup (idempotent). Sanity check:

```bash
curl http://localhost:8000/api/health
# → {status, registry_loaded, symbols:[...5...], finnhub_key_configured, db_connected}
```

### 3. Start the frontend (React + Vite, :5173)

```bash
cd frontend
npm install
npm run dev                 # → http://localhost:5173
```

No frontend env vars are required — the price API key now lives only in the backend
(see [`frontend/.env.example`](./frontend/.env.example)). Vite proxies `/api/*` to the
backend on :8000, so the browser makes same-origin calls (no CORS in dev).

> Prices and history need the **backend up on :8000** (and Postgres for history).
> Balances/ETH come straight from the chain and work with just the frontend + wallet.

### 4. Configure MetaMask → Robinhood Chain Testnet

Add a custom network (MetaMask, **not** Phantom — Phantom can't add arbitrary EVM
chains):

| Field | Value |
|-------|-------|
| Network name | Robinhood Chain Testnet |
| Chain ID | `46630` (hex `0xB626`) |
| RPC URL | `https://rpc.testnet.chain.robinhood.com/rpc` (public; or an Alchemy endpoint) |
| Currency symbol | `ETH` |
| Block explorer | `https://explorer.testnet.chain.robinhood.com` |

Get test ETH and stock tokens from the faucet:
**https://faucet.testnet.chain.robinhood.com/** — then connect your wallet in the app.

---

## Environment & secrets

- All secrets live in **`backend/.env`** (gitignored), never in the frontend bundle —
  that is the entire point of Module 6a.
- Copy [`backend/.env.example`](./backend/.env.example) → `backend/.env` and set:
  - `FINNHUB_API_KEY` — free key from https://finnhub.io/ (free tier is enough)
  - `DATABASE_URL` — `postgresql://rh:rhpass@localhost:5432/robinhood` (matches the Docker container above)
  - optional tuning: `HISTORY_LOOKBACK_BLOCKS`, `LOG_SCAN_CHUNK`, `HISTORY_START_BLOCK`, `RPC_MAX_RETRIES`, `TOKENS_JSON_PATH`
- **Never commit real keys.** Anything prefixed `VITE_` would be inlined into the
  browser bundle — that's exactly the leak M6a removed, so the price key is server-side only.

---

## API reference (backend)

| Method | Path | Returns |
|--------|------|---------|
| GET | `/api/prices` | `[{symbol, price, error}]` — live USD prices for registry tokens |
| GET | `/api/prices?symbols=TSLA,AMD` | same, filtered (frontend sends only HELD tokens) |
| GET | `/api/history?address=0x…` | `{address, count, indexed, transfers:[…]}` — newest-first |
| GET | `/api/history?address=0x…&refresh=false` | stored rows only (skip on-chain indexing) |
| GET | `/api/health` | liveness + registry size + key-configured + db-connected |

See [`backend/README.md`](./backend/README.md) for the indexer internals (adaptive
`eth_getLogs` range-splitting, per-block timestamp fetch, idempotent
`UNIQUE(tx_hash, log_index)`, backoff).

---

## Repository layout

```
robinhood-chain-portfolio-tracker/
├─ README.md            ← you are here (run guide + architecture)
├─ frontend/            ← React + Vite app (ethers.js chain reads)
│  └─ src/App.jsx       ← main app component (wallet, balances, prices, value, history)
├─ backend/             ← FastAPI price proxy + Transfer-event indexer + Postgres
└─ contracts/           ← token registry (tokens.json = source of truth) + ERC-20 ABIs
```

---

## Design notes & tradeoffs

1. **Oracle trust boundary.** The portfolio value is *hybrid*: the **balance** is
   on-chain and independently verifiable; the **price** is off-chain (Finnhub) and
   only as trustworthy as that endpoint. Verified on-chain that **no price oracle
   serves chain 46630** (the `Stock` contract has no oracle getter), so pricing must
   be off-chain — an explicit, honest limitation rather than an oversight.

2. **How tokenized stocks actually work.** Two separate layers: **ownership** (the
   token = 1 custodied real share) vs **price** (information from market-data feeds —
   not the token's job). Robinhood's model is **backed, mint-on-demand**: a real share
   is bought + locked with a regulated custodian, *then* a token is minted; redeem =
   burn. Issuers publish **proof-of-reserves**. (Contrast: synthetic/collateralized
   tokens with no real share.)

3. **`uiMultiplier` = stock-split handling.** The `Stock` contract exposes
   `uiMultiplier` / `balanceOfUI` so display shares = `balanceOf × uiMultiplier / 1e18`.
   It's `1.0×` today (so plain `balanceOf` is correct), but it exists to re-denominate
   share counts on stock splits without re-minting every holder's tokens.

4. **L2 / optimistic rollup.** Robinhood Chain is an Arbitrum-style optimistic rollup:
   it batches many L2 txs and posts compressed data to Ethereum L1 (cheap but secure).
   "Optimistic" = assumed valid with a **~7-day challenge window** for fraud proofs
   (and that window is why L2→L1 withdrawals wait). Most of an L2 gas fee is your share
   of the **L1 batch-posting cost**. Posting to L1 is what buys *verifiability* —
   exactly what a regulated equities issuer wants over a "trust me" sidechain.

5. **Decoy tokens → trust the address, not the symbol.** A permissionless chain lets
   anyone mint a fake "TSLA." The 5 official tokens are confirmed by **exact address +
   EIP-1967 beacon → canonical `Stock` impl** (`0xBd14156E…`); an exhaustive sweep of
   the token list found *exactly* these 5 on the official beacon. Never key off a symbol.

6. **Two classic reasons to have a backend.** 6a — **hide a secret** (the API key can't
   live in a public browser bundle; the server holds it and makes the call). 6b —
   **index/cache** (re-scanning millions of `Transfer` logs per page load is too slow,
   so index once into Postgres and serve queries in milliseconds).

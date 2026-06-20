# Backend — Price Proxy (6a) + Tx-History Indexer (6b)

FastAPI service for the Tokenized Stock Portfolio Tracker. Two jobs, both classic
reasons a frontend needs a backend:

- **Module 6a** — `GET /api/prices`: proxy Finnhub quotes **server-side** so the
  API key leaves the browser bundle (a backend hides a SECRET).
- **Module 6b** — `GET /api/history`: index on-chain ERC-20 Transfer logs into
  **PostgreSQL** and serve a wallet's transaction history (a backend is a fast
  CACHE / INDEX over slow upstream data).

**Registry-driven:** no tokens are hardcoded. Both endpoints read the canonical
list from `contracts/tokens.json` (via `tokens.py`), fresh per request — when the
token list grows, the API covers the new tokens with no code change.

## Run

```bash
cd backend
python3.12 -m venv venv
source venv/bin/activate
pip install -r requirements.txt

cp .env.example .env          # set FINNHUB_API_KEY=… and DATABASE_URL

# Postgres (Module 6b) runs in Docker:
#   docker run --name rh-postgres -e POSTGRES_USER=rh -e POSTGRES_PASSWORD=rhpass \
#     -e POSTGRES_DB=robinhood -p 5432:5432 -d postgres:16

uvicorn main:app --reload --port 8000
```

Tables are created automatically on startup (idempotent).

## Endpoints

| Method | Path | Returns |
|--------|------|---------|
| GET | `/api/prices` | `[{symbol, price, error}]` — live USD prices for registry tokens |
| GET | `/api/prices?symbols=TSLA,AMD` | same, filtered to the requested tickers (frontend passes only HELD tokens) |
| GET | `/api/history?address=0x…` | `{address, count, indexed, transfers:[…]}` — wallet's stock-token Transfer history, newest first |
| GET | `/api/history?address=0x…&refresh=false` | read stored rows only (skip on-chain indexing) |
| GET | `/api/health` | `{status, registry_loaded, symbols, finnhub_key_configured, db_connected}` |

`/api/prices` returns the exact shape the frontend's `fetchPrices()` consumes, so
the M6a repoint was a ~3-line change. Both routes live under `/api/*`, so the
Vite dev proxy (`/api → :8000`) forwards them with no CORS and no backend host in
the bundle.

A `transfers[]` row: `{symbol, tokenAddress, from, to, valueRaw, value, decimals,
direction (in|out|self), blockNumber, timestamp, txHash, logIndex}`.

## How tx-history indexing works (6b)

- ERC-20 `Transfer(from indexed, to indexed, value)` — `from`/`to` are indexed, so
  we filter server-side with `eth_getLogs`: two queries per token (wallet as `to`
  = incoming, wallet as `from` = outgoing). `value` is in the log `data`.
- **Adaptive range-splitting:** if the node rejects a block span (timeout / range
  cap), the range is halved and retried — no magic chunk size to get right.
- **Bounded lookback:** a wallet's first index scans back `HISTORY_LOOKBACK_BLOCKS`
  (default 2,000,000) from the chain tip; the per-(token,wallet) cursor makes
  later calls incremental. Deliberate demo tradeoff — recent history shown
  reliably vs a full ~79M-block backfill (which a real deployment runs as a
  continuous indexer from each token's deploy block). Widen via env.
- **Timestamps:** this chain returns `blockTimestamp:"0x0"` in `eth_getLogs`, so
  the real time is read from `eth_getBlockByNumber`, cached per block.
- **Idempotent:** `UNIQUE(tx_hash, log_index)` + `ON CONFLICT DO NOTHING` — re-runs
  never duplicate rows.
- **Rate limits:** RPC 429/5xx are retried with exponential backoff.

## Files

| File | Role |
|------|------|
| `main.py` | FastAPI app + routes (6a prices, 6b history, health) |
| `tokens.py` | registry loader — reads `contracts/tokens.json` (no hardcoded tokens) |
| `db.py` | Postgres connection + schema (`transfers`, `index_cursor`) |
| `indexer.py` | Transfer-log indexer (eth_getLogs, adaptive split, cursor) |

## Env (see `.env.example`)

`FINNHUB_API_KEY` · `DATABASE_URL` · optional: `HISTORY_LOOKBACK_BLOCKS`,
`LOG_SCAN_CHUNK`, `HISTORY_START_BLOCK`, `RPC_MAX_RETRIES`, `TOKENS_JSON_PATH`.

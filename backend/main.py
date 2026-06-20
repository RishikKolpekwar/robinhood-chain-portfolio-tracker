# ============================================================================
# BACKEND API  —  Module 6a (price proxy) + Module 6b (tx-history)
# Tokenized Stock Portfolio Tracker · Robinhood Chain Testnet (chainId 46630)
# ----------------------------------------------------------------------------
# Two jobs, both classic reasons a frontend needs a backend:
#   6a  GET /api/prices   — proxy Finnhub server-side so the API key leaves the
#                           browser (a backend hides a SECRET).
#   6b  GET /api/history  — index on-chain ERC-20 Transfer logs into Postgres and
#                           serve a wallet's transaction history (a backend is a
#                           fast CACHE/INDEX over slow upstream data).
#
# REGISTRY-DRIVEN: neither endpoint hardcodes tokens. Both read the canonical
# list from contracts/tokens.json (via tokens.py), so when the token list grows
# the API covers the new tokens with no code change.
# ============================================================================

import asyncio
import os
from decimal import Decimal

import httpx
from dotenv import load_dotenv
from fastapi import FastAPI, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from db import connect, db_ok, init_schema
from indexer import index_wallet
from tokens import RegistryUnavailable, stock_symbols, stock_tokens

load_dotenv()

FINNHUB_API_KEY = os.getenv("FINNHUB_API_KEY", "").strip()
FINNHUB_QUOTE_URL = "https://finnhub.io/api/v1/quote"

app = FastAPI(
    title="Robinhood Chain Portfolio Tracker — Backend",
    description="6a Finnhub price proxy + 6b on-chain tx-history indexer. "
    "Registry-driven (reads contracts/tokens.json).",
    version="0.6.1",
)

# CORS: belt-and-suspenders. In dev the frontend reaches us same-origin via the
# Vite proxy (/api → :8000), so CORS isn't strictly needed, but we keep the Vite
# origins allowed in case the app is hit cross-origin.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"],
    allow_methods=["GET"],
    allow_headers=["*"],
)


@app.on_event("startup")
def _startup() -> None:
    """Create the Postgres tables (6b) if they don't exist. Idempotent."""
    try:
        init_schema()
    except Exception as err:  # noqa: BLE001 — don't crash boot if PG is briefly down
        print(f"[startup] schema init deferred: {err}")


# ----------------------------------------------------------------------------
# MODULE 6a — PRICE PROXY
# ----------------------------------------------------------------------------
async def _fetch_one_quote(client: httpx.AsyncClient, symbol: str) -> dict:
    """One symbol's USD price from Finnhub, in the frontend's row shape."""
    try:
        resp = await client.get(
            FINNHUB_QUOTE_URL,
            params={"symbol": symbol, "token": FINNHUB_API_KEY},
            timeout=10.0,
        )
        if resp.status_code != 200:
            raise ValueError(f"HTTP {resp.status_code}")
        price = resp.json().get("c")
        # c == 0 / non-numeric ⇒ unknown symbol or rate-limited (Finnhub quirk).
        if not isinstance(price, (int, float)) or price == 0:
            raise ValueError("no price (bad symbol or rate-limited)")
        return {"symbol": symbol, "price": price, "error": None}
    except Exception as err:  # noqa: BLE001 — resilient per-symbol
        return {"symbol": symbol, "price": None, "error": str(err) or "fetch failed"}


@app.get("/api/prices")
async def get_prices(
    symbols: str | None = Query(
        default=None,
        description="Optional comma-separated tickers to price (e.g. TSLA,AMZN). "
        "Defaults to every token in the registry. The frontend passes only the "
        "tokens the wallet actually HOLDS.",
    )
):
    """Live USD prices for tracked stock tokens. Registry-driven + ?symbols= filter."""
    try:
        registry_symbols = stock_symbols()
    except RegistryUnavailable as err:
        return JSONResponse(status_code=503, content={"error": str(err)})

    # Optional filter: intersect requested tickers with the registry (ignore
    # unknown ones — never price something not in the canonical list).
    if symbols:
        requested = {s.strip().upper() for s in symbols.split(",") if s.strip()}
        wanted = [s for s in registry_symbols if s in requested]
    else:
        wanted = registry_symbols

    if not FINNHUB_API_KEY:
        return [
            {"symbol": s, "price": None,
             "error": "server missing FINNHUB_API_KEY (set it in backend/.env)"}
            for s in wanted
        ]

    async with httpx.AsyncClient() as client:
        rows = await asyncio.gather(*(_fetch_one_quote(client, s) for s in wanted))
    return list(rows)


# ----------------------------------------------------------------------------
# MODULE 6b — TRANSACTION HISTORY
# ----------------------------------------------------------------------------
def _is_address(value: str) -> bool:
    """Basic 0x + 40-hex sanity check (not a checksum validation)."""
    if not value or not value.startswith("0x") or len(value) != 42:
        return False
    try:
        int(value, 16)
        return True
    except ValueError:
        return False


def _human_amount(raw: int, decimals: int) -> str:
    """uint256 raw → human decimal string, exactly (Decimal, never float)."""
    if decimals <= 0:
        return str(raw)
    return format(Decimal(raw) / (Decimal(10) ** decimals), "f")


@app.get("/api/history")
def get_history(
    address: str = Query(..., description="Wallet address (0x…40 hex)."),
    refresh: bool = Query(
        default=True,
        description="Index new blocks before returning (default true). Pass "
        "false to read only what's already stored.",
    ),
):
    """A wallet's tokenized-stock transfer history, newest first.

    On `refresh` (default) we index any new blocks first (incremental via the
    per-(token,wallet) cursor), then serve the rows from Postgres.
    """
    addr = address.lower()
    if not _is_address(addr):
        return JSONResponse(
            status_code=400,
            content={"error": f"invalid address: {address!r} (expected 0x + 40 hex)"},
        )

    indexed = None
    if refresh:
        try:
            indexed = index_wallet(addr)
        except RegistryUnavailable as err:
            return JSONResponse(status_code=503, content={"error": str(err)})
        except Exception as err:  # noqa: BLE001 — report indexing trouble honestly
            return JSONResponse(
                status_code=502,
                content={"error": f"indexing failed: {err}"},
            )

    # Read this wallet's transfers (either direction), newest first.
    try:
        with connect() as conn:
            rows = conn.execute(
                """
                SELECT token_symbol, token_address, from_addr, to_addr, value_raw,
                       token_decimals, block_number, block_timestamp, tx_hash, log_index
                FROM transfers
                WHERE from_addr = %s OR to_addr = %s
                ORDER BY block_number DESC, log_index DESC
                """,
                (addr, addr),
            ).fetchall()
    except Exception as err:  # noqa: BLE001
        return JSONResponse(status_code=503, content={"error": f"db read failed: {err}"})

    transfers = []
    for (symbol, taddr, frm, to, value_raw, decimals, block, ts, tx, log_index) in rows:
        if frm == addr and to == addr:
            direction = "self"
        elif to == addr:
            direction = "in"
        else:
            direction = "out"
        transfers.append({
            "symbol": symbol,
            "tokenAddress": taddr,
            "from": frm,
            "to": to,
            "valueRaw": str(int(value_raw)),
            "value": _human_amount(int(value_raw), decimals),
            "decimals": decimals,
            "direction": direction,
            "blockNumber": block,
            "timestamp": ts.isoformat() if ts else None,
            "txHash": tx,
            "logIndex": log_index,
        })

    return {"address": addr, "count": len(transfers), "indexed": indexed,
            "transfers": transfers}


# ----------------------------------------------------------------------------
# HEALTH
# ----------------------------------------------------------------------------
@app.get("/api/health")
def health() -> dict:
    """Liveness + config/connectivity (never leaks the key — just whether it's set)."""
    try:
        symbols = stock_symbols()
        registry_ok = True
    except RegistryUnavailable:
        symbols = []
        registry_ok = False
    return {
        "status": "ok",
        "registry_loaded": registry_ok,
        "symbols": symbols,
        "finnhub_key_configured": bool(FINNHUB_API_KEY),
        "db_connected": db_ok(),
    }

# ============================================================================
# DATABASE — PostgreSQL access + schema  (Module 6b)
# Tokenized Stock Portfolio Tracker · Robinhood Chain Testnet (chainId 46630)
# ----------------------------------------------------------------------------
# This is where transaction history is PERSISTED. The chain is the source of
# truth, but re-reading every Transfer log on every page load is slow — so we
# index the logs ONCE into Postgres and serve reads from there (incrementally
# topping up new blocks). This file owns the connection + the schema.
#
# WHY a database at all:
#   One backend job is hiding a secret (the API key). The other classic job, here,
#   is to be a CACHE / INDEX over slow upstream data. eth_getLogs
#   across millions of blocks is expensive; a Postgres table with the right
#   indexes answers "this wallet's history" in milliseconds.
#
# Postgres runs in Docker (rh-postgres, postgres:16). Connection string comes
# from DATABASE_URL (backend/.env), defaulting to the local dev container.
# ============================================================================

import os

import psycopg
from dotenv import load_dotenv

load_dotenv()

DATABASE_URL = os.getenv(
    "DATABASE_URL", "postgresql://rh:rhpass@localhost:5432/robinhood"
)

# --- SCHEMA -----------------------------------------------------------------
# transfers: one row per ERC-20 Transfer log involving a tracked wallet.
#   value_raw  NUMERIC(78,0) — a uint256 has up to 78 decimal digits and blows
#              past BIGINT, so we store the RAW integer in an exact NUMERIC
#              (never a float — same "no precision loss on money" rule as wei).
#   block_timestamp comes FREE in the log (blockTimestamp field) — no extra RPC.
#   UNIQUE (tx_hash, log_index) — a log is globally identified by its tx + index,
#              so this makes re-indexing IDEMPOTENT (INSERT ... ON CONFLICT
#              DO NOTHING). Re-running the indexer never duplicates a row.
#
# index_cursor: remembers how far we've scanned per (token, wallet), so the FIRST
#   /api/history call backfills and later calls only scan NEW blocks. Without it
#   we'd re-scan all of history every request.
SCHEMA = """
CREATE TABLE IF NOT EXISTS transfers (
    id              BIGSERIAL PRIMARY KEY,
    token_symbol    TEXT        NOT NULL,
    token_address   TEXT        NOT NULL,
    from_addr       TEXT        NOT NULL,
    to_addr         TEXT        NOT NULL,
    value_raw       NUMERIC(78,0) NOT NULL,
    token_decimals  INT         NOT NULL,
    block_number    BIGINT      NOT NULL,
    block_timestamp TIMESTAMPTZ,
    tx_hash         TEXT        NOT NULL,
    log_index       INT         NOT NULL,
    UNIQUE (tx_hash, log_index)
);
CREATE INDEX IF NOT EXISTS idx_transfers_from ON transfers (from_addr);
CREATE INDEX IF NOT EXISTS idx_transfers_to   ON transfers (to_addr);

CREATE TABLE IF NOT EXISTS index_cursor (
    token_address      TEXT   NOT NULL,
    wallet_address     TEXT   NOT NULL,
    last_scanned_block BIGINT NOT NULL,
    PRIMARY KEY (token_address, wallet_address)
);
"""


def connect() -> psycopg.Connection:
    """Open a new Postgres connection. Caller is responsible for closing it
    (we use `with connect() as conn:` everywhere, which commits + closes)."""
    return psycopg.connect(DATABASE_URL)


def init_schema() -> None:
    """Create tables/indexes if they don't exist. Safe to run on every startup."""
    with connect() as conn:
        conn.execute(SCHEMA)
        conn.commit()


def db_ok() -> bool:
    """Lightweight connectivity check for /api/health."""
    try:
        with connect() as conn:
            conn.execute("SELECT 1")
        return True
    except Exception:
        return False

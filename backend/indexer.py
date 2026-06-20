# ============================================================================
# INDEXER — read ERC-20 Transfer logs from the chain → store in Postgres (M6b)
# Tokenized Stock Portfolio Tracker · Robinhood Chain Testnet (chainId 46630)
# ----------------------------------------------------------------------------
# Given a wallet, this finds every Transfer of every tracked stock token that
# the wallet SENT or RECEIVED, and upserts them into the `transfers` table.
#
# HOW WE FIND THEM — eth_getLogs with INDEXED-TOPIC filtering:
#   An ERC-20 Transfer is:  Transfer(address indexed from, address indexed to,
#   uint256 value). Because `from` and `to` are INDEXED, they're stored as LOG
#   TOPICS, which the node can filter on server-side. A log has:
#     topics[0] = keccak256("Transfer(address,address,uint256)")  (the event id)
#     topics[1] = from   (address, left-padded to 32 bytes)
#     topics[2] = to     (address, left-padded to 32 bytes)
#     data      = value  (uint256) — NOT a topic, lives in `data`
#   So to get a wallet's history for one token we make TWO filtered queries:
#     • outgoing: topics=[TRANSFER, paddedWallet]            (wallet is `from`)
#     • incoming: topics=[TRANSFER, null, paddedWallet]      (wallet is `to`)
#   The filter runs on the node, so each query returns ONLY this wallet's logs —
#   tiny result sets, even across the whole chain.
#
# BLOCK-RANGE CHUNKING:
#   Public RPCs often cap how many blocks one eth_getLogs may span. We scan in
#   configurable windows (LOG_SCAN_CHUNK) from a cursor to the latest block, so
#   the scan is bounded and resumable. (With the wallet topic-filter this chain
#   actually tolerates very large spans, but we chunk anyway — it's the correct,
#   portable pattern and keeps each request bounded.)
#
# INCREMENTAL via the cursor: we remember the last block scanned per
#   (token, wallet); the first call backfills, later calls only scan new blocks.
# ============================================================================

import os
import time

import httpx

from db import connect
from tokens import rpc_url, stock_tokens

# keccak256("Transfer(address,address,uint256)") — the Transfer event id.
TRANSFER_TOPIC0 = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"

# Initial block-span per eth_getLogs call. _get_logs_range() adaptively SPLITS
# this further whenever the node rejects a span (timeout / range cap), so this is
# just a starting coarse cut — not a value that has to be exactly right.
LOG_SCAN_CHUNK = int(os.getenv("LOG_SCAN_CHUNK", "10000000"))

# BACKFILL WINDOW. The chain is ~79M blocks; scanning all of it on every new
# wallet is slow and hammers a public RPC. So on a wallet's FIRST index we look
# back HISTORY_LOOKBACK_BLOCKS from the chain tip (the cursor then makes later
# calls incremental — only new blocks). This is a deliberate demo
# tradeoff: we show RECENT history reliably rather than a full-chain backfill
# (which a real deployment would do with a continuous indexer from each token's
# deploy block). Widen the window via HISTORY_LOOKBACK_BLOCKS, or set
# HISTORY_START_BLOCK to a fixed block to override entirely.
HISTORY_LOOKBACK_BLOCKS = int(os.getenv("HISTORY_LOOKBACK_BLOCKS", "2000000"))
HISTORY_START_BLOCK = int(os.getenv("HISTORY_START_BLOCK", "0"))  # 0 = use lookback


def _pad_topic_address(address: str) -> str:
    """A 20-byte address as a 32-byte topic: 0x + 24 zero bytes + 40 hex chars."""
    clean = address.lower().replace("0x", "")
    return "0x" + clean.rjust(64, "0")


# Public RPCs rate-limit (HTTP 429) and occasionally 5xx. Retry those with
# exponential backoff so a transient throttle doesn't abort a whole index run.
RPC_MAX_RETRIES = int(os.getenv("RPC_MAX_RETRIES", "5"))
RPC_BACKOFF_BASE = float(os.getenv("RPC_BACKOFF_BASE", "0.5"))  # seconds


def _rpc(client: httpx.Client, method: str, params: list):
    last_err = None
    for attempt in range(RPC_MAX_RETRIES):
        try:
            resp = client.post(
                rpc_url(),
                json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params},
                timeout=30.0,
            )
            # 429 (rate-limited) / 5xx (transient) → back off and retry.
            if resp.status_code == 429 or resp.status_code >= 500:
                raise httpx.HTTPStatusError(
                    f"retryable {resp.status_code}", request=resp.request, response=resp
                )
            resp.raise_for_status()
            body = resp.json()
            if "error" in body:
                raise RuntimeError(f"RPC {method} failed: {body['error']}")
            return body["result"]
        except (httpx.HTTPStatusError, httpx.TransportError) as err:
            last_err = err
            if attempt < RPC_MAX_RETRIES - 1:
                time.sleep(RPC_BACKOFF_BASE * (2 ** attempt))  # 0.5,1,2,4,8s
    raise RuntimeError(f"RPC {method} failed after {RPC_MAX_RETRIES} retries: {last_err}")


def _block_timestamp(client: httpx.Client, block_hex: str, cache: dict) -> int:
    """Unix timestamp for a block, via eth_getBlockByNumber, cached per block.

    NOTE: this chain's eth_getLogs returns blockTimestamp="0x0" (the field exists
    but is always zero — unreliable), so we read the real timestamp from the block
    header. Transfers cluster in a few blocks, so we fetch each block ONCE and
    cache it for the whole index run.
    """
    if block_hex not in cache:
        block = _rpc(client, "eth_getBlockByNumber", [block_hex, False])
        cache[block_hex] = int(block["timestamp"], 16) if block else None
    return cache[block_hex]


def _decode_log(log: dict, token: dict, client: httpx.Client, ts_cache: dict) -> dict:
    """Turn a raw eth_getLogs entry into a row ready for the transfers table."""
    topics = log["topics"]
    return {
        "token_symbol": token["symbol"],
        "token_address": token["address"].lower(),
        "from_addr": "0x" + topics[1][-40:],
        "to_addr": "0x" + topics[2][-40:],
        "value_raw": int(log["data"], 16),  # uint256
        "token_decimals": int(token.get("decimals", 18)),
        "block_number": int(log["blockNumber"], 16),
        "block_timestamp": _block_timestamp(client, log["blockNumber"], ts_cache),
        "tx_hash": log["transactionHash"],
        "log_index": int(log["logIndex"], 16),
    }


# Substrings in an RPC error that mean "this block range was too wide" — the node
# wants a smaller window. We split the range and retry instead of giving up.
_RANGE_TOO_WIDE = ("timed out", "too many", "range", "limit", "exceed", "more than")


def _get_logs_range(client: httpx.Client, address: str, topics: list,
                    lo: int, hi: int) -> list:
    """eth_getLogs for one [lo, hi] range, ADAPTIVELY splitting if the node
    rejects the span (timeout / too-many-results / range cap). Halves the range
    and recurses until each sub-range succeeds — so we don't have to guess a
    chunk size that works on every RPC."""
    try:
        return _rpc(client, "eth_getLogs", [{
            "address": address, "fromBlock": hex(lo), "toBlock": hex(hi), "topics": topics,
        }])
    except RuntimeError as err:
        msg = str(err).lower()
        if lo < hi and any(k in msg for k in _RANGE_TOO_WIDE):
            mid = (lo + hi) // 2
            return (_get_logs_range(client, address, topics, lo, mid)
                    + _get_logs_range(client, address, topics, mid + 1, hi))
        raise  # a single block still failing, or a non-range error → surface it


def _get_logs_for_token(client: httpx.Client, token: dict, wallet: str,
                        from_block: int, to_block: int, ts_cache: dict) -> list[dict]:
    """Both directions (wallet as `from` and as `to`) for one token + block range."""
    padded = _pad_topic_address(wallet)
    addr = token["address"]
    outgoing = _get_logs_range(client, addr, [TRANSFER_TOPIC0, padded], from_block, to_block)
    incoming = _get_logs_range(client, addr, [TRANSFER_TOPIC0, None, padded], from_block, to_block)
    return [_decode_log(l, token, client, ts_cache) for l in (outgoing + incoming)]


def _upsert(conn, rows: list[dict]) -> int:
    """Insert rows, skipping any (tx_hash, log_index) we already have. Returns the
    number of NEW rows written (idempotent — safe to re-run)."""
    written = 0
    for r in rows:
        cur = conn.execute(
            """
            INSERT INTO transfers
                (token_symbol, token_address, from_addr, to_addr, value_raw,
                 token_decimals, block_number, block_timestamp, tx_hash, log_index)
            VALUES
                (%(token_symbol)s, %(token_address)s, %(from_addr)s, %(to_addr)s,
                 %(value_raw)s, %(token_decimals)s, %(block_number)s,
                 to_timestamp(%(block_timestamp)s), %(tx_hash)s, %(log_index)s)
            ON CONFLICT (tx_hash, log_index) DO NOTHING
            """,
            r,
        )
        written += cur.rowcount
    return written


def index_wallet(wallet: str) -> dict:
    """Scan every tracked token for this wallet's Transfers and store them.

    Registry-driven: loops stock_tokens(), so when the token list grows the
    indexer automatically covers the new tokens with no code change.
    Returns a small summary: {wallet, latest_block, new_rows, tokens_scanned}.
    """
    wallet = wallet.lower()
    tokens = stock_tokens()
    new_rows = 0
    ts_cache: dict = {}  # block_hex -> unix ts, shared across tokens this run

    with httpx.Client() as client, connect() as conn:
        latest = int(_rpc(client, "eth_blockNumber", []), 16)

        for token in tokens:
            taddr = token["address"].lower()

            # Resume from the cursor for this (token, wallet), else from the start.
            row = conn.execute(
                "SELECT last_scanned_block FROM index_cursor "
                "WHERE token_address = %s AND wallet_address = %s",
                (taddr, wallet),
            ).fetchone()
            if row:
                start = row[0] + 1  # incremental: only blocks since last scan
            elif HISTORY_START_BLOCK > 0:
                start = HISTORY_START_BLOCK  # explicit override
            else:
                start = max(0, latest - HISTORY_LOOKBACK_BLOCKS)  # bounded lookback

            # Walk the range in chunks.
            lo = start
            while lo <= latest:
                hi = min(lo + LOG_SCAN_CHUNK - 1, latest)
                logs = _get_logs_for_token(client, token, wallet, lo, hi, ts_cache)
                if logs:
                    new_rows += _upsert(conn, logs)
                lo = hi + 1

            # Advance the cursor to `latest` (covered the whole range above).
            conn.execute(
                """
                INSERT INTO index_cursor (token_address, wallet_address, last_scanned_block)
                VALUES (%s, %s, %s)
                ON CONFLICT (token_address, wallet_address)
                DO UPDATE SET last_scanned_block = EXCLUDED.last_scanned_block
                """,
                (taddr, wallet, latest),
            )
            conn.commit()

    return {
        "wallet": wallet,
        "latest_block": latest,
        "new_rows": new_rows,
        "tokens_scanned": len(tokens),
    }

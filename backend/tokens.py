# ============================================================================
# TOKEN REGISTRY LOADER — single source of truth = contracts/tokens.json
# Tokenized Stock Portfolio Tracker · Robinhood Chain Testnet (chainId 46630)
# ----------------------------------------------------------------------------
# This module owns NO token data — it just READS the canonical registry at
# contracts/tokens.json.
#
# WHY (registry-driven design):
#   There is exactly ONE place that lists the tokenized stocks: contracts/tokens.json
#   (mirrored by tokens.js for the frontend). The backend does NOT hardcode any
#   ticker or address — it reads them from that file, so when the list grows, the
#   price proxy AND the tx-history indexer pick up new tokens with NO code change.
#
# We read the file FRESH on each call (it's tiny) rather than caching at import,
# so adding a token to tokens.json is picked up WITHOUT restarting the backend.
#
# SCHEMA expected (see backend/README.md):
#   { "chain": { "rpcUrl": ..., "chainId": ..., "explorer": ... },
#     "stockTokens": [ { "symbol", "address", "decimals", "name"?, "verified"? } ] }
# ============================================================================

import json
import os
from pathlib import Path

# Default location: ../contracts/tokens.json relative to this file. Overridable
# via TOKENS_JSON_PATH (used by tests with a local fixture before the real file
# lands, and by any non-standard deployment layout).
DEFAULT_TOKENS_PATH = Path(__file__).resolve().parent.parent / "contracts" / "tokens.json"
TOKENS_JSON_PATH = os.getenv("TOKENS_JSON_PATH", str(DEFAULT_TOKENS_PATH))

# A sane RPC fallback if the registry omits chain config (it shouldn't).
FALLBACK_RPC_URL = "https://rpc.testnet.chain.robinhood.com/rpc"


class RegistryUnavailable(RuntimeError):
    """Raised when contracts/tokens.json can't be read — surfaced to the API as a
    clear 'registry not ready' error instead of a stack trace."""


def load_registry() -> dict:
    """Read and parse contracts/tokens.json. Raises RegistryUnavailable on any
    problem (missing file / bad JSON) so callers can report it cleanly."""
    try:
        with open(TOKENS_JSON_PATH, "r", encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError as err:
        raise RegistryUnavailable(
            f"token registry not found at {TOKENS_JSON_PATH} "
            "(expected at contracts/tokens.json)"
        ) from err
    except json.JSONDecodeError as err:
        raise RegistryUnavailable(f"token registry is not valid JSON: {err}") from err


def stock_tokens() -> list[dict]:
    """The list of tokenized stocks: [{symbol, name?, address, decimals, ...}]."""
    return load_registry().get("stockTokens", [])


def stock_symbols() -> list[str]:
    """Just the tickers — what the price proxy (Module 6a) needs."""
    return [t["symbol"] for t in stock_tokens()]


def chain_config() -> dict:
    """Chain metadata (rpcUrl, chainId, explorer) for the 6b indexer."""
    return load_registry().get("chain", {})


def rpc_url() -> str:
    """RPC endpoint to read Transfer logs from (registry-provided, with fallback)."""
    return chain_config().get("rpcUrl") or FALLBACK_RPC_URL

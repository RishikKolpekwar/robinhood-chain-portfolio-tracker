// ============================================================================
// TOKEN REGISTRY (JS view) — re-exports the canonical contracts/tokens.json
// Tokenized Stock Portfolio Tracker · Robinhood Chain Testnet (chainId 46630)
// ----------------------------------------------------------------------------
// SINGLE SOURCE OF TRUTH = `contracts/tokens.json` (language-neutral). This file
// is just the JavaScript VIEW of it: the React frontend imports `STOCK_TOKENS`,
// `CHAIN`, and `ERC20_READ_ABI` from here, while the Python backend reads
// `tokens.json` DIRECTLY (json.load) for its price proxy + Transfer-event
// indexer. Both sides therefore read ONE registry — add/remove tokens in the
// JSON only, and both the app and the backend pick up the change. The frontend's
// existing import API (`import { STOCK_TOKENS, ERC20_READ_ABI } from
// '.../tokens.js'`) is unchanged — it's now just sourced from the JSON.
//
// HOW ADDRESSES GET INTO THE JSON: candidates are researched from primary
// sources, then each is VERIFIED on-chain (it's an
// EIP-1967 beacon proxy resolving to the canonical Stock impl
// 0xBd14156E05c6AF28ad39aA53a2AB8eB9CDf657DA, symbol() matches, decimals() read
// live) → only then is it added. That on-chain check is what excludes the
// explorer's decoy look-alikes (Edel*/aStk*/variableDebt*).
// ============================================================================

import registry from './tokens.json'
import { ERC20_READ_ABI, STOCK_READ_ABI } from './abis/erc20.js'

// Chain config (verified) — re-exported so the frontend builds providers/links
// from a single import.
export const CHAIN = registry.chain

// The tokenized stock tokens, straight from the canonical JSON. Each entry is
// `{ symbol, name, address, decimals }`, on-chain-verified — NOT a symbol guess.
// Always format balances with the per-token `decimals` (never assume 18 blindly).
export const STOCK_TOKENS = registry.stockTokens

// Convenience: re-export the read ABIs so the frontend needs only this one
// import to read any token in STOCK_TOKENS.
//   ERC20_READ_ABI  — generic ERC-20 reads (balanceOf/decimals/symbol/name)
//   STOCK_READ_ABI  — superset adding balanceOfUI/uiMultiplier for SPLIT-SAFE
//                     valuation of the Stock tokens (see abis/erc20.js).
export { ERC20_READ_ABI, STOCK_READ_ABI }

// Block-explorer link for a token address (handy for the UI / debugging).
export function tokenExplorerUrl(address) {
  return `${CHAIN.explorer}/token/${address}`
}

export default STOCK_TOKENS

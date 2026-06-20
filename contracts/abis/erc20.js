// ============================================================================
// STANDARD ERC-20 ABI
// Tokenized Stock Portfolio Tracker · Robinhood Chain Testnet (chainId 46630)
// ----------------------------------------------------------------------------
// WHAT THIS FILE IS: the ABI ("Application Binary Interface") for a standard
// ERC-20 token. An ABI is just a *description of a contract's functions* — their
// names, inputs, outputs, and whether they read or write. ethers.js needs it to
// know how to encode a call like balanceOf(addr) into the bytes the chain
// expects, and how to decode the bytes that come back into a JS value.
//
// WHY A SHARED ARTIFACT: every ERC-20 token (TSLA, AMZN, … on this testnet)
// exposes the SAME standard interface. So one ABI works for ALL of them — we
// pair this single ABI with each token's *address* to read that token. The
// addresses are researched + verified separately (on-chain) and are
// deliberately NOT hard-coded here.
//
// WHY "HUMAN-READABLE" FORM: ethers v6 accepts an ABI as an array of Solidity
// signature strings (below). It's far easier to read than the equivalent
// JSON descriptor — the canonical JSON form lives next door in erc20.json for
// any tooling that wants it. Both describe the exact same interface.
//
// READ vs WRITE: `view` functions only READ state (free, no transaction, no
// wallet signature). This portfolio tracker is READ-ONLY, so M3 only ever calls
// the four `view` reads below. transfer/approve/transferFrom are included to
// make this a complete, reusable standard ERC-20 ABI, but the tracker never
// calls them — see README.md for the exact subset M3 consumes.
// ============================================================================

export const ERC20_ABI = [
  // --- The four READS the portfolio tracker actually uses in M3 -------------
  // How many of this token a given address holds, in the token's smallest unit
  // (like wei for ETH). You must divide by 10**decimals() to get a human amount.
  'function balanceOf(address owner) view returns (uint256)',
  // The number of decimal places this token uses (commonly 18). Needed to turn
  // the raw balanceOf integer into a human-readable amount — never assume 18.
  'function decimals() view returns (uint8)',
  // Short ticker, e.g. "TSLA". For display.
  'function symbol() view returns (string)',
  // Full token name, e.g. "Tokenized Tesla". For display.
  'function name() view returns (string)',

  // --- Rest of the standard ERC-20 interface (not used by the read-only tracker) ---
  'function totalSupply() view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'function transferFrom(address from, address to, uint256 amount) returns (bool)',

  // --- Standard events ------------------------------------------------------
  'event Transfer(address indexed from, address indexed to, uint256 value)',
  'event Approval(address indexed owner, address indexed spender, uint256 value)',
]

// The minimal read-only subset, exported separately for clarity. This is all
// M3 needs to display a token holding (amount + ticker). Use ERC20_ABI for a
// full standard token; use ERC20_READ_ABI when you only read balances.
export const ERC20_READ_ABI = [
  'function balanceOf(address owner) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
  'function name() view returns (string)',
]

// ----------------------------------------------------------------------------
// STOCK_READ_ABI — the Robinhood Chain `Stock` token's extra read surface.
// ----------------------------------------------------------------------------
// The tokenized stock tokens (TSLA/AMZN/… → impl 0xBd14…657DA) are standard
// ERC-20s PLUS a "UI multiplier" used to re-denominate displayed share counts
// for stock splits, without moving anyone's raw balance:
//   • uiMultiplier()        → a 1e18-scaled factor (1e18 == 1.0×, i.e. no split)
//   • balanceOfUI(owner)    → the SPLIT-ADJUSTED balance = balanceOf × multiplier / 1e18
// Today uiMultiplier() == 1e18 on all tokens, so balanceOfUI == balanceOf and
// plain balanceOf is correct. But valuing `balanceOfUI` makes the app SPLIT-SAFE
// for free: if a split ever sets multiplier != 1.0×, the displayed shares +
// portfolio value stay right with no code change. Verified on-chain (TSLA):
// balanceOfUI == balanceOf × uiMultiplier / 1e18, both callable, multiplier 1.0×.
//
// This is a SUPERSET of ERC20_READ_ABI (which stays intact + exported). Use
// STOCK_READ_ABI to read these tokens split-safely; use ERC20_READ_ABI for any
// generic ERC-20.
export const STOCK_READ_ABI = [
  ...ERC20_READ_ABI,
  'function balanceOfUI(address owner) view returns (uint256)',
  'function uiMultiplier() view returns (uint256)',
]

export default ERC20_ABI

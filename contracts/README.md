# `contracts/` — Token registry & ABIs

ABIs and on-chain artifacts the frontend imports to read tokens on **Robinhood
Chain Testnet** (chainId `46630`, `0xB626`).

Addresses are researched, then verified on-chain before being added here — none
are hard-coded until confirmed against the live chain. The frontend imports the
ABIs and registry from this directory.

## Layout

```
contracts/
├── abis/
│   ├── erc20.js     # ethers v6 human-readable ABI (commented) — import this in app code
│   └── erc20.json   # same interface as a canonical JSON ABI descriptor (tooling)
├── tokens.json      # ⭐ SINGLE SOURCE OF TRUTH: verified stock-token registry (chain + stockTokens[])
├── tokens.js        # JS view of tokens.json — frontend imports { STOCK_TOKENS, CHAIN, ERC20_READ_ABI }
└── README.md
```

**One registry, two readers:** the **React frontend** imports `tokens.js` (which
re-exports `tokens.json`); the **Python backend** reads `tokens.json` directly
(`json.load`). Add/remove tokens in the **JSON only** — both sides pick it up.

## What's a "standard ERC-20 ABI"?

Every ERC-20 token exposes the **same** interface, so one ABI reads *any* token —
you just pair it with each token's address. That's why `erc20.js` has no
addresses: it's the shared shape, reused for TSLA, AMZN, and every other stock
token on this testnet.

## Using it — read a token balance

```js
import { Contract, BrowserProvider, formatUnits } from 'ethers'
import { ERC20_READ_ABI } from '../../contracts/abis/erc20.js'

const provider = new BrowserProvider(window.ethereum)        // read-only is fine
const token = new Contract(TOKEN_ADDRESS, ERC20_READ_ABI, provider)

const [raw, decimals, symbol] = await Promise.all([
  token.balanceOf(account),   // BigInt, in the token's smallest unit
  token.decimals(),           // e.g. 18 — never assume; ask the contract
  token.symbol(),             // e.g. "TSLA"
])
const human = formatUnits(raw, decimals)   // BigInt → human decimal string
// → `${human} ${symbol}`
```

`TOKEN_ADDRESS` is supplied per token from the verified address list (below) —
the tracker is read-only, so a plain provider (no signer) is all it needs.

## Address verification status — the COMPLETE official set (5 tokens)

Verified on-chain via RPC `https://rpc.testnet.chain.robinhood.com/rpc` (chainId
confirmed 46630). Each token: has contract code, returns clean
`name`/`symbol`/`decimals`/`balanceOf`, symbol matches, valid EIP-55 checksum,
and — the decoy-proof check — is an **EIP-1967 beacon proxy whose beacon resolves
to the canonical `Stock` implementation `0xBd14156E05c6AF28ad39aA53a2AB8eB9CDf657DA`**.

| Token | Symbol | Address | Decimals | Status |
|-------|--------|---------|----------|--------|
| Tesla | TSLA | `0xC9f9c86933092BbbfFF3CCb4b105A4A94bf3Bd4E` | 18 | ✅ verified (beacon→Stock) |
| Amazon | AMZN | `0x5884aD2f920c162CFBbACc88C9C51AA75eC09E02` | 18 | ✅ verified (beacon→Stock) |
| Palantir Technologies | PLTR | `0x1FBE1a0e43594b3455993B5dE5Fd0A7A266298d0` | 18 | ✅ verified (beacon→Stock) |
| Netflix | NFLX | `0x3b8262A63d25f0477c4DDE23F83cfe22Cb768C93` | 18 | ✅ verified (beacon→Stock) |
| AMD | AMD | `0x71178BAc73cBeb415514eB542a8995b82669778d` | 18 | ✅ verified (beacon→Stock) |

**Completeness proof (exhaustive):** enumerated **2000** ERC-20
tokens from the Blockscout list and read each one's EIP-1967 beacon slot —
**exactly these 5** sit on the official `Stock` beacon; every other "TSLA/AMZN/…"
on the explorer is a decoy not on the beacon. So this registry is the full
official set, not just docs-confirmed. **Identify official tokens by exact
address + beacon check ONLY — never by symbol.**

No on-chain oracle/price-feed exists for these tokens (the `Stock` impl has no
oracle getter), so pricing is off-chain (Finnhub). Utility tokens (WETH/USDG)
exist on the chain and can be verified + added here if needed.

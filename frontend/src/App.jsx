// ============================================================================
// MODULE 1 — WALLET CONNECTION
// Tokenized Stock Portfolio Tracker · Robinhood Chain Testnet (chainId 46630)
// ----------------------------------------------------------------------------
// GOAL OF THIS MODULE: click a button, connect a browser wallet (MetaMask, or
// any EVM wallet), and show which address we're connected to. Nothing else yet — no
// balances, no contracts, no token prices. Just the handshake.
//
// THREE CONCEPTS TO UNDERSTAND HERE:
//
// 1) EIP-1193 — "the wallet API standard."
//    A browser wallet (MetaMask, etc.) injects a JavaScript object
//    into every web page at `window.ethereum`. That object speaks a tiny,
//    standardized protocol called EIP-1193. The whole API is basically one
//    method: `window.ethereum.request({ method, params })`. You ask it to do
//    things ("give me accounts", "what chain are you on") and it returns a
//    promise. Events like "the user switched accounts" come through
//    `window.ethereum.on(eventName, handler)`.
//
// 2) Provider vs. Signer (ethers.js v6 vocabulary).
//    - A PROVIDER is a READ-ONLY connection to the blockchain. It can look up
//      balances, read contracts, ask "what chain is this". It cannot move money.
//      We wrap `window.ethereum` in ethers' `BrowserProvider` to get one.
//    - A SIGNER represents a specific ACCOUNT that can AUTHORIZE actions (sign
//      messages, send transactions). You get it from the provider AFTER the
//      user grants access. In M1 we only read the signer's address — we never
//      ask it to sign anything yet.
//
// 3) eth_requestAccounts — "the permission prompt."
//    Calling this is what pops open MetaMask and asks the user "do you want to
//    connect this site?". If they approve, it resolves to the list of addresses
//    they chose to share. This is the actual "connect wallet" action; the button
//    is just UI around it.
// ============================================================================

import { useState, useEffect, useMemo } from 'react'
// ethers pieces we use:
//   BrowserProvider — read connection to the chain (M1).
//   formatEther     — wei BigInt → ether string (M2, native balance).
//   Contract        — (M3) a typed handle to a deployed contract so we can call
//                     its methods (here: balanceOf) over RPC.
//   formatUnits     — (M3) like formatEther but with a CONFIGURABLE decimals,
//                     because each token defines its own (we read t.decimals).
import { BrowserProvider, formatEther, Contract, formatUnits } from 'ethers'

// The stock-token registry — the canonical SOURCE OF TRUTH (on-chain-verified
// token addresses + the read ABI). We import it
// read-only and NEVER hard-code token addresses here — one source, no drift.
// STOCK_READ_ABI is a superset of ERC20_READ_ABI — it adds balanceOfUI +
// uiMultiplier so we can read SPLIT-ADJUSTED share counts (M6b polish).
import { STOCK_TOKENS, STOCK_READ_ABI, tokenExplorerUrl, CHAIN } from '../../contracts/tokens.js'

// 1.0× in 18-decimal fixed point — the uiMultiplier value when no split is active.
const ONE_E18 = 10n ** 18n

// Helper: turn 0x1234abcd...wxyz into 0x1234…wxyz for compact display.
// Wallet addresses are 42 chars; nobody reads the whole thing at a glance, so
// UIs universally show first-6 + last-4. We still show the full one too.
function truncateAddress(address) {
  if (!address) return ''
  return `${address.slice(0, 6)}…${address.slice(-4)}`
}

// Same idea for a 66-char tx hash — show enough head+tail to recognize it.
function truncateHash(hash) {
  if (!hash) return ''
  return `${hash.slice(0, 10)}…${hash.slice(-8)}`
}

// Format an ISO timestamp (e.g. "2026-06-19T17:21:50Z") for display. The chain
// gives us a real block time; we just localize it for humans.
function formatTimestamp(iso) {
  if (!iso) return '—'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString()
}

export default function App() {
  // The connected account address, or null when disconnected.
  const [account, setAccount] = useState(null)
  // The chain the wallet is currently pointed at (decimal number), or null.
  // We only DISPLAY this to show whether the wallet is on Robinhood
  // Chain (46630). We deliberately do NOT force a network switch here.
  const [chainId, setChainId] = useState(null)
  // A human-friendly error/status message (e.g. "wallet not found").
  const [error, setError] = useState(null)
  // Disables the button while the wallet popup is open.
  const [connecting, setConnecting] = useState(false)

  // ---- MODULE 2 state: the account's native ETH balance --------------------
  // We keep BOTH representations on purpose, because the key idea is the
  // relationship between them:
  //   balanceWei  → the RAW value exactly as the chain returns it: a BigInt in
  //                 "wei", the smallest unit. (1 ETH = 1_000_000_000_000_000_000
  //                 wei = 10^18 wei.) Blockchains store money as integers, never
  //                 floats — floats lose precision, and you cannot lose a penny
  //                 of someone's money to rounding. So everything on-chain is a
  //                 huge integer, and JS represents it as a BigInt (note the `n`).
  //   balanceEth  → the same number divided by 10^18 and formatted as a decimal
  //                 string for humans, via ethers' formatEther().
  const [balanceWei, setBalanceWei] = useState(null)
  const [balanceEth, setBalanceEth] = useState(null)
  const [loadingBalance, setLoadingBalance] = useState(false)

  // ---- MODULE 3 state: ERC-20 stock-token balances -------------------------
  // One row per token in STOCK_TOKENS, each: { symbol, name, address, raw, human, error }.
  // `raw` is the BigInt the contract returns; `human` is formatUnits(raw, decimals).
  const [tokenBalances, setTokenBalances] = useState([])
  const [loadingTokens, setLoadingTokens] = useState(false)

  // ---- MODULE 4 state: live USD prices (OFF-CHAIN) -------------------------
  // The project's FIRST centralized/off-chain data source. Everything above is
  // read trustlessly from the chain; a stock's USD price is NOT on this chain
  // (we proved in M4 research there's no on-chain oracle for 46630). prices =
  // one row per token: { symbol, price, error }. pricesAt = last fetch time.
  // pricesError = a whole-batch failure (e.g. backend down) — added in M6a.
  const [prices, setPrices] = useState([])
  const [loadingPrices, setLoadingPrices] = useState(false)
  const [pricesAt, setPricesAt] = useState(null)
  const [pricesError, setPricesError] = useState(null)

  // ---- MODULE 6b state: on-chain transfer history (via our indexer) --------
  // The backend indexes ERC-20 Transfer events into Postgres and serves this
  // wallet's history from GET /api/history. history = transfers[] newest-first.
  const [history, setHistory] = useState([])
  const [loadingHistory, setLoadingHistory] = useState(false)
  const [historyError, setHistoryError] = useState(null)

  // Is a wallet even installed? `window.ethereum` only exists if some EIP-1193
  // wallet injected itself. We compute this once for friendly messaging.
  const hasProvider = typeof window !== 'undefined' && Boolean(window.ethereum)

  // --- THE CONNECT FLOW --------------------------------------------------
  async function connectWallet() {
    setError(null)

    // Guard: no wallet injected → tell the user instead of crashing.
    if (!hasProvider) {
      setError('No EVM wallet found. Install MetaMask (or another EVM wallet) and reload.')
      return
    }

    try {
      setConnecting(true)

      // Wrap the raw injected wallet in an ethers READ provider.
      const provider = new BrowserProvider(window.ethereum)

      // Pop the wallet and ask the user to share accounts. Under the hood this
      // is window.ethereum.request({ method: 'eth_requestAccounts' }). It
      // resolves once the user approves (or rejects → we catch below).
      await provider.send('eth_requestAccounts', [])

      // Now that access is granted, get the SIGNER (the active account) and
      // read its address. We only read it — no signing happens in M1.
      const signer = await provider.getSigner()
      const address = await signer.getAddress()
      setAccount(address)

      // Read (don't change) which chain the wallet is on, for display only.
      const network = await provider.getNetwork()
      setChainId(Number(network.chainId))
    } catch (err) {
      // The most common case: user clicked "Reject" in the wallet popup.
      // EIP-1193 uses code 4001 for "user rejected request".
      if (err && err.code === 4001) {
        setError('Connection request was rejected in the wallet.')
      } else {
        setError(err?.message || 'Failed to connect wallet.')
      }
    } finally {
      setConnecting(false)
    }
  }

  // --- MODULE 2: READ THE NATIVE ETH BALANCE -----------------------------
  // Given an address, ask the chain "how much native ETH does this account
  // hold?". Under the hood `provider.getBalance` sends the `eth_getBalance`
  // JSON-RPC request through the wallet (MetaMask), which forwards it to its
  // configured RPC node (Alchemy serves Robinhood Chain Testnet). The node
  // replies with the balance in WEI as a hex integer, and ethers hands it back
  // to us as a BigInt.
  async function refreshBalance(addr) {
    // No account → nothing to read. Clear any stale numbers.
    if (!addr) {
      setBalanceWei(null)
      setBalanceEth(null)
      return
    }
    if (!window.ethereum) return

    try {
      setLoadingBalance(true)
      const provider = new BrowserProvider(window.ethereum)

      // THE READ. `wei` is a BigInt, e.g. 1500000000000000000n for 1.5 ETH.
      const wei = await provider.getBalance(addr)
      setBalanceWei(wei)

      // formatEther divides by 10^18 and returns a decimal STRING (strings,
      // not floats, so no precision is lost on display). 0 wei → "0.0".
      setBalanceEth(formatEther(wei))
    } catch (err) {
      // A balance read shouldn't nuke the connected state — just surface it.
      setError(err?.message || 'Failed to read balance.')
    } finally {
      setLoadingBalance(false)
    }
  }

  // --- MODULE 3: READ ERC-20 STOCK-TOKEN BALANCES ------------------------
  // KEY DIFFERENCE FROM M2:
  //   - Native ETH (M2) lives at the protocol level → you read it with
  //     `provider.getBalance(addr)` (the eth_getBalance JSON-RPC method).
  //   - An ERC-20 token (TSLA, AMZN, …) is just a SMART CONTRACT that keeps its
  //     own internal ledger ("how many TSLA does each address own?"). There is
  //     no special JSON-RPC for it — you CALL the token contract's `balanceOf`
  //     function. ethers does this with `eth_call` (a read-only call that runs
  //     the contract's code but changes nothing and costs no gas).
  //
  // To call a contract you need TWO things:
  //   1. its ADDRESS (where the code lives) — from STOCK_TOKENS, and
  //   2. its ABI (the "menu" describing its functions so ethers knows how to
  //      encode the call + decode the result) — STOCK_READ_ABI.
  // `new Contract(address, abi, provider)` gives you a JS object whose methods
  // mirror the contract's functions, so `c.balanceOf(addr)` becomes an eth_call.
  //
  // SPLIT-SAFETY (M6b polish): these Stock tokens expose a `uiMultiplier` for
  // stock splits — the true display share count is `balanceOf × uiMultiplier`.
  // The contract gives us that directly as `balanceOfUI(addr)`, so we read THAT
  // for both the displayed shares and the portfolio value. Today uiMultiplier is
  // 1.0×, so balanceOfUI == balanceOf and nothing changes — but if a split ever
  // sets it != 1.0×, our numbers stay correct automatically. We fall back to
  // plain balanceOf if balanceOfUI isn't available, so we never go blank.
  async function refreshTokens(addr) {
    if (!addr) {
      setTokenBalances([])
      return
    }
    if (!window.ethereum) return

    try {
      setLoadingTokens(true)
      const provider = new BrowserProvider(window.ethereum)

      // Read every token AT ONCE with Promise.all (parallel) instead of awaiting
      // them one-by-one. Each token is wrapped in its own try/catch so a single
      // bad token can't reject the whole batch or drop the others.
      const rows = await Promise.all(
        STOCK_TOKENS.map(async (t) => {
          try {
            const contract = new Contract(t.address, STOCK_READ_ABI, provider)

            // Prefer the split-adjusted balance; fall back to plain balanceOf.
            let raw
            let multiplier = null
            try {
              raw = await contract.balanceOfUI(addr) // split-adjusted shares (BigInt)
              // Read the multiplier too, just to surface a note if a split is live.
              try {
                multiplier = await contract.uiMultiplier()
              } catch {
                multiplier = null
              }
            } catch {
              raw = await contract.balanceOf(addr) // fallback: unadjusted
            }

            // formatUnits uses THIS token's decimals (never assume 18 — a token
            // could use 6, like USDC). Same idea as formatEther but configurable.
            const human = formatUnits(raw, t.decimals)
            return { ...t, raw, human, multiplier, error: null }
          } catch (err) {
            // One token failing (e.g. RPC hiccup) shouldn't break the rest.
            return { ...t, raw: null, human: null, multiplier: null, error: err?.message || 'read failed' }
          }
        }),
      )
      setTokenBalances(rows)
    } finally {
      setLoadingTokens(false)
    }
  }

  // Auto-refresh balances whenever the account OR the chain changes — balances
  // are specific to one account on one chain, so a fresh read is needed after
  // either. This effect also fires the first time `account` gets set (right
  // after connecting), so everything loads automatically on connect. We kick
  // off the native (M2) and token (M3) reads together.
  useEffect(() => {
    if (account) {
      refreshBalance(account)
      refreshTokens(account)
      fetchHistory(account) // M6b: this wallet's transfer history
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account, chainId])

  // --- MODULE 4/6a: FETCH LIVE USD PRICES (OFF-CHAIN) --------------------
  // ⭐ THE SWAP-POINT — now SWAPPED (Module 6a). In M4 this called Finnhub
  // DIRECTLY from the browser, which forced the API key into the downloadable
  // bundle (visible in devtools — a real flaw). As promised, M6a repointed this
  // ONE function at our own FastAPI backend (GET /api/prices). The key now lives
  // ONLY on the server (backend/.env); the browser never sees it. Because the
  // backend returns the IDENTICAL [{symbol, price, error}] shape, nothing else
  // in this file changed — that's the payoff of isolating the call here.
  //
  // WHY prices come from an API at all: a stock's USD price is real-world data
  // that does not live on Robinhood Chain (no on-chain oracle serves 46630, per
  // M4 research). So this is our "oracle" STAND-IN. The tradeoff still holds:
  // token balances above are trustless (anyone can verify them on-chain), but
  // this price is just whatever a centralized service says — NOT verifiable
  // on-chain. M6a fixed WHERE the key lives, not the trust model of the price.
  //
  // New dependency after the swap: the backend must be running (:8000). We
  // handle a failed/unreachable backend gracefully below.
  //
  // MODULE 6b — HELD-ONLY pricing. `symbols` is optional:
  //   • undefined → fetch ALL registry prices. This is the no-wallet / balances-
  //     not-loaded-yet FALLBACK, so the Prices section is populated on first
  //     landing (a deliberate choice — better than a blank section pre-connect).
  //   • a non-empty array → fetch ONLY those (the tokens the user HOLDS) via
  //     ?symbols=, so we don't price all 5 when they hold fewer. This is the
  //     registry-architecture payoff: the frontend asks for exactly what it needs.
  //   • an EMPTY array → connected but holds none of the registry tokens, so
  //     there's nothing to price; skip the call entirely.
  async function fetchPrices(symbols) {
    try {
      setLoadingPrices(true)
      setPricesError(null)

      if (Array.isArray(symbols) && symbols.length === 0) {
        setPrices([]) // holds nothing → no prices to show
        setPricesAt(new Date())
        return
      }

      // Relative same-origin path: in dev the Vite proxy forwards /api/* → :8000;
      // in prod a reverse proxy does the same. No backend URL/CORS in app code.
      const query = Array.isArray(symbols) && symbols.length ? `?symbols=${symbols.join(',')}` : ''
      const res = await fetch(`/api/prices${query}`)
      if (!res.ok) throw new Error(`price server returned HTTP ${res.status}`)
      // Same row shape the UI + portfolio already expect: [{symbol, price, error}].
      const rows = await res.json()
      setPrices(rows)
      setPricesAt(new Date())
    } catch {
      // Whole-batch failure: backend down, network error, or CORS. Friendly msg,
      // and keep any previously-loaded prices on screen rather than blanking.
      setPricesError("Can't reach the price server — is the backend running on :8000?")
    } finally {
      setLoadingPrices(false)
    }
  }

  // MODULE 6b — fetch this wallet's transfer history from our indexer. The first
  // call for a wallet can take a few seconds (the backend indexes Transfer logs
  // into Postgres); subsequent calls are served from the DB in ms.
  async function fetchHistory(addr) {
    if (!addr) {
      setHistory([])
      return
    }
    try {
      setLoadingHistory(true)
      setHistoryError(null)
      const res = await fetch(`/api/history?address=${addr}`)
      if (!res.ok) throw new Error(`history API returned HTTP ${res.status}`)
      const data = await res.json()
      setHistory(data.transfers ?? [])
    } catch {
      setHistoryError("Can't reach the history API — is the backend running on :8000?")
    } finally {
      setLoadingHistory(false)
    }
  }

  // Load ALL prices once on mount — pre-connect display fallback (no wallet yet).
  useEffect(() => {
    fetchPrices()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // The symbols the user actually HOLDS (positive on-chain balance, from M3).
  // Drives the held-only price request below.
  const heldSymbols = useMemo(
    () => tokenBalances.filter((t) => t.raw != null && t.raw > 0n).map((t) => t.symbol),
    [tokenBalances],
  )

  // Once a wallet is connected AND balances have loaded, re-request prices for
  // ONLY the held tokens (M6b optimization). Before that we keep the mount-time
  // "all prices" fallback so the section isn't empty pre-connect.
  useEffect(() => {
    if (account && tokenBalances.length > 0) fetchPrices(heldSymbols)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account, heldSymbols])

  // Purely a UI convenience — forget the address locally. Note: there is no
  // real "disconnect" in EIP-1193; the wallet stays approved until the user
  // disconnects from inside the wallet (e.g. MetaMask). We just clear our own state.
  function disconnect() {
    setAccount(null)
    setChainId(null)
    setError(null)
    setBalanceWei(null) // M2: drop the cached balance too
    setBalanceEth(null)
    setTokenBalances([]) // M3: drop cached token balances too
    setHistory([]) // M6b: drop cached transfer history too
  }

  // --- LIVE WALLET EVENTS ------------------------------------------------
  // The wallet can change underneath us: the user switches to a different
  // account, or switches networks, without touching our button. EIP-1193 emits
  // events for both. We subscribe once on mount and clean up on unmount.
  useEffect(() => {
    if (!hasProvider) return

    // User picked a different account (or disconnected all of them).
    function handleAccountsChanged(accounts) {
      if (!accounts || accounts.length === 0) {
        // Empty array = user disconnected every account from this site.
        setAccount(null)
        setChainId(null)
      } else {
        setAccount(accounts[0])
      }
    }

    // User switched networks. chainId arrives as a hex string like "0xb626".
    function handleChainChanged(hexChainId) {
      setChainId(Number(hexChainId))
    }

    window.ethereum.on('accountsChanged', handleAccountsChanged)
    window.ethereum.on('chainChanged', handleChainChanged)

    // Cleanup: remove listeners if this component ever unmounts, so we don't
    // leak handlers or fire setState on a dead component.
    return () => {
      window.ethereum.removeListener('accountsChanged', handleAccountsChanged)
      window.ethereum.removeListener('chainChanged', handleChainChanged)
    }
  }, [hasProvider])

  // 46630 (0xB626) is Robinhood Chain Testnet. We don't enforce it — just hint.
  const onRobinhoodChain = chainId === 46630

  // --- MODULE 5: PORTFOLIO VALUE = BALANCE × PRICE -----------------------
  // This module adds NO new data source. It just COMBINES what we already have:
  //   • the on-chain token balance (M3, in tokenBalances) — trustless, verifiable
  //   • the off-chain USD price (M4, in prices) — centralized, NOT verifiable
  // → so each token's USD value (and the portfolio total) is a HYBRID number:
  //   only as trustworthy as its weakest input, the centralized price.
  //
  // useMemo so we recompute only when the balances or prices actually change,
  // not on every unrelated re-render. We DON'T re-fetch anything here.
  const portfolio = useMemo(() => {
    const rows = tokenBalances.map((t) => {
      // Match this balance to its price row by symbol.
      const priceRow = prices.find((p) => p.symbol === t.symbol)
      const price = priceRow && !priceRow.error ? priceRow.price : null

      // PRECISION NOTE: parseFloat turns the human balance string into a JS
      // float purely to DISPLAY a dollar amount. This is fine for showing a
      // price tag — but it is NOT how on-chain money math is done. The real,
      // exact quantity is the integer `t.raw` BigInt that came from the chain;
      // floats can round and must never be used to MOVE funds. Display-only.
      const balanceNum = parseFloat(t.human ?? '0')
      const value = price == null ? null : balanceNum * price

      // SPLIT-SAFE: `t.human` now comes from balanceOfUI (see refreshTokens), so
      // it already includes the token's uiMultiplier. If a stock split ever sets
      // uiMultiplier != 1.0×, this portfolio value stays correct automatically.
      return { symbol: t.symbol, balance: t.human ?? '0', price, value }
    })

    const priced = rows.filter((r) => r.value != null)
    const total = priced.reduce((sum, r) => sum + r.value, 0)
    const excluded = rows.length - priced.length // tokens dropped from total (no price)
    return { rows, total, excluded }
  }, [tokenBalances, prices])

  // --- UI ----------------------------------------------------------------
  return (
    <main className="app">
      <header className="app__header">
        <h1>Robinhood Chain — Portfolio Tracker</h1>
        <p className="app__subtitle">wallet · ETH balance · token balances · live prices · portfolio value</p>
      </header>

      <section className="stack">
        {account ? (
          // CONNECTED STATE — each concern in its own card.
          <>
            {/* Wallet card */}
            <div className="panel">
              <div className="panel__head">
                <span className="panel__title">Wallet</span>
                <span className="status status--on">● Connected</span>
              </div>

              <div className="field">
                <label>Address (truncated)</label>
                <code className="mono">{truncateAddress(account)}</code>
              </div>

              <div className="field">
                <label>Address (full)</label>
                <code className="mono mono--full">{account}</code>
              </div>

              <div className="field">
                <label>Network</label>
                <code className="mono">
                  {chainId == null
                    ? 'unknown'
                    : `chainId ${chainId}${onRobinhoodChain ? ' (Robinhood Chain ✓)' : ' (not Robinhood Chain)'}`}
                </code>
              </div>

              <button className="btn btn--ghost" onClick={disconnect}>
                Disconnect
              </button>
            </div>

            {/* ---- MODULE 2: native ETH balance card (both units) ---- */}
            <div className="panel">
              <div className="panel__head">
                <span className="panel__title">ETH balance</span>
                <button
                  className="btn btn--ghost btn--small"
                  onClick={() => refreshBalance(account)}
                  disabled={loadingBalance}
                >
                  {loadingBalance ? 'Refreshing…' : 'Refresh balance'}
                </button>
              </div>

              <div className="field">
                <label>Human (ether)</label>
                <code className="mono">
                  {loadingBalance && balanceEth == null
                    ? 'reading…'
                    : `${balanceEth ?? '0.0'} ETH`}
                </code>
              </div>

              <div className="field">
                <label>Raw (wei, BigInt)</label>
                {/* .toString() because JSX can't render a BigInt directly. */}
                <code className="mono mono--full">
                  {balanceWei == null ? '—' : `${balanceWei.toString()} wei`}
                </code>
              </div>

              <p className="hint">1 ETH = 10¹⁸ wei — same number, two units.</p>
            </div>

            {/* ---- MODULE 3: ERC-20 stock-token balances card ---- */}
            <div className="panel">
              <div className="panel__head">
                <span className="panel__title">Stock tokens (ERC-20)</span>
                <button
                  className="btn btn--ghost btn--small"
                  onClick={() => refreshTokens(account)}
                  disabled={loadingTokens}
                >
                  {loadingTokens ? 'Refreshing…' : 'Refresh tokens'}
                </button>
              </div>

              {/* First load: no rows yet. Otherwise render one row per token. */}
              {tokenBalances.length === 0 ? (
                <p className="hint">{loadingTokens ? 'reading token balances…' : 'no token data yet'}</p>
              ) : (
                tokenBalances.map((t) => (
                  <div className="token" key={t.address}>
                    <div className="token__row">
                      <span className="token__sym">{t.symbol}</span>
                      <span className="token__name">{t.name}</span>
                      <a
                        className="token__link"
                        href={tokenExplorerUrl(t.address)}
                        target="_blank"
                        rel="noreferrer"
                      >
                        explorer ↗
                      </a>
                    </div>
                    {t.error ? (
                      <code className="mono error">read failed: {t.error}</code>
                    ) : (
                      <>
                        <code className="mono">{`${t.human ?? '0.0'} ${t.symbol}`}</code>
                        {/* Raw BigInt too — consistent with the wei/ether display above. */}
                        <code className="mono mono--full">
                          {t.raw == null ? '—' : `${t.raw.toString()} (raw, ${t.decimals} decimals)`}
                        </code>
                        {/* Only appears if a stock split set uiMultiplier != 1.0×. */}
                        {t.multiplier != null && t.multiplier !== ONE_E18 && (
                          <span className="badge badge--split">
                            split-adjusted ({formatUnits(t.multiplier, 18)}×)
                          </span>
                        )}
                      </>
                    )}
                  </div>
                ))
              )}
              <p className="hint">
                Shares read via <code>balanceOfUI</code> (split-adjusted) on the token's OWN contract — an eth_call, not eth_getBalance.
              </p>
            </div>
          </>
        ) : (
          // DISCONNECTED STATE
          <div className="panel">
            <div className="panel__head">
              <span className="panel__title">Wallet</span>
              <span className="status status--off">○ Disconnected</span>
            </div>
            <p className="hint">
              Connect an EVM wallet (e.g. MetaMask) to see its address and balance.
            </p>
            <button className="btn" onClick={connectWallet} disabled={connecting}>
              {connecting ? 'Check your wallet…' : 'Connect Wallet'}
            </button>
          </div>
        )}

        {/* ---- MODULE 4: live USD prices (OFF-CHAIN) — NOT wallet-gated ----
            Sits outside the connected/disconnected block on purpose: a stock
            price doesn't depend on which address you are, so it loads with or
            without a wallet. Prices now come from OUR backend (M6a). */}
        <div className="panel">
          <div className="panel__head">
            <span className="panel__title">Prices (USD) · off-chain · via backend</span>
            <button
              className="btn btn--ghost btn--small"
              // When connected, refresh ONLY held tokens (M6b); otherwise all.
              onClick={() => fetchPrices(account ? heldSymbols : undefined)}
              disabled={loadingPrices}
            >
              {loadingPrices ? 'Refreshing…' : 'Refresh prices'}
            </button>
          </div>

          {pricesError ? (
            // Whole-batch failure (backend down / unreachable) — friendly guidance.
            <p className="hint error">{pricesError}</p>
          ) : prices.length === 0 ? (
            <p className="hint">{loadingPrices ? 'fetching prices…' : 'no price data yet'}</p>
          ) : (
            prices.map((p) => (
              <div className="token__row" key={p.symbol}>
                <span className="token__sym">{p.symbol}</span>
                {p.error ? (
                  <code className="mono error">{p.error}</code>
                ) : (
                  <code className="mono">${p.price}</code>
                )}
              </div>
            ))
          )}

          {/* "Last updated" clock — a small honesty cue that this number is a
              point-in-time snapshot from an external API, not a live on-chain truth. */}
          {pricesAt && (
            <p className="hint">last updated {pricesAt.toLocaleTimeString()}</p>
          )}
          <p className="hint">
            ⚠️ Off-chain price — fetched by our backend from a centralized API (key now server-side, M6a), still NOT verifiable on-chain unlike the balances above.
          </p>
        </div>

        {/* ---- MODULE 5: portfolio value (balance × price) ----
            Derived from M3 balances × M4 prices — no new fetching. Shown outside
            the wallet ternary so we can prompt to connect when there are no
            balances yet (prices alone can't be valued without holdings). */}
        <div className="panel">
          <div className="panel__head">
            <span className="panel__title">Portfolio value · balance × price</span>
          </div>

          {!account ? (
            <p className="hint">Connect your wallet to value your holdings.</p>
          ) : portfolio.rows.length === 0 ? (
            <p className="hint">{loadingTokens ? 'computing…' : 'no token balances yet'}</p>
          ) : (
            <>
              {portfolio.rows.map((r) => (
                <div className="token__row" key={r.symbol}>
                  <span className="token__sym">{r.symbol}</span>
                  <code className="mono">
                    {r.value == null
                      ? `${r.balance} × — = — (no price)`
                      : `${r.balance} × $${r.price} = $${r.value.toFixed(2)}`}
                  </code>
                </div>
              ))}

              {/* The headline number. */}
              <div className="headline">
                <span className="headline__label">Total portfolio value</span>
                <span className="headline__num">${portfolio.total.toFixed(2)}</span>
              </div>

              {portfolio.excluded > 0 && (
                <p className="hint">
                  {portfolio.excluded} token(s) excluded from the total (no price available).
                </p>
              )}
            </>
          )}

          <p className="hint">
            Hybrid value: trustless on-chain balance × centralized off-chain price — the dollar figure is NOT verifiable on-chain.
          </p>
        </div>

        {/* ---- MODULE 6b: transaction history (indexed Transfer events) ----
            Served by our backend, which reads the chain's Transfer logs once
            into Postgres and returns this wallet's history fast. Wallet-gated. */}
        <div className="panel">
          <div className="panel__head">
            <span className="panel__title">Transaction history · on-chain transfers</span>
            {account && (
              <button
                className="btn btn--ghost btn--small"
                onClick={() => fetchHistory(account)}
                disabled={loadingHistory}
              >
                {loadingHistory ? 'Refreshing…' : 'Refresh history'}
              </button>
            )}
          </div>

          {!account ? (
            <p className="hint">Connect your wallet to see its transfer history.</p>
          ) : historyError ? (
            <p className="hint error">{historyError}</p>
          ) : loadingHistory && history.length === 0 ? (
            <p className="hint">indexing your history… (first load reads the chain, can take a few seconds)</p>
          ) : history.length === 0 ? (
            <p className="hint">no transfers yet for this wallet.</p>
          ) : (
            history.map((tx) => (
              <div className="tx" key={`${tx.txHash}-${tx.logIndex}`}>
                <div className="tx__row">
                  <span className={`badge badge--${tx.direction}`}>{tx.direction}</span>
                  <span className="tx__amount">
                    {tx.value} {tx.symbol}
                  </span>
                  <span className="tx__time">{formatTimestamp(tx.timestamp)}</span>
                </div>
                <a
                  className="token__link"
                  href={`${CHAIN.explorer}/tx/${tx.txHash}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  {truncateHash(tx.txHash)} ↗
                </a>
              </div>
            ))
          )}

          <p className="hint">
            History comes from our backend INDEX of on-chain Transfer events (one-time index → fast reads) — the events themselves are fully verifiable on-chain.
          </p>
        </div>

        {/* Errors / friendly messages show up here regardless of state. */}
        {error && <p className="error">{error}</p>}
      </section>
    </main>
  )
}

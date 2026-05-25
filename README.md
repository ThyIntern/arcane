# ARCANE Supply API

A production-ready API serving **max**, **total**, and **circulating** supply for the
ARCANE SPL token on Solana, in the plain-number format CoinMarketCap and CoinGecko
expect from supply endpoints.

- **Token mint:** `3jSL5nnnYcRLmTqFmwvY1Mikh42fQsT7p7NvXPYzanon`
- **Locked wallet (excluded from circulating):** `3Ngy5n3645Jc2E6uXJrympp8Fnwttddj4ejEqsz6zLsA`

## How supply is calculated

| Value | Source |
|---|---|
| **Total supply** | Current minted supply read live from the mint (`getTokenSupply`). |
| **Max supply** | The `MAX_SUPPLY` env var if set, otherwise falls back to total supply. |
| **Circulating supply** | Total supply minus the ARCANE balance held by every locked wallet. |

Balances are summed across *every* token account a locked wallet owns for the mint,
using BigInt arithmetic so large balances never lose precision.

> **Max supply note:** Solana SPL tokens have no on-chain hard cap. If ARCANE's
> tokenomics define a fixed cap, set `MAX_SUPPLY` to that number (whole tokens). If the
> mint authority is revoked, total supply is effectively the max, so the default
> fallback is correct.

## Endpoints

| Method | Path | Response |
|---|---|---|
| GET | `/max` | max supply — plain number |
| GET | `/total` | total supply — plain number |
| GET | `/circulating` | circulating supply — plain number |
| GET | `/supply` | all values + locked breakdown as JSON |
| GET | `/health` | `{ "status": "ok" }` (process liveness, independent of RPC) |

Example `/supply`:

```json
{
  "token": "3jSL5nnnYcRLmTqFmwvY1Mikh42fQsT7p7NvXPYzanon",
  "decimals": 6,
  "maxSupply": 1000000000,
  "totalSupply": 1000000000,
  "circulatingSupply": 750000000,
  "lockedSupply": 250000000,
  "lockedWallets": { "3Ngy5n3645Jc2E6uXJrympp8Fnwttddj4ejEqsz6zLsA": 250000000 },
  "updatedAt": "2026-05-24T00:00:00.000Z",
  "stale": false
}
```

## Quick start (local)

```bash
npm install
npm start        # serves on :3000
npm test         # runs the smoke test suite
```

```bash
curl http://localhost:3000/circulating
curl http://localhost:3000/supply
```

## Deploy

### Option A — Railway (recommended, always-on)

1. Push this folder to a GitHub repo.
2. railway.app -> **New Project** -> **Deploy from GitHub repo** -> select it.
   (`railway.json` configures the start command and `/health` check automatically.)
3. **Variables** -> add `RPC_URL` = your dedicated RPC URL (see below). Set any other
   vars from the table as needed.
4. **Settings -> Networking -> Generate Domain** to get a public HTTPS URL.
5. Visit `https://<your-app>.up.railway.app/circulating` to confirm the live number.

### Option B — Docker (any host)

```bash
docker build -t arcane-supply-api .
docker run -p 3000:3000 -e RPC_URL="https://your-rpc-url" arcane-supply-api
```

The image runs as a non-root user and includes a container `HEALTHCHECK` against
`/health`. Works on Fly.io, Render, a VPS, or any container platform.

### Get a dedicated RPC (required for production)

The default public RPC (`api.mainnet-beta.solana.com`) is heavily rate-limited and will
fail under CMC/CoinGecko polling. Sign up for **Helius**, **QuickNode**, **Triton**, or
**Alchemy** (free tiers are plenty for this) and set `RPC_URL`, e.g.:

```
RPC_URL=https://mainnet.helius-rpc.com/?api-key=YOUR_KEY
```

## Submitting to CoinMarketCap & CoinGecko

1. Confirm `/supply` matches your published tokenomics exactly — mismatches are the top
   rejection reason.
2. **CoinMarketCap:** submit the supply update form ("Update verified supply figures")
   and provide your `/total` and `/circulating` URLs plus documentation of why the
   locked wallet is excluded.
3. **CoinGecko:** use their token request/update form, which has a field for a
   circulating supply API URL.

To exclude additional team/treasury/vesting wallets later, add them to `LOCKED_WALLETS`
(comma-separated) — no code change needed.

## Reliability

CMC and CoinGecko treat any error response as a failed read. To prevent that, the API:

- **retries** transient RPC failures (timeouts, 429s, 5xx) with exponential backoff;
- **warms** its cache on startup so the first request is never cold;
- **refreshes in the background** so the served value is rarely stale;
- on a refresh failure, keeps serving the **last-known-good value** at HTTP 200 with a
  `"stale": true` flag, instead of erroring.

Net effect: short of a multi-minute outage on the very first boot, the plain-number
endpoints always return a valid number. All of this is covered by `npm test`.

## Configuration (environment variables)

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | Port to listen on. |
| `TOKEN_MINT` | ARCANE mint | The SPL token mint address. |
| `LOCKED_WALLETS` | locked wallet | Comma-separated wallets excluded from circulating. |
| `MAX_SUPPLY` | _(unset)_ | Optional fixed max supply (whole tokens). |
| `RPC_URL` | public mainnet | Solana RPC endpoint. |
| `CACHE_TTL_MS` | `30000` | How long to cache results between RPC calls. |
| `RPC_RETRIES` | `3` | Attempts per RPC call before giving up. |
| `RPC_TIMEOUT_MS` | `10000` | Timeout per RPC attempt. |
| `RPC_RETRY_BASE_MS` | `400` | Exponential backoff base between retries. |

## License

MIT — see `LICENSE`.

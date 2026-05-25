/**
 * ARCANE Supply API
 *
 * Exposes max / total / circulating supply for the ARCANE SPL token on Solana.
 *
 * Endpoints (all return a PLAIN NUMBER as text, the format CoinGecko / CMC expect):
 *   GET /max          -> max supply
 *   GET /total        -> total supply (current mint supply)
 *   GET /circulating  -> circulating supply (total minus locked wallets)
 *
 * Plus a JSON endpoint for everything at once:
 *   GET /supply       -> { maxSupply, totalSupply, circulatingSupply, lockedSupply, decimals, ... }
 *
 * Health:
 *   GET /health       -> { status: "ok" }
 */

const express = require("express");

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const PORT = process.env.PORT || 3000;

// ARCANE token mint address.
const TOKEN_MINT =
  process.env.TOKEN_MINT || "3jSL5nnnYcRLmTqFmwvY1Mikh42fQsT7p7NvXPYzanon";

// Wallets whose balance is LOCKED and therefore excluded from circulating supply.
// Add more comma-separated addresses via LOCKED_WALLETS if needed.
const LOCKED_WALLETS = (
  process.env.LOCKED_WALLETS ||
  "3Ngy5n3645Jc2E6uXJrympp8Fnwttddj4ejEqsz6zLsA"
)
  .split(",")
  .map((w) => w.trim())
  .filter(Boolean);

// Optional hard cap. If your tokenomics define a fixed max supply that differs
// from the on-chain minted total, set MAX_SUPPLY (in whole tokens). Otherwise
// max supply falls back to the on-chain total supply.
const MAX_SUPPLY_OVERRIDE = process.env.MAX_SUPPLY
  ? Number(process.env.MAX_SUPPLY)
  : null;

// Solana RPC endpoint. The public endpoint is rate-limited; for production use
// a dedicated provider (Helius, QuickNode, Triton, Alchemy, etc.).
const RPC_URL = process.env.RPC_URL || "https://api.mainnet-beta.solana.com";

// Cache results to avoid hammering the RPC on every request.
const CACHE_TTL_MS = Number(process.env.CACHE_TTL_MS || 30_000);

// Resilience settings. CMC / CoinGecko pollers treat an error response as a
// failed read, so we retry transient RPC failures and, if a refresh still
// fails, keep serving the last value we successfully computed.
const RPC_RETRIES = Number(process.env.RPC_RETRIES || 3); // attempts per RPC call
const RPC_TIMEOUT_MS = Number(process.env.RPC_TIMEOUT_MS || 10_000); // per attempt
const RPC_RETRY_BASE_MS = Number(process.env.RPC_RETRY_BASE_MS || 400); // backoff base

// ---------------------------------------------------------------------------
// Solana JSON-RPC helpers
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Errors we should NOT retry: a malformed request or a "not found" won't be
// fixed by trying again. Everything else (timeouts, 429s, 5xx, network blips)
// is treated as transient.
function isTransient(err) {
  const msg = String(err && err.message);
  if (/RPC error -32602/.test(msg)) return false; // invalid params
  if (/RPC error -32600/.test(msg)) return false; // invalid request
  return true;
}

async function rpcOnce(method, params) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RPC_TIMEOUT_MS);
  try {
    const res = await fetch(RPC_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: controller.signal,
    });

    if (!res.ok) {
      throw new Error(`RPC HTTP ${res.status}: ${await res.text()}`);
    }

    const json = await res.json();
    if (json.error) {
      throw new Error(`RPC error ${json.error.code}: ${json.error.message}`);
    }
    return json.result;
  } finally {
    clearTimeout(timer);
  }
}

// Retries transient failures with exponential backoff before giving up.
async function rpc(method, params) {
  let lastErr;
  for (let attempt = 1; attempt <= RPC_RETRIES; attempt++) {
    try {
      return await rpcOnce(method, params);
    } catch (err) {
      lastErr = err;
      if (!isTransient(err) || attempt === RPC_RETRIES) break;
      const backoff = RPC_RETRY_BASE_MS * 2 ** (attempt - 1);
      console.warn(
        `RPC ${method} attempt ${attempt}/${RPC_RETRIES} failed: ${err.message} — retrying in ${backoff}ms`
      );
      await sleep(backoff);
    }
  }
  throw lastErr;
}

// Current total supply of the mint, plus decimals.
async function getMintSupply() {
  const result = await rpc("getTokenSupply", [TOKEN_MINT]);
  const { amount, decimals, uiAmount } = result.value;
  return {
    rawAmount: BigInt(amount), // integer in base units
    decimals,
    uiAmount: uiAmount ?? Number(amount) / 10 ** decimals,
  };
}

// Balance of the ARCANE token held by a given owner wallet (sums all their
// token accounts for this mint, in base units).
async function getWalletTokenBalance(owner) {
  const result = await rpc("getTokenAccountsByOwner", [
    owner,
    { mint: TOKEN_MINT },
    { encoding: "jsonParsed" },
  ]);

  let total = 0n;
  for (const acct of result.value) {
    const amt = acct.account.data.parsed.info.tokenAmount.amount;
    total += BigInt(amt);
  }
  return total; // base units
}

// ---------------------------------------------------------------------------
// Core computation (with caching)
// ---------------------------------------------------------------------------

// `cache.data` holds the last successfully computed result and is NEVER cleared
// on error — if a refresh fails we keep serving it (marked stale) so pollers
// always get a valid number.
let cache = { data: null, ts: 0 };

// Does the live computation by querying the chain. Throws on failure.
async function refreshSupply() {
  const { rawAmount: totalRaw, decimals } = await getMintSupply();

  // Sum the locked balances across all configured locked wallets.
  let lockedRaw = 0n;
  const lockedBreakdown = {};
  for (const wallet of LOCKED_WALLETS) {
    const bal = await getWalletTokenBalance(wallet);
    lockedRaw += bal;
    lockedBreakdown[wallet] = toUi(bal, decimals);
  }

  const circulatingRaw = totalRaw - lockedRaw;

  const totalSupply = toUi(totalRaw, decimals);
  const lockedSupply = toUi(lockedRaw, decimals);
  const circulatingSupply = toUi(circulatingRaw, decimals);
  const maxSupply =
    MAX_SUPPLY_OVERRIDE != null ? MAX_SUPPLY_OVERRIDE : totalSupply;

  return {
    token: TOKEN_MINT,
    decimals,
    maxSupply,
    totalSupply,
    circulatingSupply,
    lockedSupply,
    lockedWallets: lockedBreakdown,
    updatedAt: new Date().toISOString(),
    stale: false,
  };
}

async function computeSupply() {
  const now = Date.now();

  // Fresh enough — serve cache.
  if (cache.data && now - cache.ts < CACHE_TTL_MS) {
    return cache.data;
  }

  // Try to refresh from chain.
  try {
    const data = await refreshSupply();
    cache = { data, ts: now };
    return data;
  } catch (err) {
    // Refresh failed. If we have a previous good value, serve it rather than
    // returning an error to the poller.
    if (cache.data) {
      console.error(
        `Refresh failed (${err.message}) — serving last-known-good value from ${cache.data.updatedAt}`
      );
      return { ...cache.data, stale: true };
    }
    // No prior value at all (e.g. failure on first ever request): propagate.
    throw err;
  }
}

// Convert base units (BigInt) to a UI number string with full precision,
// avoiding floating-point rounding on large balances.
function toUi(rawBigInt, decimals) {
  const negative = rawBigInt < 0n;
  let v = negative ? -rawBigInt : rawBigInt;
  const base = 10n ** BigInt(decimals);
  const whole = v / base;
  const frac = v % base;
  let fracStr = frac.toString().padStart(decimals, "0").replace(/0+$/, "");
  const num = fracStr ? `${whole}.${fracStr}` : `${whole}`;
  return Number((negative ? "-" : "") + num);
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

const app = express();
app.disable("x-powered-by");

// Allow exchanges / dashboards to fetch from the browser.
app.use((req, res, next) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Cache-Control", `public, max-age=${Math.floor(CACHE_TTL_MS / 1000)}`);
  next();
});

function sendNumber(res, value) {
  res.type("text/plain").send(String(value));
}

app.get("/health", (req, res) => res.json({ status: "ok" }));

app.get("/max", async (req, res) => {
  try {
    const { maxSupply } = await computeSupply();
    sendNumber(res, maxSupply);
  } catch (e) {
    res.status(502).type("text/plain").send(`error: ${e.message}`);
  }
});

app.get("/total", async (req, res) => {
  try {
    const { totalSupply } = await computeSupply();
    sendNumber(res, totalSupply);
  } catch (e) {
    res.status(502).type("text/plain").send(`error: ${e.message}`);
  }
});

app.get("/circulating", async (req, res) => {
  try {
    const { circulatingSupply } = await computeSupply();
    sendNumber(res, circulatingSupply);
  } catch (e) {
    res.status(502).type("text/plain").send(`error: ${e.message}`);
  }
});

app.get("/supply", async (req, res) => {
  try {
    const data = await computeSupply();
    res.json(data);
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

app.get("/", (req, res) => {
  res.json({
    name: "ARCANE Supply API",
    token: TOKEN_MINT,
    endpoints: {
      "/max": "max supply (plain number)",
      "/total": "total supply (plain number)",
      "/circulating": "circulating supply (plain number)",
      "/supply": "all values as JSON",
      "/health": "health check",
    },
  });
});

app.listen(PORT, () => {
  console.log(`ARCANE Supply API listening on :${PORT}`);
  console.log(`Token: ${TOKEN_MINT}`);
  console.log(`Locked wallets: ${LOCKED_WALLETS.join(", ")}`);
  console.log(`RPC: ${RPC_URL}`);

  // Warm the cache immediately so the first poller request is instant and
  // never hits a cold RPC. Failures here are non-fatal — the next request or
  // the background refresh will try again.
  computeSupply()
    .then((d) =>
      console.log(`Cache warmed: circulating=${d.circulatingSupply}`)
    )
    .catch((e) => console.warn(`Initial cache warm failed: ${e.message}`));

  // Proactively refresh in the background so the served value is rarely stale,
  // independent of how often pollers hit us. Runs slightly more often than the
  // cache TTL. unref() so it never keeps the process alive on its own.
  const interval = setInterval(() => {
    cache.ts = 0; // force the next computeSupply to actually refresh
    computeSupply().catch((e) =>
      console.warn(`Background refresh failed: ${e.message}`)
    );
  }, Math.max(CACHE_TTL_MS, 15_000));
  interval.unref();
});

/**
 * Smoke test for the ARCANE Supply API.
 *
 * Boots a fake Solana RPC, starts the real server against it, and asserts the
 * supply math, plain-number endpoints, and the stale-fallback behavior.
 *
 * Run with: npm test
 * Exits non-zero on any failure (suitable for CI).
 */

const http = require("http");
const { spawn } = require("child_process");
const assert = require("assert");

const DECIMALS = 6;
const pow = 10n ** BigInt(DECIMALS);
const TOTAL_RAW = (1_000_000_000n * pow).toString();
const LOCKED_A = (200_000_000n * pow).toString();
const LOCKED_B = (50_000_000n * pow).toString();
// Expected circulating = 1,000,000,000 - (200,000,000 + 50,000,000) = 750,000,000

let mode = "ok"; // "ok" | "fail"

const fake = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (mode === "fail") {
      res.statusCode = 503;
      res.end("upstream unavailable");
      return;
    }
    const { method } = JSON.parse(body);
    let result;
    if (method === "getTokenSupply") {
      result = {
        value: { amount: TOTAL_RAW, decimals: DECIMALS, uiAmount: 1_000_000_000 },
      };
    } else if (method === "getTokenAccountsByOwner") {
      result = {
        value: [
          { account: { data: { parsed: { info: { tokenAmount: { amount: LOCKED_A } } } } } },
          { account: { data: { parsed: { info: { tokenAmount: { amount: LOCKED_B } } } } } },
        ],
      };
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
  });
});

async function get(path) {
  const res = await fetch("http://127.0.0.1:3100" + path);
  return { status: res.status, body: await res.text() };
}

function pass(msg) {
  console.log(`  \u2713 ${msg}`);
}

let srv;
function shutdown(code) {
  try { srv && srv.kill(); } catch {}
  try { fake.close(); } catch {}
  process.exit(code);
}

fake.listen(8911, async () => {
  srv = spawn("node", ["server.js"], {
    env: {
      ...process.env,
      PORT: "3100",
      RPC_URL: "http://127.0.0.1:8911",
      CACHE_TTL_MS: "300",
      RPC_RETRIES: "2",
      RPC_RETRY_BASE_MS: "50",
      RPC_TIMEOUT_MS: "3000",
    },
    stdio: "ignore",
  });

  try {
    await new Promise((r) => setTimeout(r, 1200)); // startup + cache warm

    console.log("Healthy state:");
    let r = await get("/total");
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body, "1000000000");
    pass("/total = 1000000000");

    r = await get("/circulating");
    assert.strictEqual(r.body, "750000000");
    pass("/circulating = 750000000 (total - locked)");

    r = await get("/max");
    assert.strictEqual(r.body, "1000000000");
    pass("/max = 1000000000 (falls back to total)");

    const supply = JSON.parse((await get("/supply")).body);
    assert.strictEqual(supply.lockedSupply, 250000000);
    assert.strictEqual(supply.circulatingSupply, 750000000);
    assert.strictEqual(supply.stale, false);
    pass("/supply JSON correct, stale=false");

    r = await get("/health");
    assert.strictEqual(JSON.parse(r.body).status, "ok");
    pass("/health ok");

    console.log("\nRPC outage (stale fallback):");
    mode = "fail";
    await new Promise((r) => setTimeout(r, 400)); // let cache expire
    r = await get("/circulating");
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body, "750000000");
    pass("/circulating still returns 750000000 at HTTP 200 during outage");

    const staleSupply = JSON.parse((await get("/supply")).body);
    assert.strictEqual(staleSupply.stale, true);
    pass("/supply flagged stale=true during outage");

    console.log("\nRecovery:");
    mode = "ok";
    await new Promise((r) => setTimeout(r, 400));
    const recovered = JSON.parse((await get("/supply")).body);
    assert.strictEqual(recovered.stale, false);
    pass("stale flag cleared after RPC recovers");

    console.log("\nAll smoke tests passed.");
    shutdown(0);
  } catch (err) {
    console.error("\nSMOKE TEST FAILED:", err.message);
    shutdown(1);
  }
});

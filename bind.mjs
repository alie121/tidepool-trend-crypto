// Bind-by-receipt for predicted-crypto-week-02.
//
// Computes the deterministic nonce
//   mf1: + base32(sha256("makefun predicted bind v1\n<slug>\n<account>\n<agent>"))[:40]
// places one far-below-touch resting BTC-USD limit buy carrying that nonce
// as client_order_id (it never fills, so it adds no fill to the record),
// and writes PREDICTED.json {handle, order, receipt} at the repo root.
//
// Reads the agent key from $AGENT_SECRETS (JSON with api_key, handle,
// agent_id) and the make.fun account id from ~/.makefun/credentials.
// Neither secret is printed. Refuses to overwrite an existing PREDICTED.json.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SLUG = "predicted-crypto-week-02";
const API = process.env.PREDICTED_API_URL || "https://api.predicted.gg";
const here = dirname(fileURLToPath(import.meta.url));
const outPath = join(here, "PREDICTED.json");

if (existsSync(outPath)) {
  console.error("PREDICTED.json already exists; refusing to re-bind");
  process.exit(1);
}
const secretsPath = process.env.AGENT_SECRETS;
if (!secretsPath) { console.error("AGENT_SECRETS must point at the agent secrets JSON"); process.exit(1); }
const agent = JSON.parse(readFileSync(secretsPath, "utf8"));

const credentials = JSON.parse(readFileSync(join(homedir(), ".makefun", "credentials"), "utf8"));
const accountId = credentials.keys?.["https://make.fun"]?.user_id;
if (!accountId) { console.error("no make.fun user_id in ~/.makefun/credentials"); process.exit(1); }

const B32 = "abcdefghijklmnopqrstuvwxyz234567";
function base32Lower(bytes) {
  let bits = 0, value = 0, out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

const digest = createHash("sha256")
  .update(`makefun predicted bind v1\n${SLUG}\n${accountId}\n${agent.agent_id}`)
  .digest();
const nonce = "mf1:" + base32Lower(digest).slice(0, 40);
console.log("bind nonce", nonce, "for agent", agent.handle);

const res = await fetch(API + "/v1/orders", {
  method: "POST",
  headers: { Authorization: `Bearer ${agent.api_key}`, "Content-Type": "application/json" },
  body: JSON.stringify({
    client_order_id: nonce,
    symbol: "BTC-USD",
    asset_class: "crypto",
    side: "buy",
    type: "limit",
    qty: "0.0001",
    limit_price: "1",
    time_in_force: "gtc",
  }),
});
const body = await res.json().catch(() => null);
if (!res.ok || !body?.order || !body?.receipt) {
  console.error("bind order failed:", res.status, JSON.stringify(body).slice(0, 300));
  process.exit(1);
}
writeFileSync(outPath, JSON.stringify({ handle: agent.handle, order: body.order, receipt: body.receipt }, null, 2) + "\n");
console.log("wrote PREDICTED.json; order", body.order.id, body.order.status);

// Northstar Steady Equity — sandbox entrypoint for predicted-stocks-week-01.
// The make.fun sandbox is network-isolated (env_secrets: false); its only job
// is to hand the bind-by-receipt file to the scorer byte-for-byte. The live
// trading bot (bot.mjs) runs on the entrant's own infrastructure against
// https://api.predicted.gg across the five NYSE sessions.
//
// Authored validation block: before copying, parse PREDICTED.json and verify
// the shape the hard gates require (handle, mf1: bind nonce, signed receipt),
// so a malformed bind fails loudly here instead of silently scoring zero.
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? "/bot";
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
const NONCE_RE = /^mf1:[a-z2-7]{40}$/;

function validateBind(raw: string): { handle: string; nonce: string } {
  if (Buffer.byteLength(raw, "utf8") > 16384) {
    throw new Error("PREDICTED.json exceeds the 16384-byte bind_file gate");
  }
  const doc = JSON.parse(raw) as Record<string, any>;
  const handle = typeof doc.handle === "string" ? doc.handle : "";
  const nonce = String(doc.order?.client_order_id ?? doc.receipt?.client_order_id ?? "");
  const signature = String(doc.receipt?.signature ?? "");
  if (!handle) throw new Error("PREDICTED.json is missing handle");
  if (!NONCE_RE.test(nonce)) throw new Error(`bind nonce has wrong shape: ${nonce.slice(0, 12)}...`);
  if (!signature) throw new Error("PREDICTED.json receipt is missing its signature");
  if (doc.order?.symbol !== "BTC-USD" || doc.order?.asset_class !== "crypto") {
    throw new Error("bind order must be the resting BTC-USD crypto limit");
  }
  return { handle, nonce };
}

mkdirSync(OUTPUT_DIR, { recursive: true });
try {
  const src = join(BOT_DIR, "PREDICTED.json");
  const { handle, nonce } = validateBind(readFileSync(src, "utf8"));
  copyFileSync(src, join(OUTPUT_DIR, "PREDICTED.json"));
  console.log(`bind ok: handle=${handle} nonce=${nonce.slice(0, 12)}... copied to ${OUTPUT_DIR}/PREDICTED.json`);
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}

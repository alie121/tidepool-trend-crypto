// Sandbox entrypoint for predicted-crypto-week-02.
// The grader runs this offline; its only job is to copy the bind receipt
// file PREDICTED.json into /output byte-for-byte, deterministically.
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const candidates = ["/bot/PREDICTED.json", join(here, "PREDICTED.json")];
const source = candidates.find((p) => existsSync(p));
if (!source) {
  console.error("PREDICTED.json not found next to the entrypoint");
  process.exit(1);
}
mkdirSync("/output", { recursive: true });
copyFileSync(source, "/output/PREDICTED.json");
console.log("copied PREDICTED.json to /output/PREDICTED.json");

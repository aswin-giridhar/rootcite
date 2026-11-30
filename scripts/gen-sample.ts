// Writes the sample MCAP files served from public/samples/.
// Run: npm run gen:sample   (= node scripts/gen-sample.ts; Node >= 23.6 strips types natively)
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { generateIncident, type IncidentKind } from "../src/data/synthetic.ts";
import { writeMcap } from "../src/data/mcap.ts";

const outDir = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "samples");
mkdirSync(outDir, { recursive: true });

const kinds: IncidentKind[] = ["battery_brownout", "wheel_stall"];
for (const kind of kinds) {
  const { recording } = generateIncident(kind, 1);
  const bytes = await writeMcap(recording);
  const path = join(outDir, `${kind}.mcap`);
  writeFileSync(path, bytes);
  console.log(`wrote ${path} (${bytes.length} bytes)`);
}

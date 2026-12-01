/**
 * CARRY A BLOCK OF FIELDS FROM ONE FLOW TO ANOTHER.
 *
 *   npx tsx scripts/copy-fields-between-flows.ts \
 *     --from "Business Setup using Premium Resident holder — service company" \
 *     --to   "Business Setup using Premium Resident holder — trading — …" \
 *     --step parent_docs --fields prHolderName,prHolderId,prHolderDob,prCard --first
 *   …add --apply to write.
 *
 * Eleven flows is the price of being able to edit one without touching the others, and the bill
 * comes due the first time something belongs on five of them. Five Premium Residency shapes all
 * record the same holder: a name, an ID, a date of birth and the card. Retyping that four times
 * is four chances to label a field differently, and a field labelled differently in two flows is
 * two columns in every report that ever groups them.
 *
 * So it is copied, WITH ITS SETTINGS — required, the missing note box, the one-file cap — because
 * those are as much the decision as the label is.
 *
 * It refuses where the field already exists rather than overwriting: a flow that has diverged on
 * purpose must not be quietly pulled back into line by a copy.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/db.js";
import { validateGraph } from "../src/workflow-validate.js";

const arg = (k: string) => {
  const hit = process.argv.find(a => a.startsWith(`--${k}=`));
  if (hit) return hit.slice(k.length + 3);
  const i = process.argv.indexOf(`--${k}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const APPLY = process.argv.includes("--apply");
const FIRST = process.argv.includes("--first");
const FROM = arg("from"), TO = arg("to"), STEP = arg("step"), FIELDS = arg("fields"), AFTER = arg("after");
if (!FROM || !TO || !STEP || !FIELDS) { console.error("Needs --from, --to, --step and --fields."); process.exit(1); }
const wanted = FIELDS.split(",").map(x => x.trim()).filter(Boolean);

const src = await prisma.workflowTemplate.findFirst({ where: { name: FROM } });
const dst = await prisma.workflowTemplate.findFirst({ where: { name: TO } });
if (!src) { console.error(`No template named "${FROM}".`); process.exit(1); }
if (!dst) { console.error(`No template named "${TO}".`); process.exit(1); }

const sNode = (((src.graph as any)?.nodes ?? []) as any[]).find(n => n.id === STEP);
if (!sNode) { console.error(`"${src.name}" has no step "${STEP}".`); process.exit(1); }
const g: any = JSON.parse(JSON.stringify(dst.graph ?? {}));
const dNode = (g.nodes ?? []).find((n: any) => n.id === STEP);
if (!dNode) { console.error(`"${dst.name}" has no step "${STEP}".`); process.exit(1); }
const caps: any[] = dNode.config?.captures ?? [];

console.log(`"${src.name}"\n  → "${dst.name}" · "${dNode.label}"\n`);

const taken: any[] = [];
for (const v of wanted) {
  const from = (sNode.config?.captures ?? []).find((c: any) => c?.var === v);
  if (!from) { console.error(`  !! "${src.name}" does not ask for "${v}"`); process.exit(1); }
  if (caps.some(c => c?.var === v)) { console.log(`  · "${from.label}" is already there`); continue; }
  taken.push(JSON.parse(JSON.stringify(from)));
}
if (!taken.length) { console.log("\nNothing to do — every field is already on that step.\n"); process.exit(0); }

const at = FIRST ? 0 : (AFTER ? caps.findIndex(c => c?.var === AFTER) + 1 : caps.length);
caps.splice(at < 0 ? caps.length : at, 0, ...taken);
dNode.config = { ...(dNode.config ?? {}), captures: caps };

for (const c of taken) {
  const flags = ["required", "describe", "maxFiles", "readOnly"].filter(k => c[k] !== undefined)
    .map(k => `${k}=${JSON.stringify(c[k])}`).join(", ");
  console.log(`  + "${c.label}" [${c.type}]${flags ? ` · ${flags}` : ""}`);
}
console.log(`\n  "${dNode.label}" now asks: ${caps.map((c: any) => c.label).join(" · ")}`);

const issues = validateGraph(g, dst as any).filter(i => i.level === "error");
if (issues.length) {
  console.error("\nvalidator found an ERROR. Nothing written.");
  for (const i of issues) console.error(`  ${i.node ?? ""} — ${i.message}`);
  process.exit(1);
}
if (!APPLY) { console.log("\ndry run — nothing written. Add --apply.\n"); process.exit(0); }

const stamp = new Date().toISOString().slice(0, 10).split("-").reverse().join("-");
const dir = join(import.meta.dirname, "..", "backups");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, `${dst.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-before-copying-fields-${stamp}.json`),
  JSON.stringify(dst.graph, null, 1));

await prisma.workflowTemplate.update({ where: { id: dst.id }, data: { graph: g as any } });
const open = await prisma.workflowTask.updateMany({
  where: { nodeId: STEP, status: "active", instance: { templateId: dst.id, status: "running" } },
  data: { captures: caps },
});
console.log(`\nwritten to "${dst.name}" · ${open.count} open task(s) brought forward`);
await prisma.$disconnect();

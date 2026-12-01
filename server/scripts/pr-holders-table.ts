/**
 * THE PREMIUM RESIDENCY HOLDER BECOMES A TABLE OF HOLDERS.
 *
 *   npx tsx scripts/pr-holders-table.ts --template "…" --step acq_partners
 *   …add --apply to write.
 *
 * Four fields — name, ID, date of birth, card — ask about ONE person. A company set up on
 * Premium Residency may rest on more than one, and four boxes cannot hold two people: the second
 * name ends up appended to the first, or in the note box, or nowhere.
 *
 * So the four become one rows table with those four as its columns, dropped in where the first of
 * them stood, because the order of this step is the decision: who the holders are, what parent is
 * being bought, then the partners.
 *
 * Answers already given are CARRIED into the first row rather than discarded — this runs on flows
 * people have been filling in, and a conversion that silently empties a step is a conversion that
 * loses a passport scan.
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
const TPL = arg("template"), STEP = arg("step") ?? "acq_partners";
if (!TPL) { console.error("Needs --template."); process.exit(1); }

/** The four, in the order they are asked, and what each becomes. */
const OLD = ["prHolderName", "prHolderId", "prHolderDob", "prCard"];
const TABLE = {
  var: "prHolders",
  type: "rows",
  label: "Premium Residency holders",
  required: true,
  columns: [
    { var: "name", flex: 2, label: "Name" },
    { var: "idNumber", flex: 1.4, label: "ID number" },
    { var: "dob", flex: 1.2, type: "date", label: "Date of birth" },
    { var: "card", flex: 1.1, type: "file", label: "Premium Residency card" },
  ],
};

const tpl = await prisma.workflowTemplate.findFirst({ where: { name: TPL } });
if (!tpl) { console.error(`No template named "${TPL}".`); process.exit(1); }
const g: any = JSON.parse(JSON.stringify(tpl.graph ?? {}));
const node = (g.nodes ?? []).find((n: any) => n.id === STEP);
if (!node) { console.error(`"${tpl.name}" has no step "${STEP}".`); process.exit(1); }
const caps: any[] = node.config?.captures ?? [];

if (caps.some(c => c?.var === TABLE.var)) { console.log(`Nothing to do — "${node.label}" already has the table.\n`); process.exit(0); }
/**
 * Where the table goes: where the first of the four stood, so a flow that already asked about one
 * holder keeps the order its step was designed with. A flow that never asked gets it FIRST —
 * whose Premium Residency the company rests on is the question the rest of the step hangs off.
 */
const found = caps.findIndex(c => OLD.includes(c?.var));
const at = found < 0 ? 0 : found;

console.log(`"${tpl.name}" — "${node.label}"\n`);
for (const v of OLD) {
  const i = caps.findIndex(c => c?.var === v);
  if (i >= 0) { console.log(`  − "${caps[i].label}"`); caps.splice(i, 1); }
}
caps.splice(at, 0, TABLE);
node.config = { ...(node.config ?? {}), captures: caps };
console.log(`  + "${TABLE.label}" [rows] · ${TABLE.columns.map(c => c.label).join(" | ")}`);
console.log(`\n  "${node.label}" now asks: ${caps.map((c: any) => c.label).join(" · ")}`);

const issues = validateGraph(g, tpl as any).filter(i => i.level === "error");
if (issues.length) {
  console.error("\nvalidator found an ERROR. Nothing written.");
  for (const i of issues) console.error(`  ${i.node ?? ""} — ${i.message}`);
  process.exit(1);
}

// Answers already given: one holder, so one row. Nothing is thrown away.
const runs = await prisma.workflowInstance.findMany({
  where: { templateId: tpl.id, status: "running" }, select: { id: true, variables: true },
});
const carry = runs.filter(r => OLD.some(v => (r.variables as any)?.[v] != null));
if (carry.length) console.log(`\n${carry.length} running case(s) have a holder recorded — carried into row 1`);

if (!APPLY) { console.log("\ndry run — nothing written. Add --apply.\n"); process.exit(0); }

const stamp = new Date().toISOString().slice(0, 10).split("-").reverse().join("-");
const dir = join(import.meta.dirname, "..", "backups");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, `${tpl.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-before-holders-table-${stamp}.json`),
  JSON.stringify(tpl.graph, null, 1));

await prisma.workflowTemplate.update({ where: { id: tpl.id }, data: { graph: g as any } });
for (const r of carry) {
  const v: any = r.variables ?? {};
  const row: any = { name: v.prHolderName ?? "", idNumber: v.prHolderId ?? "", dob: v.prHolderDob ?? "", card: v.prCard ?? null };
  const next = { ...v, prHolders: [row] };
  for (const k of OLD) delete next[k];
  await prisma.workflowInstance.update({ where: { id: r.id }, data: { variables: next } });
}
const open = await prisma.workflowTask.updateMany({
  where: { nodeId: STEP, status: "active", instance: { templateId: tpl.id, status: "running" } },
  data: { captures: caps },
});
console.log(`\nwritten to "${tpl.name}" · ${open.count} open task(s) brought forward`);
await prisma.$disconnect();

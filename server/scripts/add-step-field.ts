/**
 * PUT ONE FIELD ON ONE STEP OF ONE FLOW.
 *
 *   npx tsx scripts/add-step-field.ts --template "Business Setup — client shell company, parent company by us" \
 *     --step acq_partners --field parentCompanyName --label "Parent company name" --first
 *   …add --apply to write.
 *
 * The mirror of drop-step-field, and safe for the same reason: the shapes have their own
 * templates, so this reaches one flow.
 *
 * A VARIABLE ALREADY ASKED ELSEWHERE IN THE FLOW IS NOT A MISTAKE, and is reported rather than
 * refused. The same answer collected at two points is how a fact gets confirmed late — the form
 * opens the later one filled in with what the run already holds, so it reads as a check rather
 * than a second question. It IS a mistake when nobody meant it, which is why it is said out loud.
 *
 * Idempotent. The shape it replaces is written to server/backups as a file.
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
const OPTIONAL = process.argv.includes("--optional");
const TPL = arg("template"), STEP = arg("step"), FIELD = arg("field");
const LABEL = arg("label"), TYPE = arg("type") ?? "text", AFTER = arg("after");
if (!TPL || !STEP || !FIELD || !LABEL) {
  console.error("Needs --template, --step, --field and --label. See the comment at the top of this file.");
  process.exit(1);
}

const tpl = await prisma.workflowTemplate.findFirst({ where: { name: TPL } });
if (!tpl) { console.error(`No template named "${TPL}".`); process.exit(1); }

const g: any = JSON.parse(JSON.stringify(tpl.graph ?? {}));
const node = (g.nodes ?? []).find((n: any) => n.id === STEP);
if (!node) { console.error(`"${tpl.name}" has no step "${STEP}".`); process.exit(1); }
const caps: any[] = node.config?.captures ?? [];

console.log(`"${tpl.name}"${(tpl as any).setupShape ? ` · shape ${(tpl as any).setupShape}` : ""} — "${node.label}"\n`);
if (caps.some(c => c?.var === FIELD)) {
  console.log(`Nothing to do — this step already asks for "${FIELD}".\n`);
  process.exit(0);
}

// Asked elsewhere in the same flow? Say so: one variable collected twice is a deliberate thing or
// an accident, and the difference is whether anybody meant it.
for (const n of (g.nodes ?? [])) {
  const hit = (n.config?.captures ?? []).find((c: any) => c?.var === FIELD);
  if (hit) console.log(`  note: "${n.label}" already asks for this variable ("${hit.label}") — the later step will open filled in with it`);
}

const field: any = { var: FIELD, type: TYPE, label: LABEL, ...(OPTIONAL ? { required: false } : { required: true }) };
const at = FIRST ? 0 : (AFTER ? caps.findIndex(c => c?.var === AFTER) + 1 : caps.length);
caps.splice(at < 0 ? caps.length : at, 0, field);
node.config = { ...(node.config ?? {}), captures: caps };

console.log(`  + "${LABEL}"${OPTIONAL ? "" : " (required)"}`);
console.log(`  now:  ${caps.map((c: any) => c.label).join(" · ")}`);

const issues = validateGraph(g, tpl as any).filter(x => x.level === "error");
if (issues.length) {
  console.error("\nvalidator found an ERROR. Nothing written.");
  for (const x of issues) console.error(`  ${x.node ?? ""} — ${x.message}`);
  process.exit(1);
}
if (!APPLY) { console.log("\ndry run — nothing written. Add --apply.\n"); process.exit(0); }

const stamp = new Date().toISOString().slice(0, 10).split("-").reverse().join("-");
const dir = join(import.meta.dirname, "..", "backups");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, `${tpl.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-before-adding-${FIELD.toLowerCase()}-${stamp}.json`),
  JSON.stringify(tpl.graph, null, 1));

await prisma.workflowTemplate.update({ where: { id: tpl.id }, data: { graph: g as any } });
console.log(`\nwritten to "${tpl.name}"`);

const open = await prisma.workflowTask.updateMany({
  where: { nodeId: STEP, status: "active", instance: { templateId: tpl.id, status: "running" } },
  data: { captures: caps },
});
console.log(`${open.count} open task(s) on this flow brought forward`);
await prisma.$disconnect();

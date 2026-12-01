/**
 * TAKE ONE FIELD OFF ONE FLOW.
 *
 *   npx tsx scripts/drop-step-field.ts --template "Business Setup — client-owned parent company" \
 *     --step acq_partners --field acqPartners
 *   …add --apply to write.
 *
 * The six shapes have their own templates now, which is what makes an edit like this safe: it
 * reaches one flow and no other. Before the split this script would have been a trap.
 *
 * It refuses to leave a step with nothing to ask — a step that collects no answer is a click in
 * somebody's queue — and says so rather than quietly removing the step as well, because dropping a
 * step changes where a running case goes next and that is not a decision a field edit should make.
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
const TPL = arg("template");
const STEP = arg("step");
const FIELD = arg("field");
if (!TPL || !STEP || !FIELD) {
  console.error("Needs --template, --step and --field. See the comment at the top of this file.");
  process.exit(1);
}

const tpl = await prisma.workflowTemplate.findFirst({ where: { name: TPL } });
if (!tpl) { console.error(`No template named "${TPL}".`); process.exit(1); }

const g: any = JSON.parse(JSON.stringify(tpl.graph ?? {}));
const node = (g.nodes ?? []).find((n: any) => n.id === STEP);
if (!node) { console.error(`"${tpl.name}" has no step "${STEP}".`); process.exit(1); }
const caps: any[] = node.config?.captures ?? [];

console.log(`"${tpl.name}"${(tpl as any).setupShape ? ` · shape ${(tpl as any).setupShape}` : ""} — "${node.label}"\n`);
console.log(`  asks: ${caps.map((c: any) => c.label).join(" · ") || "(nothing)"}`);

const i = caps.findIndex(c => c?.var === FIELD);
if (i < 0) { console.log(`\nNothing to do — this step does not ask for "${FIELD}".\n`); process.exit(0); }
const [gone] = caps.splice(i, 1);
node.config = { ...(node.config ?? {}), captures: caps };

console.log(`  − "${gone.label}"`);
console.log(`  now:  ${caps.map((c: any) => c.label).join(" · ") || "(nothing)"}`);

if (!caps.length) {
  console.error(`\n"${node.label}" would ask for nothing at all. A step that collects no answer is a`);
  console.error("click in somebody's queue. Remove the step itself if that is what you want — which");
  console.error("changes where a running case goes next, and is not this script's to decide.");
  process.exit(1);
}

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
writeFileSync(join(dir, `${tpl.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-before-dropping-${FIELD.toLowerCase()}-${stamp}.json`),
  JSON.stringify(tpl.graph, null, 1));

await prisma.workflowTemplate.update({ where: { id: tpl.id }, data: { graph: g as any } });
console.log(`\nwritten to "${tpl.name}"`);

const open = await prisma.workflowTask.updateMany({
  where: { nodeId: STEP, status: "active", instance: { templateId: tpl.id, status: "running" } },
  data: { captures: caps },
});
console.log(`${open.count} open task(s) on this flow brought forward`);
await prisma.$disconnect();

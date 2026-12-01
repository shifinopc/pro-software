/**
 * TAKE A WHOLE STEP OUT OF ONE FLOW.
 *
 *   npx tsx scripts/drop-step.ts --template "Business Setup — client-owned parent company" \
 *     --step acq_partners
 *   …add --apply to write.
 *
 * What came into the step now goes where the step went. That is the whole of it when a step has
 * one way out, which is the only case this handles: a step that branches is a decision, and
 * deciding which of its branches the chart keeps is not something a script should guess at.
 *
 * IT REFUSES TO REMOVE A STEP SOMEBODY IS STANDING ON. That case's open task points at a node
 * that would no longer exist, and completing it would route to nothing — the run stops, with no
 * error, on a step nobody can see any more.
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
if (!TPL || !STEP) { console.error("Needs --template and --step."); process.exit(1); }

const tpl = await prisma.workflowTemplate.findFirst({ where: { name: TPL } });
if (!tpl) { console.error(`No template named "${TPL}".`); process.exit(1); }

const g: any = JSON.parse(JSON.stringify(tpl.graph ?? {}));
g.nodes = g.nodes ?? []; g.edges = g.edges ?? [];
const node = g.nodes.find((n: any) => n.id === STEP);
if (!node) { console.log(`Nothing to do — "${tpl.name}" has no step "${STEP}".\n`); process.exit(0); }

console.log(`"${tpl.name}"${(tpl as any).setupShape ? ` · shape ${(tpl as any).setupShape}` : ""}\n`);

// ── nobody is standing on it ───────────────────────────────────────────────────────────────────
const standing = await prisma.workflowTask.count({
  where: { nodeId: STEP, status: "active", instance: { templateId: tpl.id, status: "running" } },
});
if (standing) {
  console.error(`${standing} case(s) are standing on "${node.label}" right now. Removing it would leave`);
  console.error("their open task pointing at a step that no longer exists, and completing it would route");
  console.error("to nothing. Finish or move those cases first.");
  process.exit(1);
}

const into = g.edges.filter((e: any) => e.to === STEP);
const outOf = g.edges.filter((e: any) => e.from === STEP);
if (outOf.length !== 1) {
  console.error(`"${node.label}" has ${outOf.length} ways out. A step that branches is a decision, and`);
  console.error("which branch the chart keeps is not this script's to guess. Rewire it by hand.");
  process.exit(1);
}
const onward = outOf[0].to;
const onwardLabel = g.nodes.find((n: any) => n.id === onward)?.label ?? onward;

console.log(`  − "${node.label}"  (asked: ${(node.config?.captures ?? []).map((c: any) => c.label).join(" · ") || "nothing"})`);
for (const e of into) {
  const fromLabel = g.nodes.find((n: any) => n.id === e.from)?.label ?? e.from;
  console.log(`      "${fromLabel}" now leads to "${onwardLabel}"${e.condition ? ` (${e.condition})` : ""}`);
  e.to = onward;
}
g.edges = g.edges.filter((e: any) => e.from !== STEP);
g.nodes = g.nodes.filter((n: any) => n.id !== STEP);

const issues = validateGraph(g, tpl as any).filter(x => x.level === "error");
if (issues.length) {
  console.error("\nvalidator found an ERROR. Nothing written.");
  for (const x of issues) console.error(`  ${x.node ?? ""} — ${x.message}`);
  process.exit(1);
}
console.log(`\nresult: ${g.nodes.length} nodes, ${g.edges.length} edges`);
if (!APPLY) { console.log("\ndry run — nothing written. Add --apply.\n"); process.exit(0); }

const stamp = new Date().toISOString().slice(0, 10).split("-").reverse().join("-");
const dir = join(import.meta.dirname, "..", "backups");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, `${tpl.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-before-dropping-${STEP}-${stamp}.json`),
  JSON.stringify(tpl.graph, null, 1));

await prisma.workflowTemplate.update({ where: { id: tpl.id }, data: { graph: g as any } });
console.log(`written to "${tpl.name}" — cases already past that step keep it in their history.`);
await prisma.$disconnect();

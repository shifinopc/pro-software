/**
 * THE ARTICLES ARE FILED WITH THE CR, NOT A STEP LATER — shape 12.
 *
 *   npx tsx scripts/gcc-aoa-on-cr.ts            # dry run
 *   npx tsx scripts/gcc-aoa-on-cr.ts --apply
 *
 * The Articles of Association came back in the same envelope as the commercial registration, and
 * the officer with both in hand had one slot for the CR and a separate step, after the gate, for
 * the AoA. So the AoA waited behind a payment for no reason other than the order the chart was
 * drawn in — and the step it waited on asked for exactly one attachment.
 *
 * Moved onto CR issued, behind the same approval as everything else there: where the CR was
 * refused there is nothing to file articles against. The step it came from goes with it, because
 * a step that asks nothing is a click.
 *
 * Shape 12 only. The other eleven are settled and the AoA may well arrive separately on them.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/db.js";
import { validateGraph } from "../src/workflow-validate.js";
const APPLY = process.argv.includes("--apply");
const tpl = await prisma.workflowTemplate.findFirst({ where: { setupShape: "gcc_holder" } });
const g: any = JSON.parse(JSON.stringify(tpl!.graph));
const src = g.nodes.find((n: any) => n.id === "aoa_filed");
const dst = g.nodes.find((n: any) => n.id === "cr_issued");
if (!src) { console.log("already moved"); process.exit(0); }
const caps: any[] = dst.config.captures;
for (const c of (src.config?.captures ?? [])) {
  if (caps.some(x => x.var === c.var)) continue;
  // The AoA arrives with the CR and is filed against it — and like everything else on this step,
  // it is asked only where there is a CR to file it against.
  caps.push({ ...c, showIf: { var: "crOutcome", equals: "Approved" } });
  console.log(`  + "${c.label}" on "${dst.label}"`);
}
dst.config = { ...dst.config, captures: caps };
// What came into the step now goes where it went: it had one way out.
const into = g.edges.filter((e: any) => e.to === "aoa_filed");
const out = g.edges.filter((e: any) => e.from === "aoa_filed");
console.log(`  − "${src.label}" — ${into.length} in, ${out.length} out`);
for (const e of into) e.to = out[0].to;
g.edges = g.edges.filter((e: any) => e.from !== "aoa_filed");
g.nodes = g.nodes.filter((n: any) => n.id !== "aoa_filed");
const bad = validateGraph(g, tpl as any).filter(i => i.level === "error");
if (bad.length) { console.error(bad.map(i => i.message).join("\n")); process.exit(1); }
console.log(`\n  "${dst.label}" now asks: ${caps.map((c: any) => c.label).join(" · ")}`);
console.log(`  result: ${g.nodes.length} nodes, ${g.edges.length} edges`);
if (!APPLY) { console.log("\ndry run\n"); process.exit(0); }
const stamp = new Date().toISOString().slice(0, 10).split("-").reverse().join("-");
mkdirSync(join(import.meta.dirname, "..", "backups"), { recursive: true });
writeFileSync(join(import.meta.dirname, "..", "backups", `gcc-holder-before-aoa-move-${stamp}.json`), JSON.stringify(tpl!.graph, null, 1));
await prisma.workflowTemplate.update({ where: { id: tpl!.id }, data: { graph: g as any } });
const open = await prisma.workflowTask.updateMany({
  where: { nodeId: "cr_issued", status: "active", instance: { templateId: tpl!.id, status: "running" } },
  data: { captures: caps } });
console.log(`\nwritten · ${open.count} open task(s) brought forward`);
await prisma.$disconnect();

/**
 * STEPS NOTHING LEADS TO — on every flow.
 *
 *   npx tsx scripts/orphan-steps.ts
 *
 * A node no edge touches is in the chart and not in the work: it never opens, never appears in
 * anybody's queue, and never stops the run. It also never says so — it sits in the builder
 * looking exactly like a step that runs, which is how a flow comes to "have" a step the firm
 * believes is being done.
 *
 * Read-only. Which of them should be wired in and which deleted is a decision about the work,
 * not something a script can know.
 */
import { prisma } from "../src/db.js";

const tpls = await prisma.workflowTemplate.findMany({ where: { retired: false }, orderBy: { name: "asc" } });
let total = 0;
for (const t of tpls) {
  const g: any = t.graph ?? {};
  const linked = new Set((g.edges ?? []).flatMap((e: any) => [e.from, e.to]));
  const loose = (g.nodes ?? []).filter((n: any) => !linked.has(n.id) && n.type !== "start");
  if (!loose.length) continue;
  console.log(`${t.name}${t.setupShape ? `  [${t.setupShape}]` : ""}`);
  for (const n of loose) {
    const asks = (n.config?.captures ?? []).map((c: any) => c.label).join(" · ");
    console.log(`   ${String(n.type).padEnd(8)} ${n.id.padEnd(16)} ${n.label}${asks ? `\n${" ".repeat(29)}asks: ${asks}` : ""}`);
    total++;
  }
}
console.log(total ? `\n${total} step(s) in ${tpls.length} flows are in the chart but not in the work.` : "No orphans.");
await prisma.$disconnect();

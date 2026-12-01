/**
 * A REQUEST THAT COMES BACK REFUSED HAS SOMEWHERE TO GO.
 *
 *   npx tsx scripts/add-rejection-route.ts            # dry run
 *   npx tsx scripts/add-rejection-route.ts --apply
 *
 * "CR issued" and "MISA licence approved" could only record a yes. A refusal — the wrong activity,
 * a name the registrar would not take, a document they wanted differently — left the officer with
 * a step asking for a CR number that does not exist, four required boxes they could not fill, and
 * no way to say what had happened. The honest options were to invent a number or to abandon the
 * case, and both have been done.
 *
 * So the step asks the outcome FIRST. Approved and it asks for the document exactly as before.
 * Refused and it asks only why, then the run goes back to the step that made the request, which
 * opens with every answer still in it: the request is corrected and lodged again rather than
 * retyped from nothing.
 *
 * Every flow in one pass. A refusal is not a per-shape decision — the registrar refuses the same
 * way whatever shape the setup is.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/db.js";
import { validateGraph } from "../src/workflow-validate.js";

const APPLY = process.argv.includes("--apply");

/** step · the step that made the request · the names the new fields take · what to call it */
const ROUTES = [
  { step: "cr_issued", back: "cr_request", gate: "cr_outcome", word: "CR",
    outcome: "crOutcome", reason: "crRejectReason", ask: "Was the CR approved?" },
  { step: "misa_licence", back: "misa_details", gate: "misa_outcome", word: "MISA licence",
    outcome: "misaOutcome", reason: "misaRejectReason", ask: "Was the licence approved?" },
];

const tpls = await prisma.workflowTemplate.findMany({ where: { retired: false } });
const stamp = new Date().toISOString().slice(0, 10).split("-").reverse().join("-");
const dir = join(import.meta.dirname, "..", "backups");
let changed = 0;

for (const tpl of tpls) {
  const g: any = JSON.parse(JSON.stringify(tpl.graph ?? {}));
  g.nodes = Array.isArray(g.nodes) ? g.nodes : [];
  g.edges = Array.isArray(g.edges) ? g.edges : [];
  const notes: string[] = [];

  for (const r of ROUTES) {
    const node = g.nodes.find((n: any) => n.id === r.step);
    const back = g.nodes.find((n: any) => n.id === r.back);
    if (!node || !back) continue;
    if (g.nodes.some((n: any) => n.id === r.gate)) continue;

    const caps: any[] = node.config?.captures ?? [];
    /**
     * EVERYTHING THE STEP ALREADY ASKED IS NOW ASKED ONLY OF AN APPROVAL. Left required, a refused
     * request could not close the step at all, which is the problem this is here to fix. A field
     * that already carries a condition is left alone and reported: two conditions on one field is
     * a question nobody can predict the appearance of.
     */
    const held: string[] = [];
    for (const c of caps) {
      if (!c?.var) continue;
      if (c.showIf) { held.push(String(c.label ?? c.var)); continue; }
      c.showIf = { var: r.outcome, equals: "Approved" };
    }
    caps.unshift(
      { var: r.outcome, type: "select", label: `Outcome`, options: "Approved,Rejected", required: true },
      { var: r.reason, type: "text", label: "What did they say?", required: true,
        showIf: { var: r.outcome, equals: "Rejected" } },
    );
    node.config = { ...(node.config ?? {}), captures: caps };

    // The decision takes the step's place in the chain: whatever the step led to, it leads to now.
    const onward = g.edges.filter((e: any) => e.from === r.step);
    g.nodes.push({ id: r.gate, type: "decision", label: r.ask,
      config: { branches: [{ op: "eq", key: "again", var: r.outcome, value: "Rejected" }] } });
    for (const e of onward) { e.from = r.gate; e.condition = "else"; }
    g.edges.push({ from: r.step, to: r.gate });
    g.edges.push({ from: r.gate, to: r.back, condition: "again" });

    notes.push(`"${node.label}" asks the outcome first; refused, it goes back to "${back.label}"`);
    if (held.length) notes.push(`   (left as they were, they already have a condition: ${held.join(", ")})`);
  }

  if (!notes.length) continue;
  console.log(`  + ${tpl.name}`);
  for (const n of notes) console.log(`      ${n}`);
  changed++;

  const issues = validateGraph(g, tpl as any).filter(i => i.level === "error");
  if (issues.length) { console.error(`    !! ${issues.map(i => i.message).join("; ")}`); process.exit(1); }
  if (!APPLY) continue;

  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${tpl.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-before-rejection-route-${stamp}.json`),
    JSON.stringify(tpl.graph, null, 1));
  await prisma.workflowTemplate.update({ where: { id: tpl.id }, data: { graph: g as any } });
  for (const r of ROUTES) {
    const node = g.nodes.find((n: any) => n.id === r.step);
    if (!node) continue;
    await prisma.workflowTask.updateMany({
      where: { nodeId: r.step, status: "active", instance: { templateId: tpl.id, status: "running" } },
      data: { captures: node.config?.captures ?? [] },
    });
  }
}

if (!changed) { console.log("\nEvery flow already has somewhere for a refusal to go.\n"); process.exit(0); }
console.log(`\n${changed} flow(s) ${APPLY ? "updated" : "would change"}`);
if (!APPLY) console.log("dry run — nothing written. Add --apply.\n");
await prisma.$disconnect();

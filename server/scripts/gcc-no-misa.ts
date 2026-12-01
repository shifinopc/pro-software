/**
 * SHAPE 12 BILLS ON THE CR, NOT ON A MISA LICENCE IT NEVER APPLIES FOR.
 *
 *   npx tsx scripts/gcc-no-misa.ts            # dry run
 *   npx tsx scripts/gcc-no-misa.ts --apply
 *
 * A GCC national is treated as a Saudi owner, so there is no foreign investment licence to
 * request: the setup goes from the trade name straight to the commercial registration. The flow
 * was cloned from one that does apply for a licence, and two of its steps and its middle gate ask
 * about a document this shape never produces.
 *
 * That gate is where the SECOND PAYMENT falls. On the licence shapes the terms read "Upon
 * approval of the MISA Licence"; here the equivalent moment is the CR being approved, and the
 * stage invoice must say so — it bills the stage whose wording it matches, so a moment no
 * quotation words is a run that finishes with money unbilled and nothing saying so.
 *
 * The final invoice is left alone. It bills "whatever is left" after the bank account step, which
 * is already the last payment and is right on every shape.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/db.js";
import { validateGraph } from "../src/workflow-validate.js";

const APPLY = process.argv.includes("--apply");
const MOMENT = "Upon approval of the CR";
const GONE = ["misa_details", "misa_licence"];

const tpl = await prisma.workflowTemplate.findFirst({ where: { setupShape: "gcc_holder" } });
if (!tpl) { console.error("No template tagged gcc_holder."); process.exit(1); }
const g: any = JSON.parse(JSON.stringify(tpl.graph ?? {}));
if (!g.nodes.some((n: any) => GONE.includes(n.id))) { console.log("Nothing to do — this flow already has no MISA steps.\n"); process.exit(0); }

console.log(`"${tpl.name}" — ${g.nodes.length} nodes, ${g.edges.length} edges\n`);
for (const id of GONE) console.log(`  − "${g.nodes.find((n: any) => n.id === id)?.label ?? id}"`);
g.nodes = g.nodes.filter((n: any) => !GONE.includes(n.id));
g.edges = g.edges.filter((e: any) => !GONE.includes(e.from) && !GONE.includes(e.to));

// What the licence work hung off now leads to the CR request.
for (const e of g.edges) if (e.from === "nw_split" && !g.nodes.some((n: any) => n.id === e.to)) e.to = "cr_request";
if (!g.edges.some((e: any) => e.from === "nw_split" && e.to === "cr_request")) g.edges.push({ from: "nw_split", to: "cr_request" });

const inv = g.nodes.find((n: any) => n.id === "misa_fee_invoice");
const gate = g.nodes.find((n: any) => n.id === "g_misa");
if (!inv || !gate) { console.error("This flow has no stage invoice and gate to re-point."); process.exit(1); }
inv.label = "Invoice — CR approved";
inv.config = { ...(inv.config ?? {}), moment: MOMENT };
gate.label = "G1 — CR issued, fee paid";
console.log(`  = "${inv.label}" bills the stage worded "${MOMENT}"`);
console.log(`  = "${gate.label}"`);

// CR issued → invoice → gate → Articles. The gate's refusal goes back to the CR, which is now
// the step it is judging; left pointing at a licence step that no longer exists it would be a
// rejection with nowhere to land.
g.edges = g.edges.filter((e: any) => !(e.from === "cr_issued" && e.to === "aoa_filed")
  && !(e.from === "g_misa" && e.to === "cr_request"));
// WITH THEIR CONDITIONS. A gate's two ways out are told apart by `condition`, not by order:
// an edge without one is neither the approval nor the refusal, and a refused gate with no reject
// path ends the whole run rather than sending the CR back to be corrected.
if (!g.edges.some((e: any) => e.from === "cr_issued" && e.to === "misa_fee_invoice")) g.edges.push({ from: "cr_issued", to: "misa_fee_invoice" });
if (!g.edges.some((e: any) => e.from === "g_misa" && e.condition === "approve")) g.edges.push({ from: "g_misa", to: "aoa_filed", condition: "approve" });
if (!g.edges.some((e: any) => e.from === "g_misa" && e.condition === "reject")) g.edges.push({ from: "g_misa", to: "cr_issued", condition: "reject" });

console.log(`\n  trade name → CR request → CR issued → ${inv.label} → ${gate.label} → Articles → portal → bank → balance`);

const issues = validateGraph(g, tpl as any);
for (const i of issues) console.log(`  ${i.level.toUpperCase()}  ${i.node ?? ""} — ${i.message}`);
if (issues.some(i => i.level === "error")) { console.error("\nThat includes an ERROR. Nothing written."); process.exit(1); }
console.log(`\nresult: ${g.nodes.length} nodes, ${g.edges.length} edges`);
if (!APPLY) { console.log("\ndry run — nothing written. Add --apply.\n"); process.exit(0); }

const stamp = new Date().toISOString().slice(0, 10).split("-").reverse().join("-");
const dir = join(import.meta.dirname, "..", "backups");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, `gcc-holder-before-dropping-misa-${stamp}.json`), JSON.stringify(tpl.graph, null, 1));
await prisma.workflowTemplate.update({ where: { id: tpl.id }, data: { graph: g as any } });
/**
 * A CASE SITTING ON A REMOVED STEP HAS TO BE PUT SOMEWHERE.
 *
 * Cancelling its task and stopping there leaves a RUNNING case with nothing open: it shows in
 * every list, counts as live, and nobody can act on it — which is worse than the step it was
 * waiting on, because at least that could have been completed. It goes to the step that replaced
 * it, which is where the flow now continues.
 */
const stuck = await prisma.workflowTask.findMany({
  where: { nodeId: { in: GONE }, status: "active", instance: { templateId: tpl.id, status: "running" } },
  select: { id: true, instanceId: true },
});
if (stuck.length) {
  await prisma.workflowTask.updateMany({ where: { id: { in: stuck.map(t => t.id) } },
    data: { status: "cancelled", completedAt: new Date().toISOString() } });
  const { runFrontier } = await import("../src/workflow.js");
  for (const id of new Set(stuck.map(t => t.instanceId))) {
    const inst = await prisma.workflowInstance.findUnique({ where: { id } });
    if (inst) await runFrontier(inst, g, ["cr_request"]);
  }
}
console.log(`
written · ${stuck.length} case(s) moved off a removed step and on to the CR request`);
await prisma.$disconnect();

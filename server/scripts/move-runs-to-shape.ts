/**
 * A CASE MOVES ONTO ITS OWN SHAPE'S FLOW.
 *
 *   npx tsx scripts/move-runs-to-shape.ts                 # dry run, every running case
 *   npx tsx scripts/move-runs-to-shape.ts --run Perfume   # one case, matched on its title
 *   …add --apply to write.
 *
 * Cases that started before the split point at the shared Business Setup, so an edit to their own
 * shape's flow does not reach them. This re-points them: the run keeps its id, its answers, its
 * history and its open step — only the template it reads its next question from changes.
 *
 * SAFE BECAUSE THE SIX ARE CLONES, and checked rather than assumed: a run is moved only when the
 * new template still has the step it is standing on and every step it has already completed. A
 * case whose flow has since diverged is left where it is and named, because moving it would point
 * it at a chart its own history does not appear in.
 *
 * Its open task keeps the questions it was created with until it is brought forward — the same
 * contract as everywhere else. This brings it forward, since the point of moving is to be on the
 * new flow.
 */
import { prisma } from "../src/db.js";

const arg = (k: string) => {
  const hit = process.argv.find(a => a.startsWith(`--${k}=`));
  if (hit) return hit.slice(k.length + 3);
  const i = process.argv.indexOf(`--${k}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const APPLY = process.argv.includes("--apply");
const ONLY = arg("run");

const tagged = await prisma.workflowTemplate.findMany({
  where: { setupShape: { not: null }, active: true, retired: false },
  select: { id: true, name: true, setupShape: true, graph: true },
});
if (!tagged.length) { console.error("No shape-tagged templates — run split-setup-shapes first."); process.exit(1); }
const byShape = new Map(tagged.map(t => [String(t.setupShape), t]));

const runs = await prisma.workflowInstance.findMany({
  where: { status: "running", ...(ONLY ? { title: { contains: ONLY } } : {}) },
  select: { id: true, title: true, templateId: true, variables: true },
});

let moved = 0, left = 0;
for (const r of runs) {
  const shape = String((r.variables as any)?.setupKind ?? "").trim();
  if (!shape) continue;                                   // not a setup case
  const target = byShape.get(shape);
  if (!target) { console.log(`  · ${r.title}: no flow tagged "${shape}"`); left++; continue; }
  if (target.id === r.templateId) continue;               // already there

  // Every step this case has touched has to exist in the flow it is moving to.
  const nodes = new Set((((target.graph as any)?.nodes ?? []) as any[]).map(n => String(n.id)));
  const touched = await prisma.workflowTask.findMany({ where: { instanceId: r.id }, select: { nodeId: true, status: true } });
  const missing = [...new Set(touched.map(t => String(t.nodeId)))].filter(id => !nodes.has(id));
  if (missing.length) {
    console.log(`  !! ${r.title}: "${target.name}" has no ${missing.join(", ")} — left where it is`);
    left++;
    continue;
  }

  console.log(`  → ${r.title}  (${shape})  →  "${target.name}"`);
  if (APPLY) {
    await prisma.workflowInstance.update({ where: { id: r.id }, data: { templateId: target.id } });
    // The open step reads the new flow's questions. Completed ones keep what they were answered
    // against, which is the record of what the person was actually asked.
    for (const t of touched.filter(x => x.status === "active")) {
      const n: any = (((target.graph as any)?.nodes ?? []) as any[]).find(x => String(x.id) === String(t.nodeId));
      if (!n) continue;
      await prisma.workflowTask.updateMany({
        where: { instanceId: r.id, nodeId: String(t.nodeId), status: "active" },
        data: { captures: n.config?.captures ?? [], instructions: n.config?.instructions ?? null },
      });
    }
    await prisma.workflowLog.create({ data: {
      instanceId: r.id, nodeId: null, action: "instance.retemplated",
      detail: `moved onto "${target.name}" — the flow for its own shape (${shape})`,
      actor: "Administrator", at: new Date().toISOString(),
    } }).catch(() => {});
  }
  moved++;
}

console.log(`\n${moved} case(s) ${APPLY ? "moved" : "would move"}${left ? `, ${left} left where they are` : ""}`);
if (!APPLY && moved) console.log("dry run — nothing written. Add --apply.\n");
await prisma.$disconnect();

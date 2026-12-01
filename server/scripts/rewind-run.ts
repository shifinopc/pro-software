/**
 * SEND A RUNNING CASE BACK TO AN EARLIER STEP.
 *
 *   npx tsx scripts/rewind-run.ts --case "RTYRTY" --to managers
 *   …add --apply to write.
 *
 * A step added to a flow does not reach the cases already past it — the graph moved, the case did
 * not. Normally that is right: a case is the work as it was agreed. But a step added BECAUSE it
 * was missing is a step the case in flight also needs.
 *
 * The task it is sitting on is CANCELLED, not deleted: what it had been asked and by whom is part
 * of the case's history, and a rewind that erases the previous position makes the log lie about
 * where the case has been. Its answers stay on the run, so the step it goes back to — and the one
 * it returns to afterwards — open with everything already given.
 *
 * It refuses a case with no open task: there is nothing to rewind, and creating a task beside a
 * finished case would quietly re-open it.
 */
import { prisma } from "../src/db.js";
import { runFrontier } from "../src/workflow.js";

const arg = (k: string) => {
  const hit = process.argv.find(a => a.startsWith(`--${k}=`));
  if (hit) return hit.slice(k.length + 3);
  const i = process.argv.indexOf(`--${k}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const APPLY = process.argv.includes("--apply");
const CASE = arg("case"), TO = arg("to");
if (!CASE || !TO) { console.error("Needs --case (title or id) and --to (step id)."); process.exit(1); }

const inst: any = await prisma.workflowInstance.findFirst({
  where: { OR: [{ id: CASE }, { title: { contains: CASE } }], status: "running" },
  include: { template: true },
});
if (!inst) { console.error(`No running case matching "${CASE}".`); process.exit(1); }
const g: any = inst.template?.graph ?? {};
const target = (g.nodes ?? []).find((n: any) => n.id === TO);
if (!target) { console.error(`"${inst.template?.name}" has no step "${TO}".`); process.exit(1); }

/**
 * A RUNNING CASE WITH NO OPEN TASK IS STRANDED, and moving it is the whole point.
 *
 * This used to refuse, on the reasoning that a case with nothing open had nothing to rewind. But
 * the only way a RUNNING case has no open task is that something cancelled the one it had — a
 * step removed from under it, say — and refusing left it sitting in a list, counted as live, with
 * nobody able to touch it. Finished cases are already excluded: the lookup asks for running ones.
 */
const open = await prisma.workflowTask.findMany({ where: { instanceId: inst.id, status: "active" } });

console.log(`"${inst.title}" — ${inst.template?.name}\n`);
if (!open.length) console.log("  (nothing open — this case is stranded)");
for (const t of open) console.log(`  × ${t.nodeId} (${(g.nodes ?? []).find((n: any) => n.id === t.nodeId)?.label ?? t.nodeId}) — cancelled`);
console.log(`  → "${target.label}"`);

if (!APPLY) { console.log("\ndry run — nothing written. Add --apply.\n"); process.exit(0); }

if (open.length) await prisma.workflowTask.updateMany({
  where: { id: { in: open.map(t => t.id) } },
  data: { status: "cancelled", completedAt: new Date().toISOString() },
});
await runFrontier(inst, g, [TO]);
const now = await prisma.workflowTask.findMany({ where: { instanceId: inst.id, status: "active" }, select: { nodeId: true } });
console.log(`\nthe case is now at: ${now.map(t => t.nodeId).join(", ") || "(nothing — check the step is reachable)"}`);
await prisma.$disconnect();

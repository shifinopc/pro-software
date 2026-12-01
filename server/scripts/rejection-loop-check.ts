/**
 * THE REFUSAL ACTUALLY LOOPS — driven through the engine, not read off the chart.
 *
 *   DATABASE_URL="…/stimespro_scratch" npx tsx scripts/rejection-loop-check.ts
 *
 * rejection-route-check reads the twelve flows and says the edges are there. This one runs a case
 * down the pattern those edges make: request, refused, back at the request with its answers
 * intact, corrected, approved, onward. A chart that is right and a run that will not move are not
 * the same thing, and only one of them is what the officer meets.
 *
 * It builds its OWN flow with the same shape rather than borrowing a real one — the question is
 * whether the engine loops, not whether a particular template is wired, and a check that needs a
 * copy of production to run is a check that stops being run.
 *
 * Scratch only: it starts and completes real work.
 */
import assert from "node:assert/strict";
import { prisma } from "../src/db.js";
import { requireScratchDatabase } from "./_scratch-guard.js";
import { startInstance, completeTask } from "../src/workflow.js";

await requireScratchDatabase("rejection-loop-check", "empty");

const graph = {
  nodes: [
    { id: "start", type: "start", label: "Start", config: {} },
    { id: "cr_request", type: "task", label: "CR request details",
      config: { captures: [{ var: "crRequestNo", type: "text", label: "CR request number", required: true },
                           { var: "crActivity", type: "text", label: "Activity", required: true }] } },
    { id: "cr_issued", type: "task", label: "CR issued",
      config: { captures: [
        { var: "crOutcome", type: "select", label: "Outcome", options: "Approved,Rejected", required: true },
        { var: "crRejectReason", type: "text", label: "What did they say?", required: true, showIf: { var: "crOutcome", equals: "Rejected" } },
        { var: "crNumber", type: "text", label: "Approved CR number", required: true, showIf: { var: "crOutcome", equals: "Approved" } },
      ] } },
    { id: "cr_outcome", type: "decision", label: "Was the CR approved?",
      config: { branches: [{ op: "eq", key: "again", var: "crOutcome", value: "Rejected" }] } },
    { id: "end", type: "end", label: "Done", config: { result: "completed" } },
  ],
  edges: [
    { from: "start", to: "cr_request" },
    { from: "cr_request", to: "cr_issued" },
    { from: "cr_issued", to: "cr_outcome" },
    { from: "cr_outcome", to: "cr_request", condition: "again" },
    { from: "cr_outcome", to: "end", condition: "else" },
  ],
};

const tpl = await prisma.workflowTemplate.create({
  data: { name: `rejection-loop-check ${Date.now()}`, graph: graph as any, trigger: "manual", active: true, version: 1 } as any,
});
const inst: any = await startInstance(tpl.id, { title: "rejection-loop-check", variables: {} });
const at = async (node: string) => (await prisma.workflowTask.findFirst({
  where: { instanceId: inst.id, status: "active", nodeId: node }, select: { id: true } }));
const openNow = async () => (await prisma.workflowTask.findMany({
  where: { instanceId: inst.id, status: "active" }, select: { nodeId: true } })).map(t => t.nodeId);

try {
  const first = await at("cr_request");
  assert.ok(first, "the run did not start at the CR request");
  await completeTask(first!.id, { actor: "check", variables: { crRequestNo: "REQ-1", crActivity: "Trading" } });

  // 1 — a refusal closes the step, asking only why.
  const issued = await at("cr_issued");
  assert.ok(issued, `the run did not reach CR issued (it is at ${(await openNow()).join(", ") || "nothing"})`);
  await completeTask(issued!.id, { actor: "check", variables: { crOutcome: "Rejected", crRejectReason: "Activity not accepted" } });

  // 2 — and sends the run back, with what was typed the first time still on it.
  const back = await at("cr_request");
  assert.ok(back, `a refused CR did not send the run back (it is at ${(await openNow()).join(", ") || "nothing"})`);
  const vars: any = (await prisma.workflowInstance.findUnique({ where: { id: inst.id } }))?.variables ?? {};
  assert.equal(vars.crRequestNo, "REQ-1", "the answers given the first time were lost on the way back");
  assert.equal(vars.crRejectReason, "Activity not accepted", "what the registrar said was not kept");

  // 3 — corrected, lodged again, approved: the run carries on and does not sit on the step.
  await completeTask(back!.id, { actor: "check", variables: { crRequestNo: "REQ-2", crActivity: "Services" } });
  const again = await at("cr_issued");
  assert.ok(again, "the corrected request did not come forward to CR issued again");
  await completeTask(again!.id, { actor: "check", variables: { crOutcome: "Approved", crNumber: "1010" } });
  assert.ok(!(await at("cr_issued")), "an approved CR left the run sitting on CR issued");
  const done = await prisma.workflowInstance.findUnique({ where: { id: inst.id }, select: { status: true, variables: true } });
  assert.notEqual(done?.status, "running", "the run never finished after the CR was approved");
  assert.equal((done?.variables as any)?.crRequestNo, "REQ-2", "the corrected request number is not what the run ended with");

  console.log("PASS: refused → back at the request with its answers → corrected → approved → the run carries on.");
} finally {
  await prisma.workflowTask.deleteMany({ where: { instanceId: inst.id } });
  await prisma.workflowInstance.delete({ where: { id: inst.id } }).catch(() => {});
  await prisma.workflowTemplate.delete({ where: { id: tpl.id } }).catch(() => {});
  await prisma.$disconnect();
}

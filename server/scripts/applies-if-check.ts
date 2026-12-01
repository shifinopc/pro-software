/**
 * ONE SHAPE'S FLOW CAN BE EDITED WITHOUT TOUCHING ANOTHER'S.
 *
 *   npx tsx scripts/applies-if-check.ts
 *
 * One workflow serves six shapes of company setup, and the steps differ between them. The only way
 * to run a step for some shapes and not others used to be a decision node and a pair of edges — an
 * edit to the SHARED chain. So adding a step for the trading route rewired the route every other
 * shape walks, and a case already running on another shape picked the change up at its next step.
 *
 * `appliesIf` on the step itself fixes that: a step that names its shapes is INERT for every shape
 * it does not name. This checks the property the firm actually asked for, which is not "the flag
 * works" but "adding a step for one shape changes nothing for another" — so it runs two cases
 * through the same edited template and compares what each of them was asked.
 */
import assert from "node:assert/strict";
import { prisma } from "../src/db.js";
import { startInstance, completeTask } from "../src/workflow.js";
import { isScratchDb, refusal } from "./_scratch-db.js";

const url = process.env.DATABASE_URL ?? "";
if (!isScratchDb(url)) {
  console.error(refusal(url, "It starts workflow runs and completes steps, so it only runs against the scratch database."));
  process.exit(2);
}

const TAG = "ZZTEST appliesIf";

async function wipe() {
  const tpls = await prisma.workflowTemplate.findMany({ where: { name: { startsWith: TAG } }, select: { id: true } });
  if (!tpls.length) return;
  const ids = tpls.map(t => t.id);
  const insts = await prisma.workflowInstance.findMany({ where: { templateId: { in: ids } }, select: { id: true } });
  const iids = insts.map(i => i.id);
  if (iids.length) {
    await prisma.workflowTask.deleteMany({ where: { instanceId: { in: iids } } });
    await prisma.workflowLog.deleteMany({ where: { instanceId: { in: iids } } });
    await prisma.workflowInstance.deleteMany({ where: { id: { in: iids } } });
  }
  await prisma.workflowTemplate.deleteMany({ where: { id: { in: ids } } });
}

const task = (id: string, label: string, appliesIf?: any) =>
  ({ id, type: "task", label, config: { assigneeRole: "admin", slaHours: 24, ...(appliesIf ? { appliesIf } : {}) } });

/** Common · trading-only · common. The shape of every real edit: a step inserted for one route. */
const graph = {
  nodes: [
    { id: "start", type: "start", label: "Start" },
    task("common1", "Everyone does this"),
    task("tradingOnly", "Form the shell companies", { var: "setupKind", in: "trading,client_parent_shells_by_us" }),
    task("common2", "Everyone does this too"),
    { id: "end", type: "end", label: "Done" },
  ],
  edges: [
    { from: "start", to: "common1" }, { from: "common1", to: "tradingOnly" },
    { from: "tradingOnly", to: "common2" }, { from: "common2", to: "end" },
  ],
};

/** Walk a run to the end, recording every step it was actually asked to do. */
async function walk(templateId: string, setupKind: string) {
  const run = await startInstance(templateId, { title: `${TAG} ${setupKind}`, variables: { setupKind } });
  const seen: string[] = [];
  for (let i = 0; i < 10; i++) {
    const t = await prisma.workflowTask.findFirst({ where: { instanceId: run!.id, status: "active" }, select: { id: true, nodeId: true } });
    if (!t) break;
    seen.push(t.nodeId);
    await completeTask(t.id, { actor: "check" });
  }
  return { id: run!.id, seen };
}

async function main() {
  await wipe();
  const tpl = await prisma.workflowTemplate.create({
    data: { name: `${TAG} template`, active: true, version: 1, entityType: "company", trigger: "manual", graph } as any,
  });

  const trading = await walk(tpl.id, "trading");
  const plain = await walk(tpl.id, "plain");

  assert.deepEqual(trading.seen, ["common1", "tradingOnly", "common2"],
    `the trading route walked ${JSON.stringify(trading.seen)} — it must include the step added for it`);
  assert.deepEqual(plain.seen, ["common1", "common2"],
    `the client-owned-parent route walked ${JSON.stringify(plain.seen)} — a step added for TRADING reached a case on another shape`);

  // The run says why it walked past, because a step that silently does not happen is worse than
  // one that does not exist.
  const why = await prisma.workflowLog.findFirst({ where: { instanceId: plain.id, action: "step.skipped" } });
  assert.ok(why, "the run walked past a step and recorded nothing about it");
  assert.ok(String(why!.detail).includes("setupKind"), `the log does not say what sent it past: "${why!.detail}"`);

  // Both reached the end: an inert step must not strand the case on another shape.
  for (const r of [trading, plain]) {
    const inst = await prisma.workflowInstance.findUnique({ where: { id: r.id }, select: { status: true } });
    assert.equal(inst!.status, "completed", "a run did not finish — the skipped step broke the chain");
  }

  // An unanswered shape is not a licence to run everything: a step for trading is not for a case
  // that never said what it is.
  const none = await walk(tpl.id, "");
  assert.deepEqual(none.seen, ["common1", "common2"],
    "a run with no shape walked a step meant for one — an unanswered question is not an answer");

  await wipe();
  console.log(`trading walked: ${trading.seen.join(" → ")}`);
  console.log(`plain   walked: ${plain.seen.join(" → ")}`);
  console.log(`why it passed:  ${why!.detail}`);
  console.log("PASS: a step added for one shape is inert for every other, and says so.");
}

main().catch(e => { console.error("FAIL:", e?.message ?? e); process.exit(1); }).finally(() => prisma.$disconnect());

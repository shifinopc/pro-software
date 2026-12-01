/**
 * A FIELD CAN DEPEND ON AN ANSWER THE RUN ALREADY HOLDS.
 *
 *   npx tsx scripts/showif-runvar-check.ts
 *
 * `showIf` was resolved against the step's own captures and nothing else, so a condition naming a
 * RUN variable tested a key that was never in the map: empty, every time, for every case. The
 * shell-company rows on Business Setup are conditioned on `setupKind` exactly that way and had
 * therefore never appeared — not for the trading shape they were written for, not for any shape,
 * and not since before the shapes existed.
 *
 * It is the natural way to write such a field. The setup shape is not a question anybody is asked:
 * it comes from the quotation when the case opens, and deciding what the steps ASK is its entire
 * job. So the rule is now "the run's answers, then this step's, in declaration order".
 *
 * Checked through completeTask, because the visible consequence is REQUIREDNESS: a field the run
 * says does not apply must not hold the step shut, and one it says does apply must.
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

const TAG = "ZZTEST showIf runvar";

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

const graph = {
  nodes: [
    { id: "start", type: "start", label: "Start" },
    { id: "one", type: "task", label: "The step", config: { assigneeRole: "admin", slaHours: 24, captures: [
      { var: "always", label: "Always asked", type: "text", required: true },
      // Conditioned on an answer the RUN holds, not on a field here.
      { var: "shells", label: "Shell companies", type: "text", required: true,
        showIf: { var: "setupKind", in: "trading,client_parent_shells_by_us" } },
    ] } },
    { id: "end", type: "end", label: "Done" },
  ],
  edges: [{ from: "start", to: "one" }, { from: "one", to: "end" }],
};

async function openTask(instanceId: string) {
  return prisma.workflowTask.findFirst({ where: { instanceId, status: "active" }, select: { id: true } });
}

async function main() {
  await wipe();
  const tpl = await prisma.workflowTemplate.create({
    data: { name: `${TAG} template`, active: true, version: 1, entityType: "company", trigger: "manual", graph } as any,
  });

  // ── the shape says the field applies: it is required ───────────────────────────────────────
  const trading = await startInstance(tpl.id, { title: `${TAG} trading`, variables: { setupKind: "trading" } });
  const t1 = await openTask(trading!.id);
  let refused = "";
  try { await completeTask(t1!.id, { actor: "check", variables: { always: "x" } }); }
  catch (e: any) { refused = String(e?.message ?? e); }
  assert.ok(refused.includes("Shell companies"),
    `a trading case completed without its shell companies — the field is not being asked. Refusal was: "${refused || "(none)"}"`);

  await completeTask(t1!.id, { actor: "check", variables: { always: "x", shells: "Shell One, Shell Two" } });
  const after = await prisma.workflowInstance.findUnique({ where: { id: trading!.id }, select: { variables: true } });
  assert.equal(((after?.variables ?? {}) as any).shells, "Shell One, Shell Two",
    "the answer did not land on the run");

  // ── the shape says it does not: the step closes without it ─────────────────────────────────
  const plain = await startInstance(tpl.id, { title: `${TAG} plain`, variables: { setupKind: "plain" } });
  const t2 = await openTask(plain!.id);
  await completeTask(t2!.id, { actor: "check", variables: { always: "x" } });
  const inst2 = await prisma.workflowInstance.findUnique({ where: { id: plain!.id }, select: { status: true, variables: true } });
  assert.equal(inst2!.status, "completed",
    "a case whose shape has no shells was held shut by the shell field");
  assert.equal(((inst2!.variables ?? {}) as any).shells, undefined,
    "a field that was never asked recorded an answer");

  // ── and the real template's shell rows are conditioned this way ────────────────────────────
  // Only where the firm's own template is installed: a scratch database seeded from the builder
  // script carries a different Business Setup, and this check is about the mechanism, not about
  // which database it happens to be run against.
  const real = await prisma.workflowTemplate.findFirst({ where: { name: "Business Setup" } });
  const nodes: any[] = (real?.graph as any)?.nodes ?? [];
  if (nodes.some((n: any) => n.id === "acq_partners")) {
    const conditioned = nodes.flatMap((n: any) => (n.config?.captures ?? [])
      .filter((c: any) => c?.showIf?.var === "setupKind")
      .map((c: any) => `${n.id}·${c.var}`));
    assert.ok(conditioned.length,
      "no field on Business Setup follows the setup shape any more — the shapes would decide nothing");
    console.log(`Business Setup fields that follow the shape: ${conditioned.join(", ")}`);
  } else {
    console.log("(this database has no installed Business Setup — fixture checks only)");
  }

  await wipe();
  console.log("PASS: a run's own answers decide which questions its steps ask.");
}

main().catch(e => { console.error("FAIL:", e?.message ?? e); process.exit(1); }).finally(() => prisma.$disconnect());

/**
 * A RUN KEEPS THE SHAPE IT STARTED WITH.
 *
 *   npx tsx scripts/locked-shape-check.ts
 *
 * The setup shape decides which steps a Business Setup runs. Changed halfway, the case is on a
 * route its completed steps do not match — a client-owned-parent setup turned into an acquisition
 * is missing the acquisition work it already walked past, and nothing says so, because those steps
 * are behind it.
 *
 * It is already locked, by a rule with a wider reach: a completion may only write the variables
 * ITS OWN STEP declares, and no step declares `setupKind`. The quotation hands it over once, when
 * the run starts, and after that nothing can reach it.
 *
 * This check exists because that is a property somebody could remove without noticing they had —
 * by relaxing the scoping rule, or by adding a `setupKind` field to a step in the Builder because
 * it seemed useful to show. It asserts the behaviour through completeTask rather than reading the
 * rule, because the rule is not the control; where it is applied is.
 */
import assert from "node:assert/strict";
import { prisma } from "../src/db.js";
import { startInstance, completeTask } from "../src/workflow.js";
import { isScratchDb, refusal } from "./_scratch-db.js";

const url = process.env.DATABASE_URL ?? "";
if (!isScratchDb(url)) {
  console.error(refusal(url, "It starts a workflow run and completes a step, so it only runs against the scratch database."));
  process.exit(2);
}

const TAG = "ZZTEST locked shape";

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
    { id: "one", type: "task", label: "First", config: { assigneeRole: "admin", slaHours: 24, captures: [{ var: "note", label: "Note", type: "text", required: false }] } },
    { id: "two", type: "task", label: "Second", config: { assigneeRole: "admin", slaHours: 24 } },
    { id: "end", type: "end", label: "Done" },
  ],
  edges: [{ from: "start", to: "one" }, { from: "one", to: "two" }, { from: "two", to: "end" }],
};

const shapeOf = async (id: string) => {
  const i = await prisma.workflowInstance.findUnique({ where: { id }, select: { variables: true } });
  return String(((i?.variables ?? {}) as any).setupKind ?? "");
};
const openTask = async (id: string) =>
  prisma.workflowTask.findFirst({ where: { instanceId: id, status: "active" }, select: { id: true } });

async function main() {
  await wipe();
  const tpl = await prisma.workflowTemplate.create({
    data: { name: `${TAG} template`, active: true, version: 1, entityType: "company", trigger: "manual", graph } as any,
  });

  // ── the shape arrives once, at the start ───────────────────────────────────────────────────
  const run = await startInstance(tpl.id, { title: `${TAG} run`, variables: { setupKind: "plain" } });
  assert.equal(await shapeOf(run!.id), "plain", "the run did not start with the shape it was given");

  // ── and a completion cannot move it ────────────────────────────────────────────────────────
  const t = await openTask(run!.id);
  assert.ok(t, "the run opened no step");
  let refused = "";
  try {
    await completeTask(t!.id, { actor: "check", variables: { note: "ordinary answer", setupKind: "trading" } });
  } catch (e: any) { refused = String(e?.message ?? e); }

  assert.ok(refused, "a completion carrying setupKind was accepted — the shape can be rewritten mid-run");
  assert.ok(refused.includes("setupKind"), `the refusal does not name the offending field: "${refused}"`);
  assert.equal(await shapeOf(run!.id), "plain",
    "THE SHAPE CHANGED MID-RUN — the case is now on a route its completed steps do not match");

  const still = await openTask(run!.id);
  assert.ok(still, "the step closed anyway — the refusal came too late to stop the run advancing");

  // ── the same step completes perfectly well without it ──────────────────────────────────────
  await completeTask(still!.id, { actor: "check", variables: { note: "ordinary answer" } });
  const after = await prisma.workflowInstance.findUnique({ where: { id: run!.id }, select: { variables: true } });
  assert.equal(((after?.variables ?? {}) as any).note, "ordinary answer",
    "the step's own answer did not land — the scoping is refusing more than it should");
  assert.equal(await shapeOf(run!.id), "plain", "the shape moved on an ordinary completion");

  // ── and no step on the real template declares it, which is what makes the above true ───────
  const real = await prisma.workflowTemplate.findMany({ where: { retired: false }, select: { name: true, graph: true } });
  for (const r of real) {
    for (const n of (((r.graph as any)?.nodes ?? []) as any[])) {
      const caps: any[] = n?.config?.captures ?? [];
      const bad = caps.find(c => c?.var === "setupKind");
      assert.ok(!bad,
        `"${r.name}" step "${n.label ?? n.id}" collects setupKind as a field — a case could be rerouted halfway through it`);
    }
  }

  await wipe();
  console.log(`refusal: ${refused}`);
  console.log(`${real.length} template(s) checked — none collects the shape as a field`);
  console.log("PASS: the shape is set once, at the start, and nothing downstream can move it.");
}

main().catch(e => { console.error("FAIL:", e?.message ?? e); process.exit(1); }).finally(() => prisma.$disconnect());

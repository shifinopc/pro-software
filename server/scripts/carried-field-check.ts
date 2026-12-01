/**
 * A CARRIED FIELD SHOWS WHAT IT WAS GIVEN, AND ASKS WHEN IT WAS GIVEN NOTHING.
 *
 *   npx tsx scripts/carried-field-check.ts
 *
 * `readOnly` with `fromVar` means an earlier step's answer is SHOWN here, not asked again — the
 * approved trade name the MISA application must match, the parent company whose papers this step
 * collects. Two things have to be true at once, and they pull in opposite directions:
 *
 *   · an answer that WAS given cannot be changed here, however the request arrives;
 *   · a case that passed the earlier step before it asked has nothing to carry, and a required box
 *     nobody can type in is a step that can never be completed.
 *
 * So an empty carried field asks — and what it collects has to land on the REAL variable, the one
 * every other step and every print reads, not only on the local copy this step shows it through.
 * Otherwise the parent company has a name on one screen and none anywhere else.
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

const TAG = "ZZTEST carried";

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
    { id: "shows", type: "task", label: "Its documents", config: { assigneeRole: "admin", slaHours: 24, captures: [
      { var: "parentShown", label: "Parent company", type: "text", required: true, fromVar: "parentCompanyName", readOnly: true },
    ] } },
    { id: "end", type: "end", label: "Done" },
  ],
  edges: [{ from: "start", to: "shows" }, { from: "shows", to: "end" }],
};

const openTask = async (id: string) =>
  prisma.workflowTask.findFirst({ where: { instanceId: id, status: "active" }, select: { id: true } });
const varsOf = async (id: string) =>
  ((await prisma.workflowInstance.findUnique({ where: { id }, select: { variables: true } }))?.variables ?? {}) as any;

async function main() {
  await wipe();
  const tpl = await prisma.workflowTemplate.create({
    data: { name: `${TAG} template`, active: true, version: 1, entityType: "company", trigger: "manual", graph } as any,
  });

  // ── given earlier: shown, and not this step's to change ───────────────────────────────────
  const given = await startInstance(tpl.id, { title: `${TAG} given`, variables: { parentCompanyName: "IONOB INNOVATIONS LLP" } });
  const t1 = await openTask(given!.id);
  await completeTask(t1!.id, { actor: "check", variables: { parentShown: "Something Else LLC" } });
  const v1 = await varsOf(given!.id);
  assert.equal(v1.parentCompanyName, "IONOB INNOVATIONS LLP",
    "a later step overwrote the parent company name — the earlier answer has to win");
  assert.equal(v1.parentShown, "IONOB INNOVATIONS LLP",
    "the step recorded the value sent to it rather than the one it was showing");

  // ── given nothing: asks, and what it collects IS the answer ────────────────────────────────
  const blank = await startInstance(tpl.id, { title: `${TAG} blank` });
  const t2 = await openTask(blank!.id);
  await completeTask(t2!.id, { actor: "check", variables: { parentShown: "ggg" } });
  const v2 = await varsOf(blank!.id);
  assert.equal(v2.parentShown, "ggg", "the typed answer did not land");
  assert.equal(v2.parentCompanyName, "ggg",
    "the typed answer landed only on the local copy — the parent company would have a name on this screen and none anywhere else");

  // ── and it is still required: an empty one does not slip through ───────────────────────────
  const empty = await startInstance(tpl.id, { title: `${TAG} empty` });
  const t3 = await openTask(empty!.id);
  let refused = "";
  try { await completeTask(t3!.id, { actor: "check", variables: {} }); }
  catch (e: any) { refused = String(e?.message ?? e); }
  assert.ok(/Parent company/i.test(refused),
    `an empty carried field completed the step. Refusal was: "${refused || "(none)"}"`);

  await wipe();
  console.log("given earlier → shown, unchanged · given nothing → asked, and it becomes the answer");
  console.log("PASS: one name, wherever it was typed.");
}

main().catch(e => { console.error("FAIL:", e?.message ?? e); process.exit(1); }).finally(() => prisma.$disconnect());

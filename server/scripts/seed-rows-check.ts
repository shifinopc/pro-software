/**
 * A TABLE THE RUN HAS ALREADY BEEN TOLD HALF OF.
 *
 *   npx tsx scripts/seed-rows-check.ts
 *
 * The shells are NAMED when the structure is agreed and their papers arrive weeks later on another
 * step. Typed twice, the two lists disagree the first time anybody is interrupted — a shell with
 * no papers, and papers with no shell.
 *
 * `seedFrom` fills a rows capture from a rows answer the run already holds. What is worth checking
 * is not that it copies, but WHEN it refuses to: once the officer has touched the table, their
 * work is the record and re-opening the step must not quietly rewrite it.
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

const TAG = "ZZTEST seedFrom";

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
    { id: "names", type: "task", label: "Name them", config: { assigneeRole: "admin", slaHours: 24, captures: [
      { var: "shellCompanyNames", label: "Shell companies", type: "rows", required: false, columns: [{ var: "name", label: "Shell company name" }] },
    ] } },
    { id: "papers", type: "task", label: "Their papers", config: { assigneeRole: "admin", slaHours: 24, captures: [
      { var: "shellCompanies", label: "Shell companies", type: "rows", required: false,
        seedFrom: { var: "shellCompanyNames", column: "name", into: "company" },
        columns: [{ var: "company", label: "Company name" }, { var: "cr", label: "CR number" }] },
    ] } },
    { id: "end", type: "end", label: "Done" },
  ],
  edges: [{ from: "start", to: "names" }, { from: "names", to: "papers" }, { from: "papers", to: "end" }],
};

const openTask = async (id: string) =>
  prisma.workflowTask.findFirst({ where: { instanceId: id, status: "active" }, select: { id: true, nodeId: true } });
const varsOf = async (id: string) =>
  ((await prisma.workflowInstance.findUnique({ where: { id }, select: { variables: true } }))?.variables ?? {}) as any;

async function main() {
  await wipe();
  const tpl = await prisma.workflowTemplate.create({
    data: { name: `${TAG} template`, active: true, version: 1, entityType: "company", trigger: "manual", graph } as any,
  });

  // ── the names given once turn up as rows on the step that wants their papers ───────────────
  const run = await startInstance(tpl.id, { title: `${TAG} run` });
  const t1 = await openTask(run!.id);
  await completeTask(t1!.id, { actor: "check", variables: { shellCompanyNames: [{ name: "Shell One" }, { name: "Shell Two" }, { name: "  " }] } });

  const v = await varsOf(run!.id);
  assert.deepEqual(v.shellCompanies, [{ company: "Shell One" }, { company: "Shell Two" }],
    `the table was seeded as ${JSON.stringify(v.shellCompanies)} — two named shells, carried into the column that asks for them, and the blank row dropped`);

  const logged = await prisma.workflowLog.findFirst({ where: { instanceId: run!.id, action: "rows.seeded" } });
  assert.ok(logged, "the run says nothing about where those rows came from");

  // ── and the officer's own work is never overwritten ────────────────────────────────────────
  //
  // The step is re-pointed, re-opened, completed again — none of it may touch a table somebody
  // has corrected. A shell renamed here stays renamed.
  const t2 = await openTask(run!.id);
  assert.equal(t2?.nodeId, "papers", "the run did not reach the step that wants the papers");
  await completeTask(t2!.id, { actor: "check", variables: { shellCompanies: [{ company: "Shell One Trading LLC", cr: "CR-1" }] } });
  const after = await varsOf(run!.id);
  assert.deepEqual(after.shellCompanies, [{ company: "Shell One Trading LLC", cr: "CR-1" }],
    "the officer's corrected table did not survive");

  // A second run reaching the step with the table ALREADY answered must not be re-seeded.
  const run2 = await startInstance(tpl.id, { title: `${TAG} answered`, variables: {
    shellCompanyNames: [{ name: "From the start" }],
    shellCompanies: [{ company: "Already typed" }],
  } });
  const a1 = await openTask(run2!.id);
  await completeTask(a1!.id, { actor: "check", variables: { shellCompanyNames: [{ name: "From the start" }] } });
  const v2 = await varsOf(run2!.id);
  assert.deepEqual(v2.shellCompanies, [{ company: "Already typed" }],
    "a table that already had rows was overwritten by the seed");

  // ── nothing to carry is not an error ───────────────────────────────────────────────────────
  const run3 = await startInstance(tpl.id, { title: `${TAG} none` });
  const n1 = await openTask(run3!.id);
  await completeTask(n1!.id, { actor: "check", variables: {} });
  const n2 = await openTask(run3!.id);
  assert.equal(n2?.nodeId, "papers", "a run with no names to carry did not reach the next step");
  assert.equal((await varsOf(run3!.id)).shellCompanies, undefined, "an empty source invented a row");

  await wipe();
  console.log("seeded: Shell One, Shell Two — blank row dropped, log written");
  console.log("PASS: the names are carried once, and never over the officer's own answer.");
}

main().catch(e => { console.error("FAIL:", e?.message ?? e); process.exit(1); }).finally(() => prisma.$disconnect());

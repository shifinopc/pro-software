/**
 * THE TRADE NAME RESERVATION CLOCK, AND THE FACT THAT IT RE-ARMS.
 *
 *   npx tsx scripts/reservation-clock-check.ts
 *
 * A reserved name expires while the licence work is still going on, so a lane beside that work
 * sleeps until a week before the date and asks the Setup Executive to extend or to proceed. The
 * part worth a check is the LOOP: an extension writes the new date onto the same variable the wait
 * reads, and the wait has to re-arm against that new date, every time, without limit.
 *
 * Why this cannot be left to a reading of the template. The three ways it breaks are all silent:
 *
 *   · the wait reads the ORIGINAL date on the second pass        → the reminder never comes again
 *   · a date already inside the lead window parks the run        → the prompt arrives after expiry
 *   · an unpaid extension re-raises instantly                    → the same step closed and reopened
 *
 * None of them throws, and all three look like a working reminder until a name lapses.
 */
import assert from "node:assert/strict";
import { prisma } from "../src/db.js";
import { startInstance, completeTask } from "../src/workflow.js";
import { isScratchDb, refusal } from "./_scratch-db.js";

const url = process.env.DATABASE_URL ?? "";
if (!isScratchDb(url)) {
  console.error(refusal(url, "It creates a workflow template and runs a case through it, so it only runs against the scratch database."));
  process.exit(2);
}

const TAG = "ZZTEST reservation clock";
const DAY = 86_400_000;
const ymd = (t: number) => new Date(t).toISOString().slice(0, 10);

/** The lane on its own, wired exactly as build-business-setup.ts wires it. */
const graph = {
  nodes: [
    { id: "start", type: "start", label: "Name reserved" },
    { id: "nw_wait", type: "delay", label: "Wait until a week before expiry",
      config: { untilVar: "tradeNameExpiry", leadDays: 7 } },
    { id: "nw_check", type: "decision", label: "Has the CR come through?",
      config: { branches: [{ var: "crNumber", op: "truthy", key: "done" }] } },
    { id: "nw_act", type: "task", label: "Reservation expires in a week",
      config: { assigneeRole: "admin", slaHours: 24, captures: [{ var: "nwSeenOn", label: "Checked on", type: "date", required: false }] } },
    { id: "nw_extend", type: "task", label: "Extend the reservation",
      config: { assigneeRole: "admin", slaHours: 48, captures: [
        { var: "extensionPaid", label: "Extension fee paid?", type: "select", options: "paid,unpaid", required: true },
        { var: "tradeNameExpiry", label: "New expiry date", type: "date", required: true, showIf: { var: "extensionPaid", equals: "paid" } },
      ] } },
    { id: "nw_paid", type: "decision", label: "Extension paid?",
      config: { branches: [{ var: "extensionPaid", op: "eq", value: "paid", key: "paid" }] } },
    { id: "nw_chase", type: "delay", label: "Chase the fee", config: { days: 2 } },
    { id: "nw_retired", type: "decision", label: "Clock retired", config: { branches: [] } },
  ],
  edges: [
    { from: "start", to: "nw_wait" },
    { from: "nw_wait", to: "nw_check" },
    { from: "nw_check", to: "nw_retired", condition: "done" },
    { from: "nw_check", to: "nw_act", condition: "else" },
    { from: "nw_act", to: "nw_extend", condition: "extend" },
    { from: "nw_act", to: "nw_retired", condition: "proceed" },
    { from: "nw_extend", to: "nw_paid" },
    { from: "nw_paid", to: "nw_wait", condition: "paid" },
    { from: "nw_paid", to: "nw_chase", condition: "else" },
    { from: "nw_chase", to: "nw_extend" },
  ],
};

const openTask = async (instanceId: string) =>
  prisma.workflowTask.findFirst({ where: { instanceId, status: "active" }, select: { id: true, nodeId: true } });

const sleepingUntil = async (instanceId: string, nodeId: string) => {
  const inst = await prisma.workflowInstance.findUnique({ where: { id: instanceId }, select: { variables: true } });
  const d = ((inst?.variables as any)?._delays ?? {}) as Record<string, string>;
  return d[nodeId] ?? null;
};

/** Instances point at the template, so they go first — and their tasks and logs before them. */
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

async function main() {
  await wipe();
  const tpl = await prisma.workflowTemplate.create({
    data: { name: `${TAG} template`, graph: graph as any, entityType: "company", trigger: "manual", active: true, version: 1 } as any,
  });

  // ── 1 · a date comfortably ahead: the clock sleeps to exactly expiry − 7 days ───────────────
  const far = ymd(Date.now() + 60 * DAY);
  const a = await startInstance(tpl.id, { title: `${TAG} far`, variables: { tradeNameExpiry: far } });
  assert.equal(await openTask(a!.id), null, "a reservation two months out must raise nothing yet");
  const woke = await sleepingUntil(a!.id, "nw_wait");
  assert.ok(woke, "the clock did not arm at all — the wait read no date");
  assert.equal(ymd(new Date(woke!).getTime()), ymd(new Date(`${far}T00:00:00Z`).getTime() - 7 * DAY),
    "the clock armed for the wrong day");

  // ── 2 · a date already inside the week: the prompt is raised NOW, not parked ────────────────
  const soon = ymd(Date.now() + 3 * DAY);
  const b = await startInstance(tpl.id, { title: `${TAG} soon`, variables: { tradeNameExpiry: soon } });
  assert.equal(await sleepingUntil(b!.id, "nw_wait"), null, "a date inside the lead window must not park the run");
  let t = await openTask(b!.id);
  assert.equal(t?.nodeId, "nw_act", "a reservation expiring in three days did not raise the choice");

  // ── 3 · extend, unpaid: a chase, not an instant re-raise ───────────────────────────────────
  await completeTask(t!.id, { actor: "check", outcome: "extend" });
  t = await openTask(b!.id);
  assert.equal(t?.nodeId, "nw_extend", "choosing Extend did not open the extension step");
  await completeTask(t!.id, { actor: "check", variables: { extensionPaid: "unpaid" } });
  assert.equal(await openTask(b!.id), null, "an unpaid extension re-raised itself immediately instead of chasing");
  assert.ok(await sleepingUntil(b!.id, "nw_chase"), "the unpaid path did not start the 2-day chase");

  // ── 4 · THE LOOP. Paid, with a new date: the clock re-arms against the NEW date ─────────────
  const c = await startInstance(tpl.id, { title: `${TAG} loop`, variables: { tradeNameExpiry: soon } });
  t = await openTask(c!.id);
  await completeTask(t!.id, { actor: "check", outcome: "extend" });
  t = await openTask(c!.id);
  const extended = ymd(Date.now() + 90 * DAY);
  await completeTask(t!.id, { actor: "check", variables: { extensionPaid: "paid", tradeNameExpiry: extended } });
  assert.equal(await openTask(c!.id), null, "a paid extension left a step open instead of going back to sleep");
  const again = await sleepingUntil(c!.id, "nw_wait");
  assert.ok(again, "THE LOOP IS BROKEN: a paid extension did not re-arm the clock");
  assert.equal(ymd(new Date(again!).getTime()), ymd(new Date(`${extended}T00:00:00Z`).getTime() - 7 * DAY),
    "the clock re-armed against the OLD expiry date — every later extension would be ignored");

  // ── 5 · a new date that is itself inside the week re-raises at once, and still terminates ──
  const d = await startInstance(tpl.id, { title: `${TAG} short`, variables: { tradeNameExpiry: soon } });
  t = await openTask(d!.id);
  await completeTask(t!.id, { actor: "check", outcome: "extend" });
  t = await openTask(d!.id);
  await completeTask(t!.id, { actor: "check", variables: { extensionPaid: "paid", tradeNameExpiry: ymd(Date.now() + 2 * DAY) } });
  t = await openTask(d!.id);
  assert.equal(t?.nodeId, "nw_act", "a two-day extension should put the choice straight back up");

  // ── 6 · the CR arrives: the clock retires and does not hold the case open ──────────────────
  const e = await startInstance(tpl.id, { title: `${TAG} done`, variables: { tradeNameExpiry: soon, crNumber: "1010-123456" } });
  assert.equal(await openTask(e!.id), null, "the clock raised a reminder for a case whose CR is already issued");

  await wipe();
  console.log("PASS: the reservation clock arms on the date, prompts inside the week, chases an unpaid fee,");
  console.log("      and re-arms against each new expiry date — the loop holds.");
}

main().catch(e => { console.error("FAIL:", e?.message ?? e); process.exit(1); }).finally(() => prisma.$disconnect());

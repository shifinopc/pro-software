/**
 * THE TRADE NAME RESERVATION CLOCK, ADDED TO THE BUSINESS SETUP TEMPLATE THAT IS ACTUALLY RUNNING.
 *
 *   npx tsx scripts/add-reservation-clock.ts            # dry run, prints what it would change
 *   npx tsx scripts/add-reservation-clock.ts --apply    # writes it
 *
 * A reserved trade name EXPIRES. The reservation step records the ID and the fee and nothing else,
 * so the date it lapses was never in the system — and between the reservation and the CR request
 * sit the MISA application, the licence, an invoice and a gate, which is weeks. A name that lapses
 * in the middle of that takes the MISA licence with it.
 *
 * Two changes, and the second depends on the first:
 *
 *   1. the reservation step asks for the EXPIRY DATE, right after the reservation ID and under the
 *      same condition — both only make sense once the fee is paid.
 *   2. a lane beside the licence work sleeps until a week before that date. If the CR still has no
 *      request number it puts the choice to the PRO officer: EXTEND the reservation, or PROCEED
 *      with the CR request now. Extending asks whether the fee is paid and then for the new expiry
 *      date, which is written back onto the SAME variable the wait reads — so the clock re-arms
 *      against the new date, for as many extensions as the case needs.
 *
 * WHY A SEPARATE SCRIPT AND NOT build-business-setup.ts. That script builds its own 62-node version
 * of this workflow and would REPLACE the 21-node one the firm has been editing in the Builder. This
 * one patches the graph that is running and leaves everything else in it alone.
 *
 * IDEMPOTENT: it checks for its own nodes and the capture before writing, so running it twice is
 * not two clocks. The graph it replaces is kept as a dated, inactive template row — the same way
 * "Business Setup — before trimming 2026-11-28" was kept — so the previous shape can be read back.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/db.js";
import { validateGraph } from "../src/workflow-validate.js";

const APPLY = process.argv.includes("--apply");
const TPL = process.argv.find(a => a.startsWith("--template="))?.slice(11) ?? "Business Setup";

/** The step the clock hangs off, and the one whose number retires it. */
const RESERVE = "tradename";
const EXPIRY_VAR = "tradeNameExpiry";
const CR_REQUESTED_VAR = "crRequestNo";
const ROLE = "pro_officer";

const nodes = [
  { id: "nw_split", type: "parallel_split", label: "Licence work and the reservation clock" },
  {
    id: "nw_wait", type: "delay", label: "Wait until a week before the reservation expires",
    // Reads the variable EVERY pass, which is what makes an extension a loop rather than one reminder.
    // minHours: a name extended by less than the lead window computes a wake moment of today, so
    // without a floor the reminder returns in the same minute the officer answered it. Once a day.
    config: { untilVar: EXPIRY_VAR, leadDays: 7, minHours: 24 },
  },
  {
    id: "nw_check", type: "decision", label: "Has the CR been requested?",
    // The CR REQUEST retires the clock, not the CR itself: once the application is lodged the
    // reservation has done its job, and waiting for the number would keep nagging for weeks.
    config: { branches: [{ var: CR_REQUESTED_VAR, op: "truthy", key: "done" }] },
  },
  {
    id: "nw_act", type: "task", label: "Trade name reservation expires in a week",
    config: {
      assigneeRole: ROLE, slaHours: 24, ownScreen: true,
      whatToDo: "Extend the reservation, or proceed with the CR request now.",
      instructions: "The reserved name is about to lapse and the CR has not been requested yet. Extend the reservation, or proceed with the CR request — proceeding retires this reminder, so only choose it if the application is going in now.",
      // NO FIELDS. This step asks one question and the two buttons ARE the answer; a "checked on"
      // date would be the officer typing out the timestamp the task already carries.
    },
  },
  {
    id: "nw_extend", type: "task", label: "Extend the trade name reservation",
    config: {
      assigneeRole: ROLE, slaHours: 48, ownScreen: true,
      whatToDo: "Pay the extension and record the new expiry date.",
      instructions: "Extend the reservation with the Ministry, then record the NEW expiry date. The reminder re-arms against whatever you enter here, so a wrong date is a reminder at the wrong time.",
      captures: [
        { var: "extensionPaid", type: "select", label: "Extension fee", options: "Paid,Unpaid", required: true },
        { var: "extensionFee", type: "money", label: "Extension fee paid", required: false, showIf: { var: "extensionPaid", equals: "Paid" } },
        // WRITES BACK ONTO THE SAME VARIABLE THE WAIT READS. Required, but only once the fee is
        // paid: an unpaid attempt has no new date to give, and a blank one would leave the clock
        // armed against a date already behind us. Every previous date stays in the run's log, which
        // is where the history of a reservation belongs.
        { var: EXPIRY_VAR, type: "date", label: "New expiry date", required: true, showIf: { var: "extensionPaid", equals: "Paid" } },
      ],
    },
  },
  {
    id: "nw_paid", type: "decision", label: "Extension paid?",
    config: { branches: [{ var: "extensionPaid", op: "eq", value: "Paid", key: "paid" }] },
  },
  // Unpaid is a chase, not a refusal: two days, so the step comes back round instead of reappearing
  // the instant it is closed. The name is reserved until its date either way.
  { id: "nw_chase", type: "delay", label: "Chase the extension fee", config: { days: 2 } },
  // A decision with nothing to decide. The lane STOPS here rather than joining the main line: a
  // join waits for every branch, so the case would hang at it whenever the CR was requested early
  // and the clock was still asleep. The engine will not close a run that still has work open
  // elsewhere, so the main lane carries the case and the clock simply retires.
  { id: "nw_retired", type: "decision", label: "Reservation clock retired", config: { branches: [] } },
];

const edges = [
  { from: "nw_split", to: "nw_wait" },
  { from: "nw_wait", to: "nw_check" },
  { from: "nw_check", to: "nw_retired", condition: "done" },
  { from: "nw_check", to: "nw_act", condition: "else" },
  // Two named edges and no plain one, so the engine refuses to route this step until the officer
  // says which it was — and refusing BEFORE the status write leaves it open rather than stranded.
  { from: "nw_act", to: "nw_extend", condition: "extend" },
  { from: "nw_act", to: "nw_retired", condition: "proceed" },
  { from: "nw_extend", to: "nw_paid" },
  { from: "nw_paid", to: "nw_wait", condition: "paid" },
  { from: "nw_paid", to: "nw_chase", condition: "else" },
  { from: "nw_chase", to: "nw_extend" },
];

const tpl = await prisma.workflowTemplate.findFirst({ where: { name: TPL } });
if (!tpl) { console.error(`No template named "${TPL}".`); process.exit(1); }

const g: any = JSON.parse(JSON.stringify(tpl.graph ?? {}));
g.nodes = Array.isArray(g.nodes) ? g.nodes : [];
g.edges = Array.isArray(g.edges) ? g.edges : [];
console.log(`"${tpl.name}" — ${g.nodes.length} nodes, ${g.edges.length} edges, ${tpl.active ? "ACTIVE" : "inactive"}\n`);

const reserve = g.nodes.find((n: any) => n.id === RESERVE);
if (!reserve) { console.error(`This template has no "${RESERVE}" step, so there is no reservation to watch.`); process.exit(1); }

const changes: string[] = [];

// ── 1 · the expiry date, on the reservation step ───────────────────────────────────────────────
{
  const caps: any[] = Array.isArray(reserve.config?.captures) ? reserve.config.captures : [];
  if (caps.some(c => c?.var === EXPIRY_VAR)) {
    console.log(`  · "${reserve.label}" already asks for the expiry date`);
  } else {
    const ref = caps.findIndex(c => c?.var === "tradeNameRef");
    // Under the same condition as the reservation ID: neither exists until the fee is paid.
    const cap = { var: EXPIRY_VAR, type: "date", label: "Reservation expires", required: true,
                  ...(caps[ref]?.showIf ? { showIf: caps[ref].showIf } : {}) };
    caps.splice(ref >= 0 ? ref + 1 : caps.length, 0, cap);
    reserve.config = { ...(reserve.config ?? {}), captures: caps };
    changes.push(`"${reserve.label}" now asks for "Reservation expires"${ref >= 0 ? ", straight after the Reservation ID" : ""}`);
  }
}

// ── 2 · the clock lane ─────────────────────────────────────────────────────────────────────────
{
  const have = new Set(g.nodes.map((n: any) => n.id));
  const mine = nodes.filter(n => !have.has(n.id));
  if (!mine.length) {
    console.log("  · the clock lane is already on this template");
  } else {
    // Whatever the reservation step currently leads to becomes the OTHER side of the split, so the
    // licence work keeps running exactly as it does now.
    const onward = g.edges.filter((e: any) => e.from === RESERVE);
    if (!onward.length) { console.error(`"${RESERVE}" leads nowhere, so there is no licence work to run beside.`); process.exit(1); }
    g.nodes.push(...mine);
    for (const e of onward) { e.from = "nw_split"; }
    g.edges.push({ from: RESERVE, to: "nw_split" }, ...edges);
    changes.push(`the clock lane added: ${mine.length} nodes, ${edges.length + 1} connections`);
    changes.push(`"${reserve.label}" now leads to the split, and the split to ${onward.map((e: any) => `"${g.nodes.find((n: any) => n.id === e.to)?.label ?? e.to}"`).join(", ")} and the clock`);
  }
}

if (!changes.length) { console.log("\nNothing to do — this template already has both.\n"); process.exit(0); }
for (const c of changes) console.log(`  + ${c}`);

// ── what the Builder will say about the result ──────────────────────────────────────────────────
const issues = validateGraph(g, tpl as any);
console.log(`\nvalidator: ${issues.length ? `${issues.length} issue(s)` : "clean"}`);
for (const i of issues) console.log(`  ${i.level.toUpperCase()}  ${i.node ?? ""} — ${i.message}`);
if (issues.some(i => i.level === "error")) { console.error("\nThat includes an ERROR. Nothing written."); process.exit(1); }
console.log(`  (the "Reservation clock retired" warning is expected and is explained in this script)`);

console.log(`\nresult: ${g.nodes.length} nodes, ${g.edges.length} edges`);
if (!APPLY) { console.log("\ndry run — nothing written. Add --apply.\n"); process.exit(0); }

/**
 * The shape being replaced, kept as a FILE rather than another template row.
 *
 * The first version wrote it back as a dated inactive template, copying the convention it found in
 * the database ("Business Setup — before trimming 2026-11-28"). That convention is a bad one: the
 * Workflow Builder lists every template, so each backup is another "Business Setup" on the screen
 * people pick from, and the obvious reading of two Business Setups is that somebody built a second
 * flow. A file is a better archive and appears nowhere.
 */
const stamp = new Date().toISOString().slice(0, 10).split("-").reverse().join("-");
const dir = join(import.meta.dirname, "..", "backups");
mkdirSync(dir, { recursive: true });
const backup = join(dir, `${tpl.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-before-the-reservation-clock-${stamp}.json`);
writeFileSync(backup, JSON.stringify(tpl.graph, null, 1));
console.log(`kept the previous shape in ${backup}`);

await prisma.workflowTemplate.update({ where: { id: tpl.id }, data: { graph: g as any } });
console.log(`written to "${tpl.name}" (${tpl.id})`);
console.log("\nCases already past the reservation step do not get a clock — they never pass the split,");
console.log("and they have no expiry date on file. New cases, and any still at or before the");
console.log("reservation, pick it up on their next step.");
await prisma.$disconnect();

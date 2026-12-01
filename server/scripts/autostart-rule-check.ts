/**
 * NO CASE OPENS UNATTENDED.
 *
 *   npx tsx scripts/autostart-rule-check.ts
 *
 * The firm's rule, decided 01-12-2026: the CLOCK may notice that something is due and say so, and
 * somebody then decides whether there is work to do. Before it, finishing a Business Setup filed
 * the CR and the MISA licence and the nightly tick opened two renewal cases for a client whose
 * setup was still being finished.
 *
 * Accepting a quotation is NOT this. A person accepted it, so its case opens — delivery.ts is
 * deliberately not covered below.
 *
 * Two things are checked, and the second is the one that will actually catch the regression.
 *
 *   1. BEHAVIOUR — a document inside its lead time produces a notification and no run.
 *   2. THE SOURCE — every `startInstance` outside the manual route sits behind the rule.
 *
 * The second is a grep of the source, which is normally a poor way to test anything. Here it is the
 * point: the rule fails by somebody adding a SIXTH place that opens a case, not by the five that
 * exist changing their minds. A behavioural check can only ever cover the paths it knows about, and
 * the next path is by definition the one it does not.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/db.js";
import { START_RUNS_UNATTENDED } from "../src/autostart.js";
import { triggerRenewals } from "../src/jobs.js";
import { isScratchDb, refusal } from "./_scratch-db.js";

const url = process.env.DATABASE_URL ?? "";
if (!isScratchDb(url)) {
  console.error(refusal(url, "It creates a client and a document and runs the renewal trigger, so it only runs against the scratch database."));
  process.exit(2);
}

const TAG = "ZZTEST autostart";
const src = (f: string) => readFileSync(join(import.meta.dirname, "..", "src", f), "utf8");

// ── 2 · the source ─────────────────────────────────────────────────────────────────────────────
//
// Done first: it needs no database and names the file and line, which is the useful failure.
{
  for (const f of ["jobs.ts"]) {
    const lines = src(f).split("\n");
    const guarded = lines.some(l => l.includes("START_RUNS_UNATTENDED"));
    const starts = lines.map((l, i) => [l, i + 1] as const).filter(([l]) => /\bstartInstance\s*\(/.test(l));
    assert.ok(starts.length, `${f} no longer calls startInstance — if that is deliberate, this check needs updating`);
    assert.ok(guarded, `${f} opens cases but never reads START_RUNS_UNATTENDED, so the rule does not reach it`);
    // Each call must have the rule somewhere above it in the same function-ish neighbourhood. Read
    // generously (60 lines) — the point is to catch a site added with no guard at all.
    for (const [, line] of starts) {
      const near = lines.slice(Math.max(0, line - 60), line).join("\n");
      assert.ok(near.includes("START_RUNS_UNATTENDED"),
        `${f}:${line} opens a case with no sign of the rule above it — every unattended start must be behind START_RUNS_UNATTENDED`);
    }
  }
  // …and the one that SHOULD start a run: the route a person's click reaches.
  const wf = src("workflow.ts");
  assert.ok(/R\.post\("\/instances"/.test(wf) || /startInstance\(templateId/.test(wf),
    "the manual start route is gone — a rule that nothing starts automatically needs something that starts manually");
  assert.ok(!wf.includes("START_RUNS_UNATTENDED"),
    "the manual start route is behind the automatic-start rule, so nobody can start a case at all");
  console.log("source: every automatic start is behind the rule; the manual route is not");
}

assert.equal(START_RUNS_UNATTENDED, false, "automatic starting is switched back on");

// ── 1 · behaviour ──────────────────────────────────────────────────────────────────────────────
async function main() {
  // Its own template and its own document type, so the check does not depend on what happens to be
  // seeded — and cannot be read as a statement about the firm's real renewal templates.
  const docType = `${TAG} licence`;
  await prisma.document.deleteMany({ where: { person: { startsWith: TAG } } });
  await prisma.workflowTemplate.deleteMany({ where: { name: { startsWith: TAG } } });
  const tpl = await prisma.workflowTemplate.create({
    data: {
      name: `${TAG} renewal`, active: true, version: 1, entityType: "company",
      trigger: "document_expiry", triggerConfig: { docType, days: 30 },
      graph: { nodes: [{ id: "start", type: "start", label: "Due" },
                       { id: "do", type: "task", label: "Renew it", config: { assigneeRole: "admin", slaHours: 24 } },
                       { id: "end", type: "end", label: "Done" }],
               edges: [{ from: "start", to: "do" }, { from: "do", to: "end" }] },
    } as any,
  });

  await prisma.company.deleteMany({ where: { name: { startsWith: TAG } } });
  const co = await prisma.company.create({ data: { name: `${TAG} client`, lifecycle: "client" }, select: { id: true } });
  // Inside any plausible lead time, and not yet expired.
  const expiry = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
  const doc = await prisma.document.create({
    data: { companyId: co.id, docType, person: `${TAG} subject`, expiryDate: expiry, docNumber: "ZZ-1" },
    select: { id: true },
  });

  const before = await prisma.workflowInstance.count({ where: { companyId: co.id } });
  const r = await triggerRenewals(co.id);
  const after = await prisma.workflowInstance.count({ where: { companyId: co.id } });

  assert.equal(after, before, "the trigger OPENED A CASE — the rule is that a person does that");
  assert.equal(r.started, 0, `the trigger reports ${r.started} started`);
  assert.ok(r.notified >= 1, "a document inside its lead time was noticed by nobody — the notification is the whole replacement");

  const note = await prisma.notification.findFirst({ where: { dedupeKey: `renewal-due:${doc.id}:${expiry}` } });
  assert.ok(note, "no notification was filed for the due document");
  assert.ok(String(note!.title).includes(docType), `the notification does not name the document type: "${note!.title}"`);

  // Said once, not once an hour.
  const again = await triggerRenewals(co.id);
  assert.equal(again.notified, 1, "the second tick counted it again");
  const copies = await prisma.notification.count({ where: { dedupeKey: `renewal-due:${doc.id}:${expiry}` } });
  assert.equal(copies, 1, `the same renewal was announced ${copies} times — it would nag every hour`);

  // The document is left UNCLAIMED, so Compliance still shows it as outstanding. A claim would say
  // somebody is renewing it, and nobody is.
  const after2 = await prisma.document.findUnique({ where: { id: doc.id }, select: { renewalRunId: true } });
  assert.equal(after2?.renewalRunId, null, "the document was claimed for a renewal that never started");

  await prisma.notification.deleteMany({ where: { dedupeKey: { startsWith: "renewal-due:" }, title: { contains: TAG } } });
  await prisma.workflowTemplate.deleteMany({ where: { id: tpl.id } });
  await prisma.document.deleteMany({ where: { person: { startsWith: TAG } } });
  await prisma.company.deleteMany({ where: { name: { startsWith: TAG } } });
  console.log(`behaviour: "${docType}" due in 5 days → 1 notification, 0 cases, document left outstanding`);
  console.log("PASS: the system notices and says so; starting a case is still a person's act.");
}

main().catch(e => { console.error("FAIL:", e?.message ?? e); process.exit(1); }).finally(() => prisma.$disconnect());

/**
 * THE LEAD REPORT GROUPS BY PRODUCT, AND THE TOTAL STILL COUNTS EACH LEAD ONCE.
 *
 *   npx tsx scripts/lead-report-product-check.ts
 *
 * `Company.service` holds a comma-separated list, so a lead wanting two things belongs on two
 * rows. That is the right answer to "which service is bringing leads in" and it breaks the one
 * assumption every reader makes about a table: that the column adds up to the figure under it.
 *
 * So the totals are counted over distinct companies while the pass runs rather than summed from
 * the rows. If that ever regresses the report does not crash or look wrong — it silently reports
 * more leads than the firm has, which is the sort of number that reaches a board pack.
 */
import assert from "node:assert/strict";
import { prisma } from "../src/db.js";
import { leadStatusReport } from "../src/lifecycle.js";
import { isScratchDb, refusal } from "./_scratch-db.js";

const url = process.env.DATABASE_URL ?? "";
if (!isScratchDb(url)) {
  console.error(refusal(url, "It creates companies and lifecycle rows, so it only runs against the scratch database."));
  process.exit(2);
}

const TAG = "ZZTEST leadreport ";
const DAY = "2026-06-15";
const FROM = "2026-06-01";
const TO = "2026-06-30";

async function arrive(name: string, service: string | null) {
  const c = await prisma.company.create({ data: { name: TAG + name, lifecycle: "lead", service }, select: { id: true } });
  await prisma.lifecycleTransition.create({
    data: { companyId: c.id, fromLifecycle: null, toLifecycle: "lead", changedAt: `${DAY}T09:00:00.000Z` },
  });
  return c.id;
}

async function main() {
  await prisma.company.deleteMany({ where: { name: { startsWith: TAG } } });

  const one = await arrive("one product", "Auditing");
  const two = await arrive("two products", "Auditing, PRO");
  const none = await arrive("no product", null);
  const blank = await arrive("blank product", "   ");
  const ids = [one, two, none, blank];

  const rep = await leadStatusReport({ from: FROM, to: TO, companyIds: ids });
  const by = new Map(rep.rows.map(r => [r.groupKey, r]));

  // One lead, one product.
  assert.equal(by.get("Auditing")?.newLeads, 2, "Auditing should hold both the single- and the two-product lead");
  assert.equal(by.get("PRO")?.newLeads, 1, "PRO should hold only the lead that named it");
  // Untagged leads are a row, not a gap — and whitespace is untagged.
  assert.equal(by.get("")?.newLeads, 2, "a null and a whitespace-only product are both 'no product'");
  assert.equal(by.get("")?.group, "No product recorded");

  // THE LINE THIS FILE EXISTS FOR. Rows sum to 5; there are 4 leads.
  const summed = rep.rows.reduce((a, r) => a + r.newLeads, 0);
  assert.equal(summed, 5, "the rows should double-count the two-product lead — that is the design");
  assert.equal(rep.totals.newLeads, 4, "the TOTAL must count each lead once, not sum the rows");
  assert.ok(summed > rep.totals.newLeads, "this fixture must actually exercise the split");

  // Still open at the end is counted the same way.
  assert.equal(rep.totals.openAtEnd, 4, "all four are still leads at the end of the range");
  assert.equal(by.get("Auditing")?.openAtEnd, 2);

  // The untagged row sorts last — it is the gap, not a product.
  assert.equal(rep.rows[rep.rows.length - 1].groupKey, "", "'No product recorded' belongs at the bottom");

  // The drill-down asks the same function, so it cannot disagree with the number it opened from.
  const drill = await leadStatusReport({ from: FROM, to: TO, companyIds: ids, detailFor: { group: "PRO", bucket: "newLeads" } });
  assert.equal(drill.detail?.length, 1, "drilling into PRO/new leads should name exactly the one lead");
  assert.ok(drill.detail?.[0].name.includes("two products"));

  const all = await leadStatusReport({ from: FROM, to: TO, companyIds: ids, detailFor: { group: "all", bucket: "newLeads" } });
  assert.equal(all.detail?.length, 4, "'all' is the TOTAL row — every lead once, not five");

  // The per-lead sheet prints the whole list on one row, never split.
  const sheet = await leadStatusReport({ from: FROM, to: TO, companyIds: ids, includeLeads: true });
  const line = sheet.leads?.find(l => l.name.includes("two products"));
  assert.equal(line?.product, "Auditing, PRO", "the lead sheet keeps both products on the lead's single row");
  assert.equal(sheet.leads?.length, 4, "four leads, four rows — the sheet does not split");

  await prisma.company.deleteMany({ where: { name: { startsWith: TAG } } });
  console.log("lead report: grouped by product, rows may double-count, the total never does.");
}

main()
  .catch(async e => {
    await prisma.company.deleteMany({ where: { name: { startsWith: TAG } } }).catch(() => {});
    console.error(e?.message ?? e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());

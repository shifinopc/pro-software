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
  // The rows are named from the Product list, so the check needs one to match against.
  for (const name of ["Auditing", "PRO"]) {
    if (!(await prisma.product.findFirst({ where: { name } }))) await prisma.product.create({ data: { name } });
  }

  const one = await arrive("one product", "Auditing");
  const two = await arrive("two products", "Auditing, PRO");
  const none = await arrive("no product", null);
  const blank = await arrive("blank product", "   ");
  // Typed past the list. On the real database this was one lead whose Product field held
  // "To add additional ACTIVITY, tradename and logo" — a sentence with a comma in it, which
  // became two rows on the report before products were matched against the catalogue.
  const typed = await arrive("typed past the list", "Zatca Assessment, tradename and logo");
  // Case is the catalogue's, not the typist's.
  const shouty = await arrive("shouty case", "aUdItInG");
  const ids = [one, two, none, blank, typed, shouty];

  const rep = await leadStatusReport({ from: FROM, to: TO, companyIds: ids });
  const by = new Map(rep.rows.map(r => [r.groupKey, r]));

  // ONLY WHAT IS ON THE PRODUCT LIST GETS A ROW. Nothing else may appear as a product name.
  const named = rep.rows.filter(r => r.listed).map(r => r.groupKey).sort();
  assert.deepEqual(named, ["Auditing", "PRO"], "only products on the list may have a row of their own");
  assert.ok(!rep.rows.some(r => r.groupKey === "tradename and logo"), "free text must never become a product row");

  // Matched case-insensitively and printed in the catalogue's own spelling.
  assert.equal(by.get("Auditing")?.newLeads, 3, "'aUdItInG' belongs with 'Auditing', not beside it");
  assert.ok(!by.has("aUdItInG"), "a case variant must not get a row of its own");

  // Unrecognised text is kept and counted, in a row that says what it is.
  const off = rep.rows.find(r => r.group === "Not on the product list");
  assert.ok(off, "a lead naming something off the list must still be counted somewhere");
  assert.equal(off!.newLeads, 1, "the one lead that typed past the list");
  assert.equal(off!.listed, false);

  // One lead, one product.
  assert.equal(by.get("PRO")?.newLeads, 1, "PRO should hold only the lead that named it");
  assert.equal(by.get("Auditing")?.listed, true);
  // Untagged leads are a row, not a gap — and whitespace is untagged.
  assert.equal(by.get("")?.newLeads, 2, "a null and a whitespace-only product are both 'no product'");
  assert.equal(by.get("")?.listed, false);
  assert.equal(by.get("")?.group, "No product recorded");

  // THE LINE THIS FILE EXISTS FOR. Rows sum to 5; there are 4 leads.
  const summed = rep.rows.reduce((a, r) => a + r.newLeads, 0);
  assert.equal(summed, 7, "the rows should double-count the two-product lead — that is the design");
  assert.equal(rep.totals.newLeads, 6, "the TOTAL must count each lead once, not sum the rows");
  assert.ok(summed > rep.totals.newLeads, "this fixture must actually exercise the split");

  // Still open at the end is counted the same way.
  assert.equal(rep.totals.openAtEnd, 6, "all six are still leads at the end of the range");
  assert.equal(by.get("Auditing")?.openAtEnd, 3);

  // The untagged row sorts last — it is the gap, not a product.
  assert.equal(rep.rows[rep.rows.length - 1].groupKey, "", "'No product recorded' belongs at the bottom");

  // The drill-down asks the same function, so it cannot disagree with the number it opened from.
  const drill = await leadStatusReport({ from: FROM, to: TO, companyIds: ids, detailFor: { group: "PRO", bucket: "newLeads" } });
  assert.equal(drill.detail?.length, 1, "drilling into PRO/new leads should name exactly the one lead");
  assert.ok(drill.detail?.[0].name.includes("two products"));

  const all = await leadStatusReport({ from: FROM, to: TO, companyIds: ids, detailFor: { group: "all", bucket: "newLeads" } });
  assert.equal(all.detail?.length, 6, "'all' is the TOTAL row — every lead once, not seven");

  // The per-lead sheet prints the whole list on one row, never split.
  const sheet = await leadStatusReport({ from: FROM, to: TO, companyIds: ids, includeLeads: true });
  const line = sheet.leads?.find(l => l.name.includes("two products"));
  assert.equal(line?.product, "Auditing, PRO", "the lead sheet keeps both products on the lead's single row");
  assert.equal(sheet.leads?.length, 6, "six leads, six rows — the sheet does not split");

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

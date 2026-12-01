/**
 * A PRICED FEE THAT NO PAYMENT STAGE NAMES CANNOT BE SAVED.
 *
 *   npx tsx scripts/orphan-fee-check.ts
 *
 * QT-013 carried a professional fee, a government fee and a SAR 1,000 foreign company fee, with
 * stages naming only the first two. It passed every check, was sent, accepted, invoiced in three
 * stages and all three paid — and the thousand had no instruction anywhere to be billed.
 *
 * The guard lives in the quotation's save, and it must run BEFORE the request is built: a check
 * that fires after the POST is a message about a quotation that already exists.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The guard lives in the console, and the console is not in the API container — the image carries
 * the server, not the page. Said plainly rather than crashing on a missing file, which reads as a
 * broken check rather than a check that belongs somewhere else.
 */
const page = join(import.meta.dirname, "..", "..", "index.html");
if (!existsSync(page)) {
  console.log("SKIP: this checks the console, which is not in this container — run it from the repository.");
  process.exit(0);
}
const html = readFileSync(page, "utf8");

const guard = html.indexOf("no payment stage says when this is due");
assert.ok(guard > 0, "the orphan-fee guard is gone — a fee no stage names would be quoted, agreed and unbillable");

// Before the request body, or it is a complaint about a saved quotation.
const body = html.indexOf("const body9 = {", guard - 6000);
assert.ok(body > guard, "the guard no longer runs before the quotation is built");

// A stage on the total answers for every kind at once — without this, every quotation billed in
// plain percentages would be refused.
const block = html.slice(guard - 1200, guard + 400);
assert.ok(/!_qcTermsClean\.some\(t5 => t5\.basis === 'total'\)/.test(block),
  "the guard no longer lets a stage on the total cover every fee kind");
// No stages at all is billing in one go — a decision, not an omission.
assert.ok(/_qcTermsClean\.length &&/.test(block),
  "the guard now fires on a quotation with no stages, which is billed in one go on purpose");
// A zero-priced line has nothing to bill and must not block the save.
assert.ok(/_lineNetC9\(l5\) <= 0\) continue/.test(block),
  "the guard no longer skips zero-priced lines — a free line would demand a payment stage");

console.log("PASS: a priced fee kind with no stage to bill it from cannot be saved.");

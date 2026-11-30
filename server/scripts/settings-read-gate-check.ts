/**
 * THE FOUR SETTINGS ANY STAFF USER MAY READ — AND THE FACT THAT READING IS ALL THEY MAY DO.
 *
 *   npx tsx scripts/settings-read-gate-check.ts
 *
 * `/api/settings` maps to Organisation, so every key under it was admin-only. Four of them are not
 * settings in the sense the grid means — they are what the console renders with — and gating their
 * READ produced a quotation composer that showed a salesperson a blank stage row while showing an
 * admin the firm's own payment schedules, on the same quotation.
 *
 * This asserts the shape of the fix from both sides, because only one side is dangerous. The read
 * list is a judgement that can be argued with; the write gate is the thing that must not move, and
 * the failure mode if it ever did is silent — a sales role quietly able to rewrite the firm's
 * letterhead, payment terms and tax number.
 *
 * It tests `permFor` directly rather than over HTTP: that is the function `requireStaff` asks, and
 * a check that needed a running server would not run in the suite.
 */
import assert from "node:assert/strict";
import { permFor, MODULES } from "../src/permissions.js";

/** Readable by anyone signed in as staff. Changing this list should mean changing this line. */
const OPEN = ["org", "printLayout", "printBranding", "paymentTerms", "acquisitionCountries"];
/** A sample of what must stay admin-only. Not exhaustive — the rule below is. */
const CLOSED = ["security", "perms", "roles", "notifRules", "notifDigest", "countryRules", "departments", "salesRules", "jobRules"];

for (const key of OPEN) {
  assert.equal(permFor("GET", `/api/settings/${key}`), null,
    `GET /api/settings/${key} should be ungoverned by the matrix so any staff user can read it`);
  // THE HALF THAT MATTERS. Every verb that changes something still answers to Organisation.
  for (const method of ["PUT", "PATCH", "POST", "DELETE"]) {
    const need = permFor(method, `/api/settings/${key}`);
    assert.ok(need, `${method} /api/settings/${key} must stay governed — it writes`);
    assert.equal(need.module, "Organisation", `${method} /api/settings/${key} must stay an Organisation permission`);
    assert.notEqual(need.action, "View", `${method} /api/settings/${key} must not be judged as a read`);
  }
}

for (const key of CLOSED) {
  const need = permFor("GET", `/api/settings/${key}`);
  assert.ok(need, `GET /api/settings/${key} must stay gated — it was not opened`);
  assert.equal(need.module, "Organisation");
  assert.equal(need.action, "View");
}

// The opening is keyed on the WHOLE key, not a prefix: "orgSecrets" must not ride in on "org".
for (const near of ["orgSecrets", "org-private", "paymentTermsDraft", "printLayoutBackup", "acquisitionCountriesOld"]) {
  assert.ok(permFor("GET", `/api/settings/${near}`), `GET /api/settings/${near} must not inherit the opening from a shorter key`);
}
// And nothing deeper than one segment slips through.
assert.ok(permFor("GET", "/api/settings/org/secrets"), "a nested path under an open key must stay gated");

assert.ok(MODULES.includes("Organisation" as any), "the module this check names still exists");
console.log(`settings read gate: ${OPEN.join(", ")} readable by any staff; every write still Organisation.`);

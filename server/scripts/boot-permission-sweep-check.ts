/**
 * WHAT A ROLE IS REFUSED AT BOOT — THE WHOLE LIST, HELD STILL.
 *
 *   npx tsx scripts/boot-permission-sweep-check.ts
 *
 * The console fetches ~86 paths before it draws anything. Each one goes through the permission
 * matrix, and a refusal is SILENT: `_bootFetch` catches it, the state key is never set, and the
 * screen renders as though the data were simply empty. There is no error, no toast and nothing in
 * the console — which is why `/api/settings/paymentTerms` spent its whole life refusing the Sales
 * role and surfaced only when somebody compared two screenshots of the same quotation and asked
 * why one had a picker and the other a blank box. `acquisitionCountries` was the same bug on the
 * same dialog and nobody had noticed it at all.
 *
 * So the refusals are enumerated here rather than discovered. Every one of them is either on the
 * list below — meaning somebody looked at it and decided the role should not have the data — or
 * this check fails and somebody has to look. A new refusal is the interesting event: it means a
 * path was added, a preset changed, or a module was re-pointed, and one of those three silently
 * emptied a screen for somebody.
 *
 * It reads the paths from index.html, because the list that matters is the one the console
 * actually asks for, not a copy of it that drifts.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MODULES, ACTIONS, ROLE_LABEL, gridFor, permFor } from "../src/permissions.js";
import { isScratchDb, refusal } from "./_scratch-db.js";

const url = process.env.DATABASE_URL ?? "";
if (!isScratchDb(url)) {
  console.error(refusal(url, "It reads the permission grid, which is per-database."));
  process.exit(2);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.join(here, "..", "..", "index.html"), "utf8");

const bootPaths = [...new Set([...html.matchAll(/_bootFetch\('([^']+)'/g)].map(m => m[1]))]
  .filter(p => p.startsWith("/api/"))
  .sort();
assert.ok(bootPaths.length > 50, `only found ${bootPaths.length} boot paths — the matcher needs updating`);

/**
 * A ROUTE THE MATRIX NEVER SEES.
 *
 * `permFor` answers for a path whether or not that path's route actually runs `requireStaff`, and
 * a few do not: `/api/countries` is a static list with no auth at all, so the matrix's opinion of
 * it is academic. Asked of the SOURCE rather than kept as a list — a hardcoded exemption here
 * would go on being believed after somebody put the middleware back on.
 */
const server = fs.readFileSync(path.join(here, "..", "src", "index.ts"), "utf8");
const runsTheMatrix = (p: string): boolean => {
  const at = server.indexOf('app.get("' + p.split("?")[0] + '"');
  // Not found means it is registered somewhere else (a router module), where staff auth is the
  // rule — so judge it, rather than letting a path slip out of this check by being hard to find.
  if (at < 0) return true;
  const eol = server.indexOf("\n", at);
  return server.slice(at, eol < 0 ? server.length : eol).includes("requireStaff");
};

/**
 * KNOWN AND ACCEPTED. `role path` per line.
 *
 * Every line here is a screen that role cannot open anyway, so the data behind it is no use to
 * them. Anything NOT here that gets refused is the bug this file exists to catch.
 */
const ACCEPTED = new Set(`
Accountant /api/api-keys
Accountant /api/assignment-rules
Accountant /api/custom-objects
Accountant /api/email-config
Accountant /api/integrations
Accountant /api/packs
Accountant /api/packs/installed
Accountant /api/packs/updates
Accountant /api/permissions/coverage
Accountant /api/record-sequences
Accountant /api/settings/countryRules
Accountant /api/settings/departments
Accountant /api/settings/jobRules
Accountant /api/settings/notifDigest
Accountant /api/settings/notifRules
Accountant /api/settings/perms
Accountant /api/settings/roles
Accountant /api/settings/salesRules
Accountant /api/settings/security
Accountant /api/setup-check
Accountant /api/workflow/checklist-rules
Accountant /api/workflow/field-sets
Accountant /api/workflow/templates
PRO Officer /api/api-keys
PRO Officer /api/custom-objects
PRO Officer /api/email-config
PRO Officer /api/integrations
PRO Officer /api/packs
PRO Officer /api/packs/installed
PRO Officer /api/packs/updates
PRO Officer /api/permissions/coverage
PRO Officer /api/record-sequences
PRO Officer /api/settings/countryRules
PRO Officer /api/settings/departments
PRO Officer /api/settings/jobRules
PRO Officer /api/settings/notifDigest
PRO Officer /api/settings/notifRules
PRO Officer /api/settings/perms
PRO Officer /api/settings/roles
PRO Officer /api/settings/salesRules
PRO Officer /api/settings/security
PRO Officer /api/setup-check
Sales /api/api-keys
Sales /api/assignment-rules
Sales /api/custom-objects
Sales /api/email-config
Sales /api/integrations
Sales /api/packs
Sales /api/packs/installed
Sales /api/packs/updates
Sales /api/permissions/coverage
Sales /api/record-sequences
Sales /api/settings/countryRules
Sales /api/settings/departments
Sales /api/settings/jobRules
Sales /api/settings/notifDigest
Sales /api/settings/notifRules
Sales /api/settings/perms
Sales /api/settings/roles
Sales /api/settings/salesRules
Sales /api/settings/security
Sales /api/setup-check
Sales /api/upgrade-requests
Sales /api/workflow/checklist-rules
Sales /api/workflow/field-sets
Sales /api/workflow/templates
`.trim().split("\n").map(s => s.trim()).filter(Boolean));

async function main() {
  const labels = ["Super Admin", "Admin", "PRO Officer", "Accountant", "Sales"];
  assert.ok(labels.every(l => Object.values(ROLE_LABEL).includes(l)), "a role label in this check no longer exists");

  const refused: string[] = [];
  for (const label of labels) {
    const grid = await gridFor(label);
    for (const p of bootPaths) {
      const need = permFor("GET", p);
      if (!need) continue;                       // ungoverned — keeps whatever gate it had
      if (!runsTheMatrix(p)) continue;           // the route never asks the matrix; see above
      if (grid[`${need.module}|${need.action}`]) continue;
      refused.push(`${label} ${p}`);
    }
  }

  const unexpected = refused.filter(r => !ACCEPTED.has(r));
  const goneQuiet = [...ACCEPTED].filter(a => !refused.includes(a));

  console.log(`  ${bootPaths.length} boot paths \u00d7 ${labels.length} roles \u2014 ${refused.length} refusals, ${ACCEPTED.size} of them expected.`);

  if (unexpected.length) {
    console.log("\n  FAIL  a role is refused something the console asks for at boot, and nobody has decided that:");
    for (const r of unexpected) console.log(`          ${r}`);
    console.log("\n        The screen will render EMPTY for that role with no error of any kind.");
    console.log("        Either open the read (see SETTINGS_READ_OPEN in src/permissions.ts, or the");
    console.log("        route's module in MODULE_OF), or add the line to ACCEPTED here with a reason.");
    process.exit(1);
  }
  if (goneQuiet.length) {
    console.log("\n  FAIL  these are on the accepted list but are no longer refused. Someone widened a");
    console.log("        permission. That may be right — but the list should say so, not this file:");
    for (const r of goneQuiet) console.log(`          ${r}`);
    process.exit(1);
  }
  console.log("boot permissions: every refusal at boot is one somebody decided on.");
}

main().catch(e => { console.error(e?.message ?? e); process.exit(1); });

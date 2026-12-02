/**
 * "EVERYONE" IS A PERMISSION, NOT A ROLE.
 *
 *   npx tsx scripts/everyone-pipeline-check.ts
 *
 * Seeing the firm's whole pipeline used to mean being an administrator. It is now a cell on the
 * permissions matrix — Pipeline → Everyone — and this pins the three things that make it safe:
 *
 *   it is OFF for every role by preset, so a deploy cannot hand it to anybody;
 *   it is offered only where a whole-firm view exists, and drawn dead elsewhere;
 *   the deal surfaces read it in ONE place, so the board and the numbers beside it cannot disagree.
 *
 * Reads no database: a check that needs the firm's own grid loaded could only ever report what
 * somebody has already ticked.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ACTIONS, MODULES, SCOPE_WIDE, ROLE_LABEL, presetFor, coverageOf, type PermModule } from "../src/permissions.js";

// ── it exists, and it is last: the six verbs keep their positions in every stored preset ──────
assert.ok((ACTIONS as readonly string[]).includes("Everyone"), 'there is no "Everyone" action any more');
assert.equal(ACTIONS[ACTIONS.length - 1], "Everyone",
  '"Everyone" is no longer last — every preset is indexed by position, so inserting before it silently shifts a verb');

// ── off by preset, for everybody ───────────────────────────────────────────────────────────────
const at = ACTIONS.indexOf("Everyone");
for (const label of Object.values(ROLE_LABEL)) {
  for (const mod of MODULES) {
    const row = presetFor(label, mod);
    assert.equal(row.length, ACTIONS.length, `preset ${label}/${mod} is ${row.length} long, not ${ACTIONS.length} — the tail reads as false by accident rather than on purpose`);
    assert.ok(!row[at], `${label} holds "Everyone" on ${mod} by preset — nobody should get the firm's records without somebody ticking it`);
  }
}

// ── offered where it means something, dead everywhere else ────────────────────────────────────
// An empty router: every module then has only the two actions coverageOf grants unconditionally,
// which is exactly the question being asked — is "Everyone" added by module, not by route.
const cov = coverageOf([]);
for (const mod of MODULES) {
  const offered = (cov.actions[mod] ?? []).includes("Everyone");
  const want = SCOPE_WIDE.includes(mod);
  assert.equal(offered, want, want
    ? `${mod} no longer offers "Everyone" — the cell cannot be ticked`
    : `${mod} offers "Everyone" and nothing reads it there — an Approve box with nothing to approve`);
}
assert.ok(SCOPE_WIDE.includes("Pipeline" as PermModule), "Pipeline is no longer a whole-firm module");

// ── read in one place, and only ever widening ─────────────────────────────────────────────────
const src = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
const reads = src.match(/can\([^)]*"Pipeline",\s*"Everyone"/g) ?? [];
assert.equal(reads.length, 1,
  `"Pipeline"/"Everyone" is read ${reads.length} times in index.ts — two readers of one scope is how a board and its totals come to disagree`);
assert.ok(/async function dealVisibility[\s\S]{0,700}?if \(vis\.ids === null\) return vis;/.test(src),
  "dealVisibility no longer returns early for a caller who already sees the firm — the permission must widen, never narrow");
for (const fn of ["dealCompanyIds"]) {
  const body = src.slice(src.indexOf(`async function ${fn}(`), src.indexOf(`async function ${fn}(`) + 1200);
  assert.ok(body.includes("dealVisibility("), `${fn} no longer goes through dealVisibility, so the permission cannot reach it`);
}
// The two deal reports filter on the owner as well as the company, so they must read the same answer.
assert.ok(!/const scoped = await dealCompanyIds\(req as any(, on)?\);\s*\n\s*const vis = await visibleUserIds/.test(src),
  "a deal report pairs dealCompanyIds with visibleUserIds — the board would show the firm while its totals stayed personal");

console.log(`PASS: "Everyone" is off by preset for ${Object.values(ROLE_LABEL).length} roles, offered on ${SCOPE_WIDE.length} module(s), and read in one place.`);

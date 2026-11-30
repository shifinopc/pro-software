/**
 * THE EFFECTIVE LEAD BAND — a person's call beats the score, and neither means cold.
 *
 *   npx tsx scripts/lead-band-check.ts
 *
 * Hot / Warm / Cold on the Leads list comes from two places: `qualPriority`, typed by whoever
 * spoke to the client, and the computed band from leadscore.ts. The rule is lifted out of
 * index.html rather than re-typed here, so a change to it on one side fails this rather than
 * quietly disagreeing with it.
 *
 * The case worth protecting is the third one: a lead nobody has judged AND the scorer has not
 * reached is NULL, not cold. Defaulting it to cold would bury new leads in the tab nobody opens.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.join(here, "..", "..", "index.html"), "utf8");

const src = (() => {
  const from = html.indexOf("const _bandOf9 = (l) => {");
  const to = html.indexOf("};", from);
  assert.ok(from > 0 && to > from, "could not find _bandOf9 in index.html — this check needs updating");
  return html.slice(from, to + 2);
})();

// The console reads the score map; here it is a plain Map built per case.
let _scoreBy9 = new Map<string, { band: string }>();
const bandOf: (l: any) => string | null = new Function(
  "_scoreBy9",
  src + " return _bandOf9;",
)(new Proxy({}, { get: (_t, k) => (k === "get" ? (id: string) => _scoreBy9.get(id) : undefined) }));

const at = (scores: Record<string, string>, lead: any) => {
  _scoreBy9 = new Map(Object.entries(scores).map(([k, v]) => [k, { band: v }]));
  return bandOf(lead);
};

// A typed answer wins, whatever the score says.
assert.equal(at({ a: "cold" }, { id: "a", qualPriority: "high" }), "hot");
assert.equal(at({ a: "hot" }, { id: "a", qualPriority: "low" }), "cold");
assert.equal(at({ a: "hot" }, { id: "a", qualPriority: "medium" }), "warm");
// No typed answer: the score decides.
assert.equal(at({ a: "hot" }, { id: "a", qualPriority: null }), "hot");
assert.equal(at({ a: "warm" }, { id: "a", qualPriority: "" }), "warm");
assert.equal(at({ a: "cold" }, { id: "a" }), "cold");
// Neither: null. NOT cold — the whole point of this file.
assert.equal(at({}, { id: "a", qualPriority: null }), null);
assert.equal(at({}, { id: "a", qualPriority: "   " }), null);
// A value the column should never hold is IGNORED and the score answers instead — not read as
// cold, which would hide a lead nobody has judged in the tab nobody opens.
assert.equal(at({}, { id: "a", qualPriority: "urgent" }), null);
assert.equal(at({ a: "hot" }, { id: "a", qualPriority: "urgent" }), "hot");

console.log("lead band: a typed judgement wins, the score fills in, and unjudged-unscored is null.");

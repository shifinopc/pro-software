/**
 * THE SETUP SHAPE IS CHOSEN ON THE QUOTATION, AND REACHES THE CASE.
 *
 *   npx tsx scripts/setup-shape-check.ts
 *
 * Which steps a Business Setup case runs turns on one variable, `setupKind`. The server used to
 * work it out by reading the OTHER lines of the quotation for the word "formation" — the best
 * answer available while nothing said the shape outright, and a guess on the one fact the case
 * turns on. The officer now picks it on the line that sells the setup.
 *
 * Three things are checked, and none of them is "does the dropdown look right":
 *
 *   1. the server prefers the chosen shape and still guesses when nobody chose — because every
 *      quotation written before the picker existed has to keep working;
 *   2. the chosen value is one the workflow actually branches on. "Trading" typed into the console
 *      and "trading" tested in the graph is a mismatch that shows up as a missing step, months
 *      later, on a case nobody is watching;
 *   3. every `{{ l.x }}` the control's markup reads is a key the line api provides. A dc template
 *      asking for a key nobody supplies renders EMPTY — no error, no console warning, just a
 *      control with no label that still takes clicks.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..", "..");
const html = readFileSync(join(root, "index.html"), "utf8");
const delivery = readFileSync(join(root, "server", "src", "delivery.ts"), "utf8");

// ── 1 · the server prefers what was chosen ─────────────────────────────────────────────────────
{
  assert.ok(/setupShape:\s*String\(it\?\.setupShape/.test(delivery),
    "the quotation line's setupShape is not read off the saved item, so the pick never leaves the quotation");
  const m = delivery.match(/setupKind:[\s\S]{0,400}?,\n/);
  assert.ok(m, "setupKind is no longer written onto the case");
  const block = m![0];
  assert.ok(block.includes("line.setupShape"), "setupKind ignores the shape chosen on the quotation");
  assert.ok(/formation/i.test(block),
    "the fallback guess is gone — quotations written before the picker would lose their shape entirely");
}

// ── 2 · the console's values are the ones the workflow branches on ─────────────────────────────
const shapes = (() => {
  const m = html.match(/const QC_SHAPES9 = (\[[\s\S]*?\]);/);
  assert.ok(m, "QC_SHAPES9 is gone from the quotation composer");
  return new Function(`return ${m![1]}`)() as [string, string, string][];
})();
{
  const keys = shapes.map(s => s[0]);
  assert.deepEqual([...keys].sort(), ["plain", "service", "trading"],
    `the composer offers ${JSON.stringify(keys)}; the workflow branches on plain/service/trading`);
  for (const [k, label, desc] of shapes) {
    assert.equal(k, k.toLowerCase(), `"${k}" is not lower case — the server compares it as typed`);
    assert.ok(label && desc, `"${k}" has no label or no explanation, so the officer is choosing a word`);
  }
  // The server's own accept-list has to agree with the three above.
  assert.ok(/\["plain", "service", "trading"\]\.includes\(line\.setupShape\)/.test(delivery),
    "the server no longer accepts exactly these three, so a valid pick could be silently ignored");
}

// ── 3 · the markup and the line api agree ──────────────────────────────────────────────────────
{
  const start = html.indexOf("SETUP SHAPE");
  assert.ok(start > 0, "the SETUP SHAPE control is gone from the composer");
  // The control only — stop at the COUNTRY block that follows it, or its keys get read as ours.
  const after = html.indexOf("l.needsCountry", start);
  const block = html.slice(start, after > 0 ? after : start + 1800);
  const used = [...new Set([...block.matchAll(/\{\{\s*l\.([A-Za-z0-9_]+)\s*\}\}/g)].map(m => m[1]))];
  assert.ok(used.length >= 4, `only ${used.length} line keys read by the control — the markup looks truncated`);
  // The api object that each line row is built from.
  const apiAt = html.indexOf("const sid9 = 'qcshape-'");
  assert.ok(apiAt > 0, "the setup-shape line api is gone");
  const api = html.slice(apiAt, apiAt + 1400);
  for (const key of used) {
    assert.ok(new RegExp(`\\b${key}\\s*:`).test(api),
      `the control reads {{ l.${key} }} and the line api never sets it — the control would render blank`);
  }
  assert.ok(/needsShape:\s*_qcNeedsShape9/.test(api), "the control is not gated on being a setup line");

  // It has to be SAVED, and it has to come BACK when the quotation is reopened.
  assert.ok(/_qcNeedsShape9\(it5\.name\).*it5\.setupShape = /.test(html),
    "the chosen shape is never written onto the saved line");
  assert.ok(/String\(it9\.setupShape \|\| ''\)/.test(html),
    "reopening a quotation would not restore the shape, so editing one would quietly clear it");
}

// ── which lines offer it ───────────────────────────────────────────────────────────────────────
{
  const m = html.match(/const _qcNeedsShape9 = (\(nm\) => [^\n]+);/);
  assert.ok(m, "_qcNeedsShape9 is gone");
  const needs = new Function(`return ${m![1]}`)() as (n: string) => boolean;
  for (const yes of ["Business Setup", "business setup", "Company Setup — Riyadh"]) {
    assert.ok(needs(yes), `"${yes}" should offer the setup shape`);
  }
  for (const no of ["Professional Fees", "Government Fees", "Iqama Renewal", "Acquisition — India"]) {
    assert.ok(!needs(no), `"${no}" should NOT offer the setup shape — it is not what sells the setup`);
  }
}

console.log(`composer offers: ${shapes.map(s => `${s[0]} (${s[1]})`).join(", ")}`);
console.log("PASS: the shape is picked on the setup line, saved, restored on edit, and the server");
console.log("      prefers it over the guess while still guessing for quotations that have none.");

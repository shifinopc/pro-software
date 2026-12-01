/**
 * THE SETUP SHAPE IS CHOSEN ON THE QUOTATION, AND REACHES THE CASE.
 *
 *   npx tsx scripts/setup-shape-check.ts
 *
 * Which steps a Business Setup case runs turns on one variable, `setupKind`. The server worked it
 * out by reading the quotation's lines for the word "formation" — the best answer available while
 * nothing said the shape outright, and a guess on the one fact the case turns on.
 *
 * It is ONE choice on the QUOTATION, not a field on a line. A setup is commonly quoted as
 * professional fees and government fees and nothing that names the work at all, so frequently
 * there is no line to put it on — which is exactly how the first version failed.
 *
 * Four things are checked, and none of them is "does the dropdown look right":
 *
 *   1. the server prefers the chosen shape and still guesses when nobody chose, because every
 *      quotation written before the picker exists has to keep working;
 *   2. the console's three values are the ones the workflow actually branches on. "Trading" typed
 *      in the console and "trading" tested in the graph is a mismatch that shows up as a missing
 *      step, months later, on a case nobody is watching;
 *   3. the control is offered by the CATALOGUE — a service whose workflow branches on setupKind —
 *      so a firm whose setup service is named something else still sees it;
 *   4. every `{{ x }}` the control's markup reads is a key the composer provides. A dc template
 *      asking for a key nobody supplies renders EMPTY: no error, no console warning, just a
 *      control with no label that still takes clicks.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..", "..");
const html = readFileSync(join(root, "index.html"), "utf8");
const delivery = readFileSync(join(root, "server", "src", "delivery.ts"), "utf8");
const schema = readFileSync(join(root, "server", "prisma", "schema.prisma"), "utf8");

// ── 1 · the server prefers what was chosen ─────────────────────────────────────────────────────
{
  assert.ok(/setupShape\s+String\?/.test(schema), "Quotation.setupShape is gone, so the pick has nowhere to live");
  const m = delivery.match(/setupKind:[\s\S]{0,300}?,\n/);
  assert.ok(m, "setupKind is no longer written onto the case");
  const block = m![0];
  assert.ok(block.includes("q.setupShape"), "setupKind ignores the shape chosen on the quotation");
  assert.ok(/formation/i.test(block),
    "the fallback guess is gone — quotations written before the picker would lose their shape entirely");
  assert.ok(/const SHAPES = \["plain", "service", "trading"\]/.test(delivery),
    "the server's accept-list is gone, so any word typed into the column would be passed to the case");
  assert.ok(!/setupShape: String\(it\?\.setupShape/.test(delivery),
    "a line still carries a shape of its own — two places to set one fact is one place to get it wrong");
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
}

// ── 3 · a shape is the quotation saying it sells a setup ───────────────────────────────────────
//
// The control is offered on every quotation, because the one case where it was hidden — a
// quotation opened from a deal, titled "New business — Acme", charged as professional fees and
// government fees — is exactly the case where somebody needs to say what the work is. Which means
// the pick has to be able to OPEN the case on its own: otherwise it decides the steps of a case
// that never starts.
{
  assert.ok(/if \(SHAPES\.includes\(String\(q\.setupShape/.test(delivery),
    "a shape on the quotation no longer makes it sell a setup, so a quotation that names no service would open no case");
  const at = delivery.indexOf("A SHAPE ON THE QUOTATION IS THE QUOTATION SAYING IT SELLS A SETUP");
  assert.ok(at > 0, "the explanation went with it");
  const block = delivery.slice(at, at + 2000);
  assert.ok(block.includes('b?.var === "setupKind"'),
    "the setup service is no longer found by asking which workflow branches on setupKind — a firm whose service is named something else would be missed");
  assert.ok(/lines\.unshift\(\{ name: setupSvc\.name/.test(block),
    "the setup service is never added to the lines, so nothing opens the case");
  assert.ok(/matchService\(l\.name, services\)\?\.id === setupSvc\.id/.test(block),
    "the service is added even when a line already names it — that is two cases for one sale");
  assert.ok(block.includes("out0.push"),
    "a quotation that sold a shape the catalogue cannot deliver fails silently");
}

// ── 4 · the markup and the composer agree ──────────────────────────────────────────────────────
{
  const start = html.indexOf("SETUP SHAPE");
  assert.ok(start > 0, "the SETUP SHAPE control is gone from the composer");
  const block = html.slice(start, html.indexOf("</sc-for>", start) + 10);
  const used = [...new Set([...block.matchAll(/\{\{\s*(qcShape[A-Za-z0-9_]*|sh\.[A-Za-z0-9_]+)\s*\}\}/g)].map(m => m[1]))];
  assert.ok(used.length >= 5, `only ${used.length} keys read by the control — the markup looks truncated`);
  const rowApi = html.slice(html.indexOf("qcShapeRows:"), html.indexOf("qcShapeRows:") + 900);
  for (const key of used) {
    const bare = key.startsWith("sh.") ? key.slice(3) : key;
    const where = key.startsWith("sh.") ? rowApi : html;
    assert.ok(new RegExp(String.raw`\b` + bare + String.raw`\s*:`).test(where),
      `the control reads {{ ${key} }} and nothing sets it — the control would render blank`);
  }

  // NOT gated: hiding it is the bug this round fixed, and it must not come back.
  assert.ok(!/qcShapeShow/.test(html),
    "the control is gated again — it disappears on the quotations that most need it");
  // NOT a dropdown: a menu costs a whole render pass before anything has been chosen, and this
  // runtime measures a pass at 109-166ms.
  assert.ok(!/qcShapeToggle|qcShapeOpen\b/.test(html),
    "the control is a dropdown again — opening it spends a render pass to show four fixed options");
  assert.ok(/if \(!on9\) this\.setState\(\{ qcShape: k9 \}\)/.test(html),
    "re-picking the option already chosen spends a render pass to change nothing");
  assert.ok(/none9 = \['', 'Not a company setup'/.test(html),
    "there is no way back to 'not a setup' once a shape has been chosen");
  assert.ok(/\[none9\]\.concat\(QC_SHAPES9\)/.test(html), "the blank option is not in the list");

  // Saved, and still there when the quotation is reopened.
  assert.ok(/setupShape: this\.state\.qcShape \|\| null/.test(html), "the chosen shape is never sent to the server");
  assert.ok(/qcShape: raw9\.setupShape \|\| ''/.test(html),
    "reopening a quotation would not restore the shape, so editing one would quietly clear it");
  assert.ok(/qcLines: \[\['', '1', ''\]\], qcShape: ''/.test(html),
    "a new quotation would inherit the shape of the last one opened");
}

console.log(`composer offers: ${shapes.map(s => `${s[0]} (${s[1]})`).join(", ")}`);
console.log("PASS: one choice on every quotation; picking a shape is what sells a setup, opens the");
console.log("      case and decides its steps — and the server still guesses where none was picked.");

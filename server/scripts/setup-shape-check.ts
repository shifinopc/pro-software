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
//
// Asked of the CATALOGUE, not of the words on the line: the line matches a service, the service
// names a workflow, and that workflow is asked whether it actually BRANCHES on setupKind. A line
// seeded from a deal title ("New business — Acme") is a setup and does not say so; a firm whose
// setup service is called something else would never see the control. Both are why this is not a
// test of the line's text.
{
  const m = html.match(/const _qcNeedsShape9 = (\(nm\) => \{[\s\S]*?\n    \});/);
  assert.ok(m, "_qcNeedsShape9 is gone or is no longer a function body");
  // The catalogue it reads, rebuilt here so the gate can be exercised against a fake one.
  const build = new Function("state", `
    const _qcShapeSvcs9 = (() => {
      const tpls9 = state.wfTemplates || [];
      const branchy9 = new Set(tpls9.filter(t9 => {
        const ns9 = (t9 && t9.graph && Array.isArray(t9.graph.nodes)) ? t9.graph.nodes : [];
        return ns9.some(n9 => Array.isArray(n9 && n9.config && n9.config.branches)
          && n9.config.branches.some(b9 => b9 && b9.var === 'setupKind'));
      }).map(t9 => t9.id));
      return (state.serviceItemsData || [])
        .filter(s9 => s9 && s9.workflowId && branchy9.has(s9.workflowId))
        .map(s9 => String(s9.name || '').trim().toLowerCase())
        .filter(Boolean);
    })();
    return ${m![1]};
  `);
  const branching = { id: "T1", graph: { nodes: [{ id: "d", config: { branches: [{ var: "setupKind", op: "in", value: "service,trading", key: "yes" }] } }] } };
  const plain = { id: "T2", graph: { nodes: [{ id: "d", config: { branches: [{ var: "somethingElse" }] } }] } };
  const withCatalogue = build({
    wfTemplates: [branching, plain],
    serviceItemsData: [{ name: "Saudi Entity Establishment", workflowId: "T1" }, { name: "Iqama Renewal", workflowId: "T2" }],
  }) as (n: string) => boolean;
  assert.ok(withCatalogue("Saudi Entity Establishment"),
    "a setup service named something unguessable does not offer the shape — the gate is still reading words");
  assert.ok(withCatalogue("Saudi Entity Establishment — Riyadh"),
    "the lenient match the server uses to pair a line with a service is gone");
  assert.ok(!withCatalogue("Iqama Renewal"),
    "a service whose workflow does not branch on setupKind is offering the shape");

  // …and before the catalogue has loaded, the words still carry it.
  const empty = build({ wfTemplates: [], serviceItemsData: [] }) as (n: string) => boolean;
  for (const yes of ["Business Setup", "business setup", "Company Setup — Riyadh"]) {
    assert.ok(empty(yes), `"${yes}" should offer the setup shape even before the catalogue loads`);
  }
  for (const no of ["Professional Fees", "Government Fees", "Iqama Renewal", "New business — Acme"]) {
    assert.ok(!empty(no), `"${no}" should NOT offer the setup shape — it is not what sells the setup`);
  }
}

console.log(`composer offers: ${shapes.map(s => `${s[0]} (${s[1]})`).join(", ")}`);
console.log("PASS: the shape is offered on the line that sells a setup, saved, restored on edit, and");
console.log("      the server prefers it over the guess while still guessing where none was picked.");

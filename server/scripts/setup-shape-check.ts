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

// ── 3 · who is offered it ──────────────────────────────────────────────────────────────────────
{
  const m = html.match(/const _qcIsSetupText9 = (\(nm\) => \{[\s\S]*?\n    \});/);
  assert.ok(m, "_qcIsSetupText9 is gone or is no longer a function body");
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
        .map(s9 => ({ id: s9.id, name: String(s9.name || '').trim().toLowerCase() }))
        .filter(s9 => s9.name);
    })();
    return ${m![1]};
  `);
  const branching = { id: "T1", graph: { nodes: [{ id: "d", config: { branches: [{ var: "setupKind", op: "in", value: "service,trading", key: "yes" }] } }] } };
  const plain = { id: "T2", graph: { nodes: [{ id: "d", config: { branches: [{ var: "somethingElse" }] } }] } };
  const withCatalogue = build({
    wfTemplates: [branching, plain],
    serviceItemsData: [{ id: "S1", name: "Saudi Entity Establishment", workflowId: "T1" },
                       { id: "S2", name: "Iqama Renewal", workflowId: "T2" }],
  }) as (n: string) => boolean;
  assert.ok(withCatalogue("Saudi Entity Establishment"),
    "a setup service named something unguessable is not recognised — the gate is still reading words");
  assert.ok(withCatalogue("Saudi Entity Establishment — Riyadh"),
    "the lenient match the server pairs a line with a service by is gone");
  assert.ok(!withCatalogue("Iqama Renewal"),
    "a service whose workflow does not branch on setupKind is being offered the shape");

  const empty = build({ wfTemplates: [], serviceItemsData: [] }) as (n: string) => boolean;
  for (const yes of ["Business Setup", "business setup", "Company Setup — Riyadh"]) {
    assert.ok(empty(yes), `"${yes}" should be recognised even before the catalogue loads`);
  }
  for (const no of ["Professional Fees", "Government Fees", "Iqama Renewal", "New business — Acme"]) {
    assert.ok(!empty(no), `"${no}" should NOT be recognised as selling a setup`);
  }

  // The quotation asks this of its lines, its chosen service AND its subject — the deal-titled
  // line that started all this is reached through none of the first two.
  const at = html.indexOf("qcShapeShow:");
  assert.ok(at > 0, "the control's api is gone");
  const api = html.slice(at - 900, at + 200);
  for (const src of ["qcLines", "qcServiceId", "qcSubject"]) {
    assert.ok(api.includes(src), `the control never looks at ${src}, so a setup recorded only there is missed`);
  }
}

// ── 4 · the markup and the composer agree ──────────────────────────────────────────────────────
{
  const start = html.indexOf('<sc-if value="{{ qcShapeShow }}"');
  assert.ok(start > 0, "the SETUP SHAPE control is gone from the composer, or is no longer gated");
  const block = html.slice(start, html.indexOf("</sc-if>", html.indexOf("qcShapeDesc")) + 8);
  assert.ok(block.includes("SETUP SHAPE"), "the gated block is not the setup shape control");
  const used = [...new Set([...block.matchAll(/\{\{\s*(qcShape[A-Za-z0-9_]*)\s*\}\}/g)].map(m => m[1]))];
  assert.ok(used.length >= 5, `only ${used.length} composer keys read by the control — the markup looks truncated`);
  for (const key of used) {
    assert.ok(new RegExp(`\\b${key}\\s*:`).test(html),
      `the control reads {{ ${key} }} and the composer never sets it — the control would render blank`);
  }
  assert.ok(block.includes("{{ qcShapeShow }}"), "the control is not gated on the quotation selling a setup");

  // Saved, and still there when the quotation is reopened.
  assert.ok(/setupShape: this\.state\.qcShape \|\| null/.test(html), "the chosen shape is never sent to the server");
  assert.ok(/qcShape: raw9\.setupShape \|\| ''/.test(html),
    "reopening a quotation would not restore the shape, so editing one would quietly clear it");
  assert.ok(/qcLines: \[\['', '1', ''\]\], qcShape: ''/.test(html),
    "a new quotation would inherit the shape of the last one opened");
}

console.log(`composer offers: ${shapes.map(s => `${s[0]} (${s[1]})`).join(", ")}`);
console.log("PASS: one choice on the quotation, offered when it sells a setup, saved, restored on");
console.log("      edit, and preferred by the server over the guess it still falls back to.");

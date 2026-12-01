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
  assert.ok(/const SHAPES = \[/.test(delivery),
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
  /**
   * The catalogue grows — six shapes became eleven when the firm added the Premium Residency
   * ones — so this does not pin a list somebody has to come and edit. It pins the things that
   * actually break:
   *
   *   · the console and the server offering DIFFERENT shapes, which is a pick silently ignored;
   *   · an original key disappearing, which orphans every quotation and run carrying it.
   */
  const SERVER_SHAPES = (() => {
    const m = delivery.match(/const SHAPES = \[([\s\S]*?)\];/);
    assert.ok(m, "the server's accept-list is gone");
    return [...m![1].matchAll(/"([a-z_]+)"/g)].map(x => x[1]);
  })();
  assert.deepEqual([...SERVER_SHAPES].sort(), [...keys].sort(),
    `the server accepts ${JSON.stringify(SERVER_SHAPES)} and the composer offers ${JSON.stringify(keys)} — a pick the server refuses is silently ignored`);
  for (const original of ["service", "trading", "plain"]) {
    assert.ok(keys.includes(original),
      `"${original}" is gone — every quotation and run already written carries it`);
  }
  assert.equal(new Set(keys).size, keys.length, `the composer offers a shape twice: ${JSON.stringify(keys)}`);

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
  const block = delivery.slice(at, at + 3200);
  assert.ok(block.includes('b?.var === "setupKind"'),
    "the setup service is no longer found by asking which workflow uses setupKind — a firm whose service is named something else would be missed");
  // AND by capture conditions, not only branches. Every shape runs the partners step now, so the
  // decision that branched on setupKind is gone: a workflow that only SHOWS fields by shape would
  // otherwise be invisible to this, and no quotation would ever open a case.
  assert.ok(block.includes('c?.showIf?.var === "setupKind"'),
    "the setup workflow is identified by branches alone — the template branches nowhere on setupKind now");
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
  const block = html.slice(start, html.indexOf("{{ qcShapeDesc }}", start) + 200);
  const used = [...new Set([...block.matchAll(/\{\{\s*(qcShape[A-Za-z0-9_]*|sh\.[A-Za-z0-9_]+)\s*\}\}/g)].map(m => m[1]))];
  assert.ok(used.length >= 5, `only ${used.length} keys read by the control — the markup looks truncated`);
  const optApi = html.slice(html.indexOf("qcShapeOpts:"), html.indexOf("qcShapeOpts:") + 700);
  for (const key of used) {
    const bare = key.startsWith("sh.") ? key.slice(3) : key;
    const where = key.startsWith("sh.") ? optApi : html;
    assert.ok(new RegExp(String.raw`\b` + bare + String.raw`\s*:`).test(where),
      `the control reads {{ ${key} }} and nothing sets it — the control would render blank`);
  }

  // NOT gated: hiding it is the bug this fixed, and it must not come back.
  assert.ok(!/qcShapeShow/.test(html),
    "the control is gated again — it disappears on the quotations that most need it");
  // Opening a menu already costs a render pass in this runtime; picking what is already picked
  // must not cost a second one.
  assert.ok(/k9 === cur9 \? \{ openDd: null \}/.test(html),
    "re-picking the option already chosen spends a render pass to change nothing");
  assert.ok(/none9 = \['', 'Not a company setup'/.test(html),
    "there is no way back to 'not a setup' once a shape has been chosen");
  assert.ok(/\[none9\]\.concat\(QC_SHAPES9\)/.test(html), "the blank option is not in the list");

  // ── REQUIRED WHEN THE DEAL IS FOR A SETUP ────────────────────────────────────────────────
  //
  // Asked of the deal's PRODUCT, not of the words on a line: a quotation opened from a deal is
  // titled "New business - Acme" and says nothing about setups. Left unanswered the server falls
  // back to reading the lines for "formation", which is right often enough to be dangerous — it is
  // silent, and the case opens either way.
  assert.ok(/const _qcShapeRequired9 = \(\) => \{/.test(html),
    "the requirement test is gone, so a setup deal can be quoted without saying which setup");
  assert.ok(/qcDealProductId: deal\.productId \|\| null/.test(html),
    "the deal's product is not carried onto the quotation, so the requirement can never fire");
  assert.ok(/qcDealId: null, qcDealProductId: null/.test(html),
    "a fresh quotation would inherit the last deal's product and demand a shape for nothing");
  assert.ok(/if \(_qcShapeRequired9\(\) && !String\(this\.state\.qcShape \|\| ''\)\.trim\(\)\)/.test(html),
    "Save does not refuse a setup quotation with no shape — the marker would be decoration");
  {
    const scan = html.slice(html.indexOf("_qcShapeRequired9 = "), html.indexOf("_qcShapeRequired9 = ") + 2400);
    assert.ok(/b9\.var === 'setupKind'/.test(scan),
      "the requirement no longer asks which workflow uses setupKind, so it is matching words again");
    assert.ok(/showIf\.var === 'setupKind'/.test(scan),
      "the requirement looks at BRANCHES only — the template branches nowhere on setupKind now, so it would never fire");
  }
  assert.ok(/\{\{ qcShapeRequired \}\}/.test(html), "nothing on screen says the field is required");

  // ── THE PANEL HAS TO BE REACHABLE ────────────────────────────────────────────────────────
  //
  // It is absolutely positioned and the dialog body clips it, so a panel taller than the room
  // below the pill loses its last rows into the clipped strip — where no amount of scrolling
  // reaches them, because scrolling moves content through the VISIBLE part. Seven options cross
  // that line on a dialog scrolled anywhere but the top.
  assert.ok(/data-qcshape-pill/.test(html),
    "the pill cannot be found at click time, so the panel can no longer measure its room");
  assert.ok(/closest\('\[data-hidescroll\]'\)/.test(html),
    "the panel measures against something other than the dialog's own scroll box");
  assert.ok(/qcShapeTop: this\.state\.qcShapeUp \? 'auto'/.test(html)
    && /qcShapeBottom: this\.state\.qcShapeUp \? 'calc\(100% \+ 5px\)'/.test(html),
    "the panel can no longer open upward, so it clips again whenever the dialog is scrolled down");
  /**
   * THE PANEL IS CUT TO THE ROOM IT HAS, not to a number.
   *
   * A fixed height fitted seven options and lied at twelve, which is what the list became when
   * the Premium Residency shapes arrived. A panel taller than the space is clipped by the dialog,
   * and the clipped strip cannot be scrolled to — scrolling moves content through the VISIBLE
   * part, so the end of the list sits where nothing reaches it. The height is measured when the
   * panel opens, on the roomier side, which is the only answer that survives the list growing.
   */
  assert.ok(/max-height:\{\{ qcShapeMaxPx \}\}/.test(html),
    "the panel's height is a fixed number again — it fits today's list and clips the next one");
  assert.ok(/qcShapeMax: max9/.test(html) && /Math\.max\(140, Math\.round\(\(up9 \? above9 : below9\) - 14\)\)/.test(html),
    "the panel no longer measures the room it has when it opens");

  // NOT gated: hiding it is the bug this fixed, and it must not come back.
  assert.ok(!/qcShapeShow/.test(html),
    "the control is gated again — it disappears on the quotations that most need it");
  // Opening a menu already costs a render pass in this runtime; picking what is already picked
  // must not cost a second one.
  assert.ok(/k9 === cur9 \? \{ openDd: null \}/.test(html),
    "re-picking the option already chosen spends a render pass to change nothing");
  assert.ok(/none9 = \['', 'Not a company setup'/.test(html),
    "there is no way back to 'not a setup' once a shape has been chosen");
  assert.ok(/\[none9\]\.concat\(QC_SHAPES9\)/.test(html), "the blank option is not in the list");

  // ── REQUIRED WHEN THE DEAL IS FOR A SETUP ────────────────────────────────────────────────
  //
  // Asked of the deal's PRODUCT, not of the words on a line: a quotation opened from a deal is
  // titled "New business - Acme" and says nothing about setups. Left unanswered the server falls
  // back to reading the lines for "formation", which is right often enough to be dangerous — it is
  // silent, and the case opens either way.
  assert.ok(/const _qcShapeRequired9 = \(\) => \{/.test(html),
    "the requirement test is gone, so a setup deal can be quoted without saying which setup");
  assert.ok(/qcDealProductId: deal\.productId \|\| null/.test(html),
    "the deal's product is not carried onto the quotation, so the requirement can never fire");
  assert.ok(/qcDealId: null, qcDealProductId: null/.test(html),
    "a fresh quotation would inherit the last deal's product and demand a shape for nothing");
  assert.ok(/if \(_qcShapeRequired9\(\) && !String\(this\.state\.qcShape \|\| ''\)\.trim\(\)\)/.test(html),
    "Save does not refuse a setup quotation with no shape — the marker would be decoration");
  {
    const scan = html.slice(html.indexOf("_qcShapeRequired9 = "), html.indexOf("_qcShapeRequired9 = ") + 2400);
    assert.ok(/b9\.var === 'setupKind'/.test(scan),
      "the requirement no longer asks which workflow uses setupKind, so it is matching words again");
    assert.ok(/showIf\.var === 'setupKind'/.test(scan),
      "the requirement looks at BRANCHES only — the template branches nowhere on setupKind now, so it would never fire");
  }
  assert.ok(/\{\{ qcShapeRequired \}\}/.test(html), "nothing on screen says the field is required");

  // ── THE PANEL HAS TO BE REACHABLE ────────────────────────────────────────────────────────
  //
  // It is absolutely positioned and the dialog body clips it, so a panel taller than the room
  // below the pill loses its last rows into the clipped strip — where no amount of scrolling
  // reaches them, because scrolling moves content through the VISIBLE part. Seven options cross
  // that line on a dialog scrolled anywhere but the top.
  assert.ok(/data-qcshape-pill/.test(html),
    "the pill cannot be found at click time, so the panel can no longer measure its room");
  assert.ok(/closest\('\[data-hidescroll\]'\)/.test(html),
    "the panel measures against something other than the dialog's own scroll box");
  assert.ok(/qcShapeTop: this\.state\.qcShapeUp \? 'auto'/.test(html)
    && /qcShapeBottom: this\.state\.qcShapeUp \? 'calc\(100% \+ 5px\)'/.test(html),
    "the panel can no longer open upward, so it clips again whenever the dialog is scrolled down");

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

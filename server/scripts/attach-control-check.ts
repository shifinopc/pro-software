/**
 * ASKING FOR A FILE LOOKS THE SAME WHEREVER IT IS ASKED.
 *
 *   npx tsx scripts/attach-control-check.ts
 *
 * The app had settled on a dashed box with an icon — the portal's upload, Scan a document, the
 * service wizard — and then a workflow step asked with a line of grey narration ("Nothing attached
 * yet.") and a text link, which reads as a note ABOUT the form rather than part of it.
 *
 * `.fdrop` is that box written down once. This checks two things a stylesheet cannot:
 *
 *   1. every file input that asks a person for a document sits in a `.fdrop` — the next one added
 *      inherits the look instead of inventing a sixth;
 *   2. the narration is gone, and has not come back under another wording.
 *
 * The exceptions are listed by name rather than guessed at: a toolbar button that imports a CSV,
 * a settings tile that replaces a logo and a table cell too narrow for a box are not this control,
 * and pretending otherwise would be a rule nobody could follow.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const html = readFileSync(join(import.meta.dirname, "..", "..", "index.html"), "utf8");

/** Not this control: an action, a tile, or a cell. Each with the reason it is not. */
const NOT_A_FIELD: Record<string, string> = {
  orgLogoPick: "settings tile — replaces the organisation logo",
  loginLogoPick: "settings tile — replaces the login logo",
  propTplPick: "settings — uploads a proposal template",
  collPick: "settings — uploads collateral",
  liPick: "toolbar action — imports leads from a sheet",
  eiPick: "toolbar action — imports employees from a sheet",
  pkUpload: "settings — installs a country pack",
  wdSheetIn: "step action — imports the filled sheet back",
  "cl.pickFile": "a cell inside a table of rows — uses .fcell-btn, the box's question in a pill",
  setUdFile: "already the box",
  wzSetFile: "already the box",
  sdPick: "already the box, in its own large form",
  "ag.bankPick": "agent action — hands a statement to a run, not a form field",
  "ag.exportPick": "agent action — hands an export to a run, not a form field",
  "p.pick": "a 28px tile in a grid of brand images",
};

// Read with the comments stripped throughout: this file explains itself in the markup, and a note
// ABOUT a removed sentence is not the sentence.
const rendered = html.replace(/<!--[\s\S]*?-->/g, "");

// Every file input in the console, by the handler it calls.
const inputs = [...html.matchAll(/<input[^>]*type="file"[^>]*>/g)].map(m => m[0]);
assert.ok(inputs.length > 10, `only ${inputs.length} file inputs found — this check is reading the wrong thing`);

const unexplained: string[] = [];
for (const tag of inputs) {
  const handler = /onChange="\{\{\s*([A-Za-z0-9_.]+)\s*\}\}"/.exec(tag)?.[1] ?? "";
  if (!handler) continue;                       // a demo input with no handler decides nothing
  if (handler in NOT_A_FIELD) continue;
  // Anything else must be inside the standard box. Look back from the input to its own <label>.
  const at = html.indexOf(tag);
  const labelAt = html.lastIndexOf("<label", at);
  const between = html.slice(labelAt, at);
  // Two patterns, both written down once: the BOX for "add documents", the SLOT for "is this one
  // file here yet". A third hand-drawn look is what this exists to stop.
  if (!/class="fdrop"/.test(between) && !/class="fslot-btn"/.test(between) && !/class="fcell-btn"/.test(between)) unexplained.push(handler);
}

assert.deepEqual(unexplained, [],
  `these ask a person for a document and do not use the standard box: ${unexplained.join(", ")}. ` +
  "Use class=\"fdrop\", or add it to NOT_A_FIELD in this check with the reason it is something else.");

// The class exists, and says what it is for.
assert.ok(/\.fdrop\{[^}]*dashed/.test(html), ".fdrop is gone, or is no longer the dashed box");
assert.ok(/\.fdrop:hover\{/.test(html), ".fdrop does not react to the pointer, so it does not read as pressable");
assert.ok(/\.fslot-btn\{/.test(html) && /\.fslot-btn:hover\{/.test(html),
  ".fslot-btn is gone — the single-file dialogs would go back to three hand-drawn copies");
assert.ok((html.match(/class="fslot-btn"/g) ?? []).length >= 3,
  "a single-file dialog stopped using the shared button");
assert.ok(/\.fcell-btn\{/.test(html) && /class="fcell-btn"/.test(html),
  ".fcell-btn is gone — the passport column in a table of partners would go back to a plain grey pill");

/**
 * TAKING SOMETHING BACK OUT LOOKS THE SAME TOO.
 *
 * A bare red x the size of the text reads as a typo and is a 10px target, and a list of eight
 * partners became a column of warnings. `.rowx` is a quiet round button that only turns red under
 * the pointer. Checked the same way as the attach controls: every x that removes a row or a
 * document uses it.
 */
{
  // A typed x is not an icon: it inherits the font, sits off-centre and cannot be stroked. Every
  // one of these became the same SVG the rest of the app removes rows with.
  const typed = [...rendered.matchAll(/<span([^>]*)>&times;<\/span>/g)].map(m => m[1]);
  assert.deepEqual(typed, [],
    `${typed.length} remove button(s) still draw the x as a text character`);
  // Closing a PANEL is not removing a row from a list, so those two keep their own button.
  const CLOSERS = ["closeDocList", "closeHist"];
  const handDrawn = [...rendered.matchAll(/<span([^>]*onClick[^>]*)>\s*<svg[^>]*>\s*<path d="M18 6L6 18M6 6l12 12"/g)]
    .map(m => m[1])
    .filter(attrs => !/class="rowx"/.test(attrs))
    .filter(attrs => !CLOSERS.some(c => attrs.includes(c)));
  assert.deepEqual(handDrawn, [],
    `${handDrawn.length} remove button(s) draw the shared icon without the shared style`);
  for (const c of CLOSERS) assert.ok(html.includes(c), `"${c}" is excepted here but no longer exists`);
  assert.ok(/\.rowx:hover\{/.test(html), ".rowx no longer reacts to the pointer");
  assert.ok((html.match(/class="rowx"/g) ?? []).length >= 5,
    "a remove button stopped using the shared style");
}

// The narration is gone and has not come back.
assert.ok(!/Nothing attached yet/.test(rendered),
  "\"Nothing attached yet.\" is back — the empty box is the message, and a sentence beside it is a note about the form");

// Every exception still exists; a list nobody prunes is a list that stops meaning anything.
for (const k of Object.keys(NOT_A_FIELD)) {
  assert.ok(html.includes(k.replace("cl.", "cl.")), `"${k}" is listed as an exception but no longer appears in the console`);
}

console.log(`${inputs.length} file inputs · ${Object.keys(NOT_A_FIELD).length} named exceptions · the rest use the standard box`);
console.log("PASS: asking for a file looks the same wherever it is asked.");

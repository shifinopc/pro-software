/**
 * EVERY HELPER THE CONSOLE CALLS IS A HELPER THE CONSOLE HAS.
 *
 *   npx tsx scripts/console-helpers-check.ts
 *
 * The quotation composer kept a line that called `_qcNeedsShape9(...)` after the helper had been
 * removed — the setup shape moved from the line to the quotation, the per-line control went with
 * it, and the one line that SAVED the per-line value survived. Nothing caught it: the file parses
 * (a ReferenceError is a run-time event), nothing imports it, and the only report was a crash
 * email from the person using the Pipeline screen.
 *
 * So this reads the console's script island and compares what it CALLS against what it DECLARES.
 *
 * KNOWN is the handful declared in forms this scan cannot see — class methods, `window.x = ...`.
 * It is an allowlist rather than a cleverer parser on purpose: a regex that understands every way
 * JavaScript can name a function is a parser, and a parser is the thing that goes quietly wrong.
 * A new name appearing here is either a real dangling call or a ninth way to declare one, and
 * both are worth a person looking.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const html = readFileSync(join(import.meta.dirname, "..", "..", "index.html"), "utf8");

const at = html.indexOf("data-dc-script");
assert.ok(at > 0, "the console's script island is gone");
const open = html.indexOf(">", html.indexOf("data-props", at));
const body = html.slice(open + 1, html.lastIndexOf("</script>"));

/** `_name(` — but not `.name(`, which is a method on something else. */
const called = new Set([...body.matchAll(/(^|[^\w.$])(_[a-z][A-Za-z0-9_]*)\s*\(/g)].map(m => m[2]));
const declared = new Set([...body.matchAll(/(?:const|let|var|function)\s+(_[a-z][A-Za-z0-9_]*)/g)].map(m => m[1]));
/** A name used only as an argument is not a call site this cares about. */
const params = new Set([...body.matchAll(/\(\s*(_[a-z][A-Za-z0-9_]*)\s*[,)]/g)].map(m => m[1]));

/** Declared in a shape the scan above cannot see: class methods and window globals. */
const KNOWN = new Set([
  "_rememberedFilters", "_placeDropdowns", "_deb", "_reseedFast", "_announceErrors", "_crmReload",
  "_dmy9", "_loginWhy9",
]);

const missing = [...called].filter(n => !declared.has(n) && !params.has(n) && !KNOWN.has(n));

if (missing.length) {
  console.error(`FAIL: the console calls ${missing.length} helper(s) nothing declares:\n`);
  for (const n of missing) {
    // Name the line, because the useful thing is where the call is, not that there is one.
    const i = body.search(new RegExp(String.raw`(^|[^\w.$])` + n + String.raw`\s*\(`));
    const line = i < 0 ? 0 : body.slice(0, i).split("\n").length;
    console.error(`  ${n}  — first called around island line ${line}`);
  }
  console.error(`\nEither the helper was removed and a call site survived, or it is declared in a`);
  console.error(`way this scan cannot see — in which case add it to KNOWN in this file.`);
  process.exit(1);
}

for (const k of KNOWN) {
  assert.ok(body.includes(k), `"${k}" is in KNOWN but no longer appears in the console at all — drop it from the list`);
}

console.log(`${called.size} helpers called, ${declared.size} declared, ${KNOWN.size} known by other means`);
console.log("PASS: every helper the console calls is one it has.");

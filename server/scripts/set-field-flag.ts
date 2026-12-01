/**
 * TURN ONE SETTING ON ONE FIELD OF ONE FLOW.
 *
 *   npx tsx scripts/set-field-flag.ts --template "…" --step parent_docs --field prCard \
 *     --flag describe --value false
 *   …add --apply to write.
 *
 * The small change that is not adding or removing a field: an attachment that should not ask what
 * it is, a field that stops being required, a slot that takes one file rather than several.
 *
 * A NAMED LIST OF SETTINGS, not whatever is typed. A capture is read by the engine, the form and
 * the sheet, and a key none of them knows is a setting that looks applied and does nothing — the
 * worst of the three outcomes, because it is invisible. The list is short on purpose; add to it
 * when a setting earns its place, with the sentence saying what it does.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/db.js";

/** What each setting means, in the words of whoever will next wonder. */
const FLAGS: Record<string, string> = {
  describe: "false hides the note box beside an attachment — for a slot whose label already says what the document is",
  required: "false lets the step close without it",
  maxFiles: "the most files this slot takes; one, where the thing is one certificate",
  readOnly: "shown as the record rather than asked for again",
  placeholder: "the grey hint inside an empty box",
};

const arg = (k: string) => {
  const hit = process.argv.find(a => a.startsWith(`--${k}=`));
  if (hit) return hit.slice(k.length + 3);
  const i = process.argv.indexOf(`--${k}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const APPLY = process.argv.includes("--apply");
const TPL = arg("template"), STEP = arg("step"), FIELD = arg("field"), FLAG = arg("flag"), RAW = arg("value");
if (!TPL || !STEP || !FIELD || !FLAG || RAW === undefined) {
  console.error("Needs --template, --step, --field, --flag and --value.\n");
  console.error("Settings this knows:");
  for (const [k, why] of Object.entries(FLAGS)) console.error(`  ${k.padEnd(12)} ${why}`);
  process.exit(1);
}
if (!(FLAG in FLAGS)) {
  console.error(`"${FLAG}" is not a setting this knows. A key the engine, the form and the sheet all ignore`);
  console.error("is a setting that looks applied and does nothing. Known: " + Object.keys(FLAGS).join(", "));
  process.exit(1);
}
const value: any = RAW === "true" ? true : RAW === "false" ? false : (/^\d+$/.test(RAW) ? Number(RAW) : RAW);

const tpl = await prisma.workflowTemplate.findFirst({ where: { name: TPL } });
if (!tpl) { console.error(`No template named "${TPL}".`); process.exit(1); }
const g: any = JSON.parse(JSON.stringify(tpl.graph ?? {}));
const node = (g.nodes ?? []).find((n: any) => n.id === STEP);
if (!node) { console.error(`"${tpl.name}" has no step "${STEP}".`); process.exit(1); }
const cap = (node.config?.captures ?? []).find((c: any) => c?.var === FIELD);
if (!cap) { console.error(`"${node.label}" does not ask for "${FIELD}".`); process.exit(1); }

console.log(`"${tpl.name}" — "${node.label}" — "${cap.label}"\n`);
if (cap[FLAG] === value) { console.log(`Nothing to do — ${FLAG} is already ${JSON.stringify(value)}.\n`); process.exit(0); }
console.log(`  ${FLAG}: ${JSON.stringify(cap[FLAG])} → ${JSON.stringify(value)}`);
console.log(`  (${FLAGS[FLAG]})`);
cap[FLAG] = value;

if (!APPLY) { console.log("\ndry run — nothing written. Add --apply.\n"); process.exit(0); }

const stamp = new Date().toISOString().slice(0, 10).split("-").reverse().join("-");
const dir = join(import.meta.dirname, "..", "backups");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, `${tpl.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-before-${FIELD.toLowerCase()}-${FLAG}-${stamp}.json`),
  JSON.stringify(tpl.graph, null, 1));

await prisma.workflowTemplate.update({ where: { id: tpl.id }, data: { graph: g as any } });
const open = await prisma.workflowTask.updateMany({
  where: { nodeId: STEP, status: "active", instance: { templateId: tpl.id, status: "running" } },
  data: { captures: node.config?.captures ?? [] },
});
console.log(`\nwritten to "${tpl.name}" · ${open.count} open task(s) brought forward`);
await prisma.$disconnect();

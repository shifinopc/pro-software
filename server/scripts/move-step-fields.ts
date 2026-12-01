/**
 * MOVE A BLOCK OF FIELDS FROM ONE STEP TO ANOTHER, WITHIN ONE FLOW.
 *
 *   npx tsx scripts/move-step-fields.ts --template "…" \
 *     --from parent_docs --to acq_partners --fields prHolderName,prHolderId --first
 *   …add --apply to write.
 *
 * Not a copy: a field asked on two steps is asked twice, and the second asking is the one people
 * answer differently. So it leaves the step it came from.
 *
 * The ORDER is the point of most of these moves — who the holder is, then what they own, then who
 * the partners are — so --first puts the block at the top of the destination step rather than
 * appending it under questions it is meant to precede.
 *
 * Open tasks on BOTH steps are brought forward, because a task still asking for a field that has
 * moved would write an answer the flow no longer reads.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/db.js";
import { validateGraph } from "../src/workflow-validate.js";

const arg = (k: string) => {
  const hit = process.argv.find(a => a.startsWith(`--${k}=`));
  if (hit) return hit.slice(k.length + 3);
  const i = process.argv.indexOf(`--${k}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const APPLY = process.argv.includes("--apply");
const FIRST = process.argv.includes("--first");
const TPL = arg("template"), FROM = arg("from"), TO = arg("to"), FIELDS = arg("fields"), AFTER = arg("after");
if (!TPL || !FROM || !TO || !FIELDS) { console.error("Needs --template, --from, --to and --fields."); process.exit(1); }
const wanted = FIELDS.split(",").map(x => x.trim()).filter(Boolean);

const tpl = await prisma.workflowTemplate.findFirst({ where: { name: TPL } });
if (!tpl) { console.error(`No template named "${TPL}".`); process.exit(1); }
const g: any = JSON.parse(JSON.stringify(tpl.graph ?? {}));
const node = (id: string) => (g.nodes ?? []).find((n: any) => n.id === id);
const src = node(FROM), dst = node(TO);
if (!src) { console.error(`"${tpl.name}" has no step "${FROM}".`); process.exit(1); }
if (!dst) { console.error(`"${tpl.name}" has no step "${TO}".`); process.exit(1); }

const sCaps: any[] = src.config?.captures ?? [];
const dCaps: any[] = dst.config?.captures ?? [];
console.log(`"${tpl.name}"\n  "${src.label}" → "${dst.label}"\n`);

const taken: any[] = [];
for (const v of wanted) {
  const i = sCaps.findIndex(c => c?.var === v);
  if (i < 0) { console.error(`  !! "${src.label}" does not ask for "${v}"`); process.exit(1); }
  if (dCaps.some(c => c?.var === v)) { console.error(`  !! "${dst.label}" already asks for "${v}"`); process.exit(1); }
  taken.push(sCaps.splice(i, 1)[0]);
}
const at = FIRST ? 0 : (AFTER ? dCaps.findIndex(c => c?.var === AFTER) + 1 : dCaps.length);
dCaps.splice(at < 0 ? dCaps.length : at, 0, ...taken);
src.config = { ...(src.config ?? {}), captures: sCaps };
dst.config = { ...(dst.config ?? {}), captures: dCaps };

for (const c of taken) console.log(`  → "${c.label}" [${c.type}]`);
console.log(`\n  "${src.label}" now asks: ${sCaps.map((c: any) => c.label).join(" · ") || "(nothing)"}`);
console.log(`  "${dst.label}" now asks: ${dCaps.map((c: any) => c.label).join(" · ")}`);

const issues = validateGraph(g, tpl as any).filter(i => i.level === "error");
if (issues.length) {
  console.error("\nvalidator found an ERROR. Nothing written.");
  for (const i of issues) console.error(`  ${i.node ?? ""} — ${i.message}`);
  process.exit(1);
}
if (!APPLY) { console.log("\ndry run — nothing written. Add --apply.\n"); process.exit(0); }

const stamp = new Date().toISOString().slice(0, 10).split("-").reverse().join("-");
const dir = join(import.meta.dirname, "..", "backups");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, `${tpl.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-before-moving-fields-${stamp}.json`),
  JSON.stringify(tpl.graph, null, 1));

await prisma.workflowTemplate.update({ where: { id: tpl.id }, data: { graph: g as any } });
let moved = 0;
for (const n of [src, dst]) {
  const r = await prisma.workflowTask.updateMany({
    where: { nodeId: n.id, status: "active", instance: { templateId: tpl.id, status: "running" } },
    data: { captures: n.config?.captures ?? [] },
  });
  moved += r.count;
}
console.log(`\nwritten to "${tpl.name}" · ${moved} open task(s) brought forward`);
await prisma.$disconnect();

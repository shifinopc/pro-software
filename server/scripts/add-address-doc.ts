/**
 * THE COMPANY'S NATIONAL ADDRESS, WITH THE DOCUMENT THAT PROVES IT — on every flow that asks.
 *
 *   npx tsx scripts/add-address-doc.ts            # dry run
 *   npx tsx scripts/add-address-doc.ts --apply
 *
 * The address was a typed line. The registrar wants the SPL document, and the officer who has it
 * in hand had nowhere to put it: it ended up attached to whatever slot was nearest, or mailed, or
 * nowhere. A typed address and no document is a CR request that comes back.
 *
 * Every shape, in one pass, because this is not a per-shape decision — it is the same field on
 * the same step of twelve flows, and doing it one at a time is how eleven get it and one does not.
 *
 * No note box and one file: the label already says what the document is, and there is only ever
 * one of it. Optional, because the flows differ on when it is in hand and a required box nobody
 * can fill is a step nobody can finish.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/db.js";
import { validateGraph } from "../src/workflow-validate.js";

const APPLY = process.argv.includes("--apply");
const AFTER = "crCompanyAddress";
/**
 * `required: false` SAID OUT LOUD. A capture with no `required` key is REQUIRED — the form reads
 * a missing key as "yes", not as "unspecified" — so leaving it off to mean optional put a red
 * asterisk on a document the officer may not have yet, and a step nobody could finish without it.
 */
const FIELD = { var: "crCompanyAddressDoc", type: "files", label: "National address document", describe: false, maxFiles: 1, required: false };

const tpls = await prisma.workflowTemplate.findMany({ where: { retired: false } });
const stamp = new Date().toISOString().slice(0, 10).split("-").reverse().join("-");
const dir = join(import.meta.dirname, "..", "backups");
let changed = 0;

for (const tpl of tpls) {
  const g: any = JSON.parse(JSON.stringify(tpl.graph ?? {}));
  let touched: string[] = [];
  for (const n of (g.nodes ?? [])) {
    const caps: any[] = n.config?.captures ?? [];
    const at = caps.findIndex(c => c?.var === AFTER);
    if (at < 0) continue;
    const have = caps.find(c => c?.var === FIELD.var);
    if (have) {
      // Added before `required: false` was said out loud, so it asks for a document as a condition
      // of filing the CR. Corrected in place rather than left to a second script nobody runs.
      if (have.required === false) { touched.push(`${n.label ?? n.id} (already there)`); continue; }
      have.required = false;
      n.config = { ...(n.config ?? {}), captures: caps };
      touched.push(`${n.label ?? n.id} — no longer required`);
      continue;
    }
    caps.splice(at + 1, 0, { ...FIELD });
    n.config = { ...(n.config ?? {}), captures: caps };
    touched.push(`${n.label ?? n.id}`);
  }
  if (!touched.length) continue;
  const added = touched.filter(t => !t.endsWith("(already there)"));
  if (!added.length) { console.log(`  · ${tpl.name} — already has it`); continue; }
  console.log(`  + ${tpl.name} — on "${added.join('", "')}"`);
  changed++;
  const issues = validateGraph(g, tpl as any).filter(i => i.level === "error");
  if (issues.length) { console.error(`    !! ${issues.map(i => i.message).join("; ")}`); process.exit(1); }
  if (!APPLY) continue;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${tpl.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-before-address-doc-${stamp}.json`),
    JSON.stringify(tpl.graph, null, 1));
  await prisma.workflowTemplate.update({ where: { id: tpl.id }, data: { graph: g as any } });
  for (const n of (g.nodes ?? [])) {
    if (!(n.config?.captures ?? []).some((c: any) => c?.var === FIELD.var)) continue;
    await prisma.workflowTask.updateMany({
      where: { nodeId: n.id, status: "active", instance: { templateId: tpl.id, status: "running" } },
      data: { captures: n.config.captures },
    });
  }
}

if (!changed) { console.log("\nEvery flow that asks for the address already takes the document.\n"); process.exit(0); }
console.log(`\n${changed} flow(s) ${APPLY ? "updated" : "would change"}`);
if (!APPLY) console.log("dry run — nothing written. Add --apply.\n");
await prisma.$disconnect();

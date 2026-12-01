/**
 * THE PARENT COMPANY'S NAME, AT THE HEAD OF THE PARENT COMPANY'S DOCUMENTS.
 *
 *   npx tsx scripts/add-parent-name-field.ts            # dry run
 *   npx tsx scripts/add-parent-name-field.ts --apply
 *
 * "Ownership and parent company" opens with three attachment boxes — Company registration, MoA,
 * audit report — and never says whose. The officer attaching them knows; the person reading the
 * case six weeks later has to open a PDF to find out.
 *
 * The field used to live on "Partners and documents", directly above "Company name wanted for the
 * business", where it was the same answer twice over: the Saudi company is normally named after
 * its parent, so both boxes got the same words. It was removed from there, which was right, and
 * this is where it belongs — on the step that collects the parent's own papers, before them.
 *
 * Every shape has a parent: the firm acquires one, or the client already holds one. So it is
 * required, and it is asked once.
 *
 * Idempotent. The shape it replaces is written to server/backups as a file.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/db.js";
import { validateGraph } from "../src/workflow-validate.js";

const APPLY = process.argv.includes("--apply");
const TPL = process.argv.find(a => a.startsWith("--template="))?.slice(11) ?? "Business Setup";

const tpl = await prisma.workflowTemplate.findFirst({ where: { name: TPL } });
if (!tpl) { console.error(`No template named "${TPL}".`); process.exit(1); }

const g: any = JSON.parse(JSON.stringify(tpl.graph ?? {}));
const step = (g.nodes ?? []).find((n: any) => n.id === "parent_docs");
if (!step) { console.error('This template has no "Ownership and parent company" step.'); process.exit(1); }
const caps: any[] = Array.isArray(step.config?.captures) ? step.config.captures : [];

console.log(`"${tpl.name}" — ${tpl.active ? "ACTIVE" : "inactive"}\n`);

if (caps.some(c => c?.var === "parentCompanyName")) {
  console.log("Nothing to do — the step already asks for the parent company's name.\n");
  process.exit(0);
}

caps.unshift({
  var: "parentCompanyName", type: "text", label: "Parent company name", required: true,
});
step.config = { ...(step.config ?? {}), captures: caps };

console.log(`  + "Parent company name" added as the first question on "${step.label}"`);
console.log(`    the step now asks: ${caps.map((c: any) => c.label).join(" · ")}`);

// The shells are asked for right after the parent's papers and collect exactly what was asked
// for: a name, a CR and an MoA. Reported rather than changed — if it ever stops being true, the
// person running this should see it rather than have it quietly corrected.
const shells = caps.find(c => c?.var === "shellCompanies");
if (shells) {
  const cols = (shells.columns ?? []).map((c: any) => c.label).join(", ");
  const at = caps.indexOf(shells), audit = caps.findIndex(c => c?.var === "parentAuditDocs");
  console.log(`    shell companies: ${cols} — ${at === audit + 1 ? "directly after the audit report" : `!! ${at - audit} place(s) after the audit report`}`);
}

const issues = validateGraph(g, tpl as any);
if (issues.some(i => i.level === "error")) {
  console.error("\nvalidator found an ERROR. Nothing written.");
  for (const i of issues.filter(x => x.level === "error")) console.error(`  ${i.node ?? ""} — ${i.message}`);
  process.exit(1);
}

if (!APPLY) { console.log("\ndry run — nothing written. Add --apply.\n"); process.exit(0); }

const stamp = new Date().toISOString().slice(0, 10).split("-").reverse().join("-");
const dir = join(import.meta.dirname, "..", "backups");
mkdirSync(dir, { recursive: true });
const backup = join(dir, `${tpl.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-before-parent-name-${stamp}.json`);
writeFileSync(backup, JSON.stringify(tpl.graph, null, 1));
console.log(`\nkept the previous shape in ${backup}`);

await prisma.workflowTemplate.update({ where: { id: tpl.id }, data: { graph: g as any } });
console.log(`written to "${tpl.name}" (${tpl.id})`);
console.log("\nA task already open on that step keeps the fields it was created with — open the");
console.log("workflow in the Builder and save it to be offered the prompt that brings them forward.");
await prisma.$disconnect();

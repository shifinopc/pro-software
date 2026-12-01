/**
 * SHAPE 12's CR REQUEST ASKS WHAT THE CR APPLICATION ASKS FOR.
 *
 *   npx tsx scripts/gcc-cr-fields.ts            # dry run
 *   npx tsx scripts/gcc-cr-fields.ts --apply
 *
 * The managers go: they are collected at the Manager details step now, and a table asked twice is
 * a table answered twice, differently. They still reach the CR — the step keeps reading the same
 * variable, and the export sheet still carries them.
 *
 * What replaces them is the application's own shape. The trade name and its reservation ID are
 * SHOWN, not asked: they were settled with the Ministry two steps ago and the CR must match them
 * exactly. The GCC holder's name and ID are carried out of the holders table the same way — one
 * cell of row one — because a name retyped is a name that can differ from the card attached
 * earlier, and that is the difference a registrar finds and the firm does not.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/db.js";
import { validateGraph } from "../src/workflow-validate.js";

const APPLY = process.argv.includes("--apply");
const NEW = [
  { var: "crLocation", type: "text", label: "Location", required: true },
  { var: "crCompanyName", type: "text", label: "Name (as reserved)", required: true, readOnly: true, fromVar: "tradeNameApproved" },
  { var: "crReservationId", type: "text", label: "Reservation ID", required: true, readOnly: true, fromVar: "tradeNameRef" },
  { var: "crGccName", type: "text", label: "GCC person name", required: true, readOnly: true, fromVar: "gccHolders.0.name" },
  { var: "crGccId", type: "text", label: "GCC ID", required: true, readOnly: true, fromVar: "gccHolders.0.idNumber" },
  { var: "crCapital", type: "text", label: "Capital (SAR)", required: true },
  { var: "crMobile", type: "text", label: "Mobile", required: true },
  { var: "crEmail", type: "text", label: "Email", required: true },
];

const tpl = await prisma.workflowTemplate.findFirst({ where: { setupShape: "gcc_holder" } });
if (!tpl) { console.error("No template tagged gcc_holder."); process.exit(1); }
const g: any = JSON.parse(JSON.stringify(tpl.graph ?? {}));
const node = (g.nodes ?? []).find((n: any) => n.id === "cr_request");
if (!node) { console.error("This flow has no CR request step."); process.exit(1); }
let caps: any[] = node.config?.captures ?? [];

console.log(`"${tpl.name}" — "${node.label}"\n`);
const mi = caps.findIndex(c => c?.var === "crManagers");
if (mi >= 0) { console.log(`  − "${caps[mi].label}" — collected at Manager details now`); caps.splice(mi, 1); }
const add = NEW.filter(n => !caps.some(c => c?.var === n.var));
if (!add.length && mi < 0) { console.log("\nNothing to do.\n"); process.exit(0); }
caps = [...add, ...caps];
for (const c of add) console.log(`  + "${c.label}"${c.fromVar ? ` — shown, carried from ${c.fromVar}` : ""}`);
node.config = { ...(node.config ?? {}), captures: caps };
console.log(`\n  "${node.label}" now asks: ${caps.map((c: any) => c.label).join(" · ")}`);

const issues = validateGraph(g, tpl as any).filter(i => i.level === "error");
if (issues.length) { console.error("\nvalidator found an ERROR. Nothing written."); for (const i of issues) console.error(`  ${i.message}`); process.exit(1); }
if (!APPLY) { console.log("\ndry run — nothing written. Add --apply.\n"); process.exit(0); }

const stamp = new Date().toISOString().slice(0, 10).split("-").reverse().join("-");
const dir = join(import.meta.dirname, "..", "backups");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, `gcc-holder-before-cr-fields-${stamp}.json`), JSON.stringify(tpl.graph, null, 1));
await prisma.workflowTemplate.update({ where: { id: tpl.id }, data: { graph: g as any } });
const open = await prisma.workflowTask.updateMany({
  where: { nodeId: "cr_request", status: "active", instance: { templateId: tpl.id, status: "running" } },
  data: { captures: caps },
});
console.log(`\nwritten · ${open.count} open task(s) brought forward`);
await prisma.$disconnect();

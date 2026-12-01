/**
 * MANAGER DETAILS, ASKED BEFORE THE TRADE NAME IS RESERVED.
 *
 *   npx tsx scripts/add-manager-step.ts --template "…"
 *   …add --apply to write.
 *
 * The managers were collected at the CR request, which is late: who will manage the company is
 * settled when the deal is, and the officer lodging names with the Ministry already knows them.
 * Asked at the CR they are chased at the moment the CR is being filed.
 *
 * The CR step KEEPS its managers table. It is the same variable, so the CR step opens with these
 * answers already in it and the officer confirms rather than retypes — and the CR export sheet,
 * which the firm fills from, still carries the table where the client expects it.
 *
 * The table definition is COPIED from the CR step rather than written out here: two definitions
 * of the same table is two tables that drift, and the one people notice is the one on the sheet.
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
const TPL = arg("template");
const BEFORE = arg("before") ?? "tradename";
const ID = "managers";
if (!TPL) { console.error("Needs --template."); process.exit(1); }

const tpl = await prisma.workflowTemplate.findFirst({ where: { name: TPL } });
if (!tpl) { console.error(`No template named "${TPL}".`); process.exit(1); }
const g: any = JSON.parse(JSON.stringify(tpl.graph ?? {}));
g.nodes = Array.isArray(g.nodes) ? g.nodes : [];
g.edges = Array.isArray(g.edges) ? g.edges : [];

if (g.nodes.some((n: any) => n.id === ID)) { console.log("Nothing to do — the manager step is already on this flow.\n"); process.exit(0); }
const before = g.nodes.find((n: any) => n.id === BEFORE);
if (!before) { console.error(`"${tpl.name}" has no "${BEFORE}" step to sit in front of.`); process.exit(1); }

const crStep = g.nodes.find((n: any) => n.id === "cr_request");
const table = (crStep?.config?.captures ?? []).find((c: any) => c?.var === "crManagers");
if (!table) { console.error(`"${tpl.name}" has no managers table on its CR step to copy.`); process.exit(1); }

const node = {
  id: ID, type: "task", label: "Manager details",
  config: {
    assigneeRole: crStep.config?.assigneeRole ?? "pro_officer", slaHours: 48, ownScreen: true,
    whatToDo: "Record who will manage the company. These are carried through to the CR request.",
    instructions: "Who manages the company is settled when the deal is, and the CR cannot be filed without them. Collecting them now means the CR request is a filing rather than a chase.",
    captures: [JSON.parse(JSON.stringify(table))],
  },
};

// Whatever led INTO the step it precedes now leads here instead, and this leads there — so it
// sits in front of it rather than replacing what came before.
const incoming = g.edges.filter((e: any) => e.to === BEFORE);
if (!incoming.length) { console.error(`Nothing leads to "${BEFORE}", so there is no place in front of it.`); process.exit(1); }
g.nodes.push(node);
for (const e of incoming) e.to = ID;
g.edges.push({ from: ID, to: BEFORE });

const from = incoming.map((e: any) => `"${g.nodes.find((n: any) => n.id === e.from)?.label ?? e.from}"`).join(", ");
console.log(`"${tpl.name}"\n`);
console.log(`  + "${node.label}" sits after ${from}, and leads on to "${before.label}"`);
console.log(`    asks: ${table.label} — ${(table.columns ?? []).map((c: any) => c.label).join(" | ")}`);
console.log(`    the CR step keeps its copy and opens with these answers already in it`);

const issues = validateGraph(g, tpl as any).filter(i => i.level === "error");
if (issues.length) {
  console.error("\nvalidator found an ERROR. Nothing written.");
  for (const i of issues) console.error(`  ${i.node ?? ""} — ${i.message}`);
  process.exit(1);
}
console.log(`\nresult: ${g.nodes.length} nodes, ${g.edges.length} edges`);
if (!APPLY) { console.log("\ndry run — nothing written. Add --apply.\n"); process.exit(0); }

const stamp = new Date().toISOString().slice(0, 10).split("-").reverse().join("-");
const dir = join(import.meta.dirname, "..", "backups");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, `${tpl.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-before-manager-step-${stamp}.json`),
  JSON.stringify(tpl.graph, null, 1));
await prisma.workflowTemplate.update({ where: { id: tpl.id }, data: { graph: g as any } });
console.log(`\nwritten to "${tpl.name}"`);
await prisma.$disconnect();

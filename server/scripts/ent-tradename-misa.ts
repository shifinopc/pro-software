/**
 * SHAPE 13: THE RESERVATION IS RECORDED, NOT RUN — and the client's MISA licence with it.
 *
 *   npx tsx scripts/ent-tradename-misa.ts            # dry run
 *   npx tsx scripts/ent-tradename-misa.ts --apply
 *
 * The step was built for a reservation the firm LODGES: five candidate names, which one came
 * back, whether the fee is paid, and a rule holding the step shut until it is. On this shape the
 * client arrives with the licence already in hand and the name already settled — so all of that
 * is a form asking the officer to re-enact a process that happened without them.
 *
 * What is left is the record: the reserved name, its reservation ID, when it expires. The name
 * stops being a choice between candidates and becomes what it actually is, a name somebody types.
 *
 * The client's MISA licence is recorded here too, on the same screen, because it is the other
 * document they arrive holding and there is no MISA step on this shape to record it on.
 *
 * The fee rule goes with the fee: a rule naming a variable nothing asks for can never be
 * satisfied, and a step that cannot be completed is worse than one that asks too much.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/db.js";
import { validateGraph } from "../src/workflow-validate.js";

const APPLY = process.argv.includes("--apply");
const CAPS = [
  { var: "tradeNameApproved", type: "text", label: "Reserved name", required: true },
  { var: "tradeNameRef", type: "text", label: "Reservation number", required: true },
  { var: "tradeNameExpiry", type: "date", label: "Reservation expires", required: true },
  { var: "misaLicenceNo", type: "text", label: "MISA licence number", required: true },
  { var: "misaLicenceIssued", type: "date", label: "MISA issue date", required: true },
  { var: "misaLicenceExpiry", type: "date", label: "MISA expiry date", required: true },
  // The licence itself. Its number, dates and the document are one record, and splitting them
  // across two screens is how a case ends up with a number nobody can check against anything.
  { var: "misaLicenceDoc", type: "files", label: "MISA licence", required: true, describe: false, maxFiles: 1 },
];

const tpl = await prisma.workflowTemplate.findFirst({ where: { setupShape: "ent_client_misa" } });
if (!tpl) { console.error("No template tagged ent_client_misa."); process.exit(1); }
const g: any = JSON.parse(JSON.stringify(tpl.graph ?? {}));
const node = (g.nodes ?? []).find((n: any) => n.id === "tradename");
if (!node) { console.error("This flow has no trade name step."); process.exit(1); }

const was = (node.config?.captures ?? []).map((c: any) => c.label);
node.config = {
  ...(node.config ?? {}),
  captures: CAPS,
  rules: [],
  whatToDo: "Record the reserved trade name and the client's MISA licence.",
  instructions: "The client arrives with the name reserved and the licence in hand. Record both as they read on the documents — the CR request is filled from them, and the reservation clock runs off the expiry date.",
};
console.log(`"${tpl.name}" — "${node.label}"\n`);
console.log(`  was: ${was.join(" · ")}`);
console.log(`  now: ${CAPS.map(c => c.label).join(" · ")}`);
console.log(`  (the fee rule goes with the fee — a rule naming a variable nothing asks for can never be satisfied)`);

const issues = validateGraph(g, tpl as any).filter(i => i.level === "error");
if (issues.length) { console.error("\nvalidator found an ERROR. Nothing written."); for (const i of issues) console.error(`  ${i.message}`); process.exit(1); }
if (!APPLY) { console.log("\ndry run — nothing written. Add --apply.\n"); process.exit(0); }

const stamp = new Date().toISOString().slice(0, 10).split("-").reverse().join("-");
mkdirSync(join(import.meta.dirname, "..", "backups"), { recursive: true });
writeFileSync(join(import.meta.dirname, "..", "backups", `ent-client-misa-before-tradename-${stamp}.json`), JSON.stringify(tpl.graph, null, 1));
await prisma.workflowTemplate.update({ where: { id: tpl.id }, data: { graph: g as any } });
const open = await prisma.workflowTask.updateMany({
  where: { nodeId: "tradename", status: "active", instance: { templateId: tpl.id, status: "running" } },
  data: { captures: CAPS },
});
console.log(`\nwritten · ${open.count} open task(s) brought forward`);
await prisma.$disconnect();

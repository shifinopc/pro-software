/**
 * BANK ACCOUNT CREATION — a step after the portal credentials.
 *
 *   npx tsx scripts/add-bank-account-step.ts            # dry run
 *   npx tsx scripts/add-bank-account-step.ts --apply
 *
 * Not every setup opens a bank account, so the step asks that first and lets the officer close it
 * in one answer when it is not wanted. When it IS wanted, the work has four stages that only
 * happen in order — the request, the bank's PDF, the sign-in, the company user ID — and the step
 * cannot be completed until the last of them has actually happened.
 *
 * WHY THE GATE IS RULES RATHER THAN REQUIRED FIELDS. "Required" means an answer was given, and
 * "No" is an answer. A step that closes on "User ID received? No" is a step that records the work
 * as finished at the exact moment it is not — and the case moves on to the final invoice. The
 * rules below refuse the completion and say which answer is in the way, so the officer saves what
 * they have and comes back, which is what the trade name step already does for an unpaid fee.
 *
 * Each later question only appears once the one before it is Yes, so an officer who has not got
 * the PDF is not staring at two questions about what happens after it.
 *
 * Idempotent. The shape it replaces is written to server/backups as a file.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/db.js";
import { validateGraph } from "../src/workflow-validate.js";

const APPLY = process.argv.includes("--apply");
const TPL = process.argv.find(a => a.startsWith("--template="))?.slice(11) ?? "Business Setup";
const AFTER = "portal_creds";
const ID = "bank_account";

const node = {
  id: ID, type: "task", label: "Bank account",
  config: {
    assigneeRole: "pro_officer", slaHours: 120, ownScreen: true,
    whatToDo: "Open the company's bank account, or record that one is not needed.",
    instructions: "If the client is not opening an account with us, say so and close the step. Otherwise record the request, then each stage as it actually happens — the step will not close until the company user ID is in hand, because a case that moves on without it is a case nobody comes back to.",
    captures: [
      { var: "bankDecision", type: "select", label: "Bank account", options: "Create it,Not needed", required: true },
      { var: "bankRequestNo", type: "text", label: "Bank request number", required: true,
        showIf: { var: "bankDecision", equals: "Create it" } },
      { var: "bankRequestOn", type: "date", label: "Request date", required: true,
        showIf: { var: "bankDecision", equals: "Create it" } },
      { var: "bankPdf", type: "select", label: "PDF generated?", options: "Yes,No", required: true,
        showIf: { var: "bankDecision", equals: "Create it" } },
      // Each one appears only once the stage before it is done.
      { var: "bankSignIn", type: "select", label: "Sign-in completed?", options: "Yes,No", required: true,
        showIf: { var: "bankPdf", equals: "Yes" } },
      { var: "bankUserId", type: "select", label: "Company user ID received?", options: "Yes,No", required: true,
        showIf: { var: "bankSignIn", equals: "Yes" } },
    ],
    // What stops the step closing early. Each says which answer is in the way, in the officer's
    // own terms — a refusal nobody can act on is worse than none.
    rules: [
      { when: { var: "bankDecision", op: "eq", value: "Create it" },
        then: { var: "bankPdf", op: "eq", value: "Yes" },
        message: "The bank has not generated the PDF yet — save this and come back once it has." },
      { when: { var: "bankPdf", op: "eq", value: "Yes" },
        then: { var: "bankSignIn", op: "eq", value: "Yes" },
        message: "Sign-in is not complete yet — save this and come back once it is." },
      { when: { var: "bankSignIn", op: "eq", value: "Yes" },
        then: { var: "bankUserId", op: "eq", value: "Yes" },
        message: "The company user ID has not come through yet — save this and come back once it has." },
    ],
  },
};

const tpl = await prisma.workflowTemplate.findFirst({ where: { name: TPL } });
if (!tpl) { console.error(`No template named "${TPL}".`); process.exit(1); }

const g: any = JSON.parse(JSON.stringify(tpl.graph ?? {}));
g.nodes = Array.isArray(g.nodes) ? g.nodes : [];
g.edges = Array.isArray(g.edges) ? g.edges : [];
console.log(`"${tpl.name}" — ${g.nodes.length} nodes, ${g.edges.length} edges, ${tpl.active ? "ACTIVE" : "inactive"}\n`);

if (g.nodes.some((n: any) => n.id === ID)) { console.log("Nothing to do — the bank account step is already on this template.\n"); process.exit(0); }
const after = g.nodes.find((n: any) => n.id === AFTER);
if (!after) { console.error(`This template has no "${AFTER}" step to follow.`); process.exit(1); }

// Whatever the portal credentials led to, the bank step leads to instead — so it sits BETWEEN
// them rather than replacing the rest of the chain.
const onward = g.edges.filter((e: any) => e.from === AFTER);
if (!onward.length) { console.error(`"${AFTER}" leads nowhere, so there is nothing to sit in front of.`); process.exit(1); }
g.nodes.push(node);
for (const e of onward) e.from = ID;
g.edges.push({ from: AFTER, to: ID });

const names = onward.map((e: any) => `"${g.nodes.find((n: any) => n.id === e.to)?.label ?? e.to}"`).join(", ");
console.log(`  + "${node.label}" added after "${after.label}", and leads on to ${names}`);
console.log(`    asks: ${node.config.captures.map(c => c.label).join(" · ")}`);
console.log(`    and will not close while: ${node.config.rules.length} condition(s) are unmet`);

const issues = validateGraph(g, tpl as any);
console.log(`\nvalidator: ${issues.length ? `${issues.length} issue(s)` : "clean"}`);
for (const i of issues) console.log(`  ${i.level.toUpperCase()}  ${i.node ?? ""} — ${i.message}`);
if (issues.some(i => i.level === "error")) { console.error("\nThat includes an ERROR. Nothing written."); process.exit(1); }

console.log(`\nresult: ${g.nodes.length} nodes, ${g.edges.length} edges`);
if (!APPLY) { console.log("\ndry run — nothing written. Add --apply.\n"); process.exit(0); }

const stamp = new Date().toISOString().slice(0, 10).split("-").reverse().join("-");
const dir = join(import.meta.dirname, "..", "backups");
mkdirSync(dir, { recursive: true });
const backup = join(dir, `${tpl.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-before-bank-step-${stamp}.json`);
writeFileSync(backup, JSON.stringify(tpl.graph, null, 1));
console.log(`kept the previous shape in ${backup}`);

await prisma.workflowTemplate.update({ where: { id: tpl.id }, data: { graph: g as any } });
console.log(`written to "${tpl.name}" (${tpl.id})`);
console.log("\nA run already PAST the portal credentials will not meet this step — it was not there");
console.log("when they went by. Open the workflow in the Builder and save it to be offered the");
console.log("prompt that moves cases standing where the flow no longer leads.");
await prisma.$disconnect();

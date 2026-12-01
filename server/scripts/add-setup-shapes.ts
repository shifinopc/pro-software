/**
 * SIX SETUP SHAPES, NOT THREE — and the steps that follow from them.
 *
 *   npx tsx scripts/add-setup-shapes.ts            # dry run
 *   npx tsx scripts/add-setup-shapes.ts --apply
 *
 * The firm sells two facts crossed: who provides the PARENT company (the firm acquires one, or
 * the client already holds one) and who provides the SHELL companies (none, the client's own, or
 * formed by the firm). The template knew three of the six combinations.
 *
 * Three changes, each following from that:
 *
 *   1. "Partners and documents" runs for EVERY shape. It was skipped whenever the parent was the
 *      client's own, which also meant the parent company name — a field on that step — was never
 *      recorded for those setups at all. Every setup has partners and a parent to name.
 *   2. The shell NAME rows there are for shells the firm will FORM, so they appear only then.
 *   3. The shell DOCUMENT rows on "Ownership and parent company" — company name, CR, MoA — are
 *      for shells the client ALREADY HOLDS, so they appear only then. They used to appear for
 *      the shape where the firm forms the shells, which asks for the registration documents of
 *      companies that do not exist yet.
 *
 * Idempotent: it checks what it is about to change and says when there is nothing to do. The
 * shape it replaces is written to server/backups as a file — not as another template row, which
 * is read as a second workflow by anyone looking at the Builder.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/db.js";
import { validateGraph } from "../src/workflow-validate.js";

const APPLY = process.argv.includes("--apply");
const TPL = process.argv.find(a => a.startsWith("--template="))?.slice(11) ?? "Business Setup";

/** Shells the FIRM forms: named up front, before they exist. */
const FORMS_SHELLS = "trading,client_parent_shells_by_us";
/** Shells the CLIENT already holds: they have registration documents to collect. */
const HOLDS_SHELLS = "client_parent_and_shells,client_shells_parent_by_us";

const tpl = await prisma.workflowTemplate.findFirst({ where: { name: TPL } });
if (!tpl) { console.error(`No template named "${TPL}".`); process.exit(1); }

const g: any = JSON.parse(JSON.stringify(tpl.graph ?? {}));
g.nodes = Array.isArray(g.nodes) ? g.nodes : [];
g.edges = Array.isArray(g.edges) ? g.edges : [];
console.log(`"${tpl.name}" — ${g.nodes.length} nodes, ${g.edges.length} edges, ${tpl.active ? "ACTIVE" : "inactive"}\n`);

/**
 * Is this condition already the one we are about to write?
 *
 * Compared field by field, NOT by stringifying: MySQL stores JSON with its keys sorted, so the
 * condition comes back as {in, var} however it was written and a string comparison never matches.
 * That made the script re-apply its own work on every run and report changes it had not made.
 */
const sameCond = (cond: any, list: string) =>
  !!cond && cond.var === "setupKind" && String(cond.in ?? "") === list && cond.equals === undefined;

const node = (id: string) => g.nodes.find((n: any) => n.id === id);
const capture = (nodeId: string, varName: string) =>
  (node(nodeId)?.config?.captures ?? []).find((c: any) => c?.var === varName);

const changes: string[] = [];

// ── 1 · Partners and documents runs for every shape ────────────────────────────────────────────
{
  const d = node("d_parts");
  if (!d) {
    console.log('  · the "is a company being acquired or formed?" decision is already gone');
  } else {
    const partners = g.edges.filter((e: any) => e.from === "d_parts" && e.condition === "yes").map((e: any) => e.to);
    const target = partners[0] ?? "acq_partners";
    if (!node(target)) { console.error(`"${target}" does not exist, so there is nothing to route to.`); process.exit(1); }
    // Whatever led to the decision now leads straight to the step. The decision's own edges go
    // with it: its "else" skipped the partners step, which is the behaviour being removed.
    const incoming = g.edges.filter((e: any) => e.to === "d_parts");
    for (const e of incoming) e.to = target;
    g.edges = g.edges.filter((e: any) => e.from !== "d_parts");
    g.nodes = g.nodes.filter((n: any) => n.id !== "d_parts");
    changes.push(`"${String(d.label)}" removed — ${incoming.length} connection(s) now lead straight to "${node(target)?.label ?? target}", which every shape runs`);
  }
}

// ── 2 · shell NAMES: only where the firm forms them ───────────────────────────────────────────
{
  const cap = capture("acq_partners", "shellCompanyNames");
  if (!cap) {
    console.log('  !! "Partners and documents" has no shell-name rows to condition');
  } else if (sameCond(cap.showIf, FORMS_SHELLS)) {
    console.log("  · the shell-name rows already follow who forms the shells");
  } else {
    cap.showIf = { var: "setupKind", in: FORMS_SHELLS };
    changes.push(`"${cap.label}" on Partners and documents now appears for: ${FORMS_SHELLS.split(",").join(", ")}`);
  }
}

// ── 3 · shell DOCUMENTS: only where the client already holds them ─────────────────────────────
{
  const cap = capture("parent_docs", "shellCompanies");
  if (!cap) {
    console.log('  !! "Ownership and parent company" has no shell-document rows to condition');
  } else if (sameCond(cap.showIf, HOLDS_SHELLS)) {
    console.log("  · the shell-document rows already follow who holds the shells");
  } else {
    const was = JSON.stringify(cap.showIf);
    cap.showIf = { var: "setupKind", in: HOLDS_SHELLS };
    changes.push(`"${cap.label}" on Ownership and parent company now appears for: ${HOLDS_SHELLS.split(",").join(", ")} (was ${was})`);
  }
}

if (!changes.length) { console.log("\nNothing to do — this template already knows all six shapes.\n"); process.exit(0); }
for (const c of changes) console.log(`  + ${c}`);

const issues = validateGraph(g, tpl as any);
console.log(`\nvalidator: ${issues.length ? `${issues.length} issue(s)` : "clean"}`);
for (const i of issues) console.log(`  ${i.level.toUpperCase()}  ${i.node ?? ""} — ${i.message}`);
if (issues.some(i => i.level === "error")) { console.error("\nThat includes an ERROR. Nothing written."); process.exit(1); }

console.log(`\nresult: ${g.nodes.length} nodes, ${g.edges.length} edges`);
if (!APPLY) { console.log("\ndry run — nothing written. Add --apply.\n"); process.exit(0); }

const stamp = new Date().toISOString().slice(0, 10).split("-").reverse().join("-");
const dir = join(import.meta.dirname, "..", "backups");
mkdirSync(dir, { recursive: true });
const backup = join(dir, `${tpl.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-before-six-shapes-${stamp}.json`);
writeFileSync(backup, JSON.stringify(tpl.graph, null, 1));
console.log(`kept the previous shape in ${backup}`);

await prisma.workflowTemplate.update({ where: { id: tpl.id }, data: { graph: g as any } });
console.log(`written to "${tpl.name}" (${tpl.id})`);
console.log("\nRuns already past the partners step are unaffected; a run standing ON the decision that");
console.log("was removed is re-pointed by the Builder's own 'cases standing where the flow no longer");
console.log("leads' prompt — open the workflow and save it to be offered that.");
await prisma.$disconnect();

/**
 * THE SAME NAME, ASKED FOR TWICE.
 *
 *   npx tsx scripts/tidy-partners-step.ts            # dry run
 *   npx tsx scripts/tidy-partners-step.ts --apply
 *
 * "Partners and documents" asked for the PARENT COMPANY NAME and, directly under it, the COMPANY
 * NAME WANTED FOR THE BUSINESS — both required. The Saudi company is normally named after its
 * parent, so the officer typed the same words into both boxes and the step recorded one fact
 * twice. Nothing in the codebase ever read the parent one: it exists only in this template.
 *
 * The parent's name is still on file where it is authoritative — its own registration documents,
 * collected on "Ownership and parent company".
 *
 * And the name wanted stops being required. It is an intention at this stage: the name that
 * matters is settled later, at Trade name reservation, where up to five are lodged and the one
 * that comes back approved is required and carried into the MISA application. Demanding a final
 * answer before the Ministry has had a say is how "TBC" gets typed into a field other steps
 * read.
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
g.nodes = Array.isArray(g.nodes) ? g.nodes : [];
console.log(`"${tpl.name}" — ${g.nodes.length} nodes, ${tpl.active ? "ACTIVE" : "inactive"}\n`);

const step = g.nodes.find((n: any) => n.id === "acq_partners");
if (!step) { console.error('This template has no "Partners and documents" step.'); process.exit(1); }
const caps: any[] = Array.isArray(step.config?.captures) ? step.config.captures : [];

const changes: string[] = [];

// ── the duplicate goes ─────────────────────────────────────────────────────────────────────────
{
  const i = caps.findIndex(c => c?.var === "parentCompanyName");
  if (i < 0) console.log("  · the parent company name is already gone from this step");
  else {
    const [gone] = caps.splice(i, 1);
    changes.push(`"${gone.label}" removed from "${step.label}"`);
  }
}

// ── and the name wanted goes entirely ─────────────────────────────────────────────────────────
//
// It was made optional first, on the grounds that it is an intention at this stage. That was half
// the answer. The name that counts is settled at Trade name reservation, where five are lodged
// with the Ministry and the one that comes back approved is required, carried into the MISA
// application and compared against the reservation character by character. An optional box asking
// for a name weeks earlier collects a guess that nothing reads and that disagrees with the real
// answer the moment the Ministry refuses the first choice.
{
  const i = caps.findIndex(x => x?.var === "acqCompanyName");
  if (i < 0) console.log('  · this step no longer asks for a company name');
  else {
    const [gone] = caps.splice(i, 1);
    changes.push(`"${gone.label}" removed — the name is settled at Trade name reservation`);
  }
}

// ── and the questions run in the order the work does ──────────────────────────────────────────
//
// The shell companies sat between the partners and the company name, so the officer was asked for
// the shells of a business before naming the business. Name it, then name what sits under it.
//
// Safe to reorder: the shell rows are conditioned on the setup shape, which the RUN holds, not on
// a field above them. A condition that reads a FIELD is resolved in declaration order, so moving
// one above what it depends on would quietly blank it — none of these do.
{
  const want = ["acqPartners", "shellCompanyNames", "acqOtherDocs"];
  const rank = (c: any) => { const i = want.indexOf(String(c?.var)); return i < 0 ? want.length : i; };
  const before = caps.map(c => String(c?.var)).join(",");
  const sorted = caps.map((c, i) => ({ c, i })).sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i).map(x => x.c);
  if (sorted.map(c => String(c?.var)).join(",") === before) console.log("  \u00b7 the questions are already in order");
  else {
    caps.length = 0;
    caps.push(...sorted);
    changes.push(`asked in order: ${caps.map((c: any) => c.label).join(" \u00b7 ")}`);
  }
}


if (!changes.length) { console.log("\nNothing to do.\n"); process.exit(0); }
for (const c of changes) console.log(`  + ${c}`);
step.config = { ...(step.config ?? {}), captures: caps };

const issues = validateGraph(g, tpl as any);
console.log(`\nvalidator: ${issues.length ? `${issues.length} issue(s)` : "clean"}`);
for (const i of issues) console.log(`  ${i.level.toUpperCase()}  ${i.node ?? ""} — ${i.message}`);
if (issues.some(i => i.level === "error")) { console.error("\nThat includes an ERROR. Nothing written."); process.exit(1); }

console.log(`\n"${step.label}" now asks: ${caps.map((c: any) => `${c.label}${c.required === false ? "" : " *"}`).join(" · ")}`);
if (!APPLY) { console.log("\ndry run — nothing written. Add --apply.\n"); process.exit(0); }

const stamp = new Date().toISOString().slice(0, 10).split("-").reverse().join("-");
const dir = join(import.meta.dirname, "..", "backups");
mkdirSync(dir, { recursive: true });
const backup = join(dir, `${tpl.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-before-partners-tidy-${stamp}.json`);
writeFileSync(backup, JSON.stringify(tpl.graph, null, 1));
console.log(`kept the previous shape in ${backup}`);

await prisma.workflowTemplate.update({ where: { id: tpl.id }, data: { graph: g as any } });
console.log(`written to "${tpl.name}" (${tpl.id})`);
console.log("\nA task already open on this step keeps the fields it was created with — open the");
console.log("workflow in the Builder and save it to be offered the prompt that brings them forward.");
await prisma.$disconnect();

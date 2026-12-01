/**
 * THE PARENT AND THE SHELLS ARE NAMED ONCE, AND READ WHERE THE PAPERS ARE.
 *
 *   npx tsx scripts/wire-parent-and-shells.ts            # dry run
 *   npx tsx scripts/wire-parent-and-shells.ts --apply
 *
 * The structure is agreed on "Partners and documents": who the partners are, what the parent is
 * called, what the shells will be called. The documents turn up weeks later on "Ownership and
 * parent company". Between those two steps the names were being typed a second time — and two
 * lists of the same names disagree the first time anybody is interrupted, which is a shell with no
 * papers and papers with no shell.
 *
 * Three changes:
 *
 *   1. the parent company name goes back on "Partners and documents", where the structure is
 *      agreed. It was removed from there this morning because it sat directly above "Company name
 *      wanted for the business" and got the same words — so it goes at the TOP, away from it, and
 *      the name wanted stays optional and separate;
 *   2. "Ownership and parent company" SHOWS that name above the parent's documents rather than
 *      asking for it again — readOnly with `fromVar`, the same way the MISA step shows the
 *      approved trade name it must match;
 *   3. the shell table there is seeded from the names already given, leaving only the CR and the
 *      MoA to attach — and it now appears for every shape that HAS shells, including the one
 *      where the firm forms them. Their documents exist by the time this step is reached.
 *
 * Idempotent. The shape it replaces is written to server/backups as a file.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/db.js";
import { validateGraph } from "../src/workflow-validate.js";

const APPLY = process.argv.includes("--apply");
const TPL = process.argv.find(a => a.startsWith("--template="))?.slice(11) ?? "Business Setup";

/** Every shape with shells at all — whoever provides them, they end up with papers. */
const HAS_SHELLS = "trading,client_parent_and_shells,client_parent_shells_by_us,client_shells_parent_by_us";

const tpl = await prisma.workflowTemplate.findFirst({ where: { name: TPL } });
if (!tpl) { console.error(`No template named "${TPL}".`); process.exit(1); }

const g: any = JSON.parse(JSON.stringify(tpl.graph ?? {}));
const node = (id: string) => (g.nodes ?? []).find((n: any) => n.id === id);
const partners = node("acq_partners"), owners = node("parent_docs");
if (!partners || !owners) { console.error("This template has no partners / ownership step."); process.exit(1); }
const pcaps: any[] = partners.config?.captures ?? [];
const ocaps: any[] = owners.config?.captures ?? [];

console.log(`"${tpl.name}" — ${tpl.active ? "ACTIVE" : "inactive"}\n`);
const changes: string[] = [];

// ── 1 · the name is typed where the structure is agreed ───────────────────────────────────────
if (pcaps.some(c => c?.var === "parentCompanyName")) {
  console.log('  · "Partners and documents" already asks for the parent company name');
} else {
  // First, not beside "Company name wanted for the business": they are different questions and
  // standing next to each other is what made them look like one.
  pcaps.unshift({ var: "parentCompanyName", type: "text", label: "Parent company name", required: true });
  partners.config = { ...(partners.config ?? {}), captures: pcaps };
  changes.push(`"Parent company name" asked first on "${partners.label}"`);
}

// ── 2 · and read, not re-asked, where its documents are ───────────────────────────────────────
{
  const i = ocaps.findIndex(c => c?.var === "parentCompanyName");
  if (i >= 0) { ocaps.splice(i, 1); changes.push(`the typed copy removed from "${owners.label}"`); }
  if (ocaps.some(c => c?.var === "parentCompanyShown")) {
    console.log(`  · "${owners.label}" already shows the name it was given`);
  } else {
    ocaps.unshift({
      var: "parentCompanyShown", type: "text", label: "Parent company", required: true,
      fromVar: "parentCompanyName", readOnly: true,
    });
    changes.push(`"${owners.label}" now SHOWS the parent company name above its documents`);
  }
}

// ── 3 · the shells carry their names across, and appear wherever there are shells ─────────────
{
  const shells = ocaps.find(c => c?.var === "shellCompanies");
  if (!shells) console.log(`  !! "${owners.label}" has no shell table`);
  else {
    const cond = shells.showIf;
    if (!(cond?.var === "setupKind" && String(cond.in ?? "") === HAS_SHELLS)) {
      shells.showIf = { var: "setupKind", in: HAS_SHELLS };
      changes.push(`shell documents now appear for every shape with shells (${HAS_SHELLS.split(",").length} of them)`);
    }
    // The name column is CARRIED, not asked: the form shows it as the record rather than a box
    // inviting a second version of the same name. Only while it has one — a row added by hand
    // still types its own.
    const first = (shells.columns ?? [])[0];
    if (first && first.readOnly !== true) {
      first.readOnly = true;
      changes.push(`"${first.label}" on the shell table is shown rather than asked for`);
    }
    const col = first?.var ?? "name";
    const want = { var: "shellCompanyNames", column: "name", into: String(col) };
    // Field by field, NOT stringified: MySQL stores JSON with its keys sorted, so the object comes
    // back as {column, into, var} however it was written and a string comparison never matches.
    const sf = shells.seedFrom;
    if (sf && sf.var === want.var && String(sf.column ?? "") === want.column && String(sf.into ?? "") === want.into) {
      console.log("  · the shell rows already carry their names forward");
    } else {
      shells.seedFrom = want;
      changes.push(`shell rows seeded from the names given earlier — only ${(shells.columns ?? []).slice(1).map((x: any) => x.label).join(" and ")} left to attach`);
    }
  }
}

owners.config = { ...(owners.config ?? {}), captures: ocaps };

if (!changes.length) { console.log("\nNothing to do.\n"); process.exit(0); }
for (const c of changes) console.log(`  + ${c}`);
console.log(`\n  "${partners.label}" asks: ${pcaps.map((c: any) => c.label).join(" · ")}`);
console.log(`  "${owners.label}" asks: ${ocaps.map((c: any) => c.label).join(" · ")}`);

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
const backup = join(dir, `${tpl.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-before-parent-shell-wiring-${stamp}.json`);
writeFileSync(backup, JSON.stringify(tpl.graph, null, 1));
console.log(`\nkept the previous shape in ${backup}`);

await prisma.workflowTemplate.update({ where: { id: tpl.id }, data: { graph: g as any } });
console.log(`written to "${tpl.name}" (${tpl.id})`);
console.log("\nA run already PAST the partners step was never asked for the parent company name, so");
console.log("the ownership step will show it empty — type it there once for those cases.");
await prisma.$disconnect();

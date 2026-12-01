/**
 * A FIELD CANNOT CARRY FROM A QUESTION ITS OWN FLOW NEVER ASKS.
 *
 *   npx tsx scripts/tidy-dead-carries.ts            # dry run, every shape-tagged flow
 *   npx tsx scripts/tidy-dead-carries.ts --apply
 *
 * The shell table on "Ownership and parent company" seeds its rows from the names given earlier,
 * and its first column is shown rather than asked for, because by then the name is the record.
 * That is true where the FIRM forms the shells and names them when the structure is agreed.
 *
 * Where the CLIENT already holds them, nothing earlier asks for their names — so the seed can
 * never fire and the column has nothing to show. Pruning each shape into its own flow is what
 * made that visible: the condition that used to hide the field is gone, and what is left is a
 * carry from a question the flow does not contain.
 *
 * Left alone it is not broken, exactly — an empty carried cell asks, which is the rule everywhere
 * — but it is a lie in the chart: a reader sees a column marked as carried and goes looking for
 * the step it comes from. So where the source is not asked anywhere in that flow, the seed and
 * the flag come off, and the column is simply a question again.
 *
 * Idempotent. Each flow it changes is written to server/backups as a file first.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/db.js";

const APPLY = process.argv.includes("--apply");

const templates = await prisma.workflowTemplate.findMany({
  where: { setupShape: { not: null }, retired: false },
  select: { id: true, name: true, setupShape: true, graph: true },
});
if (!templates.length) { console.error("No shape-tagged templates."); process.exit(1); }

const stamp = new Date().toISOString().slice(0, 10).split("-").reverse().join("-");
const dir = join(import.meta.dirname, "..", "backups");
let touched = 0;

for (const t of templates) {
  const g: any = JSON.parse(JSON.stringify(t.graph ?? {}));
  const nodes: any[] = g.nodes ?? [];
  /** Every answer this flow collects anywhere — a carry can only come from one of these. */
  const asked = new Set<string>();
  for (const n of nodes) for (const c of (n.config?.captures ?? [])) if (c?.var) asked.add(String(c.var));

  const notes: string[] = [];
  for (const n of nodes) {
    for (const c of (n.config?.captures ?? [])) {
      if (c?.seedFrom?.var && !asked.has(String(c.seedFrom.var))) {
        notes.push(`"${c.label ?? c.var}" seeded from "${c.seedFrom.var}", which this flow never asks`);
        delete c.seedFrom;
        // The column was shown rather than asked because it arrived carried. Nothing carries it
        // here, so it goes back to being a question.
        for (const col of (c.columns ?? [])) if (col?.readOnly) { delete col.readOnly; notes.push(`  "${col.label ?? col.var}" is asked for rather than shown`); }
      }
      if (c?.readOnly && c?.fromVar && !asked.has(String(c.fromVar))) {
        notes.push(`"${c.label ?? c.var}" shown from "${c.fromVar}", which this flow never asks — asked for instead`);
        delete c.readOnly; delete c.fromVar;
      }
    }
  }

  if (!notes.length) { console.log(`  · ${String(t.setupShape).padEnd(28)} nothing carried from outside its own flow`); continue; }
  console.log(`  + ${String(t.setupShape).padEnd(28)} ${t.name}`);
  for (const n of notes) console.log(`      ${n}`);
  touched++;

  if (APPLY) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${t.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-before-dead-carries-${stamp}.json`),
      JSON.stringify(t.graph, null, 1));
    await prisma.workflowTemplate.update({ where: { id: t.id }, data: { graph: g as any } });
  }
}

if (!touched) { console.log("\nNothing to do.\n"); process.exit(0); }
if (!APPLY) console.log(`\ndry run — ${touched} flow(s) would change. Add --apply.\n`);
else console.log(`\n${touched} flow(s) updated.`);
await prisma.$disconnect();

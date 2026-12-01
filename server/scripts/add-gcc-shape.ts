/**
 * SHAPE 12 — a setup held by a GCC national.
 *
 *   npx tsx scripts/add-gcc-shape.ts            # dry run
 *   npx tsx scripts/add-gcc-shape.ts --apply
 *
 * A GCC citizen is treated as a Saudi owner, so — like a Premium Residency holder — they can own
 * the company outright. There is no foreign parent and nothing to acquire, which is why ONE shape
 * covers both the service company and the trading company: without a parent and its shells, the
 * two are the same work.
 *
 * Cloned from the Premium Residency service shape, which is already exactly that flow: no parent,
 * a table of holders, the reservation clock, the bank account step, the sheets that keep the
 * firm's own fields off the client's copy. What changes is WHO is recorded — a GCC national ID,
 * not a Premium Residency card — so the table and its column are renamed and the variable with
 * them, because a column called `card` holding a national ID is how a report ends up labelling it
 * wrongly for ever.
 *
 * Idempotent: if the shape already has a template this does nothing.
 */
import { prisma } from "../src/db.js";
import { validateGraph } from "../src/workflow-validate.js";

const APPLY = process.argv.includes("--apply");
const SHAPE = "gcc_holder";
const NAME = "Business Setup using GCC holder — service and trading company";
const FROM = "pr_service";

const have = await prisma.workflowTemplate.findFirst({ where: { OR: [{ setupShape: SHAPE }, { name: NAME }] } });
if (have) { console.log(`Nothing to do — "${have.name}" is already tagged ${SHAPE}.\n`); process.exit(0); }

const src = await prisma.workflowTemplate.findFirst({ where: { setupShape: FROM } });
if (!src) { console.error(`Nothing to clone — no template tagged "${FROM}".`); process.exit(1); }

const g: any = JSON.parse(JSON.stringify(src.graph ?? {}));
const notes: string[] = [];
for (const n of (g.nodes ?? [])) {
  for (const c of (n.config?.captures ?? [])) {
    if (c?.var !== "prHolders") continue;
    c.var = "gccHolders";
    c.label = "GCC holders";
    for (const col of (c.columns ?? [])) {
      if (col.var !== "card") continue;
      col.var = "nationalId";
      col.label = "GCC national ID";
    }
    notes.push(`"${n.label ?? n.id}" records GCC holders — Name | ID number | Date of birth | GCC national ID`);
  }
}
if (!notes.length) { console.error(`"${src.name}" has no holders table to rename — clone the wrong flow and shape 12 asks for a Premium Residency card.`); process.exit(1); }

const issues = validateGraph(g, src as any).filter(i => i.level === "error");
if (issues.length) { console.error("validator found an ERROR:\n  " + issues.map(i => i.message).join("\n  ")); process.exit(1); }

console.log(`+ ${NAME}`);
console.log(`    cloned from "${src.name}" · ${(g.nodes ?? []).length} nodes`);
for (const n of notes) console.log(`    · ${n}`);

if (!APPLY) { console.log("\ndry run — nothing written. Add --apply.\n"); process.exit(0); }
await prisma.workflowTemplate.create({
  data: {
    name: NAME, graph: g as any, setupShape: SHAPE,
    description: "Held by a GCC national, who owns the company outright. One shape for the service and the trading company: with no parent and no shells the two are the same work.",
    entityType: src.entityType, trigger: "manual", country: (src as any).country ?? null,
    active: true, version: 1,
  } as any,
});
console.log(`\ncreated. It is its own flow from here — edits reach no other shape.`);
await prisma.$disconnect();

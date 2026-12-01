/**
 * FIVE MORE SHAPES — a setup made under a Premium Residency holder.
 *
 *   npx tsx scripts/add-premium-resident-shapes.ts            # dry run
 *   npx tsx scripts/add-premium-resident-shapes.ts --apply
 *
 * A Saudi Premium Residency holder can own a company outright, so a setup built on one is the
 * same work as its foreign-parent equivalent minus the foreign parent — or, for the four trading
 * shapes, the same work with the parent and shells arranged exactly as they are today.
 *
 * Each is cloned from the shape it mirrors, so the five arrive already carrying everything today
 * settled: the reservation clock, the bank account step, the sheets that leave the firm's own
 * fields off the client's copy. From here they are separate flows and drift as the firm edits
 * them, which is the point of the split.
 *
 *   7  service company                          ← the service flow, with NO parent company at all
 *   8  trading, acquisition AND shells by us    ← mirrors formation and acquisition
 *   9  trading, client already has both         ← mirrors client-owned parent and shell company
 *  10  trading, client's parent, our shells     ← mirrors client-owned parent, shells by us
 *  11  trading, client's shells, our parent     ← mirrors client shells, parent by us
 *
 * SHAPE 7 LOSES THE PARENT, NOT THE OWNERS. The registration, articles and audit on the ownership
 * step are the PARENT's papers and there is no parent, so they go. Who ultimately owns the company
 * stays: a Premium Residency holder owning it IS the answer to that question, and the step is
 * where it is recorded.
 *
 * Idempotent: a shape that already has a template is left alone.
 */
import { prisma } from "../src/db.js";
import { validateGraph } from "../src/workflow-validate.js";

const APPLY = process.argv.includes("--apply");

/** key · label for the quotation · the shape it is cloned from · parent's own papers? */
const NEW: [string, string, string, boolean][] = [
  ["pr_service", "service company", "plain", false],
  ["pr_both_by_us", "trading — acquisition and shell company by us", "trading", true],
  ["pr_both_client", "trading — client already has both", "client_parent_and_shells", true],
  ["pr_parent_client_shells_by_us", "trading — client-owned parent, shell company by us", "client_parent_shells_by_us", true],
  ["pr_shells_client_parent_by_us", "trading — client-owned shell company, parent by us", "client_shells_parent_by_us", true],
];

/** The parent company's own papers — meaningless where there is no parent. */
const PARENT_FIELDS = ["parentCompanyName", "parentCrDocs", "parentMoaDocs", "parentAuditDocs"];

const made: string[] = [];
for (const [shape, label, from, keepParent] of NEW) {
  const name = `Business Setup using Premium Resident holder — ${label}`;
  const have = await prisma.workflowTemplate.findFirst({ where: { OR: [{ setupShape: shape }, { name }] } });
  if (have) { console.log(`  · ${shape.padEnd(32)} already has "${have.name}"`); continue; }

  const src = await prisma.workflowTemplate.findFirst({ where: { setupShape: from } });
  if (!src) { console.error(`  !! ${shape}: nothing to clone — no template tagged "${from}"`); process.exit(1); }

  const g: any = JSON.parse(JSON.stringify(src.graph ?? {}));
  const dropped: string[] = [];
  if (!keepParent) {
    for (const n of (g.nodes ?? [])) {
      const caps: any[] = n.config?.captures ?? [];
      if (!caps.length) continue;
      n.config.captures = caps.filter((c: any) => {
        if (!PARENT_FIELDS.includes(String(c?.var))) return true;
        dropped.push(`"${c.label ?? c.var}" on ${n.label ?? n.id}`);
        return false;
      });
    }
  }

  // A step whose name promises something it no longer asks for is how people stop reading names.
  if (!keepParent) {
    const owners = (g.nodes ?? []).find((n: any) => n.id === "parent_docs");
    if (owners && /parent/i.test(String(owners.label))) {
      dropped.push(`the step is called "Ownership" rather than "${owners.label}"`);
      owners.label = "Ownership";
    }
  }

  const issues = validateGraph(g, src as any).filter(i => i.level === "error");
  if (issues.length) {
    console.error(`  !! ${shape}: ${issues.map(i => i.message).join("; ")}`);
    process.exit(1);
  }

  console.log(`  + ${name}`);
  console.log(`      cloned from "${src.name}" · ${(g.nodes ?? []).length} nodes`);
  for (const d of dropped) console.log(`        − ${d} (there is no parent company on this shape)`);

  if (APPLY) {
    await prisma.workflowTemplate.create({
      data: {
        name, graph: g as any, setupShape: shape,
        description: `Premium Residency holder, ${label}. One of eleven shapes; edits here reach no other.`,
        entityType: src.entityType, trigger: "manual", country: (src as any).country ?? null,
        active: true, version: 1,
      } as any,
    });
  }
  made.push(name);
}

if (!made.length) { console.log("\nNothing to do — every Premium Residency shape already has its flow.\n"); process.exit(0); }
if (!APPLY) { console.log(`\ndry run — ${made.length} template(s) would be created. Add --apply.\n`); process.exit(0); }
console.log(`\n${made.length} template(s) created.`);
console.log("Nothing on them records the Premium Residency holder yet — that is a question about the");
console.log("firm's own process, not one a clone can answer.");
await prisma.$disconnect();

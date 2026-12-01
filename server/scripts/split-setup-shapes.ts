/**
 * ONE PRODUCT, SIX FLOWS — a template per shape of company setup.
 *
 *   npx tsx scripts/split-setup-shapes.ts            # dry run
 *   npx tsx scripts/split-setup-shapes.ts --apply
 *
 * The firm sells one product and six shapes of it: who provides the parent company, who provides
 * the shells. They shared one template and one chain of nineteen steps, with two fields switched
 * by `setupKind` — so every edit landed on all six. Three flows were signed off by running real
 * cases through them, and each later edit for a fourth quietly changed those three.
 *
 * So each shape gets its own template, cloned from the one they shared and PRUNED to itself:
 * a field that only applied to other shapes is removed outright rather than left behind a
 * condition that can never be true. What remains is a flow that reads as that shape's flow, and
 * an edit to it reaches nothing else.
 *
 * WHAT THIS COSTS, said plainly: a fix to something all six share — the reservation clock, the
 * bank account step — now has to be made six times. That is the price of the freeze, and it is
 * why the shared template is left in place rather than deleted: it is the fallback for a
 * quotation that named no shape, and the thing to copy from when a change really is common.
 *
 * Runs already under way are untouched. A case points at the template it started on, and that
 * template still exists with every step it had.
 *
 * Idempotent: a shape that already has its own template is left alone.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/db.js";
import { validateGraph } from "../src/workflow-validate.js";

const APPLY = process.argv.includes("--apply");
const SOURCE = process.argv.find(a => a.startsWith("--from="))?.slice(7) ?? "Business Setup";

/** The six, in the firm's own words. The key is what a quotation stores and a run carries. */
const SHAPES: [string, string][] = [
  ["service", "acquisition only"],
  ["trading", "company formation and acquisition"],
  ["plain", "client-owned parent company"],
  ["client_parent_and_shells", "client-owned parent company and shell company"],
  ["client_parent_shells_by_us", "client-owned parent company, shell company by us"],
  ["client_shells_parent_by_us", "client shell company, parent company by us"],
];

const src = await prisma.workflowTemplate.findFirst({ where: { name: SOURCE } });
if (!src) { console.error(`No template named "${SOURCE}".`); process.exit(1); }

/** Does a condition on `setupKind` hold for this shape? */
const holdsFor = (cond: any, shape: string) => {
  if (!cond || cond.var !== "setupKind") return null;      // not about the shape
  const list = cond.in == null ? null
    : (Array.isArray(cond.in) ? cond.in : String(cond.in).split(",")).map((x: any) => String(x).trim().toLowerCase());
  const want = String(cond.equals ?? "").trim().toLowerCase();
  return list ? list.includes(shape) : (want ? want === shape : true);
};

/** The shared flow, cut down to one shape. */
function pruneFor(graph: any, shape: string) {
  const g = JSON.parse(JSON.stringify(graph ?? {}));
  const dropped: string[] = [];
  const kept: string[] = [];

  g.nodes = (g.nodes ?? []).filter((n: any) => {
    const applies = holdsFor(n.config?.appliesIf, shape);
    if (applies === false) { dropped.push(`step "${n.label ?? n.id}"`); return false; }
    if (applies === true) { delete n.config.appliesIf; kept.push(`step "${n.label ?? n.id}"`); }
    return true;
  });

  for (const n of g.nodes) {
    const caps: any[] = n.config?.captures ?? [];
    if (!caps.length) continue;
    n.config.captures = caps.filter((c: any) => {
      const applies = holdsFor(c.showIf, shape);
      if (applies === false) { dropped.push(`"${c.label ?? c.var}" on ${n.label ?? n.id}`); return false; }
      // A condition that is now always true is noise, and noise in a chart is how a reader comes
      // to distrust the conditions that still mean something.
      if (applies === true) { delete c.showIf; kept.push(`"${c.label ?? c.var}" on ${n.label ?? n.id}`); }
      return true;
    });
    // A decision that branched on the shape has one answer now; left in place, it is a question
    // the chart asks and already knows.
    const branches: any[] = n.config?.branches ?? [];
    if (branches.some(b => b?.var === "setupKind")) {
      dropped.push(`!! "${n.label ?? n.id}" still BRANCHES on the shape — look at it by hand`);
    }
  }
  return { g, dropped, kept };
}

console.log(`"${src.name}" — ${((src.graph as any)?.nodes ?? []).length} nodes, ${src.active ? "ACTIVE" : "inactive"}\n`);

const made: string[] = [];
for (const [shape, label] of SHAPES) {
  const name = `${SOURCE} — ${label}`;
  const have = await prisma.workflowTemplate.findFirst({ where: { OR: [{ setupShape: shape }, { name }] } });
  if (have) { console.log(`  · ${shape.padEnd(28)} already has "${have.name}"`); continue; }

  const { g, dropped, kept } = pruneFor(src.graph, shape);
  const issues = validateGraph(g, src as any).filter(i => i.level === "error");
  if (issues.length) {
    console.error(`  !! ${shape}: pruning left errors — ${issues.map(i => i.message).join("; ")}`);
    process.exit(1);
  }
  console.log(`  + ${name}`);
  console.log(`      ${(g.nodes ?? []).length} nodes · dropped ${dropped.length} · unconditioned ${kept.length}`);
  for (const d of dropped) console.log(`        − ${d}`);
  for (const k of kept) console.log(`        = ${k} (now simply part of this flow)`);

  if (APPLY) {
    await prisma.workflowTemplate.create({
      data: {
        name, graph: g as any, setupShape: shape,
        description: `Business Setup — ${label}. One of six shapes; edits here reach no other.`,
        entityType: src.entityType, trigger: "manual", country: (src as any).country ?? null,
        active: true, version: 1,
      } as any,
    });
  }
  made.push(name);
}

if (!made.length) { console.log("\nNothing to do — every shape already has its own template.\n"); process.exit(0); }
if (!APPLY) { console.log(`\ndry run — ${made.length} template(s) would be created. Add --apply.\n`); process.exit(0); }

const stamp = new Date().toISOString().slice(0, 10).split("-").reverse().join("-");
const dir = join(import.meta.dirname, "..", "backups");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, `${SOURCE.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-shared-before-split-${stamp}.json`),
  JSON.stringify(src.graph, null, 1));

console.log(`\n${made.length} template(s) created. The shared "${src.name}" is left in place:`);
console.log("it is the fallback for a quotation that named no shape, the template every run already");
console.log("under way points at, and the thing to copy from when a change really is common to all six.");
await prisma.$disconnect();

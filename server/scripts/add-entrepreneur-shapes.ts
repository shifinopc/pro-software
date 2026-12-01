/**
 * SHAPES 13 AND 14 — a setup made on an Entrepreneur Licence.
 *
 *   npx tsx scripts/add-entrepreneur-shapes.ts            # dry run
 *   npx tsx scripts/add-entrepreneur-shapes.ts --apply
 *
 * An Entrepreneur Licence holder sets up a SERVICE company and there is no parent anywhere in it.
 * The two shapes differ in one thing only, and it is the thing that decides both the steps and
 * the money:
 *
 *   13  the client ALREADY HOLDS the MISA licence — there is nothing to apply for, so the setup
 *       runs trade name → CR, and the second payment falls when the CR is approved.
 *   14  the licence is ours to obtain — the MISA steps stay, and the second payment falls when
 *       the licence is approved, exactly as on every other MISA shape.
 *
 * So each is cloned from the flow that already has that shape rather than built: 13 from the GCC
 * holder flow, which is already "no MISA, pay on the CR", and 14 from the Premium Residency
 * service flow, which is already "MISA, pay on the licence". What changes is WHO is recorded —
 * an Entrepreneur Licence, not a residency card — so the table, its column and their variables
 * are renamed together. A column called `card` holding a licence number is how a report comes to
 * label it wrongly for ever.
 *
 * Idempotent: a shape that already has a template is left alone.
 */
import { prisma } from "../src/db.js";
import { validateGraph } from "../src/workflow-validate.js";

const APPLY = process.argv.includes("--apply");

/** key · name · cloned from · the holders table it renames */
const NEW: { shape: string; label: string; from: string; table: string; why: string }[] = [
  { shape: "ent_client_misa", label: "client already holds the MISA licence", from: "gcc_holder", table: "gccHolders",
    why: "No MISA steps, and the second payment falls on the CR." },
  { shape: "ent_misa_by_us", label: "MISA licence by us", from: "pr_service", table: "prHolders",
    why: "The MISA licence is ours to obtain, and the second payment falls on it." },
];
const TABLE = { var: "entHolders", label: "Entrepreneur Licence holders", col: "licence", colLabel: "Entrepreneur Licence" };

const made: string[] = [];
for (const n of NEW) {
  const name = `Business Setup on an Entrepreneur Licence — service company — ${n.label}`;
  const have = await prisma.workflowTemplate.findFirst({ where: { OR: [{ setupShape: n.shape }, { name }] } });
  if (have) { console.log(`  · ${n.shape.padEnd(18)} already has "${have.name}"`); continue; }

  const src = await prisma.workflowTemplate.findFirst({ where: { setupShape: n.from } });
  if (!src) { console.error(`  !! ${n.shape}: nothing to clone — no template tagged "${n.from}"`); process.exit(1); }

  const g: any = JSON.parse(JSON.stringify(src.graph ?? {}));
  let renamed = "";
  for (const node of (g.nodes ?? [])) {
    for (const c of (node.config?.captures ?? [])) {
      if (c?.var !== n.table) continue;
      c.var = TABLE.var;
      c.label = TABLE.label;
      for (const col of (c.columns ?? [])) {
        if (col.var !== "card" && col.var !== "nationalId") continue;
        col.var = TABLE.col;
        col.label = TABLE.colLabel;
      }
      renamed = `"${node.label ?? node.id}" records ${TABLE.label} — ${(c.columns ?? []).map((x: any) => x.label).join(" | ")}`;
    }
    // A field carried out of the old table points at a name that no longer exists.
    for (const c of (node.config?.captures ?? [])) {
      if (!c?.fromVar || !String(c.fromVar).startsWith(n.table + ".")) continue;
      c.fromVar = String(c.fromVar).replace(n.table + ".", TABLE.var + ".").replace(/\.(card|nationalId)$/, "." + TABLE.col);
      c.label = String(c.label).replace(/^GCC /, "Licence holder ").replace(/^Premium Residency /, "Licence holder ");
    }
  }
  if (!renamed) { console.error(`  !! ${n.shape}: "${src.name}" has no "${n.table}" table — the clone would ask for the wrong document`); process.exit(1); }

  const issues = validateGraph(g, src as any).filter(i => i.level === "error");
  if (issues.length) { console.error(`  !! ${n.shape}: ${issues.map(i => i.message).join("; ")}`); process.exit(1); }

  console.log(`  + ${name}`);
  console.log(`      cloned from "${src.name}" · ${(g.nodes ?? []).length} nodes`);
  console.log(`      ${renamed}`);
  console.log(`      ${n.why}`);

  if (APPLY) {
    await prisma.workflowTemplate.create({
      data: {
        name, graph: g as any, setupShape: n.shape,
        description: `Entrepreneur Licence, service company, no parent company. ${n.why}`,
        entityType: src.entityType, trigger: "manual", country: (src as any).country ?? null,
        active: true, version: 1,
      } as any,
    });
  }
  made.push(name);
}

if (!made.length) { console.log("\nNothing to do — both Entrepreneur Licence shapes already have their flows.\n"); process.exit(0); }
if (!APPLY) { console.log(`\ndry run — ${made.length} template(s) would be created. Add --apply.\n`); process.exit(0); }
console.log(`\n${made.length} template(s) created. Each is its own flow — edits reach no other shape.`);
await prisma.$disconnect();

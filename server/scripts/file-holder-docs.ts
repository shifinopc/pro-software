/**
 * THE HOLDER'S OWN LICENCE, FILED AND WATCHED.
 *
 *   npx tsx scripts/file-holder-docs.ts            # dry run
 *   npx tsx scripts/file-holder-docs.ts --apply
 *
 * A Premium Residency card and an Entrepreneur Licence are the documents the whole setup rests
 * on, and both expire. Collected in a table on the Ownership step they lived only on the workflow
 * run: not in Documents, not in any compliance count, and — the part that costs money — with no
 * expiry anybody watches. The company whose owner's residency lapsed finds out from the Ministry.
 *
 * Three things, because any one alone is useless:
 *   · the document types exist, as company documents with a 60-day warning;
 *   · the tables ask when the card expires, optionally — the flows are live and a required box
 *     added under somebody mid-step is a step they cannot finish;
 *   · each ROW files its own document, named for its holder, so two holders are two documents
 *     rather than one overwriting the other.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/db.js";

const APPLY = process.argv.includes("--apply");

/** the table · what each row IS · the authority that issues it */
const TABLES: { var: string; filesAs: string; authority: string; fileCol: string }[] = [
  { var: "prHolders", filesAs: "Premium Residency", authority: "Premium Residency Center", fileCol: "card" },
  { var: "entHolders", filesAs: "Entrepreneur Licence", authority: "Ministry of Investment (MISA)", fileCol: "licence" },
];
const EXPIRY = { var: "expires", flex: 1.1, type: "date", label: "Expires" };

for (const t of TABLES) {
  const have = await prisma.documentType.findFirst({ where: { name: t.filesAs } });
  if (have) { console.log(`  · document type "${t.filesAs}" exists`); continue; }
  console.log(`  + document type "${t.filesAs}" (company, 60-day warning, ${t.authority})`);
  if (APPLY) {
    await prisma.documentType.create({
      data: { name: t.filesAs, subjectKind: "company", leadDays: 60, authority: t.authority, country: "SA" } as any,
    });
  }
}

const tpls = await prisma.workflowTemplate.findMany({ where: { retired: false }, orderBy: { name: "asc" } });
const stamp = new Date().toISOString().slice(0, 10).split("-").reverse().join("-");
const dir = join(import.meta.dirname, "..", "backups");
let changed = 0;

for (const tpl of tpls) {
  const g: any = JSON.parse(JSON.stringify(tpl.graph ?? {}));
  const notes: string[] = [];
  for (const node of (g.nodes ?? [])) {
    for (const cap of (node.config?.captures ?? [])) {
      const rule = TABLES.find(t => t.var === cap?.var);
      if (!rule || String(cap.type) !== "rows") continue;
      const cols: any[] = cap.columns ?? [];
      if (!cols.some(c => c?.var === EXPIRY.var)) {
        cols.push({ ...EXPIRY });
        cap.columns = cols;
        notes.push(`"${cap.label}" on "${node.label}" asks when it expires`);
      }
      const want = { filesAs: rule.filesAs, nameCol: "name", numberCol: "idNumber", fileCol: rule.fileCol, expiryCol: EXPIRY.var };
      if (JSON.stringify(cap.rowsFileAs ?? {}) === JSON.stringify(want)) continue;
      cap.rowsFileAs = want;
      notes.push(`each row of "${cap.label}" is filed as a ${rule.filesAs}`);
    }
  }
  if (!notes.length) continue;
  console.log(`  + ${tpl.name}`);
  for (const n of notes) console.log(`      ${n}`);
  changed++;
  if (!APPLY) continue;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${tpl.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-before-holder-docs-${stamp}.json`),
    JSON.stringify(tpl.graph, null, 1));
  await prisma.workflowTemplate.update({ where: { id: tpl.id }, data: { graph: g as any } });
  for (const node of (g.nodes ?? [])) {
    if (!(node.config?.captures ?? []).some((c: any) => TABLES.some(t => t.var === c?.var))) continue;
    await prisma.workflowTask.updateMany({
      where: { nodeId: node.id, status: "active", instance: { templateId: tpl.id, status: "running" } },
      data: { captures: node.config.captures },
    });
  }
}

if (!changed) { console.log("\nEvery holder's licence is already filed and watched.\n"); process.exit(0); }
console.log(`\n${changed} flow(s) ${APPLY ? "updated" : "would change"}`);
if (!APPLY) console.log("dry run — nothing written. Add --apply.\n");
await prisma.$disconnect();

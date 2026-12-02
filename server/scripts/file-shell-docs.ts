/**
 * EVERY SHELL COMPANY'S REGISTRATION AND ARTICLES, FILED UNDER ITS OWN NAME.
 *
 *   npx tsx scripts/file-shell-docs.ts            # dry run
 *   npx tsx scripts/file-shell-docs.ts --apply
 *
 * A trading structure is the client plus two or three shell companies, and each shell arrives
 * with a registration and a set of articles. They were collected in a table on the ownership step
 * and stayed there: the client's Documents showed one CR, their own, while three more sat on a
 * workflow run. A request for "the group's registrations" meant opening the run and downloading
 * them one at a time.
 *
 * Filed per ROW and under the SHELL'S OWN NAME, not the client's. Filed under the client they
 * would collide with the client's own CR — same company, same type, one row — and the last write
 * would win, which on a Commercial Registration means a client's own certificate replaced by a
 * shell's.
 *
 * Two documents from one row, which is why `rowsFileAs` takes a list.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/db.js";

const APPLY = process.argv.includes("--apply");
const VAR = "shellCompanies";
const SPECS = [
  { filesAs: "Commercial Registration", nameCol: "name", fileCol: "cr" },
  { filesAs: "Articles of Association", nameCol: "name", fileCol: "moa" },
];

const tpls = await prisma.workflowTemplate.findMany({ where: { retired: false }, orderBy: { name: "asc" } });
const stamp = new Date().toISOString().slice(0, 10).split("-").reverse().join("-");
const dir = join(import.meta.dirname, "..", "backups");
let changed = 0;

for (const tpl of tpls) {
  const g: any = JSON.parse(JSON.stringify(tpl.graph ?? {}));
  const notes: string[] = [];
  for (const node of (g.nodes ?? [])) {
    for (const cap of (node.config?.captures ?? [])) {
      if (cap?.var !== VAR || String(cap.type) !== "rows") continue;
      const cols = new Set(((cap.columns ?? []) as any[]).map(c => c?.var));
      // The table that only lists NAMES is the one where the structure is agreed; the documents
      // are collected on the later one. Tagging the first would file empty rows.
      const want = SPECS.filter(sp => cols.has(sp.fileCol));
      if (!want.length) continue;
      if (JSON.stringify(cap.rowsFileAs ?? null) === JSON.stringify(want)) continue;
      cap.rowsFileAs = want;
      notes.push(`"${cap.label}" on "${node.label}" files ${want.map(w => w.filesAs).join(" and ")} per shell company`);
    }
  }
  if (!notes.length) continue;
  console.log(`  + ${tpl.name}`);
  for (const n of notes) console.log(`      ${n}`);
  changed++;
  if (!APPLY) continue;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${tpl.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-before-shell-docs-${stamp}.json`),
    JSON.stringify(tpl.graph, null, 1));
  await prisma.workflowTemplate.update({ where: { id: tpl.id }, data: { graph: g as any } });
  for (const node of (g.nodes ?? [])) {
    if (!(node.config?.captures ?? []).some((c: any) => c?.var === VAR)) continue;
    await prisma.workflowTask.updateMany({
      where: { nodeId: node.id, status: "active", instance: { templateId: tpl.id, status: "running" } },
      data: { captures: node.config.captures },
    });
  }
}

if (!changed) { console.log("\nEvery shell company's papers are already filed under its own name.\n"); process.exit(0); }
console.log(`\n${changed} flow(s) ${APPLY ? "updated" : "would change"}`);
if (!APPLY) console.log("dry run — nothing written. Add --apply.\n");
await prisma.$disconnect();

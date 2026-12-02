/**
 * THE PARENT COMPANY'S OWN PAPERS, FILED UNDER THE PARENT'S NAME.
 *
 *   npx tsx scripts/file-parent-docs.ts            # dry run
 *   npx tsx scripts/file-parent-docs.ts --apply
 *
 * On a setup with a foreign parent, three of the documents on the ownership step belong to a
 * company that is not the client: the parent's registration, its articles and its audited
 * accounts. The Ministry asks for all three, the firm collects all three, and all three stayed on
 * the workflow run — so a client's Documents showed nothing of the company that owns them.
 *
 * Filed under the PARENT'S name. Under the client's they collide with the client's own
 * registration and articles — same company, same type, one row — and the last write wins, which
 * on a Commercial Registration means a client's certificate replaced by its parent's. The name is
 * on the same step, in the field the officer typed it into.
 *
 * The audit report needs a type of its own: it is not a licence, it does not expire on a date
 * anybody renews, and filing it as "Articles of Association" would make two different documents
 * one.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/db.js";

const APPLY = process.argv.includes("--apply");
const PERSON = "parentCompanyName";
const RULES: { field: string; filesAs: string }[] = [
  { field: "parentCrDocs", filesAs: "Commercial Registration" },
  { field: "parentMoaDocs", filesAs: "Articles of Association" },
  { field: "parentAuditDocs", filesAs: "Audit Report" },
];

const audit = await prisma.documentType.findFirst({ where: { name: "Audit Report" } });
if (audit) console.log(`  · document type "Audit Report" exists`);
else {
  console.log(`  + document type "Audit Report" (company, no renewal date — it is a statement, not a licence)`);
  if (APPLY) {
    await prisma.documentType.create({
      data: { name: "Audit Report", subjectKind: "company", neverExpires: true, leadDays: 30, country: "SA" } as any,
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
    const caps: any[] = node.config?.captures ?? [];
    // Only where the step also knows the parent's NAME. Without it every parent's papers would be
    // filed under the client, which is the collision this exists to avoid.
    const named = caps.some(c => c?.var === PERSON) || (g.nodes ?? []).some((n: any) =>
      (n.config?.captures ?? []).some((c: any) => c?.var === PERSON));
    if (!named) continue;
    for (const cap of caps) {
      const rule = RULES.find(r => r.field === cap?.var);
      if (!rule || String(cap.type) !== "files") continue;
      if (cap.filesAs === rule.filesAs && cap.personVar === PERSON) continue;
      cap.filesAs = rule.filesAs;
      cap.personVar = PERSON;
      notes.push(`"${cap.label}" on "${node.label}" is filed as ${rule.filesAs}, under the parent's name`);
    }
  }
  if (!notes.length) continue;
  console.log(`  + ${tpl.name}`);
  for (const n of notes) console.log(`      ${n}`);
  changed++;
  if (!APPLY) continue;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${tpl.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-before-parent-docs-${stamp}.json`),
    JSON.stringify(tpl.graph, null, 1));
  await prisma.workflowTemplate.update({ where: { id: tpl.id }, data: { graph: g as any } });
  for (const node of (g.nodes ?? [])) {
    if (!(node.config?.captures ?? []).some((c: any) => RULES.some(r => r.field === c?.var))) continue;
    await prisma.workflowTask.updateMany({
      where: { nodeId: node.id, status: "active", instance: { templateId: tpl.id, status: "running" } },
      data: { captures: node.config.captures },
    });
  }
}

if (!changed) { console.log("\nEvery parent company's papers are already filed under its own name.\n"); process.exit(0); }
console.log(`\n${changed} flow(s) ${APPLY ? "updated" : "would change"}`);
if (!APPLY) console.log("dry run — nothing written. Add --apply.\n");
await prisma.$disconnect();

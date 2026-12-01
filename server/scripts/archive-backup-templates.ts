/**
 * A WORKFLOW BACKUP IS A FILE, NOT A SECOND WORKFLOW.
 *
 *   npx tsx scripts/archive-backup-templates.ts            # dry run
 *   npx tsx scripts/archive-backup-templates.ts --apply
 *
 * Earlier patch scripts kept the shape they replaced as a dated INACTIVE template row, copying the
 * convention they found in the database. The Workflow Builder lists every template, so each backup
 * appeared directly under the workflow it was a copy of — and the obvious reading of two Business
 * Setups is that somebody has built a second flow. Somebody read it that way.
 *
 * This writes each one to server/backups as JSON and removes the row. Only rows whose name marks
 * them as a backup ("— before …") and that are INACTIVE: an active template is somebody's live
 * process whatever it is called.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/db.js";

const APPLY = process.argv.includes("--apply");
const dir = join(import.meta.dirname, "..", "backups");

const rows = await prisma.workflowTemplate.findMany({
  where: { name: { contains: "— before" }, active: false },
  select: { id: true, name: true, graph: true },
});
if (!rows.length) { console.log("No backup template rows — the Builder lists only real workflows."); process.exit(0); }

mkdirSync(dir, { recursive: true });
for (const r of rows) {
  const nodes = ((r.graph as any)?.nodes ?? []).length;
  const file = join(dir, `${r.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}.json`);
  if (APPLY) writeFileSync(file, JSON.stringify(r.graph, null, 1));
  console.log(`${APPLY ? "saved" : "would save"}  ${r.name}  (${nodes} nodes) → ${file}`);
}
// A run still pointing at one of these would lose its template, so they are left alone and named.
const held = await prisma.workflowInstance.findMany({ where: { templateId: { in: rows.map(r => r.id) } }, select: { templateId: true } });
const busy = new Set(held.map(h => h.templateId));
for (const r of rows) if (busy.has(r.id)) console.log(`!! kept "${r.name}" — cases still point at it`);
const removable = rows.filter(r => !busy.has(r.id)).map(r => r.id);

if (!APPLY) { console.log(`\ndry run — ${removable.length} row(s) would be removed. Add --apply.`); process.exit(0); }
const del = await prisma.workflowTemplate.deleteMany({ where: { id: { in: removable } } });
console.log(`removed ${del.count} backup row(s) from the Workflow Builder`);
await prisma.$disconnect();

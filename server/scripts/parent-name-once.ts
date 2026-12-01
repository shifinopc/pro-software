/**
 * THE PARENT COMPANY IS NAMED WHERE ITS PAPERS ARE COLLECTED, AND NOWHERE ELSE.
 *
 *   npx tsx scripts/parent-name-once.ts            # dry run
 *   npx tsx scripts/parent-name-once.ts --apply
 *
 * It has moved twice today, which is worth writing down so it does not move a third time.
 *
 * It began on "Partners and documents", directly above "Company name wanted for the business",
 * where it got the same words — the Saudi company is normally named after its parent — and was
 * removed as a duplicate. It went onto "Ownership and parent company", at the head of the
 * documents it belongs to. Then it went BACK to Partners, with the ownership step showing it
 * read-only, so the structure was agreed in one place.
 *
 * A real case settled it. A client-owned-parent setup reached Partners and was asked to name a
 * company whose papers the next step collects — and for the shapes where the firm ACQUIRES the
 * parent, nobody knows its name at that point: the target has not been agreed yet. The step that
 * collects the parent's registration is the only place in the flow where the parent exists for
 * every shape.
 *
 * So: asked once, on "Ownership and parent company", as an ordinary field. No carrying, no
 * read-only copy, nothing to go stale. What was already recorded keeps its value — the variable
 * is the same one.
 *
 * Idempotent. The shape it replaces is written to server/backups as a file.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/db.js";
import { validateGraph } from "../src/workflow-validate.js";

const APPLY = process.argv.includes("--apply");
const TPL = process.argv.find(a => a.startsWith("--template="))?.slice(11) ?? "Business Setup";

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

// ── off the step where the parent may not exist yet ───────────────────────────────────────────
{
  const i = pcaps.findIndex(c => c?.var === "parentCompanyName");
  if (i < 0) console.log('  · "Partners and documents" no longer asks for it');
  else {
    pcaps.splice(i, 1);
    partners.config = { ...(partners.config ?? {}), captures: pcaps };
    changes.push(`"Parent company name" removed from "${partners.label}" — on an acquisition there is nothing to name yet`);
  }
}

// ── and asked plainly where its documents are ─────────────────────────────────────────────────
{
  const shownAt = ocaps.findIndex(c => c?.var === "parentCompanyShown");
  const already = ocaps.findIndex(c => c?.var === "parentCompanyName");
  const field = { var: "parentCompanyName", type: "text", label: "Parent company name", required: true };
  if (shownAt >= 0) {
    // The read-only copy becomes the question itself, in the same place.
    ocaps.splice(shownAt, 1, field);
    changes.push(`"${owners.label}" asks for the parent company name instead of showing a copy of it`);
  } else if (already < 0) {
    ocaps.unshift(field);
    changes.push(`"Parent company name" added as the first question on "${owners.label}"`);
  } else {
    console.log(`  · "${owners.label}" already asks for it`);
  }
  owners.config = { ...(owners.config ?? {}), captures: ocaps };
}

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
const backup = join(dir, `${tpl.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-before-parent-name-once-${stamp}.json`);
writeFileSync(backup, JSON.stringify(tpl.graph, null, 1));
console.log(`\nkept the previous shape in ${backup}`);

await prisma.workflowTemplate.update({ where: { id: tpl.id }, data: { graph: g as any } });
console.log(`written to "${tpl.name}" (${tpl.id})`);

// A name already recorded keeps its value: it is the same variable, so the field opens filled in.
const held = await prisma.workflowInstance.findMany({
  where: { templateId: tpl.id, status: "running" },
  select: { title: true, variables: true },
});
const named = held.filter(h => String((h.variables as any)?.parentCompanyName ?? "").trim());
console.log(named.length
  ? `\n${named.length} running case(s) already hold a parent company name and will open with it: ${named.map(h => h.title).join(", ")}`
  : "\nNo running case holds a parent company name yet — each will be asked once, on the ownership step.");
await prisma.$disconnect();

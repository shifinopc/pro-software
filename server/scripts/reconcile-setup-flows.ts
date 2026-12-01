/**
 * THE SIX FLOWS, AS THEY ARE MEANT TO BE.
 *
 *   npx tsx scripts/reconcile-setup-flows.ts            # dry run — says what differs
 *   npx tsx scripts/reconcile-setup-flows.ts --apply
 *
 * Every other script here does ONE edit and is run by hand, which is right while a flow is being
 * worked out — and wrong as a way to get a second database into the same state. Live had the code
 * from every change and the template edits from most of them: two scripts were never run there, so
 * five of its six flows still asked for a parent company name the local ones had dropped, and all
 * six still asked for a company name the Ministry settles later.
 *
 * So this says what the flows should ASK, and makes it so. It is the only script here that is
 * safe to run anywhere: a database already in that state reports nothing and changes nothing.
 *
 * It does not touch the SHAPE of a flow — which steps exist, what leads where. Those are
 * decisions, made one at a time with drop-step and the rest, and a script that quietly re-added a
 * step somebody had removed would be the opposite of this one's point.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/db.js";

const APPLY = process.argv.includes("--apply");

/** Fields that must NOT be on the partners step, and why. */
const OFF_PARTNERS: Record<string, string> = {
  acqCompanyName: "the name is settled at Trade name reservation, where the Ministry approves one",
};
/**
 * …except where the firm is BUYING the parent and agrees the target when the structure is: there
 * it is named up front, and the ownership step confirms it against the registration.
 */
const PARENT_ON_PARTNERS = new Set(["client_shells_parent_by_us", "pr_shells_client_parent_by_us", "pr_both_by_us"]);
/**
 * And shapes with no parent at all. A Premium Residency holder can own the company outright, so
 * the service shape has nothing to name — adding the field back would be this script "fixing" a
 * flow into asking for a company that does not exist.
 */
const NO_PARENT = new Set(["pr_service", "pr_both_by_us"]);

const templates = await prisma.workflowTemplate.findMany({
  where: { OR: [{ setupShape: { not: null } }, { name: "Business Setup" }], retired: false },
  select: { id: true, name: true, setupShape: true, graph: true },
});
if (!templates.length) { console.error("No Business Setup templates."); process.exit(1); }

const stamp = new Date().toISOString().slice(0, 10).split("-").reverse().join("-");
const dir = join(import.meta.dirname, "..", "backups");
let changed = 0;

for (const t of templates) {
  const shape = String(t.setupShape ?? "");
  const g: any = JSON.parse(JSON.stringify(t.graph ?? {}));
  const node = (id: string) => (g.nodes ?? []).find((n: any) => n.id === id);
  const notes: string[] = [];

  // ── the partners step asks about the structure, not about names settled elsewhere ───────────
  const partners = node("acq_partners");
  if (partners) {
    const caps: any[] = partners.config?.captures ?? [];
    for (const [v, why] of Object.entries(OFF_PARTNERS)) {
      const i = caps.findIndex(c => c?.var === v);
      if (i >= 0) { notes.push(`− "${caps[i].label}" from Partners — ${why}`); caps.splice(i, 1); }
    }
    // The parent is named where its papers are collected, except on the one flow that agrees it
    // up front: there the firm is buying it, and the target is settled when the structure is.
    const pi = caps.findIndex(c => c?.var === "parentCompanyName");
    if (pi >= 0 && !PARENT_ON_PARTNERS.has(shape)) {
      notes.push(`− "${caps[pi].label}" from Partners — on this shape it is named where its registration is collected`);
      caps.splice(pi, 1);
    }
    if (pi < 0 && PARENT_ON_PARTNERS.has(shape)) {
      caps.unshift({ var: "parentCompanyName", type: "text", label: "Parent company name", required: true });
      notes.push(`+ "Parent company name" on Partners — this flow agrees the target up front`);
    }
    partners.config = { ...(partners.config ?? {}), captures: caps };
  }

  // ── the ownership step asks for the parent plainly, not through a copy of itself ────────────
  const owners = node("parent_docs");
  if (owners && !NO_PARENT.has(shape)) {
    const caps: any[] = owners.config?.captures ?? [];
    const si = caps.findIndex(c => c?.var === "parentCompanyShown");
    if (si >= 0) {
      caps.splice(si, 1, { var: "parentCompanyName", type: "text", label: "Parent company name", required: true });
      notes.push(`= Ownership asks for the parent company name instead of showing a read-only copy`);
    } else if (!caps.some(c => c?.var === "parentCompanyName")) {
      caps.unshift({ var: "parentCompanyName", type: "text", label: "Parent company name", required: true });
      notes.push(`+ "Parent company name" on Ownership`);
    }
    owners.config = { ...(owners.config ?? {}), captures: caps };
  }

  if (!notes.length) { console.log(`  · ${(shape || "(shared)").padEnd(28)} as it should be`); continue; }
  console.log(`  + ${(shape || "(shared)").padEnd(28)} ${t.name}`);
  for (const n of notes) console.log(`      ${n}`);
  changed++;

  if (APPLY) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${t.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-before-reconcile-${stamp}.json`),
      JSON.stringify(t.graph, null, 1));
    await prisma.workflowTemplate.update({ where: { id: t.id }, data: { graph: g as any } });
    // An open task keeps its own questions until it is brought forward; that is the contract
    // everywhere else, and this is the moment to honour it.
    for (const id of ["acq_partners", "parent_docs"]) {
      const n = node(id);
      if (!n) continue;
      await prisma.workflowTask.updateMany({
        where: { nodeId: id, status: "active", instance: { templateId: t.id, status: "running" } },
        data: { captures: n.config?.captures ?? [] },
      });
    }
  }
}

if (!changed) { console.log("\nEvery flow already asks what it should.\n"); process.exit(0); }
console.log(`\n${changed} flow(s) ${APPLY ? "updated" : "differ"}`);
if (!APPLY) console.log("dry run — nothing written. Add --apply.\n");
await prisma.$disconnect();

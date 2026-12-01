/**
 * A DATED COPY OF A WORKFLOW AS IT STANDS, AS A FILE.
 *
 *   npx tsx scripts/snapshot-workflow.ts                       # Business Setup, labelled "approved"
 *   npx tsx scripts/snapshot-workflow.ts --name "Iqama Renewal" --as "before the Qiwa change"
 *
 * The firm signs a flow off by running a real case through it. That moment is worth keeping: not
 * as another template row — the Builder lists every one of those, and a second "Business Setup" on
 * that screen reads as a second flow — but as a file beside the other pre-change copies.
 *
 * It is a RECORD, not a lock. Nothing in the system stops somebody editing the template tomorrow,
 * and nothing should: the shapes are edited as the firm's work changes. What this gives is the
 * ability to say exactly what the flow was on the day a case went through it, and to put it back.
 *
 * A run's own shape IS locked, separately and by the engine: `setupKind` arrives from the
 * quotation when the case opens and no step collects it, so no completion can reach it. See
 * locked-shape-check.ts.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/db.js";

const arg = (k: string) => {
  const hit = process.argv.find(a => a.startsWith(`--${k}=`));
  if (hit) return hit.slice(k.length + 3);
  const i = process.argv.indexOf(`--${k}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

/**
 * --template is accepted too, because every other script here takes the flow by that name. It used
 * to be --name alone, and an unknown flag is silently ignored: four snapshots went to the generic
 * "Business Setup" and overwrote each other, while the shapes they were meant to record got none.
 * A wrong snapshot is worse than no snapshot — it is a record nobody doubts.
 */
const NAME = arg("name") ?? arg("template") ?? "Business Setup";
const AS = (arg("as") ?? "approved").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

const tpl = await prisma.workflowTemplate.findFirst({ where: { name: NAME } });
if (!tpl) { console.error(`No template named "${NAME}".`); process.exit(1); }

const g: any = tpl.graph ?? {};
const nodes: any[] = g.nodes ?? [];
const steps = nodes.filter(n => n.type === "task").length;
const gates = nodes.filter(n => n.type === "approval").length;

const stamp = new Date().toISOString().slice(0, 10).split("-").reverse().join("-");
const dir = join(import.meta.dirname, "..", "backups");
mkdirSync(dir, { recursive: true });
const file = join(dir, `${NAME.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${AS}-${stamp}.json`);
writeFileSync(file, JSON.stringify(g, null, 1));

console.log(`"${tpl.name}" — ${nodes.length} nodes (${steps} steps, ${gates} gates), ${(g.edges ?? []).length} edges`);

// Which shapes the flow actually distinguishes, so the record says what it was a record OF.
const shapes = new Set<string>();
for (const n of nodes) {
  for (const b of (n.config?.branches ?? [])) if (b?.var === "setupKind") String(b.value ?? "").split(",").forEach(x => x.trim() && shapes.add(x.trim()));
  for (const c of (n.config?.captures ?? [])) {
    const s = c?.showIf; if (s?.var !== "setupKind") continue;
    String(s.in ?? s.equals ?? "").split(",").forEach(x => x.trim() && shapes.add(x.trim()));
  }
  const a = n.config?.appliesIf;
  if (a?.var === "setupKind") String(a.in ?? a.equals ?? "").split(",").forEach(x => x.trim() && shapes.add(x.trim()));
}
console.log(`shapes it distinguishes: ${[...shapes].sort().join(", ") || "(none)"}`);

// And which of them a real case has been through, which is what "signed off" actually means.
const runs = await prisma.workflowInstance.findMany({ where: { templateId: tpl.id }, select: { title: true, status: true, variables: true } });
const seen = new Map<string, string[]>();
for (const r of runs) {
  const k = String((r.variables as any)?.setupKind ?? "").trim();
  if (!k) continue;
  seen.set(k, [...(seen.get(k) ?? []), `${r.title} (${r.status})`]);
}
for (const [k, list] of [...seen].sort()) console.log(`  ${k.padEnd(28)} ${list.join(", ")}`);

console.log(`\nwritten to ${file}`);
console.log("A record, not a lock: the template can still be edited. What a RUN cannot change is its");
console.log("own shape — no step collects setupKind, so no completion can reach it.");
await prisma.$disconnect();

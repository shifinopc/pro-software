/**
 * IS LIVE THE SAME AS HERE? Asked of the flows, not of the deploy log.
 *
 *   npx tsx scripts/shape-parity.ts                       (run on both, compare the output)
 *
 * Every shape edit is made twice — once in each database — by hand, and "I ran it on live too" is
 * a memory, not a fact. This prints a fingerprint of what each flow ASKS: its steps in order and
 * every field on them. Two identical outputs mean the two databases would put the same form in
 * front of an officer; a difference names the shape and the step to look at.
 *
 * Not a hash of the whole graph: node ids shift, positions move, and a fingerprint that changes
 * for reasons nobody cares about is a fingerprint nobody reads.
 */
import { createHash } from "node:crypto";
import { prisma } from "../src/db.js";

const tpls = await prisma.workflowTemplate.findMany({
  where: { OR: [{ setupShape: { not: null } }, { name: "Business Setup" }], retired: false },
  orderBy: { name: "asc" },
});
const sets: any = await prisma.appSetting.findFirst({ where: { key: "paymentTerms" } });
const value: any = typeof sets?.value === "string" ? JSON.parse(sets.value) : sets?.value;

for (const t of tpls) {
  const g: any = t.graph ?? {};
  const face = (g.nodes ?? [])
    .filter((n: any) => ["task", "approval", "stage_invoice"].includes(n.type))
    .map((n: any) => `${n.id}:${n.label}:${(n.config?.captures ?? []).map((c: any) => `${c.var}/${c.label}/${c.required === false ? "opt" : "req"}`).join(",")}:${n.config?.moment ?? ""}`)
    .sort().join("|");
  const edges = (g.edges ?? []).map((e: any) => `${e.from}>${e.to}${e.condition ? ":" + e.condition : ""}`).sort().join("|");
  const sum = createHash("sha1").update(face + "##" + edges).digest("hex").slice(0, 10);
  console.log(`${sum}  ${String((g.nodes ?? []).length).padStart(3)}n ${String((g.edges ?? []).length).padStart(3)}e  ${String(t.setupShape ?? "(shared)").padEnd(30)} ${t.name}`);
}
for (const s of (value?.sets ?? [])) {
  const sum = createHash("sha1").update((s.rows ?? []).map((r: any) => `${r.pct}/${r.basis}/${r.label}`).join("|")).digest("hex").slice(0, 10);
  console.log(`${sum}  terms  ${s.name}`);
}
await prisma.$disconnect();

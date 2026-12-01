/**
 * A REFUSED REQUEST CAN BE RECORDED, AND THE RUN GOES BACK TO MAKE IT AGAIN.
 *
 *   npx tsx scripts/rejection-route-check.ts
 *
 * Three things have to hold together, and any one of them alone is worse than none:
 *   · the step asks the outcome, and asks it without a condition of its own;
 *   · everything else on it is asked only of an approval — otherwise a refusal cannot close the
 *     step, which is the whole complaint;
 *   · the refusal has an edge back to the step that made the request, and the approval carries on.
 */
import assert from "node:assert/strict";
import { prisma } from "../src/db.js";

const ROUTES = [
  { step: "cr_issued", back: "cr_request", gate: "cr_outcome", outcome: "crOutcome" },
  { step: "misa_licence", back: "misa_details", gate: "misa_outcome", outcome: "misaOutcome" },
];

const tpls = await prisma.workflowTemplate.findMany({ where: { retired: false } });
let checked = 0;
for (const tpl of tpls) {
  const g: any = tpl.graph ?? {};
  for (const r of ROUTES) {
    const node = (g.nodes ?? []).find((n: any) => n.id === r.step);
    if (!node) continue;
    checked++;
    const caps: any[] = node.config?.captures ?? [];
    const out = caps.find(c => c?.var === r.outcome);
    assert.ok(out, `${tpl.name}: "${node.label}" does not ask the outcome — a refusal cannot be recorded`);
    assert.ok(!out.showIf, `${tpl.name}: the outcome is itself behind a condition, so it may never be asked`);
    for (const c of caps) {
      if (!c?.var || c.var === r.outcome || c.required === false) continue;
      assert.ok(c.showIf, `${tpl.name}: "${c.label}" is required with no condition — a refused request could never close "${node.label}"`);
    }
    const gate = (g.nodes ?? []).find((n: any) => n.id === r.gate);
    assert.ok(gate, `${tpl.name}: no decision after "${node.label}"`);
    const edges: any[] = (g.edges ?? []).filter((e: any) => e.from === r.gate);
    assert.ok(edges.some(e => e.condition === "again" && e.to === r.back),
      `${tpl.name}: a refusal has no way back to "${r.back}"`);
    assert.ok(edges.some(e => e.condition === "else"),
      `${tpl.name}: an approval leads nowhere — the run would stop at the decision`);
    assert.ok((g.edges ?? []).some((e: any) => e.from === r.step && e.to === r.gate),
      `${tpl.name}: "${node.label}" does not reach its own decision`);
  }
}
assert.ok(checked > 0, "no flow has a CR or licence step — this check is testing nothing");
console.log(`PASS: ${checked} step(s) can record a refusal and send the run back to make the request again.`);
await prisma.$disconnect();

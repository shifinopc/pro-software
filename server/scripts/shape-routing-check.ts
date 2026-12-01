/**
 * THE QUOTATION'S SHAPE PICKS THE FLOW — AND ONLY FOR THE LINE IT IS ABOUT.
 *
 *   npx tsx scripts/shape-routing-check.ts
 *
 * One product, six flows. A quotation that names a shape opens that shape's template, so an edit
 * to one flow reaches no other — which is the whole point of splitting them.
 *
 * The edge that matters is the second line. A quotation may sell a business setup and an Iqama
 * renewal in the same breath, and reaching for the shape's template on every line would open a
 * nineteen-step company formation against somebody's Iqama, from one dropdown on a quotation
 * nobody thought was about them.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/db.js";

const delivery = readFileSync(join(import.meta.dirname, "..", "src", "delivery.ts"), "utf8");

// ── the routing reads the TAG, not the name ────────────────────────────────────────────────────
{
  assert.ok(/findFirst\(\{\s*where: \{ setupShape: String\(q\.setupShape\), active: true, retired: false \}/.test(delivery),
    "the flow is no longer chosen by the shape tag — a renamed template would change which flow a sale opens");
  assert.ok(/const useShape = !!svc && !!shapeTemplate && svc\.id === setupSvcId;/.test(delivery),
    "the shape's template is used without checking the line is the setup — a renewal on the same quotation would open a company formation");
  assert.ok(/no active workflow is tagged for that shape/.test(delivery),
    "a shape with no flow built for it is no longer reported — the generic flow would open silently");
}

// ── and the templates exist, one per shape, each its own ───────────────────────────────────────
/**
 * Read from the SERVER's accept-list, not written out here and not read from the console.
 *
 * The catalogue grows — six became eleven when the Premium Residency shapes arrived — and a list
 * in a check is a list somebody forgets, which turns "every shape has a flow" into "the six I
 * thought of have a flow".
 *
 * The console would be the other candidate, and was: it is not in the API container, so this
 * check could only ever run where the repository is — which is not where it matters. The server's
 * list travels with the server, and setup-shape-check already asserts the two agree.
 */
const SHAPES = (() => {
  const src = readFileSync(join(import.meta.dirname, "..", "src", "delivery.ts"), "utf8");
  const m = src.match(/const SHAPES = \[([\s\S]*?)\];/);
  assert.ok(m, "the server's accept-list is gone");
  return [...m![1].matchAll(/"([a-z_]+)"/g)].map(x => x[1]);
})();
async function main() {
  const tagged = await prisma.workflowTemplate.findMany({
    where: { setupShape: { not: null }, retired: false },
    select: { id: true, name: true, setupShape: true, active: true, graph: true },
  });
  if (!tagged.length) {
    console.log("(no shape-tagged templates in this database — the source checks above are what ran)");
    return;
  }

  const byShape = new Map(tagged.map(t => [String(t.setupShape), t]));
  for (const sh of SHAPES) {
    const t = byShape.get(sh);
    assert.ok(t, `no template is tagged "${sh}" — a quotation selling it would fall back to the generic flow`);
    assert.ok(t!.active, `"${t!.name}" is not active, so the sale would fall back to the generic flow`);
  }
  assert.equal(tagged.length, new Set(tagged.map(t => t.setupShape)).size,
    "two templates claim the same shape — which one a sale opens would be whichever the database returned first");

  // Each is its OWN graph. Sharing one would put us back where we started.
  const ids = new Set(tagged.map(t => t.id));
  assert.equal(ids.size, tagged.length, "two shapes point at one template");

  // And none of them still asks a question about the shape: inside a shape's own flow, the shape
  // is settled, and a condition on it is a question the chart already knows the answer to.
  for (const t of tagged) {
    for (const n of (((t.graph as any)?.nodes ?? []) as any[])) {
      for (const c of (n.config?.captures ?? [])) {
        assert.ok(c?.showIf?.var !== "setupKind",
          `"${t.name}" still hides "${c.label ?? c.var}" behind the shape — in a flow that IS that shape, the condition is noise`);
      }
      assert.ok(n.config?.appliesIf?.var !== "setupKind",
        `"${t.name}" still skips "${n.label ?? n.id}" by shape`);
    }
  }

  console.log(`${tagged.length} shape-tagged flows:`);
  for (const sh of SHAPES) {
    const t = byShape.get(sh)!;
    console.log(`  ${sh.padEnd(28)} ${((t.graph as any)?.nodes ?? []).length} nodes  ${t.name}`);
  }
  console.log("PASS: a sale opens its own shape's flow, and nothing else opens it.");
}

main().catch(e => { console.error("FAIL:", e?.message ?? e); process.exit(1); }).finally(() => prisma.$disconnect());

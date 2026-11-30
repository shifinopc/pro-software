/**
 * FILL THE BLANK PRODUCT ON COMPANIES WHOSE OWN DEAL ALREADY NAMES ONE.
 *
 *   npx tsx scripts/backfill-company-product.ts            # says what it would do
 *   npx tsx scripts/backfill-company-product.ts --apply    # does it
 *
 * `fillCompanyProduct` stops this happening again, from the next deal save onward. It cannot reach
 * backwards, so this does — once, for the records already in that state.
 *
 * It uses the SAME function the routes call, so the rules cannot differ between the backfill and
 * the live path: a blank is filled, an answer is never overwritten, a deal with no product does
 * nothing. A company with several deals naming different products takes the OLDEST, because that
 * is the one that brought them in, and because the alternative is a race against row order.
 *
 * Dry run by default. Nothing is written without --apply.
 */
import { prisma } from "../src/db.js";
import { fillCompanyProduct } from "../src/pipeline.js";

const apply = process.argv.includes("--apply");

async function main() {
  const blanks = await prisma.company.findMany({
    where: { OR: [{ service: null }, { service: "" }] },
    select: { id: true, name: true, lifecycle: true },
  });
  const products = new Map((await prisma.product.findMany({ select: { id: true, name: true } })).map(p => [p.id, p.name]));

  const plan: { id: string; name: string; lifecycle: string; deal: string; product: string }[] = [];
  for (const co of blanks) {
    const deals = await prisma.opportunity.findMany({
      where: { companyId: co.id, productId: { not: null } },
      select: { number: true, productId: true, createdAt: true },
      orderBy: { createdAt: "asc" },
    });
    // The product has to be one we can still name. A deal pointing at a product that was deleted
    // tells us nothing worth writing.
    const first = deals.find(d => products.get(String(d.productId)));
    if (!first) continue;
    plan.push({ id: co.id, name: co.name, lifecycle: co.lifecycle, deal: first.number ?? "?", product: products.get(String(first.productId))! });
  }

  console.log(`${blanks.length} companies carry no product.`);
  console.log(`${plan.length} of them have a deal that names one:\n`);
  for (const r of plan) console.log(`  ${r.name.slice(0, 34).padEnd(35)} ${r.lifecycle.padEnd(9)} ${r.deal.padEnd(10)} → ${r.product}`);
  console.log(`\n${blanks.length - plan.length} cannot be answered from any deal — nobody ever recorded what they bought.`);

  if (!plan.length) return;
  if (!apply) { console.log("\nDry run. Nothing was written. Pass --apply to write these."); return; }

  let done = 0;
  for (const r of plan) {
    const before = await prisma.company.findUnique({ where: { id: r.id }, select: { service: true } });
    await fillCompanyProduct(r.id, (await prisma.opportunity.findFirst({
      where: { companyId: r.id, productId: { not: null } }, orderBy: { createdAt: "asc" }, select: { productId: true },
    }))?.productId);
    const after = await prisma.company.findUnique({ where: { id: r.id }, select: { service: true } });
    // Reported from what the row actually says afterwards, not from what we meant to do.
    if (String(after?.service ?? "") !== String(before?.service ?? "")) done++;
    else console.log(`  unchanged: ${r.name} — something already answered it`);
  }
  console.log(`\nfilled ${done} of ${plan.length}.`);
}

main().catch(e => { console.error(e?.message ?? e); process.exit(1); }).finally(() => prisma.$disconnect());

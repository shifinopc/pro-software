/**
 * THE DEAL'S PRODUCT FILLS A BLANK ON THE COMPANY — AND ONLY A BLANK.
 *
 *   npx tsx scripts/deal-product-fill-check.ts
 *
 * `Company.service` is the Product column on Leads and on Clients. It used to have one source,
 * somebody typing it, so a company that came in through a deal showed a dash while its own deal
 * named the product. `fillCompanyProduct` closes that.
 *
 * The risky half is not the filling, it is the NOT filling: this writes to a column people edit by
 * hand, on every deal save. If it ever overwrote, a client buying three things would have their
 * Product rewritten to whichever deal was touched last, silently, and the Leads product filter
 * would start hiding them from the filter meant to find them.
 *
 * So the three cases are asserted rather than remembered: a blank is filled, an answer is left
 * alone, and a deal with no product changes nothing.
 */
import assert from "node:assert/strict";
import { prisma } from "../src/db.js";
import { fillCompanyProduct } from "../src/pipeline.js";
import { isScratchDb, refusal } from "./_scratch-db.js";

const url = process.env.DATABASE_URL ?? "";
if (!isScratchDb(url)) {
  console.error(refusal(url, "This creates and deletes companies, so it only runs against the scratch database."));
  process.exit(2);
}

const TAG = "ZZTEST deal-product ";

async function main() {
  const product = await prisma.product.findFirst({ select: { id: true, name: true } });
  assert.ok(product, "the scratch database has no products — run scripts/suite-seed.ts first");

  const make = (name: string, service: string | null) =>
    prisma.company.create({ data: { name: TAG + name, lifecycle: "lead", service }, select: { id: true } });

  const read = async (id: string) =>
    (await prisma.company.findUnique({ where: { id }, select: { service: true } }))?.service ?? null;

  // 1. A blank is filled with the product's NAME, which is what the column holds.
  const blank = await make("blank", null);
  await fillCompanyProduct(blank.id, product.id);
  assert.equal(await read(blank.id), product.name, "a blank Product should have been filled from the deal");

  // 2. Whitespace is blank too — a box somebody cleared leaves "" or " ", not null.
  const spaces = await make("spaces", "   ");
  await fillCompanyProduct(spaces.id, product.id);
  assert.equal(await read(spaces.id), product.name, "a whitespace-only Product counts as blank");

  // 3. AN ANSWER IS NEVER OVERWRITTEN. The whole safety of this feature is this line.
  const taken = await make("taken", "PRO, VAT");
  await fillCompanyProduct(taken.id, product.id);
  assert.equal(await read(taken.id), "PRO, VAT", "an existing Product must survive a deal naming another");

  // 4. A deal with no product changes nothing, and neither does a product id that is not one.
  const noProd = await make("no-product", null);
  await fillCompanyProduct(noProd.id, null);
  assert.equal(await read(noProd.id), null, "a deal with no product must not write anything");
  await fillCompanyProduct(noProd.id, "not-a-real-product-id");
  assert.equal(await read(noProd.id), null, "an unknown product id must not write anything");

  // 5. A company that is not there is a no-op, not a throw: this runs on every deal save and must
  //    never be the reason a deal fails to save.
  await fillCompanyProduct("not-a-real-company-id", product.id);

  await prisma.company.deleteMany({ where: { name: { startsWith: TAG } } });
  console.log("deal product: a blank is filled from the deal, an answer is left alone, and nothing else writes.");
}

main()
  .catch(async e => {
    await prisma.company.deleteMany({ where: { name: { startsWith: TAG } } }).catch(() => {});
    console.error(e?.message ?? e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());

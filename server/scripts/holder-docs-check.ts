/**
 * EACH HOLDER IN A TABLE GETS A DOCUMENT, AND A DIFFERENT ONE.
 *
 *   npx tsx scripts/holder-docs-check.ts
 *
 * The failure worth catching is silent and costs the client a licence: two holders filed onto one
 * document, the second overwriting the first, so the company looks compliant while one person's
 * residency is unwatched. That is what matching on the HOLDER rather than the type prevents.
 *
 * Also that the rule points at columns the table actually has — a fileCol that names nothing
 * files nothing, and says so to no one.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/db.js";

const src = readFileSync(join(import.meta.dirname, "..", "src", "workflow.ts"), "utf8");
assert.ok(/Array\.isArray\(c\?\.rowsFileAs\)/.test(src), "the engine no longer reads rowsFileAs — a table of holders files nothing");
assert.ok(/docType: type3, companyId: inst\.companyId, person: holder/.test(src),
  "a holder's document is no longer matched on the holder — two holders would overwrite one document");

const types = new Set((await prisma.documentType.findMany({ select: { name: true } })).map(t => t.name));
let found = 0;
for (const t of await prisma.workflowTemplate.findMany({ where: { retired: false } })) {
  for (const n of (((t.graph as any)?.nodes ?? []) as any[])) {
    for (const c of (n.config?.captures ?? [])) {
      const specs = (Array.isArray(c?.rowsFileAs) ? c.rowsFileAs : [c?.rowsFileAs])
        .filter((x: any) => x && String(x.filesAs ?? "").trim());
      if (!specs.length) continue;
      const cols = new Set(((c.columns ?? []) as any[]).map(x => x?.var));
      assert.equal(String(c.type), "rows", `${t.name}: "${c.label}" carries rowsFileAs but is not a table`);
      // Two rules on one table must not file into the same type: one row, two documents, and the
      // second would land on the first and look like an update.
      assert.equal(new Set(specs.map((x: any) => x.filesAs)).size, specs.length,
        `${t.name}: "${c.label}" files two of its columns as the same document type`);
      for (const spec of specs) {
        found++;
        assert.ok(types.has(spec.filesAs), `${t.name}: "${c.label}" files rows as "${spec.filesAs}", which is not a document type this system has`);
        for (const k of ["nameCol", "fileCol"]) {
          assert.ok(cols.has(spec[k]), `${t.name}: "${c.label}" names ${k}="${spec[k]}", a column it does not have`);
        }
        for (const k of ["numberCol", "expiryCol", "issueCol"]) {
          if (spec[k]) assert.ok(cols.has(spec[k]), `${t.name}: "${c.label}" names ${k}="${spec[k]}", a column it does not have`);
        }
      }
    }
  }
}
assert.ok(found > 0, "no table files its rows as documents — this check is testing nothing");
console.log(`PASS: ${found} table(s) file one document per holder, against columns they have.`);
await prisma.$disconnect();

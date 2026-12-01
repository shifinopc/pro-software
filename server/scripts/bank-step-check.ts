/**
 * THE BANK STEP CLOSES WHEN THE ACCOUNT EXISTS, AND NOT BEFORE.
 *
 *   npx tsx scripts/bank-step-check.ts
 *
 * Opening a company bank account has four stages that only happen in order, and the step must not
 * record the work as finished before the last of them — because the next thing the case does is
 * raise the final invoice, and a case that has moved on is a case nobody comes back to.
 *
 * "Required" cannot express that: required means an answer was given, and "No" is an answer. The
 * step uses cross-field RULES, and the thing worth checking is that each one refuses the exact
 * combination it is there for — and, just as important, that the step still closes in one answer
 * when the client is not opening an account at all.
 *
 * Read off the installed template rather than a fixture, because the rules are config: somebody
 * editing this step in the Builder is exactly who this protects.
 */
import assert from "node:assert/strict";
import { prisma } from "../src/db.js";
import { brokenRules } from "../src/workflow.js";

const TPL = process.argv.find(a => a.startsWith("--template="))?.slice(11) ?? "Business Setup";

async function main() {
  const tpl = await prisma.workflowTemplate.findFirst({ where: { name: TPL } });
  assert.ok(tpl, `no template named "${TPL}"`);
  const node: any = ((tpl!.graph as any)?.nodes ?? []).find((n: any) => n.id === "bank_account");
  assert.ok(node, "the bank account step is gone from the template");
  const cfg = node.config ?? {};
  const caps: any[] = cfg.captures ?? [];

  // The questions, and the order they unlock in.
  const by = (v: string) => caps.find(c => c?.var === v);
  for (const v of ["bankDecision", "bankRequestNo", "bankRequestOn", "bankPdf", "bankSignIn", "bankUserId"]) {
    assert.ok(by(v), `the step no longer asks "${v}"`);
  }
  assert.deepEqual(by("bankSignIn").showIf, { var: "bankPdf", equals: "Yes" },
    "sign-in is asked before the PDF exists");
  assert.deepEqual(by("bankUserId").showIf, { var: "bankSignIn", equals: "Yes" },
    "the user ID is asked before anyone has signed in");
  for (const v of ["bankRequestNo", "bankRequestOn", "bankPdf"]) {
    assert.deepEqual(by(v).showIf, { var: "bankDecision", equals: "Create it" },
      `"${by(v).label}" is asked even when no account is being opened`);
  }

  /** What the step would refuse, for a given set of answers. */
  const refuses = (vars: Record<string, string>) => brokenRules(cfg, vars).map(r => r.message);

  // ── not needed: one answer and the step is done ───────────────────────────────────────────
  assert.deepEqual(refuses({ bankDecision: "Not needed" }), [],
    "a client not opening an account cannot close the step");

  // ── each stage refuses the one after it ───────────────────────────────────────────────────
  const stages: [string, Record<string, string>][] = [
    ["no PDF yet", { bankDecision: "Create it", bankRequestNo: "BR-1", bankRequestOn: "2026-12-01", bankPdf: "No" }],
    ["PDF but not signed in", { bankDecision: "Create it", bankRequestNo: "BR-1", bankRequestOn: "2026-12-01", bankPdf: "Yes", bankSignIn: "No" }],
    ["signed in, no user ID", { bankDecision: "Create it", bankRequestNo: "BR-1", bankRequestOn: "2026-12-01", bankPdf: "Yes", bankSignIn: "Yes", bankUserId: "No" }],
  ];
  for (const [what, vars] of stages) {
    const r = refuses(vars);
    assert.equal(r.length, 1, `"${what}" is refused by ${r.length} rules — ${JSON.stringify(r)}`);
    assert.ok(/save this and come back/.test(r[0]),
      `the refusal for "${what}" does not tell the officer what to do: "${r[0]}"`);
    console.log(`  refused · ${what.padEnd(24)} "${r[0]}"`);
  }

  // ── and the finished thing closes ─────────────────────────────────────────────────────────
  assert.deepEqual(refuses({ bankDecision: "Create it", bankRequestNo: "BR-1", bankRequestOn: "2026-12-01",
                             bankPdf: "Yes", bankSignIn: "Yes", bankUserId: "Yes" }), [],
    "an account that exists cannot be recorded as done");

  // ── and it sits between the credentials and whatever came next ────────────────────────────
  const edges: any[] = (tpl!.graph as any)?.edges ?? [];
  assert.ok(edges.some(e => e.from === "portal_creds" && e.to === "bank_account"),
    "the portal credentials no longer lead to the bank step");
  assert.ok(edges.some(e => e.from === "bank_account"),
    "the bank step leads nowhere — the run would stop on it");
  assert.ok(!edges.some(e => e.from === "portal_creds" && e.to !== "bank_account"),
    "the portal credentials still lead somewhere else as well, so the bank step can be walked past");

  console.log("PASS: one answer closes it when no account is wanted; otherwise it holds until the");
  console.log("      company user ID is in hand, and says which answer is in the way.");
}

main().catch(e => { console.error("FAIL:", e?.message ?? e); process.exit(1); }).finally(() => prisma.$disconnect());

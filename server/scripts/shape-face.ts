import { prisma } from "../src/db.js";
const name = process.argv.slice(2).filter(a => !a.startsWith("--")).join(" ") || "Business Setup";
const t = await prisma.workflowTemplate.findFirst({ where: { name } });
const g: any = t!.graph ?? {};
for (const n of (g.nodes ?? []).filter((n: any) => ["task","approval","stage_invoice"].includes(n.type)).sort((a: any,b: any) => a.id < b.id ? -1 : 1))
  console.log(`${n.id}:${n.label}:${(n.config?.captures ?? []).map((c: any) => `${c.var}/${c.label}/${c.required === false ? "opt" : "req"}`).join(",")}:${n.config?.moment ?? ""}`);
for (const e of (g.edges ?? []).map((e: any) => `${e.from}>${e.to}${e.condition ? ":" + e.condition : ""}`).sort()) console.log("E " + e);
await prisma.$disconnect();

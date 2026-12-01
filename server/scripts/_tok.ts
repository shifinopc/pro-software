import { prisma } from "../src/db.js";
import { tokenFor } from "./_suite-auth.js";
const u = await prisma.user.findFirst({ where: { type: "staff", roleId: "admin" }, select: { id: true, type: true, roleId: true, companyId: true, tokenVersion: true } });
console.log("TOKEN=" + tokenFor(u as any));
const i = await prisma.workflowInstance.findFirst({ where: { title: { contains: "Nakshathra" } }, select: { id: true, title: true } });
console.log("RUN=" + JSON.stringify(i));
const t = await prisma.task.findFirst({ where: { title: { contains: "Nakshathra" } }, select: { id: true, title: true } }).catch(() => null);
console.log("TASK=" + JSON.stringify(t));
await prisma.$disconnect();

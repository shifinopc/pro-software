// ─────────────────────────────────────────────────────────────
// QUOTATION → DELIVERY
//
// Accepting a quotation used to change one word in a database row. The client had agreed, the firm
// had committed, and nothing anywhere was scheduled — every task in the system had been typed by
// hand. This turns the acceptance into the work it promises: one task per line item, and where the
// line names a service with a bound workflow, a workflow run behind it.
//
// The rules it follows:
//   · idempotent — delivery starts once per quotation, keyed on Task.quotationId
//   · a line that matches no service still becomes a task. We would rather schedule work we cannot
//     classify than silently drop something the client is paying for.
//   · a broken workflow template costs that ONE line its run, not the whole delivery.
import { prisma } from "./db.js";
import { startInstance, describeTemplate, resolveStaffByName } from "./workflow.js";
import { nextNumber } from "./sequence.js";
import { logActivity, logNotification } from "./auth.js";
import { notifyRequestAccepted, notifyTaskAssigned } from "./notify.js";
import { winOpportunityForQuotation } from "./pipeline.js";

const nowISO = () => new Date().toISOString();

/** "5 working days" / "3–5 days" / "2 weeks" → a due date, or null when the text says nothing useful. */
export function dueDateFrom(...texts: (string | null | undefined)[]): string | null {
  for (const t of texts) {
    const s = String(t ?? "");
    if (!s) continue;
    // Take the LAST number in a range ("3–5 days" → 5): quoting the optimistic end of someone
    // else's estimate as a deadline is how a task is late the day it is created.
    const nums = s.match(/\d+/g);
    if (!nums?.length) continue;
    const n = Number(nums[nums.length - 1]);
    if (!(n > 0)) continue;
    const days = /week/i.test(s) ? n * 7 : /month/i.test(s) ? n * 30 : n;
    const d = new Date();
    d.setDate(d.getDate() + days);
    return d.toISOString().slice(0, 10);
  }
  return null;
}

/** Line items are free text; the catalog is the authority. Exact name first, then a contains match. */
function matchService(lineName: string, services: { id: string; name: string; sla: string | null; time: string | null; docType: string | null; workflowId: string | null }[]) {
  const n = lineName.trim().toLowerCase();
  if (!n) return null;
  return services.find(s => s.name.trim().toLowerCase() === n)
    ?? services.find(s => n.includes(s.name.trim().toLowerCase()) || s.name.trim().toLowerCase().includes(n))
    ?? null;
}

export interface DeliveryResult {
  started: boolean;
  reason?: string;
  tasks: { id: string; title: string; workflowInstanceId: string | null; matched: boolean }[];
  runs: number;
  unmatched: string[];
  failures: string[];
  /** Lines that got a task but no run, because another line on the same quotation already does that work. */
  absorbed: string[];
  /** Money lines: billed, and deliberately given no task at all. */
  billed: string[];
}

/**
 * The six shapes the Business Setup workflow branches on. Nothing else is accepted.
 *
 * Two facts crossed: who provides the parent company, and who provides the shells. The first
 * three keys are the originals and must not be renamed — they are written on quotations and runs
 * already made.
 */
const SHAPES = [
  "service",                    // we acquire the parent, no shells
  "trading",                    // we acquire the parent, we form the shells
  "plain",                      // the client holds the parent, no shells
  "client_parent_and_shells",   // the client holds both
  "client_parent_shells_by_us", // the client holds the parent, we form the shells
  "client_shells_parent_by_us", // the client holds the shells, we acquire the parent
  // Held under a Saudi Premium Residency holder, who can own a company outright: the service
  // shape therefore has no foreign parent at all, and the four trading shapes are the same
  // arrangements of parent and shells as above.
  "pr_service",
  "pr_both_by_us",
  "pr_both_client",
  "pr_parent_client_shells_by_us",
  "pr_shells_client_parent_by_us",
  // Held by a GCC national, who is treated as a Saudi owner and can own the company outright.
  // ONE shape for the service and the trading company: with no parent and no shells to arrange,
  // the two are the same work.
  "gcc_holder",
  // On an Entrepreneur Licence: a SERVICE company, no parent anywhere. The two differ in one
  // thing, and it decides both the steps and the money — whether the MISA licence is already the
  // client's (no MISA steps, pay on the CR) or ours to obtain (pay on the licence).
  "ent_client_misa",
  "ent_misa_by_us",
];

export async function startDeliveryForQuotation(quotationId: string, opts: { actor?: string } = {}): Promise<DeliveryResult> {
  const empty: DeliveryResult = { started: false, tasks: [], runs: 0, unmatched: [], failures: [], absorbed: [], billed: [] };
  const q = await prisma.quotation.findUnique({ where: { id: quotationId } });
  if (!q) return { ...empty, reason: "Quotation not found" };

  // An accepted quotation IS a won deal. Done here rather than on the two accept routes because
  // this is the one function both of them — the portal's and the console's — already run through;
  // hooking them separately is how one of them ends up not doing it. Deliberately before the
  // idempotency check below: re-driving a quotation whose tasks already exist must still be able to
  // move a deal that was left open, and winOpportunityForQuotation is itself a no-op once won.
  await winOpportunityForQuotation(q.id).catch(e => console.error("could not close the deal for", q.number, e));

  // Idempotency. The client can accept in the portal while staff mark it accepted in the console,
  // and the scheduler may re-drive a row; none of that should double-book the officers.
  const existing = await prisma.task.count({ where: { quotationId: q.id } });
  if (existing > 0) return { ...empty, reason: `Delivery already started (${existing} task${existing === 1 ? "" : "s"})` };

  // Notes raised before `out` exists, folded into it below.
  const out0: string[] = [];
  const items = Array.isArray(q.items) ? (q.items as any[]) : [];
  // A quotation written as a single service with no line breakdown still deserves its task.
  // `country` rides along with the line. On an acquisition or a formation it is the country the
  // company is being bought or incorporated IN, which decides nearly everything about the work —
  // and until now it was agreed on the quotation and then written down nowhere the officer doing
  // the job could read it.
  const lines: { name: string; units: number; country: string; kind: string }[] = items.length
    ? items.map((it: any) => ({
        name: String(it?.name ?? "").trim(),
        units: Number(it?.units) > 0 ? Number(it.units) : 1,
        country: String(it?.country ?? "").trim(),
        kind: String(it?.kind ?? "").trim().toLowerCase(),
      })).filter(l => l.name)
    : (q.service ? [{ name: String(q.service).trim(), units: 1, country: "", kind: "" }] : []);

  const services = await prisma.serviceItem.findMany({
    select: { id: true, name: true, sla: true, time: true, docType: true, workflowId: true },
  });

  /**
   * WHAT THE QUOTATION SELLS, as opposed to what it charges for.
   *
   * A quotation for a business setup is commonly written as two money lines - professional fees and
   * government fees - and nothing else. Read line by line that is a quotation for no work at all: it
   * produced two clerical to-dos nobody could act on and started no case, so the setup existed only
   * as the words in the subject line. Seven of forty-one quotations were shaped exactly that way.
   *
   * `serviceItemId` is the quotation saying which process it is selling. It becomes one case and one
   * task; the steps live inside the case, which is where the people doing the work already look.
   * Added as a line rather than handled separately so it goes through the same matching, the same
   * absorb rule and the same failure handling as any other - and skipped when a real line already
   * names it, because then the line is the sale.
   */
  const sold = q.serviceItemId ? services.find(s2 => s2.id === q.serviceItemId) ?? null : null;
  if (sold && !lines.some(l => matchService(l.name, services)?.id === sold.id)) {
    lines.unshift({ name: sold.name, units: 1, country: "", kind: "service" });
  }

  /**
   * A SHAPE ON THE QUOTATION IS THE QUOTATION SAYING IT SELLS A SETUP.
   *
   * The officer picks Plain, Service or Trading. If nothing on the quotation also NAMES the setup
   * service, the pick would have decided the steps of a case that never opened — a quotation
   * written from a deal is titled "New business — Acme" and is charged as professional fees and
   * government fees, so commonly nothing names it.
   *
   * Which service that is comes from the catalogue, not from a name typed here: the service whose
   * workflow actually branches on `setupKind`. A firm whose setup service is called something else
   * is still selling a setup, and this is the same question the composer asks to offer the choice.
   */
  /** The service the SHAPE belongs to — see the loop below, where it decides one line and no other. */
  let setupSvcId: string | null = null;
  if (SHAPES.includes(String(q.setupShape ?? ""))) {
    const branching = new Set(
      (await prisma.workflowTemplate.findMany({ where: { retired: false }, select: { id: true, graph: true } }))
        // A workflow TURNS ON the shape either by BRANCHING on it or by showing a field only for
        // some of its values. Branches alone stopped being enough the day every shape started
        // running the partners step: the decision went, and with it the only branch.
        .filter(t => ((t.graph as any)?.nodes ?? []).some((n: any) =>
          (Array.isArray(n?.config?.branches) && n.config.branches.some((b: any) => b?.var === "setupKind"))
          || (Array.isArray(n?.config?.captures) && n.config.captures.some((c: any) => c?.showIf?.var === "setupKind"))))
        .map(t => t.id),
    );
    const setupSvc = services.find(s2 => s2.workflowId && branching.has(s2.workflowId)) ?? null;
    setupSvcId = setupSvc?.id ?? null;
    if (!setupSvc) {
      // Said rather than swallowed: the quotation sold a shape and the catalogue has nothing to
      // deliver it with, which is a configuration problem somebody has to see.
      out0.push(`a ${q.setupShape} setup was sold, but no service in the catalogue runs a workflow that branches on it`);
    } else if (!lines.some(l => matchService(l.name, services)?.id === setupSvc.id)) {
      lines.unshift({ name: setupSvc.name, units: 1, country: "", kind: "service" });
    }
  }
  if (!lines.length) return { ...empty, reason: "That quotation has no line items to deliver" };

  /**
   * ONE PRODUCT, SIX FLOWS — the quotation's shape picks which.
   *
   * The firm sells Business Setup in six shapes, and they used to share one template: an edit for
   * the trading flow landed on the five others, including flows already signed off by running real
   * cases through them. Each shape has its own template now, tagged with the shape it serves.
   *
   * Matched on the TAG, not the name, because a name gets tidied and a route must not move when
   * somebody fixes a label. No tagged template — a shape nobody has built a flow for yet — falls
   * back to the service's own workflow and says so on the delivery, rather than silently opening
   * the generic flow and leaving somebody to notice the missing steps weeks later.
   */
  const shapeTemplate = SHAPES.includes(String(q.setupShape ?? ""))
    ? await prisma.workflowTemplate.findFirst({
        where: { setupShape: String(q.setupShape), active: true, retired: false },
        select: { id: true, name: true },
      })
    : null;
  if (SHAPES.includes(String(q.setupShape ?? "")) && !shapeTemplate) {
    out0.push(`a ${q.setupShape} setup was sold, but no active workflow is tagged for that shape — the generic Business Setup flow was used`);
  }

  const out: DeliveryResult = { started: true, tasks: [], runs: 0, unmatched: [], failures: [...out0], absorbed: [], billed: [] };

  // WORK A SISTER LINE ALREADY CONTAINS.
  //
  // Business Setup decides for itself how many companies a structure needs — a trading client with
  // nothing in hand opens three acquisition lanes inside its own case. Quote "Business Setup" and
  // "Company Acquisition" together, as a quotation naming both the setup and its fee quite
  // reasonably does, and the client gets the lanes AND a separate acquisition case for the same
  // company: two officers buying one business, two sets of gates, and a duplicate on every report
  // that counts open cases.
  //
  // It gets NO ROW. It used to get a task carrying a note saying where the work really happened,
  // which was the wrong compromise: a quotation naming three acquisitions produced three rows
  // nobody could act on beside the one case that actually contains all three - five rows for one
  // sale, counting the fees. The case is the row, its lanes are the steps, and `absorbed` below is
  // what reports the lines that folded into it. By name rather than by id: the templates are
  // installed per environment, so an id here would be right on this database and silently wrong on
  // the next one.
  // A formation is the other half of the same structure work: a setup that needs a foreign parent
  // either buys one or incorporates one, and the Business Setup case opens a lane for whichever it
  // is. Quoted alongside the setup — as a quotation naming both quite reasonably does — it was
  // breaking out as its own unassigned row beside the case that already contains it.
  // ONE NAME, ONE PROCESS. Business Setup is what the firm sells and the only workflow it runs for
  // it; an acquisition and a formation are LANES inside that case, not separate sales, and neither
  // is in the service catalogue any more. Quoted as lines beside the setup — as a quotation naming
  // the work quite reasonably does — they fold into the case rather than becoming rows of their own.
  const CONTAINS: Record<string, string[]> = {
    "business setup": ["company acquisition", "company formation"],
  };
  /**
   * BY NAME, LENIENTLY, AND NOT ONLY BY CATALOGUE ENTRY.
   *
   * This used to absorb a line only when the line matched a SERVICE whose name was listed above.
   * "Company Acquisition" has since been taken out of the catalogue — the firm does not sell it
   * separately, it is a lane inside the setup — and that immediately broke the rule: a line called
   * "Acquisition" matched no service, so it was classified as unmatched and became exactly the
   * loose unassigned row with no due date that absorbing exists to prevent.
   *
   * So the contained side is compared the same lenient way matchService compares names — either
   * containing the other — against the line's own words when the catalogue has nothing to say. The
   * container side falls back the same way, so removing an entry can never silently un-absorb.
   */
  const nameLike = (a: string, b: string) => {
    const x = String(a ?? "").trim().toLowerCase(), y = String(b ?? "").trim().toLowerCase();
    return !!x && !!y && (x === y || x.includes(y) || y.includes(x));
  };
  const containers = lines.map(l => matchService(l.name, services)?.name ?? l.name);
  const absorbedBy = (name: string) => containers.find(other =>
    !nameLike(other, name) && (CONTAINS[other.trim().toLowerCase()] ?? []).some(c => nameLike(c, name))) ?? null;

  /**
   * WHAT EACH CASE HAS TO DELIVER, worked out BEFORE any task is made.
   *
   * Absorbing stopped a lane becoming its own unassigned row, and then threw the lane away. On a
   * Saudi business setup that is the one fact the work turns on: a service company needs a parent
   * acquired abroad, a trading company needs a parent and two shell companies, and WHERE is the
   * whole question. The quotation said "Acquisition — India" and "Company Formation — India × 2",
   * all of it absorbed, and the case the officer opened mentioned none of it.
   *
   * Computed up front because the container is usually the FIRST line — the service the quotation
   * sells is unshifted above the rest — so by the time its task is created the lines that fold into
   * it have not been seen yet.
   */
  const partsOf = new Map<string, string[]>();
  for (const l of lines) {
    if (l.kind === "prof" || l.kind === "gov") continue;
    const nm = matchService(l.name, services)?.name ?? l.name;
    const into = absorbedBy(nm);
    if (!into) continue;
    const list = partsOf.get(into) ?? [];
    list.push(`${nm}${l.units > 1 ? ` × ${l.units}` : ""}${l.country ? ` in ${l.country}` : ""}`);
    partsOf.set(into, list);
  }

  for (const line of lines) {
    // MONEY IS NOT WORK. "Professional Fees" and "Government Fees" are what the client pays, and the
    // invoice already carries them; as tasks they were unassigned to-dos that no officer could do
    // anything with and nobody ever closed. The quotation already says which lines these are.
    if (line.kind === "prof" || line.kind === "gov") { out.billed.push(line.name); continue; }
    const svc = matchService(line.name, services);
    // Work another line on this quotation already contains - an acquisition inside a Business Setup.
    // Checked before the task is created, which is the whole point: no row, no note, no duplicate.
    // The LINE's own name when the catalogue has no entry for it, so a service being removed cannot
    // turn an absorbed lane back into a loose row.
    const contained = absorbedBy(svc?.name ?? line.name);
    if (contained) {
      out.absorbed.push(`${svc?.name ?? line.name} (already part of ${contained} on this quotation)`);
      continue;
    }
    if (!svc) out.unmatched.push(line.name);
    // Units are quantities of the same service (3 × Iqama Renewal), so they get their own tasks —
    // one row per thing an officer has to actually go and do.
    // IN THE TITLE, not only in a variable. Whoever picks this up off a queue sees the title and
    // nothing else, and "Company Acquisition" without the country is not a job anybody can start.
    // Outside the per-unit loop: it is a property of the line, not of the copy being made.
    /**
     * A CONTAINER DOES NOT TAKE A COUNTRY, because the country is not its own.
     *
     * The firm's business setups happen in its own market; what sits abroad is the parent company
     * and the shells, which are the lines FOLDING INTO this case. A country on the sale therefore
     * reads as "the setup is there" — the case came out titled "Business Setup — India" and carried
     * `country: India`, for a setup in Saudi whose PARENT is Indian. The parts carry the countries,
     * and they are listed on the case below.
     */
    const parts = partsOf.get(svc?.name ?? line.name) ?? [];
    const where = line.country && !parts.length ? ` — ${line.country}` : "";
    for (let i = 0; i < line.units; i++) {
      const suffix = line.units > 1 ? ` (${i + 1}/${line.units})` : "";
      const title = `${svc?.name ?? line.name}${where}${suffix} — ${q.clientName ?? "Client"}`;
      const task = await prisma.task.create({
        data: {
          ref: await nextNumber("task"),
          title,
          companyId: q.companyId ?? null,
          clientName: q.clientName ?? null,
          // Deliberately unassigned: guessing an owner puts work in someone's queue without telling
          // them. It lands in the unassigned queue where it is picked up on purpose.
          assignee: "Unassigned",
          priority: "medium",
          dueDate: dueDateFrom(svc?.sla, svc?.time) ?? "",
          status: "todo",
          docType: svc?.docType ?? null,
          quotationId: q.id,
        },
      });

      let runId: string | null = null;
      // ACCEPTING A QUOTATION IS A PERSON'S ACT, so this one still opens the case.
      //
      // The firm's rule is that no case opens UNATTENDED — the nightly tick must not read a
      // document and put PRO steps in somebody's queue for work nobody agreed to. A quotation that
      // somebody accepted is the opposite of that: the sale is made, the flow was chosen on the
      // quotation, and making the officer open the case by hand would only be retyping what the
      // quotation already says.
      /**
       * The shape's own flow for the SETUP line, the service's own for everything else.
       *
       * A quotation may sell a business setup and an Iqama renewal in the same breath. Reaching
       * for the shape's template on every line would open the setup flow for the renewal — a
       * nineteen-step company formation raised against somebody's Iqama, from one dropdown on a
       * quotation nobody thought was about them.
       */
      const useShape = !!svc && !!shapeTemplate && svc.id === setupSvcId;
      const useWorkflow = useShape ? shapeTemplate!.id : (svc?.workflowId ?? null);
      if (svc && useWorkflow) {
        try {
          const run = await startInstance(useWorkflow, {
            title: `${svc.name}${where} — ${q.clientName ?? "Client"}`,
            companyId: q.companyId ?? null,
            clientName: q.clientName ?? null,
            variables: {
              serviceId: svc.id, serviceName: svc.name, quotationId: q.id, quotationNumber: q.number,
              // Only when it is the case's OWN country — see the note above the title.
              ...(line.country && !parts.length ? { country: line.country } : {}),
              // WHAT THIS CASE CONTAINS, in the officer's words rather than as a dropped line:
              // "Acquisition in India; Company Formation × 2 in India". Read, not enforced — the
              // officer decides what a structure needs; this says what was sold.
              ...(parts.length ? { structure: parts.join("; ") } : {}),
              /**
               * TRADING OR SERVICE — the one fact the rest of the case turns on.
               *
               * A setup that INCORPORATES companies abroad is a trading structure: the parent sits
               * over shell companies, and the officer has to collect each shell's registration and
               * constitution. A setup that only ACQUIRES a parent is service-based and has no
               * shells at all. Both arrive as the same workflow, and until now the only record of
               * which was the sentence in `structure` — readable by a person, matched by nothing.
               *
               * Derived from the lines, where the answer already is: the quotation said whether it
               * sold a formation. A step can then ask for the shells only when there are some.
               */
              // THREE SHAPES, AND ONLY THREE — the firm sells no others:
              // SIX SHAPES — see SHAPES above. The derivation below can only ever produce three
              // of them, which is correct: it exists for quotations written before the picker,
              // and those predate the other three entirely.
              // Always written, including "plain", because a case with no value is a case the
              // steps cannot tell apart from one that started before any of this existed.
              //
              // CHOSEN ON THE QUOTATION WHERE SOMEBODY CHOSE IT. The derivation below reads the
              // lines for the word "formation", which was the best available answer while nothing
              // said the shape outright. It is still the answer for every quotation written before
              // the picker existed, and for one where nobody picked.
              //
              // On the QUOTATION, not on a line: a setup is commonly quoted as professional fees
              // and government fees and nothing that names the work, so there is frequently no
              // line to hang the answer on.
              setupKind: SHAPES.includes(String(q.setupShape ?? ""))
                ? String(q.setupShape)
                : (!parts.length ? "plain" : (parts.some(x => /formation/i.test(x)) ? "trading" : "service")),
            },
            // `engineVariables`, NOT `variables`: callerVariables() drops every key beginning with
            // an underscore, because those are the engine's own. Passed as caller variables these
            // were accepted, silently discarded, and the run was then left with no record of why
            // it exists — on a workflow whose whole point is that somebody can reconstruct it.
            engineVariables: { _trigger: "quotation_accepted", _autoStarted: nowISO() },
          });
          runId = run?.id ?? null;
          if (runId) {
            await prisma.task.update({ where: { id: task.id }, data: { workflowInstanceId: runId } });
            out.runs++;
          }
        } catch (e: any) {
          // The task stands on its own — a template that will not start is a configuration problem,
          // not a reason for the client's work to go missing.
          out.failures.push(`${svc.name}: ${e?.message ?? e}`);
        }
      }
      out.tasks.push({ id: task.id, title, workflowInstanceId: runId, matched: !!svc });
    }
  }

  const n = out.tasks.length;
  logActivity({
    type: "task",
    message: `Delivery started from ${q.number}${q.clientName ? ` — ${q.clientName}` : ""}: ${n} task${n === 1 ? "" : "s"}${out.runs ? `, ${out.runs} workflow run${out.runs === 1 ? "" : "s"}` : ""}`,
    user: opts.actor ?? "System",
  });
  logNotification({
    type: "task",
    title: `Work scheduled — ${q.clientName ?? "client"}`,
    // Say what did NOT get a workflow. Ten of fourteen services have no template bound, so a silent
    // "3 tasks created" would hide that most of them are now waiting on a human to notice.
    message: [
      `${q.number} accepted · ${n} task${n === 1 ? "" : "s"}`,
      out.runs ? `${out.runs} auto-started` : null,
      out.unmatched.length ? `not in catalog: ${out.unmatched.join(", ")}` : null,
      out.failures.length ? `workflow failed: ${out.failures.join("; ")}` : null,
    ].filter(Boolean).join(" · "),
  });

  /**
   * STILL A LEAD, ALREADY BEING WORKED FOR.
   *
   * Accepting a quotation wins the deal and schedules the work, but it does NOT make the company a
   * client — that needs a CR number, and only a person holds the commercial registration it comes
   * off. So the two halves of the system can drift apart quietly: officers running tasks for a
   * company the CRM still calls a lead, with no CR on file and no portal login to see any of it.
   *
   * Deliberately a notice and not an automatic conversion. Inventing a CR is not an option, and
   * converting without one would either fail or write a client record with a hole in it — the very
   * thing the required field exists to prevent. Telling somebody at the moment it becomes true is
   * the most the system can honestly do.
   *
   * Placed after the work is scheduled and inside the once-per-quotation path, so it cannot fire for
   * a delivery that did not happen and cannot repeat on a re-drive.
   *
   * try/catch for the same reason every other notification here has one: a lead that is now doing
   * paid work is worth saying, and never worth failing a delivery over.
   */
  try {
    if (q.companyId) {
      const co = await prisma.company.findUnique({
        where: { id: q.companyId },
        select: { name: true, lifecycle: true, cr: true },
      });
      if (co && co.lifecycle !== "client") {
        logNotification({
          type: "system",
          title: `${co.name} is not a client yet`,
          message: `They accepted ${q.number} and work has started, but the record is still marked "${co.lifecycle}"`
            + `${co.cr ? "" : " with no CR number"}. Open the lead and use "Mark won" — it opens the client form, `
            + `where "no CR yet" is a tick if we are the ones setting this company up.`,
        });
      }
    }
  } catch (e) {
    console.error("[delivery] could not raise the not-yet-a-client notice:", (e as any)?.message ?? e);
  }

  return out;
}

// ──────────────────────────────────────────────────────────────────────────────
// CLIENT REQUEST → WORK
//
// The same journey as above, through the other door. Approving a request in the queue used to write
// one word — `status: "resolved"` — and that was the whole of it: no task, no run, no owner, and no
// link to anything. The client was told their request was finished at the moment it was agreed,
// while the work existed only in the memory of whoever had read it.
//
// Rules, deliberately the same as delivery so the two doors behave alike:
//   · idempotent — keyed on Task.requestId, so a double-click cannot double-book anyone
//   · a request matching no catalogue service STILL becomes a task, titled in the client's own
//     words. Three of the five most recent requests are free text; refusing them would mean the
//     ones people actually send are the ones the system ignores.
//   · a workflow that will not start costs the request its run, not its task
// ──────────────────────────────────────────────────────────────────────────────
export interface AcceptResult {
  taskId: string;
  taskRef: string | null;
  workflowInstanceId: string | null;
  serviceId: string | null;
  serviceName: string | null;
  matched: boolean;
  failure?: string;
}

/**
 * What accepting this request would do, before anyone commits to it.
 *
 * Answered here rather than in the console so it goes through the SAME service matcher and the same
 * engine description that acceptance uses — a preview derived from a second guess would be a new way
 * to be wrong. It also returns the catalogue, because the match is only a guess and an officer shown
 * a wrong service needs to be able to correct it rather than just read about it.
 */
export async function previewAcceptServiceRequest(requestId: string, serviceItemId?: string | null) {
  const rq = await prisma.serviceRequest.findUnique({ where: { id: requestId } });
  if (!rq) throw new Error("Request not found");

  const services = await prisma.serviceItem.findMany({
    select: { id: true, name: true, sla: true, time: true, docType: true, workflowId: true },
    orderBy: { name: "asc" },
  });
  const chosen = serviceItemId ? services.find(s => s.id === serviceItemId) ?? null : null;
  const svc = chosen ?? matchService(String(rq.type ?? ""), services);
  const desc = svc?.workflowId ? await describeTemplate(svc.workflowId) : null;

  // Already accepted is checked on the work, exactly as acceptance does, so the dialog can say so
  // instead of offering a button that will fail.
  const already = await prisma.task.findFirst({ where: { requestId: rq.id }, select: { ref: true, title: true } });

  return {
    requestNumber: rq.number ?? null,
    requestType: rq.type ?? null,
    clientName: rq.clientName ?? null,
    alreadyAccepted: already ? (already.ref ?? already.title ?? "a task") : null,
    rejected: String(rq.status).toLowerCase() === "rejected",
    // Whether the service was chosen by the officer or guessed from the request text — the officer
    // should know which, because a guess is worth checking and a choice is not.
    serviceId: svc?.id ?? null,
    serviceName: svc?.name ?? null,
    matched: !!svc,
    guessed: !!svc && !chosen,
    dueDate: dueDateFrom(svc?.sla, svc?.time) || null,
    docType: svc?.docType ?? null,
    hasWorkflow: !!svc?.workflowId,
    templateName: desc?.name ?? null,
    steps: desc?.steps ?? 0,
    firstStep: desc?.firstStep ?? null,
    // An empty template is bound but cannot run — worth saying before the click, not after.
    templateEmpty: !!svc?.workflowId && !!desc && !desc.hasSteps,
    services: services.map(s => ({ id: s.id, name: s.name, hasWorkflow: !!s.workflowId })),
  };
}

export async function acceptServiceRequest(
  requestId: string,
  opts: { actor?: string; serviceItemId?: string | null; assignee?: string | null; dueDate?: string | null } = {},
): Promise<AcceptResult> {
  const rq = await prisma.serviceRequest.findUnique({ where: { id: requestId } });
  if (!rq) throw new Error("Request not found");
  if (String(rq.status).toLowerCase() === "rejected") throw new Error("That request was rejected — reopen it before accepting");

  // Idempotency, checked on the work rather than the status: a status can be edited by hand, a task
  // cannot appear twice by accident.
  const already = await prisma.task.findFirst({ where: { requestId: rq.id } });
  if (already) throw new Error(`Already accepted — ${already.ref ?? already.title} exists for this request`);

  const services = await prisma.serviceItem.findMany({
    select: { id: true, name: true, sla: true, time: true, docType: true, workflowId: true },
  });
  // An explicit choice from the Accept dialog always wins: the officer looked at it, the matcher only
  // guessed. Falling back to the guess keeps the API usable without the dialog.
  const svc = (opts.serviceItemId ? services.find(s => s.id === opts.serviceItemId) : null)
    ?? matchService(String(rq.type ?? ""), services);

  const label = svc?.name ?? String(rq.type ?? "").trim() ?? "";
  const title = `${label || "Client request"} — ${rq.clientName ?? "Client"}`;

  const task = await prisma.task.create({
    data: {
      ref: await nextNumber("task"),
      title,
      companyId: rq.companyId ?? null,
      clientName: rq.clientName ?? null,
      // Unassigned by default: a bound workflow routes its own steps by role anyway. The old reason
      // beside this — "naming an owner puts work in someone's queue without telling them" — no longer
      // holds: naming one now emails them (see below), so the default is about routing, not silence.
      assignee: (opts.assignee ?? "").trim() || "Unassigned",
      assigneeId: (await resolveStaffByName(opts.assignee))?.id ?? null,
      priority: "medium",
      status: "todo",
      dueDate: opts.dueDate || dueDateFrom(svc?.sla, svc?.time) || "",
      docType: svc?.docType ?? null,
      requestId: rq.id,
    },
  });

  // Naming somebody on acceptance now tells them, rather than dropping work into a queue they only
  // find by looking. Silent when nobody was named — the workflow routes its own steps.
  if (task.assigneeId) {
    notifyTaskAssigned({
      assigneeId: task.assigneeId, title: task.title, clientName: task.clientName,
      dueDate: task.dueDate || null, why: `accepted for ${rq.clientName ?? "a client"}`,
    });
  }

  let runId: string | null = null;
  let failure: string | undefined;
  // Described to the client below. Only filled in when a run actually starts, so the acceptance
  // email never promises a process that failed to launch.
  let stepCount = 0;
  let firstStep: string | null = null;
  // Same as the quotation above: a member of staff accepted this request, so the case opens.
  if (svc?.workflowId) {
    try {
      const run = await startInstance(svc.workflowId, {
        title,
        companyId: rq.companyId ?? null,
        clientName: rq.clientName ?? null,
        variables: {
          serviceId: svc.id, serviceName: svc.name,
          requestId: rq.id, requestNumber: rq.number ?? null,
          ...(svc.docType ? { docType: svc.docType } : {}),
        },
        // See above: underscore keys are the engine's, and reach a run only this way.
        engineVariables: { _trigger: "request_intake", _acceptedAt: nowISO() },
      });
      runId = run?.id ?? null;
      if (runId) {
        await prisma.task.update({ where: { id: task.id }, data: { workflowInstanceId: runId } });
        // Count the human steps in the TEMPLATE, not the tasks created so far: the engine
        // materialises a step only when the token reaches it, so "tasks" is 1 on a seven-step run.
        // Asked of the engine so the number quoted here and the one the Accept preview showed the
        // officer beforehand cannot come from two different rules.
        const desc = await describeTemplate(svc.workflowId);
        stepCount = desc?.steps ?? 0;
        // The real run's active task, where the preview could only read the graph. Same value in
        // practice; this one is the truth because the token has actually arrived.
        firstStep = (run?.tasks ?? []).find((t: any) => t.status === "active")?.title ?? desc?.firstStep ?? null;
      }
    } catch (e: any) {
      // The task stands on its own. A template that will not start is a configuration problem, not a
      // reason for the client's work to go missing.
      failure = String(e?.message ?? e);
    }
  }

  await prisma.serviceRequest.update({
    where: { id: rq.id },
    data: {
      status: "accepted",
      taskId: task.id,
      workflowInstanceId: runId,
      serviceItemId: svc?.id ?? null,
      acceptedAt: nowISO(),
    },
  });

  logActivity({
    type: "task",
    message: `Request ${rq.number ?? ""} accepted — ${title}${runId ? " (workflow started)" : ""}`.trim(),
    user: opts.actor ?? "System",
  });
  logNotification({
    type: "task",
    title: `Work started — ${rq.clientName ?? "client"}`,
    // Say plainly when there is no process behind the task. Ten of fourteen services have no
    // template bound, and a bare "task created" would hide that this one is a to-do, not a flow.
    message: [
      `${rq.number ?? "Request"} · ${task.ref ?? title}`,
      runId ? "workflow started" : (svc ? `no workflow bound to ${svc.name}` : "not in the service catalogue"),
      failure ? `workflow failed: ${failure}` : null,
    ].filter(Boolean).join(" · "),
  });

  // The client's side of the same moment. Until now acceptance was visible only to staff — the
  // client's request simply changed colour in the portal one day with nothing to say why.
  notifyRequestAccepted({
    companyId: rq.companyId ?? null,
    number: rq.number ?? null,
    serviceName: svc?.name ?? String(rq.type ?? "") ?? null,
    hasWorkflow: !!runId,
    steps: stepCount,
    firstStep,
  });

  return {
    taskId: task.id, taskRef: task.ref ?? null, workflowInstanceId: runId,
    serviceId: svc?.id ?? null, serviceName: svc?.name ?? null, matched: !!svc, failure,
  };
}

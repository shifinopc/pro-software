/**
 * Lifecycle history: the record of what the RELATIONSHIP has been.
 *
 * The exact shape of StageTransition, one level up. The pipeline's history answers "how do deals
 * move"; this answers "how do companies move" — lead → prospect → client — which is a different
 * funnel with different owners (marketing and qualification rather than closing).
 *
 * Every writer that creates a company or changes its lifecycle records here: the staff form, the
 * web intake, the booking link, and the lifecycle route. Same rule as the stage table — a history
 * with one forgetful writer is confidently wrong, which is worse than absent.
 */
import { prisma } from "./db.js";

export async function recordLifecycle(db: any, args: {
  companyId: string;
  /** Null = the company entered the system in `to` — an arrival, not a change. */
  from?: string | null;
  to: string;
  changedById?: string | null;
  at: string;
  reason?: string | null;
}) {
  return db.lifecycleTransition.create({
    data: {
      companyId: args.companyId,
      fromLifecycle: args.from ?? null,
      toLifecycle: args.to,
      changedById: args.changedById ?? null,
      changedAt: args.at,
      reason: args.reason ?? null,
    },
  });
}

/**
 * What each marketing effort actually produced.
 *
 * Grouped over COMPANIES carrying a campaign, joined to their WON deals. Three figures per row and
 * all three named, because they answer different questions: how many leads the campaign brought in,
 * how many of those are clients today, and what their won deals came to. Revenue is won-deal value
 * — not invoices, not payments — because attribution is about what the campaign's companies signed
 * for, and the collected-vs-invoiced split already lives on the dashboard under its own names.
 */
export async function campaignPerformance(scope: { companyIds?: string[] | null } = {}) {
  const cos = await prisma.company.findMany({
    where: { campaign: { not: null }, ...(scope.companyIds ? { id: { in: scope.companyIds } } : {}) },
    select: { id: true, campaign: true, lifecycle: true },
  });
  if (!cos.length) return [];
  const wonStages = await prisma.pipelineStage.findMany({ where: { isWon: true }, select: { id: true } });
  const wonDeals = wonStages.length
    ? await prisma.opportunity.findMany({
        where: { companyId: { in: cos.map(c => c.id) }, stageId: { in: wonStages.map(s => s.id) } },
        select: { companyId: true, valueMinor: true },
      })
    : [];
  const byCompany = new Map<string, { count: number; minor: number }>();
  for (const d of wonDeals) {
    const cur = byCompany.get(d.companyId) ?? { count: 0, minor: 0 };
    byCompany.set(d.companyId, { count: cur.count + 1, minor: cur.minor + (d.valueMinor ?? 0) });
  }
  const rows = new Map<string, { companies: number; clients: number; won: number; wonMinor: number }>();
  for (const c of cos) {
    const k = String(c.campaign);
    const cur = rows.get(k) ?? { companies: 0, clients: 0, won: 0, wonMinor: 0 };
    const w = byCompany.get(c.id) ?? { count: 0, minor: 0 };
    rows.set(k, {
      companies: cur.companies + 1,
      clients: cur.clients + (c.lifecycle === "client" ? 1 : 0),
      won: cur.won + w.count,
      wonMinor: cur.wonMinor + w.minor,
    });
  }
  return [...rows.entries()]
    .map(([campaign, v]) => ({ campaign, ...v }))
    .sort((a, b) => b.wonMinor - a.wonMinor || b.companies - a.companies);
}

const DAY = 86_400_000;

/**
 * HOW LONG A LEAD HAS BEEN NEGLECTED — the one definition.
 *
 * A lead is in no pipeline column (no deal to go stale) and owes no follow-up (nobody promised
 * anything), so neither of the deal-facing alarms can see it. This is what catches it.
 *
 * Returns days idle, or NULL when the question does not apply — which is three distinct cases, all
 * of them "not neglected" rather than "fine":
 *   · already a client, or written off — nobody is meant to be chasing it
 *   · has a deal of any kind — even a lost one means a decision was reached
 *   · no date at all — predates the history, and nagging about day one of an unknown is noise
 *
 * PROSPECTS COUNT, not just leads. The hourly job has always chased both, and a prospect nobody has
 * opened a deal for is if anything the more neglected of the two — somebody said there was something
 * there and then stopped. Restricting this to `lead` would have quietly switched half that job off.
 *
 * Extracted because the hourly job and the Leads screen both need it. Written twice it would drift,
 * and a screen whose "Idle" tab disagrees with the notification people received is worse than no
 * tab: it teaches them the tab is wrong.
 */
export function idleDaysOf(
  lead: { lifecycle: string; deals: number; lastContactAt?: string | null; arrivedAt?: string | null; createdAt?: string | null },
  now: number = Date.now(),
): number | null {
  if (lead.lifecycle !== "lead" && lead.lifecycle !== "prospect") return null;
  if (lead.deals > 0) return null;
  // Measured from the last thing that HAPPENED, falling back to when it arrived. `createdAt` is the
  // last resort only — it means "client since" and is empty on most leads.
  const since = Date.parse(String(lead.lastContactAt ?? lead.arrivedAt ?? lead.createdAt ?? ""));
  if (!Number.isFinite(since)) return null;
  return Math.floor((now - since) / DAY);
}
const avg = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : null);

/**
 * The relationship funnel, and how fast companies move through it.
 *
 * Counts are CURRENT state (from Company), because "how many prospects do we have" is a question
 * about now. Durations are from the transitions, completed hops only, and each figure carries its
 * sample size — an average over two companies is an anecdote wearing a decimal point. `since` is
 * returned so the screen can say when the record began instead of presenting a week of history as
 * an eternal truth.
 */
export async function lifecycleAnalytics(scope: { companyIds?: string[] | null } = {}) {
  const coWhere = scope.companyIds ? { id: { in: scope.companyIds } } : {};
  const current = await prisma.company.groupBy({ by: ["lifecycle"], where: coWhere, _count: { _all: true } });
  const counts = new Map(current.map(c => [c.lifecycle, c._count._all]));

  const rows = await prisma.lifecycleTransition.findMany({
    where: scope.companyIds ? { companyId: { in: scope.companyIds } } : {},
    orderBy: [{ companyId: "asc" }, { changedAt: "asc" }],
    take: 20000,
  });

  // First time each company reached each state — repeat visits (reopened lost leads) do not reset
  // the clock, because "how long did it take" means the first time it happened.
  const firstAt = new Map<string, Map<string, number>>();
  for (const r of rows) {
    const per = firstAt.get(r.companyId) ?? new Map<string, number>();
    if (!per.has(r.toLifecycle)) per.set(r.toLifecycle, Date.parse(r.changedAt));
    // An arrival row's FROM state never happened; only `to` states count as reached.
    firstAt.set(r.companyId, per);
  }

  const hop = (from: string, to: string) => {
    const xs: number[] = [];
    for (const per of firstAt.values()) {
      const a = per.get(from), b = per.get(to);
      if (a != null && b != null && b >= a) xs.push((b - a) / DAY);
    }
    return { avgDays: avg(xs), samples: xs.length };
  };

  return {
    funnel: ["lead", "prospect", "client"].map(s => ({ state: s, count: counts.get(s) ?? 0 })),
    lost: counts.get("lost") ?? 0,
    churned: counts.get("churned") ?? 0,
    conversion: {
      leadToProspect: hop("lead", "prospect"),
      prospectToClient: hop("prospect", "client"),
      leadToClient: hop("lead", "client"),
    },
    // Reduced, not rows[0] — the query orders by COMPANY first, so the first row is whichever
    // company sorts lowest, not whichever change came earliest.
    since: rows.length ? rows.reduce((m, r) => (r.changedAt < m ? r.changedAt : m), rows[0].changedAt).slice(0, 10) : null,
    recorded: rows.length,
  };
}

/**
 * WHERE THE OPEN LEADS STAND, BY PIPELINE STAGE — the lead's status, as at NOW.
 *
 * Not as at the end of the report's range, and labelled that way on the screen: reconstructing a
 * stage on a past date means replaying StageTransition per deal, and a figure that says "now" and
 * means it is better than one that looks historical and is approximate.
 *
 * A lead with several deals is counted under the one most recently moved — it is one lead, and
 * counting it twice would make the column add up to more leads than exist. A lead with NO deal
 * gets its own line rather than being dropped: until every lead enters the pipeline, "no deal
 * yet" is the most common status there is, and hiding it would make the board look complete.
 */
/** One lead, as the spreadsheet prints it. */
export type LeadLine = {
  name: string; owner: string; lifecycle: string; stage: string;
  /** What they came for, as the lead carries it — the whole list, not one of them. */
  product: string;
  deal: string; valueMinor: number | null; currency: string;
  source: string; campaign: string; city: string; phone: string; email: string;
  /** What the period did to it — the movement this lead was counted in, in words. */
  movement: string;
  firstSeen: string; lastContact: string; nextFollowUp: string;
  /** Days since anybody logged anything. The column that finds the forgotten ones. */
  idleDays: number | null;
};

async function openLeadsByStage(companyIds: string[]): Promise<{ rows: { name: string; count: number }[]; byStage: Map<string, string[]> }> {
  const open = await prisma.company.findMany({
    where: { id: { in: companyIds }, lifecycle: { in: ["lead", "prospect"] } },
    select: { id: true },
  });
  if (!open.length) return { rows: [], byStage: new Map() };
  const ids = open.map(c => c.id);
  const deals = await prisma.opportunity.findMany({
    where: { companyId: { in: ids } },
    select: { companyId: true, stageId: true },
    orderBy: { stageAt: "asc" },           // ascending, so the last write per company is the latest
  });
  const stages = await prisma.pipelineStage.findMany({ select: { id: true, name: true }, orderBy: [{ sort: "asc" }] });
  const nameOf = new Map(stages.map(s => [s.id, s.name]));
  const order = new Map(stages.map((s, i) => [s.name, i]));

  const stageOf = new Map<string, string>();
  for (const d of deals) stageOf.set(d.companyId, nameOf.get(d.stageId) ?? "Unknown stage");

  const byStage = new Map<string, string[]>();
  for (const id of ids) {
    const key = stageOf.get(id) ?? "No deal yet";
    byStage.set(key, [...(byStage.get(key) ?? []), id]);
  }
  const rows = [...byStage.entries()]
    .map(([name, xs]) => ({ name, count: xs.length }))
    // Pipeline order, with the un-carded leads last — they are not a stage, they are the gap.
    .sort((a, b) => (order.get(a.name) ?? 99) - (order.get(b.name) ?? 99) || a.name.localeCompare(b.name));
  return { rows, byStage };
}

/**
 * One line of the lead status report — one PRODUCT, not one salesperson.
 *
 * `groupKey` is the product exactly as the lead carries it, and `group` is what the screen prints.
 * They differ only for the leads that name no product at all, where the key is "" and the label is
 * a sentence.
 */
export interface LeadStatusRow {
  groupKey: string;
  group: string;
  /** False for the two catch-all rows, so the screen can print them in the muted ink. */
  listed: boolean;
  newLeads: number;
  toProspect: number;
  toClient: number;
  lost: number;
  openAtEnd: number;
}

/**
 * WHAT HAPPENED TO THE LEADS, BETWEEN TWO DATES, PER PRODUCT.
 *
 * `lifecycleAnalytics` above answers "where does the book stand today"; this answers the question
 * a manager actually asks in a meeting — how many came in last month, how many moved, how many we
 * lost, and whose they were. Both read the same append-only `LifecycleTransition` rows, so neither
 * needs anything new to be captured.
 *
 * THE COUNTING RULES, because a funnel is only as honest as its definitions:
 *
 *  · new leads  — the ARRIVAL row (fromLifecycle null) landing on `lead` inside the range. A lead
 *                 re-opened after being lost is not new; it never arrives twice.
 *  · → prospect / → client / lost — counted ONCE PER COMPANY per state, however many times it
 *                 bounced in the range. Two rows for one company moving back and forth would make
 *                 a busy week look like a good one.
 *  · open at end — reconstructed AS AT the end of the range from the transitions, not read off the
 *                 company's current lifecycle. Asking "how many were open in March" of today's
 *                 column answers a different question and silently rewrites history every day.
 *
 * GROUPED BY WHAT THEY CAME FOR. The question this answers is which SERVICE is bringing leads in
 * and which is converting them — "Auditing brought 130 leads and closed 4" is a decision about
 * where to spend next quarter. Grouped by salesperson it answered a different question, about
 * people rather than about the business, and the firm asked for this one.
 *
 * `Company.service` holds a COMMA-SEPARATED list, because a lead wanting company formation usually
 * wants the PRO work after it. Split here exactly as the Leads screen's product filter splits it,
 * so a lead that appears under "Business Setup" in the filter appears under it here.
 *
 * WHICH MEANS THE ROWS CAN ADD UP TO MORE THAN THE TOTAL, and that is correct: one lead wanting
 * two things is one lead and two opportunities to sell. So the totals are counted over DISTINCT
 * COMPANIES as the pass runs, never by summing the rows — a footer that is the sum of a column it
 * does not match is how a report stops being believed.
 *
 * The product is the one on the lead TODAY, not as at the end of the range. Nothing dates changes
 * to that field, and inventing a history for it would be a bigger lie than the one it fixed.
 */
export async function leadStatusReport(opts: {
  from: string;
  to: string;
  companyIds?: string[] | null;
  source?: string | null;
  campaign?: string | null;
  /**
   * WHICH COMPANIES ARE BEHIND ONE NUMBER. Asked of the SAME function that produced the number,
   * not a second query with the rules written out again — that is how a drill-down comes to
   * disagree with the total it was opened from. `group` is a product name, "" for the leads that
   * name none, or "all" for the TOTAL row.
   */
  detailFor?: { group: string | null; bucket: string } | null;
  /**
   * EVERY LEAD, ONE ROW EACH — not just the counts.
   *
   * The report was five numbers per salesperson and a stage tally, which answers "how many" and
   * nothing else: the firm could not see which lead was where, who owned it, or when anybody last
   * spoke to it. Built from the same pass as the counts, so a lead in this list and the number it
   * was counted in can never disagree.
   */
  includeLeads?: boolean;
}): Promise<{
  rows: LeadStatusRow[];
  totals: Omit<LeadStatusRow, "groupKey" | "group" | "listed">;
  stages: { name: string; count: number }[];
  detail?: { id: string; name: string; owner: string; stage: string }[];
  leads?: LeadLine[];
  from: string; to: string; since: string | null;
}> {
  const { from, to } = opts;
  // Inclusive of the end date: `changedAt` is a full ISO timestamp, so "<= to" would drop
  // everything that happened on the last day after midnight.
  const end = `${to}T23:59:59.999Z`;

  const cos = await prisma.company.findMany({
    where: {
      ...(opts.companyIds ? { id: { in: opts.companyIds } } : {}),
      ...(opts.source ? { source: opts.source } : {}),
      ...(opts.campaign ? { campaign: opts.campaign } : {}),
    },
    select: { id: true, ownerId: true, service: true },
  });
  if (!cos.length) {
    return { rows: [], totals: { newLeads: 0, toProspect: 0, toClient: 0, lost: 0, openAtEnd: 0 }, stages: [], from, to, since: null };
  }
  const ownerOf = new Map(cos.map(c => [c.id, c.ownerId ?? null]));
  /**
   * The products one lead wants. The same split the Leads screen's filter uses, so the two agree.
   * Always at least one entry: a lead nobody has tagged is a row of its own, not a gap — "we took
   * 60 leads and do not know what 17 of them wanted" is the most actionable line on the report.
   */
  const NO_PRODUCT = "";
  const OFF_LIST = " off-list";
  /**
   * ONLY THE PRODUCTS THE FIRM HAS ACTUALLY ADDED GET A ROW OF THEIR OWN.
   *
   * The Product box on the lead form is a free-text field with suggestions — somebody may type
   * past the list, and does. On this database that produced a row called "To add additional
   * ACTIVITY" and another called "tradename and logo", from one lead whose Product field held a
   * sentence with a comma in it. A report nobody can read down is not a report.
   *
   * So each part is matched against the Product list, case-insensitively, and takes the
   * catalogue's OWN spelling — which also merges "business setup" with "Business Setup" instead
   * of printing both.
   *
   * Retired products are matched too. A product the firm has stopped selling still sold, and a
   * report of last year that silently reclassified it would be wrong about last year.
   *
   * WHAT DOES NOT MATCH GOES TO "OTHER", when the firm has an Other. That entry is on the list
   * precisely for the work that is not one of the named few, so a lead whose box reads "Zatca
   * Assessment" is an Other sale — not a defect to be shown in a row of its own. The report then
   * speaks the firm's own vocabulary: the products on the list, and "Not set", which is the same
   * pair of words the Leads screen's product filter uses.
   *
   * Only when there is no Other to fold into does the off-list row appear, because inventing a
   * product name for a firm that has not got one would be worse than an extra row. Nothing is
   * ever dropped either way: a lead the total counts has to be on a row somebody can open, or
   * the column stops adding up to the figure under it and the report stops being believed.
   */
  const catalogue = await prisma.product.findMany({ select: { name: true } });
  const canonical = new Map(catalogue.map(p => [p.name.trim().toLowerCase(), p.name.trim()]));
  const OTHER = canonical.get("other") ?? null;
  const productsOf = new Map(cos.map(c => {
    const parts = String(c.service ?? "").split(",").map(x => x.trim()).filter(Boolean);
    if (!parts.length) return [c.id, [NO_PRODUCT]];
    return [c.id, [...new Set(parts.map(x => canonical.get(x.toLowerCase()) ?? OTHER ?? OFF_LIST))]];
  }));

  // Everything up to the end of the range: the in-range rows are the movements, and the earlier
  // ones are what each company's state at the end of the range is reconstructed from.
  const rows = await prisma.lifecycleTransition.findMany({
    where: { companyId: { in: cos.map(c => c.id) }, changedAt: { lte: end } },
    orderBy: { changedAt: "asc" },
    select: { companyId: true, fromLifecycle: true, toLifecycle: true, changedAt: true },
  });

  const stateAtEnd = new Map<string, string>();
  const seen = new Set<string>();                       // `${companyId}|${bucket}` — once each
  const per = new Map<string, LeadStatusRow>();
  const line = (groupKey: string) => {
    let r = per.get(groupKey);
    if (!r) per.set(groupKey, (r = {
      groupKey,
      // "Not set" rather than a sentence of our own: it is what the Leads screen's product filter
      // calls the same leads, and one name for one thing is worth more than a better name.
      group: groupKey === NO_PRODUCT ? "Not set"
        : groupKey === OFF_LIST ? "Not on the product list"
        : groupKey,
      listed: groupKey !== NO_PRODUCT && groupKey !== OFF_LIST,
      newLeads: 0, toProspect: 0, toClient: 0, lost: 0, openAtEnd: 0,
    }));
    return r;
  };
  // Counted over DISTINCT COMPANIES while the pass runs, not summed from the rows afterwards: a
  // lead wanting two products is on two rows and is still one lead.
  const totals = { newLeads: 0, toProspect: 0, toClient: 0, lost: 0, openAtEnd: 0 };
  const want = opts.detailFor ?? null;
  const picked = new Set<string>();
  const wanted = (companyId: string, bucket: string) => {
    if (!want || want.bucket !== bucket) return;
    // "all" is the TOTAL row — every product, and the ones with none.
    if (want.group === "all" || (productsOf.get(companyId) ?? []).includes(String(want.group ?? ""))) picked.add(companyId);
  };
  // What the period did to each company, in the order it did it — the words the per-lead sheet
  // prints. Recorded HERE, where the counting happens, so a lead that reads "Became a client"
  // is by construction one of the companies in that column's figure.
  const moved = new Map<string, string[]>();
  const MOVE_WORD: Record<string, string> = {
    newLeads: "New lead", toProspect: "Became a prospect", toClient: "Became a client", lost: "Lost",
  };
  const once = (companyId: string, bucket: keyof LeadStatusRow & ("newLeads" | "toProspect" | "toClient" | "lost")) => {
    const key = `${companyId}|${bucket}`;
    if (seen.has(key)) return;
    seen.add(key);
    // Every product this lead named, and the total exactly once.
    for (const prod of productsOf.get(companyId) ?? [NO_PRODUCT]) line(prod)[bucket]++;
    totals[bucket]++;
    moved.set(companyId, [...(moved.get(companyId) ?? []), MOVE_WORD[bucket]]);
    wanted(companyId, bucket);
  };

  for (const r of rows) {
    stateAtEnd.set(r.companyId, r.toLifecycle);          // ordered ascending, so the last wins
    const day = r.changedAt.slice(0, 10);
    if (day < from || day > to) continue;
    if (r.fromLifecycle === null && r.toLifecycle === "lead") once(r.companyId, "newLeads");
    else if (r.toLifecycle === "prospect") once(r.companyId, "toProspect");
    else if (r.toLifecycle === "client") once(r.companyId, "toClient");
    else if (r.toLifecycle === "lost") once(r.companyId, "lost");
  }
  for (const [companyId, state] of stateAtEnd) {
    if (state !== "lead" && state !== "prospect") continue;
    for (const prod of productsOf.get(companyId) ?? [NO_PRODUCT]) line(prod).openAtEnd++;
    totals.openAtEnd++;
    wanted(companyId, "openAtEnd");
  }

  // Owners are still named on the per-lead sheet below, so their names are still needed — they are
  // no longer what the report is grouped BY.
  const ownerIds = [...new Set([...ownerOf.values()].filter(Boolean))] as string[];
  const users = ownerIds.length
    ? await prisma.user.findMany({ where: { id: { in: ownerIds } }, select: { id: true, name: true } })
    : [];
  const nameOf = new Map(users.map(u => [u.id, u.name]));

  const out = [...per.values()]
    // A product with nothing at all in the period is not printed. Unlike a salesperson, whose row
    // of zeros was itself the point, a product nobody asked for this month is noise on a list that
    // grows every time somebody types a new one into the box.
    .filter(r => r.newLeads || r.toProspect || r.toClient || r.lost || r.openAtEnd)
    // Busiest first; the leads nobody tagged last, where "No deal yet" sits on the stage tally —
    // it is not a product, it is the gap.
    // The real products first, busiest at the top; the two catch-alls after them, with the leads
    // nobody tagged at all last of all.
    .sort((a, b) =>
      (a.listed ? 0 : 1) - (b.listed ? 0 : 1)
      || (a.groupKey === NO_PRODUCT ? 1 : 0) - (b.groupKey === NO_PRODUCT ? 1 : 0)
      || (b.newLeads + b.toClient) - (a.newLeads + a.toClient)
      || a.group.localeCompare(b.group));

  // The day the history starts. A report that begins before it cannot be read as a whole truth,
  // and saying so on the screen is cheaper than everyone learning it the hard way.
  const first = await prisma.lifecycleTransition.findFirst({ orderBy: { changedAt: "asc" }, select: { changedAt: true } });

  const byStage = await openLeadsByStage(cos.map(c => c.id));
  // A stage cell drills down too: "stage:Quoted" is 15 companies, and which 15 is the question.
  if (want?.bucket.startsWith("stage:")) {
    for (const id of byStage.byStage.get(want.bucket.slice(6)) ?? []) {
      if (want.group === "all" || (productsOf.get(id) ?? []).includes(String(want.group ?? ""))) picked.add(id);
    }
  }

  let detail: { id: string; name: string; owner: string; stage: string }[] | undefined;
  if (want) {
    const named = await prisma.company.findMany({
      where: { id: { in: [...picked] } },
      select: { id: true, name: true, ownerId: true, lifecycle: true },
      orderBy: { name: "asc" },
      // shortcut: 300 names is already more than anybody reads off a screen; the count above is
      // the figure, this is the "who". Raise it when somebody actually asks to scroll 300 rows.
      take: 300,
    });
    const stageByCompany = new Map<string, string>();
    for (const [stage, xs] of byStage.byStage) for (const id of xs) stageByCompany.set(id, stage);
    detail = named.map(c => ({
      id: c.id,
      name: c.name,
      owner: c.ownerId ? (nameOf.get(c.ownerId) ?? "Someone who has left") : "Unassigned",
      // A company that has left the leads behind says so, rather than showing a stale stage.
      stage: c.lifecycle === "client" ? "Client" : c.lifecycle === "lost" ? "Lost" : (stageByCompany.get(c.id) ?? "No deal yet"),
    }));
  }

  /**
   * THE LEAD-LEVEL SHEET.
   *
   * WHICH LEADS: every company the report counted anywhere — the ones that moved inside the
   * period, and the ones still open at the end of it. Exactly the union of the numbers above, so
   * the two sheets add up to each other by construction rather than by a second query agreeing.
   *
   * `stage` prefers what the company has BECOME over where its card sits: a client whose old deal
   * is still in Quoted is a client, and printing "Quoted" beside it is how a report gets argued
   * with instead of read.
   */
  let leads: LeadLine[] | undefined;
  if (opts.includeLeads) {
    const want2 = new Set<string>([...moved.keys()]);
    for (const [companyId, state] of stateAtEnd) if (state === "lead" || state === "prospect") want2.add(companyId);
    const ids2 = [...want2];
    const [cos2, deals2, lastInts, nextFus] = await Promise.all([
      prisma.company.findMany({
        where: { id: { in: ids2 } },
        select: {
          id: true, name: true, lifecycle: true, ownerId: true, source: true, campaign: true,
          city: true, phone: true, email: true, createdAt: true,
        },
      }),
      prisma.opportunity.findMany({
        where: { companyId: { in: ids2 } },
        select: { companyId: true, title: true, valueMinor: true, currency: true, stageAt: true, stage: { select: { name: true, sort: true } } },
        orderBy: { stageAt: "asc" },   // ascending: the last write per company wins below
      }),
      prisma.interaction.findMany({
        where: { companyId: { in: ids2 } },
        select: { companyId: true, at: true, kind: true },
        orderBy: { at: "asc" },
      }),
      prisma.interaction.findMany({
        where: { companyId: { in: ids2 }, nextActionAt: { not: null }, nextActionDoneAt: null, cancelledAt: null },
        select: { companyId: true, nextAction: true, nextActionAt: true },
        orderBy: { nextActionAt: "desc" },  // descending: the soonest wins below
      }),
    ]);
    // WHEN IT FIRST APPEARED. `Company.createdAt` is empty on everything that arrived by import —
    // all 200 leads in this database — so the lifecycle history answers it instead: the first
    // transition is the day the record entered the ladder. Printing a blank column would be
    // technically true and useless.
    const firstSeenOf = new Map<string, string>();
    for (const t of rows) if (!firstSeenOf.has(t.companyId)) firstSeenOf.set(t.companyId, t.changedAt.slice(0, 10));
    const dealOf = new Map(deals2.map(d => [d.companyId, d]));
    const lastOf = new Map(lastInts.map(i => [i.companyId, i]));
    const nextOf = new Map(nextFus.map(i => [i.companyId, i]));
    const todayDay = new Date().toISOString().slice(0, 10);
    const LIFE: Record<string, string> = { lead: "Lead", prospect: "Prospect", client: "Client", lost: "Lost" };

    leads = cos2.map(c => {
      const d = dealOf.get(c.id);
      const last = lastOf.get(c.id);
      const next = nextOf.get(c.id);
      const lastDay = last ? String(last.at).slice(0, 10) : "";
      return {
        name: c.name,
        owner: c.ownerId ? (nameOf.get(c.ownerId) ?? "Someone who has left") : "Unassigned",
        // The whole list on the lead, not split: this sheet is one row per LEAD, and splitting
        // here would print the same company twice to agree with a summary that counts it once.
        product: (productsOf.get(c.id) ?? []).filter(Boolean).join(", "),
        lifecycle: LIFE[String(c.lifecycle)] ?? String(c.lifecycle ?? ""),
        stage: c.lifecycle === "client" ? "Client"
          : c.lifecycle === "lost" ? "Lost"
          : (d?.stage?.name ?? "No deal yet"),
        deal: d?.title ?? "",
        valueMinor: d?.valueMinor ?? null,
        currency: d?.currency ?? "",
        source: c.source ?? "",
        campaign: c.campaign ?? "",
        city: c.city ?? "",
        phone: c.phone ?? "",
        email: c.email ?? "",
        // Blank, not "No change": the column is a list of what happened, and a word in every cell
        // of it would make the ones that did move harder to find.
        movement: (moved.get(c.id) ?? []).join(" → "),
        firstSeen: String(c.createdAt ?? "").slice(0, 10) || (firstSeenOf.get(c.id) ?? ""),
        lastContact: lastDay,
        nextFollowUp: next ? `${String(next.nextActionAt).slice(0, 10)} · ${next.nextAction ?? ""}`.trim() : "",
        // Null rather than a big number when nobody has EVER logged anything: "never contacted"
        // and "contacted 400 days ago" are different problems and the sheet should not merge them.
        idleDays: lastDay ? Math.max(0, Math.round((Date.parse(todayDay) - Date.parse(lastDay)) / 86400000)) : null,
      };
    }).sort((a, b) =>
      /**
       * THE PERIOD FIRST, THEN THE SILENCE.
       *
       * Everything that MOVED in the range sits at the top, because that is what the report is
       * about and a reader opening it should land on it. Under that, the longest silence first.
       *
       * Never-contacted goes LAST, not first, however neglected it is: this database holds 150-odd
       * imported leads nobody has ever rung, and putting them above everything buries the twenty
       * rows the month actually produced under a wall of empty ones.
       */
      (a.movement ? 0 : 1) - (b.movement ? 0 : 1)
      || (b.idleDays ?? -1) - (a.idleDays ?? -1)
      || a.name.localeCompare(b.name));
  }

  return { rows: out, totals, stages: byStage.rows, detail, leads, from, to, since: first?.changedAt.slice(0, 10) ?? null };
}

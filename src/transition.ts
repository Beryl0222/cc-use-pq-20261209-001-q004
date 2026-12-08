import { type GrantRecord, type GrantAllowance, date } from "./exchange.js";
import { requireInput } from "./markup.js";
import type { Ledger, Reference, Ticket } from "./ledger.js";

/**
 * 一份合并转接声明的完整状态。审批内容被拆成若干分段随材料送达，
 * 只有收齐 part=1..total 的全部分段且表头一致时 complete 才为 true；
 * 未完整的声明不能作为新站点签收或回执转接的依据。
 */
export interface Declaration {
  id: string;
  oldSite: string;
  newSite: string;
  earliest: string;
  totalParts: number;
  segments: GrantRecord[];
  allowances: GrantAllowance[];
  complete: boolean;
  proof: Reference;
  references: Reference[];
}

export type HandoverState = "withdrawn" | "in_transit" | "transferred" | "completed";

export interface DeclarationView {
  id: string;
  oldSite: string;
  newSite: string;
  earliest: string;
  complete: boolean;
  totalParts: number;
  receivedParts: number;
  languages: { language: string; limit: number; used: number; remaining: number }[];
  proof: Reference;
  references: Reference[];
}

export interface LegView {
  site: string;
  declaration: string;
  total: number;
  received: number;
  cancelled: number;
  pending: number;
  status: "in_transit" | "partial" | "completed" | "withdrawn";
  proof: Reference;
}

export interface HandoverTicketView {
  source: string;
  ticket: string;
  sku: string;
  language: string;
  oldSite: string;
  batch: string;
  sendDate: string | null;
  total: number;
  received: number;
  cancelled: number;
  redirected: number;
  oldPending: number;
  status: string;
  state: HandoverState;
  transferable: boolean;
  eligibleGrant: { id: string; newSite: string; earliest: string; language: string; capacityRemaining: number } | null;
  legs: LegView[];
  proof: Reference;
}

export interface HandoverReport {
  date: string;
  declarations: DeclarationView[];
  tickets: HandoverTicketView[];
  summary: {
    tickets: number;
    withdrawn: number;
    inTransit: number;
    transferred: number;
    completed: number;
    transferable: number;
    oldPendingCopies: number;
    transferableCopies: number;
    declarationsComplete: number;
    declarationsPartial: number;
  };
}

export function grantAllowance(declaration: Declaration, language: string): number | undefined {
  return declaration.allowances.find(item => item.language === language)?.limit;
}

/** 把一个审批分段合并进声明；分段缺失、重复或表头/容量冲突都拒绝。 */
export function assembleDeclaration(current: Declaration | undefined, segment: GrantRecord, reference: Reference): Declaration {
  const at = segment.bytes.from;
  if (!current) {
    return {
      id: segment.id,
      oldSite: segment.oldSite,
      newSite: segment.newSite,
      earliest: segment.earliest,
      totalParts: segment.total,
      segments: [segment],
      allowances: segment.allowances.map(item => ({...item})),
      complete: segment.total === 1 && segment.part === 1,
      proof: reference,
      references: [reference],
    };
  }
  requireInput(current.oldSite === segment.oldSite && current.newSite === segment.newSite &&
    current.earliest === segment.earliest && current.totalParts === segment.total,
    "grant_conflict",at,"同一份转接声明的分段表头不一致");
  requireInput(!current.segments.some(item => item.part === segment.part),
    "grant_segment",at,"转接声明的分段序号重复");
  const allowances = current.allowances.map(item => ({...item}));
  for (const line of segment.allowances) {
    const existing = allowances.find(item => item.language === line.language);
    if (existing) {
      requireInput(existing.limit === line.limit,"grant_conflict",at,"同一声明对同一语种的容量不一致");
    } else {
      allowances.push({...line});
    }
  }
  const segments = [...current.segments,segment].sort((a,b)=>a.part-b.part);
  const parts = new Set(segments.map(item=>item.part));
  const complete = parts.size === current.totalParts && segments.every(item=>item.part>=1 && item.part<=current.totalParts);
  return {
    ...current,
    segments,
    allowances,
    complete,
    references: [...current.references,reference],
  };
}

/**
 * 回执在交接视角下的归属状态：
 * withdrawn 撤回；in_transit 仍在旧站在途；transferred 已有份数转给新站；
 * completed 旧站点收全部完成。
 */
export function handoverState(ticket: Ticket): HandoverState {
  if (ticket.legs.length > 0) return "transferred";
  const oldPending = ticket.total - ticket.cancelled - ticket.received - ticket.redirected;
  if (oldPending > 0) return "in_transit";
  return ticket.received > 0 ? "completed" : "withdrawn";
}

function legStatus(leg: Ticket["legs"][number]): LegView["status"] {
  const pending = leg.total - leg.cancelled - leg.received;
  if (pending > 0) return leg.received > 0 ? "partial" : "in_transit";
  return leg.received > 0 ? "completed" : "withdrawn";
}

/** 某声明在某语种下仍被在途转接占用的容量（已撤销的新站份数释放额度）。 */
export function grantUsed(ledger: Ledger, grantId: string, language: string): number {
  let used = 0;
  for (const ticket of ledger.tickets()) {
    for (const leg of ticket.legs) {
      if (leg.declaration === grantId && ticket.language === language) {
        used += Math.max(0, leg.total - leg.cancelled);
      }
    }
  }
  return used;
}

/** 同一交接报告的备用导出名，便于按模块习惯调用。 */
export const transitionReport = handoverReport;
export const handover = handoverReport;
export const listDeclarations = declarationViews;

export function declarationViews(ledger: Ledger, id?: string): DeclarationView[] {
  const rows = ledger.declarations();
  if (id !== undefined) {
    requireInput(rows.some(item=>item.id===id),"grant",0,"找不到该转接声明");
  }
  return rows.filter(item=>id===undefined || item.id===id)
    .sort((a,b)=>a.id<b.id?-1:Number(a.id>b.id))
    .map(declaration=>({
      id:declaration.id,
      oldSite:declaration.oldSite,
      newSite:declaration.newSite,
      earliest:declaration.earliest,
      complete:declaration.complete,
      totalParts:declaration.totalParts,
      receivedParts:declaration.segments.length,
      languages:declaration.allowances.map(item=>{
        const used = grantUsed(ledger,declaration.id,item.language);
        return {language:item.language,limit:item.limit,used,remaining:Math.max(0,item.limit-used)};
      }),
      proof:declaration.proof,
      references:declaration.references,
    }));
}

function sendDateOf(ledger: Ledger, ticket: Ticket): string | null {
  const receipt = ledger.history().find(row=>row.source===ticket.source && row.batch===ticket.proof.batch &&
    row.outcome!=="duplicate");
  return receipt?.date ?? null;
}

function eligibleGrantFor(ledger: Ledger, ticket: Ticket, date: string, newSite?: string) {
  const oldPending = ticket.total - ticket.cancelled - ticket.received - ticket.redirected;
  if (oldPending <= 0) return null;
  const matches = ledger.declarations().filter(declaration=>
    declaration.complete &&
    declaration.oldSite===ticket.site &&
    (!newSite || declaration.newSite===newSite) &&
    declaration.earliest<=date &&
    grantAllowance(declaration,ticket.language)!==undefined);
  matches.sort((a,b)=>a.earliest<b.earliest?-1:Number(a.earliest>b.earliest) || a.id<b.id?-1:Number(a.id>b.id));
  for (const declaration of matches) {
    const limit = grantAllowance(declaration,ticket.language)!;
    const remaining = Math.max(0,limit-grantUsed(ledger,declaration.id,ticket.language));
    if (remaining>0) {
      return {id:declaration.id,newSite:declaration.newSite,earliest:declaration.earliest,
        language:ticket.language,capacityRemaining:remaining};
    }
  }
  return null;
}

export interface HandoverOptions {
  oldSite?: string;
  newSite?: string;
  date?: string;
}

export function handoverReport(ledger: Ledger, options: HandoverOptions = {}): HandoverReport {
  const referenceDate = date(options.date ?? new Date().toISOString().slice(0, 10), 0);
  if (options.oldSite) requireInput(ledger.catalog.site(options.oldSite), "site", 0, "未登记的旧书屋");
  if (options.newSite) requireInput(ledger.catalog.site(options.newSite), "site", 0, "未登记的新书屋");
  const declarations = declarationViews(ledger);
  const tickets: HandoverTicketView[] = [];
  for (const ticket of ledger.tickets().sort((a,b)=>
    a.site<b.site?-1:Number(a.site>b.site) || a.source<b.source?-1:Number(a.source>b.source) ||
    a.ticket<b.ticket?-1:Number(a.ticket>b.ticket))) {
    if (options.oldSite && ticket.site!==options.oldSite) continue;
    const legs: LegView[] = ticket.legs.map(leg=>({
      site:leg.site,declaration:leg.declaration,total:leg.total,received:leg.received,
      cancelled:leg.cancelled,pending:leg.total-leg.cancelled-leg.received,
      status:legStatus(leg),proof:leg.proof,
    }));
    const state = handoverState(ticket);
    const eligible = options.newSite || ticket.legs.length===0
      ? eligibleGrantFor(ledger,ticket,referenceDate,options.newSite)
      : null;
    // 已部分转接的回执不再算作“可整体改转”，但其旧站剩余仍可被其他声明覆盖。
    const oldPending = ticket.total-ticket.cancelled-ticket.received-ticket.redirected;
    const transferable = state!=="transferred" && oldPending>0 && eligible!==null;
    if (options.newSite && !legs.some(leg=>leg.site===options.newSite) && eligible?.newSite!==options.newSite) continue;
    tickets.push({
      source:ticket.source,ticket:ticket.ticket,sku:ticket.sku,language:ticket.language,
      oldSite:ticket.site,batch:ticket.proof.batch,sendDate:sendDateOf(ledger,ticket),
      total:ticket.total,received:ticket.received,cancelled:ticket.cancelled,
      redirected:ticket.redirected,oldPending,
      status:ticketStatusName(ticket),state,transferable,eligibleGrant:transferable?eligible:null,
      legs,proof:ticket.proof,
    });
  }
  const summary = {
    tickets:tickets.length,
    withdrawn:tickets.filter(row=>row.state==="withdrawn").length,
    inTransit:tickets.filter(row=>row.state==="in_transit").length,
    transferred:tickets.filter(row=>row.state==="transferred").length,
    completed:tickets.filter(row=>row.state==="completed").length,
    transferable:tickets.filter(row=>row.transferable).length,
    oldPendingCopies:tickets.reduce((sum,row)=>sum+Math.max(0,row.oldPending),0),
    transferableCopies:tickets.reduce((sum,row)=>sum+(row.transferable?Math.min(row.oldPending,row.eligibleGrant!.capacityRemaining):0),0),
    declarationsComplete:declarations.filter(row=>row.complete).length,
    declarationsPartial:declarations.filter(row=>!row.complete).length,
  };
  return {date:referenceDate,declarations,tickets,summary};
}

/** 与 dispatch.ticketStatus 相同的四态名称，供报告直接展示。 */
function ticketStatusName(ticket: Ticket): string {
  const oldPending = ticket.total-ticket.cancelled-ticket.received-ticket.redirected;
  const legPending = ticket.legs.reduce((sum,leg)=>sum+leg.total-leg.cancelled-leg.received,0);
  const outstanding = oldPending+legPending;
  const receivedAll = ticket.received+ticket.legs.reduce((sum,leg)=>sum+leg.received,0);
  if (outstanding===0) return receivedAll>0 ? "completed" : "withdrawn";
  return receivedAll>0 ? "partial" : "in_transit";
}

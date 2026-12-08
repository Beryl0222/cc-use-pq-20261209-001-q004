import { createHash } from "node:crypto";
import { type Batch, type Book, type Allocation, type Transfer, type GrantRecord } from "./exchange.js";
import { Catalog } from "./catalog.js";
import { requireInput, type Bytes } from "./markup.js";
import { assembleDeclaration, grantAllowance, type Declaration } from "./transition.js";

export interface Reference {
  batch: string;
  source: string;
  bytes: Bytes;
}
export interface Stock {
  source: string;
  sku: string;
  language: string;
  title: string;
  edition: number;
  total: number;
  dispatched: number;
  proof: Reference;
}
/** 回执被转接后在新站点形成的独立交接段，原回执仍保留旧站点归属。 */
export interface RouteLeg {
  site: string;
  declaration: string;
  total: number;
  received: number;
  cancelled: number;
  proof: Reference;
  actions: Reference[];
}
export interface Ticket {
  source: string;
  ticket: string;
  site: string;
  sku: string;
  language: string;
  total: number;
  cancelled: number;
  received: number;
  /** 已通过转接声明从原站点划出的份数（各 RouteLeg.total 之和）。 */
  redirected: number;
  legs: RouteLeg[];
  proof: Reference;
  actions: Reference[];
}
export interface Receipt {
  source: string;
  batch: string;
  edition: number;
  date: string;
  outcome: "accepted" | "duplicate" | "cancelled";
  bytes: Bytes;
  digest: string;
}

type Data = {
  stock: Map<string,Stock>;
  tickets: Map<string,Ticket>;
  quota: Map<string,number>;
  declarations: Map<string,Declaration>;
};

export const stockId = (source:string,sku:string,locale:string) => [source,sku,locale].join("/");
const ticketId = (source:string,ticket:string) => [source,ticket].join("/");
const quotaId = (site:string,locale:string) => [site,locale].join("/");

/** 回执的全部正式原始范围：原回执 proof、所有动作以及各转接段的范围，按字节去重。 */
export function ticketReferences(ticket: Ticket): Reference[] {
  const all: Reference[] = [ticket.proof,...ticket.actions];
  for (const leg of ticket.legs) all.push(leg.proof,...leg.actions);
  const seen = new Set<string>();
  return all.filter(reference=>{
    const key = [reference.source,reference.batch,reference.bytes.from,reference.bytes.to].join("/");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function semantics(transfer: Transfer): string {
  const entries = transfer.entries.map(entry => {
    if (entry.kind === "book") {
      const {bytes,titleBytes,...value} = entry;
      return value;
    }
    const {bytes,...value} = entry;
    return value;
  });
  const grants = transfer.grants.map(grant => {
    const {bytes,...value} = grant;
    return value;
  });
  return createHash("sha256").update(JSON.stringify({batch:transfer.batch,entries,grants,cancelled:transfer.cancelled})).digest("hex");
}

function ref(batch: Batch, bytes: Bytes): Reference {
  return {batch:batch.id,source:batch.source,bytes};
}

class Change {
  readonly delta: Data = {stock:new Map(),tickets:new Map(),quota:new Map(),declarations:new Map()};
  private books = 0;

  constructor(private readonly parent: Data, private readonly catalog: Catalog, private readonly batch: Batch) {}

  private stock(sku: string, locale: string): Stock | undefined {
    const id = stockId(this.batch.source,sku,locale);
    return this.delta.stock.get(id) ?? this.parent.stock.get(id);
  }

  private ticket(id: string): Ticket | undefined {
    const key = ticketId(this.batch.source,id);
    return this.delta.tickets.get(key) ?? this.parent.tickets.get(key);
  }

  private declaration(id: string): Declaration | undefined {
    return this.delta.declarations.get(id) ?? this.parent.declarations.get(id);
  }

  /** 合并本批送达的审批分段，声明在批次收尾时才随其他改动一起提交。 */
  grant(row: GrantRecord): void {
    const reference = ref(this.batch,row.bytes);
    this.delta.declarations.set(row.id,assembleDeclaration(this.declaration(row.id),row,reference));
  }

  private mergedTickets(): Map<string,Ticket> {
    const all = new Map<string,Ticket>(this.parent.tickets);
    for (const [id,row] of this.delta.tickets) all.set(id,row);
    return all;
  }

  private grantUsed(grantId: string, locale: string): number {
    let used = 0;
    for (const ticket of this.mergedTickets().values()) {
      if (ticket.language !== locale) continue;
      for (const leg of ticket.legs) {
        if (leg.declaration === grantId) used += Math.max(0,leg.total-leg.cancelled);
      }
    }
    return used;
  }

  private mark(site: string, locale: string, adjustment: number, at: number): void {
    const limit = this.catalog.deliver(this.catalog.source(this.batch.source,at),site,locale,at);
    const id = quotaId(site,locale);
    const next = (this.delta.quota.get(id) ?? this.parent.quota.get(id) ?? 0)+adjustment;
    requireInput(next >= 0 && next <= limit,"site_capacity",at,"本次材料超出接收点可收份数");
    this.delta.quota.set(id,next);
  }

  /**
   * 转接流量使用声明授予的容量：目标新站可以不在来源的静态授权站点清单中，
   * 但站点必须登记、语种必须被声明允许，且占用不得超过声明额度与站点登记上限。
   */
  private markTransition(site: string, locale: string, adjustment: number, declaration: Declaration, at: number): void {
    const siteDef = this.catalog.site(site);
    requireInput(siteDef,"site",at,"转接目标书屋未登记");
    const id = quotaId(site,locale);
    const next = (this.delta.quota.get(id) ?? this.parent.quota.get(id) ?? 0)+adjustment;
    requireInput(next >= 0,"site_capacity",at,"转接占用不能为负");
    const catalogLimit = siteDef.languages.get(locale);
    if (catalogLimit !== undefined) {
      requireInput(next <= catalogLimit,"site_capacity",at,"转接份数超出新站登记容量");
    }
    if (adjustment > 0) {
      const allowance = grantAllowance(declaration,locale);
      requireInput(allowance !== undefined,"grant_language",at,"转接声明未允许该语种承接");
      const used = this.grantUsed(declaration.id,locale);
      requireInput(used+adjustment <= allowance,"grant_capacity",at,"转接份数超出本次声明允许的容量");
    }
    this.delta.quota.set(id,next);
  }

  private resolveGrant(row: Allocation, oldSite: string, newSite: string, locale: string, at: number): Declaration {
    const known = new Map<string,Declaration>(this.parent.declarations);
    for (const [id,declaration] of this.delta.declarations) known.set(id,declaration);
    if (row.basis !== undefined) {
      const chosen = known.get(row.basis);
      requireInput(chosen,"grant_missing",at,"转接引用的转接声明不存在");
      requireInput(chosen.oldSite===oldSite && chosen.newSite===newSite &&
        grantAllowance(chosen,locale)!==undefined,"grant_scope",at,"声明的旧站、新站或语种与转接记录不符");
      return chosen;
    }
    const matches = [...known.values()].filter(declaration=>
      declaration.complete && declaration.oldSite===oldSite && declaration.newSite===newSite &&
      grantAllowance(declaration,locale)!==undefined);
    requireInput(matches.length>0,"grant_scope",at,"没有覆盖该旧站、新站和语种的完整转接声明");
    requireInput(matches.length===1,"grant_ambiguous",at,"存在多份适用声明，请在转接记录中指定声明编号");
    return matches[0];
  }

  book(row: Book): void {
    const {source} = this.batch;
    const at = row.bytes.from;
    const owner = this.catalog.source(source,at);
    this.catalog.collect(owner,row.language,at);
    this.books += row.copies;
    requireInput(this.books <= owner.maximum,"source_capacity",at,"本批增补数量超出来源限制");
    const before = this.stock(row.sku,row.language);
    requireInput(!before || before.edition <= row.edition,"book_order",at,"书目版次不能倒退");
    requireInput(!before || before.edition !== row.edition || before.title === row.title,
      "book_identity",at,"相同书目版次的标题不一致");
    const total = (before?.total ?? 0)+row.copies;
    requireInput(total <= 1_000_000,"stock_capacity",at,"单一书目余额超出上限");
    this.delta.stock.set(stockId(source,row.sku,row.language),{
      source,sku:row.sku,language:row.language,title:row.title,edition:row.edition,total,
      dispatched:before?.dispatched ?? 0,proof:ref(this.batch,row.titleBytes),
    });
  }

  allocation(row: Allocation): void {
    const at = row.bytes.from;
    const item = this.stock(row.sku,row.language);
    requireInput(item,"stock_missing",at,"找不到该来源的书目库存");
    const reference = ref(this.batch,row.bytes);
    const before = this.ticket(row.ticket);
    const id = ticketId(this.batch.source,row.ticket);
    const sk = stockId(this.batch.source,row.sku,row.language);
    if (row.kind === "send") {
      requireInput(!before,"ticket_exists",at,"调拨回执号已经使用");
      requireInput(item.total-item.dispatched >= row.copies,"insufficient",at,"可发份数不足");
      this.mark(row.site,row.language,row.copies,at);
      this.delta.stock.set(sk,{...item,dispatched:item.dispatched+row.copies});
      this.delta.tickets.set(id,{source:this.batch.source,ticket:row.ticket,site:row.site,sku:row.sku,language:row.language,
        total:row.copies,cancelled:0,received:0,redirected:0,legs:[],proof:reference,actions:[]});
      return;
    }
    if (row.kind === "redirect") {
      requireInput(before,"ticket_scope",at,"找不到要转接的回执");
      requireInput(before.sku===row.sku && before.language===row.language,
        "ticket_scope",at,"转接回执和书目或语种不一致");
      const oldPending = before.total-before.cancelled-before.received-before.redirected;
      requireInput(oldPending >= row.copies,"ticket_balance",at,"转接份数多于旧站尚未处理份数");
      const grant = this.resolveGrant(row,before.site,row.site,row.language,at);
      requireInput(grant.complete,"grant_incomplete",at,"转接声明分段未收齐，新站点不能签收");
      requireInput(this.batch.date >= grant.earliest,"grant_date",at,"早于声明允许的最早转接日期");
      // 新站占用受声明容量约束；旧站同步释放对应预留。
      this.markTransition(row.site,row.language,row.copies,grant,at);
      this.mark(before.site,row.language,-row.copies,at);
      const leg: RouteLeg = {site:row.site,declaration:grant.id,total:row.copies,
        received:0,cancelled:0,proof:reference,actions:[]};
      const after: Ticket = {...before,redirected:before.redirected+row.copies,
        legs:[...before.legs,leg],actions:[...before.actions,reference]};
      this.delta.tickets.set(id,after);
      return;
    }
    const sameSite = !!before && before.site===row.site && before.sku===row.sku && before.language===row.language;
    if (!sameSite) {
      // 目的站不是原回执站点：只能落在已登记的转接段上做新站点收/退。
      const siteLegs = before
        ? before.legs.map((leg,index)=>({leg,index})).filter(entry=>entry.leg.site===row.site)
        : [];
      requireInput(before && before.sku===row.sku && before.language===row.language && siteLegs.length>0,
        "ticket_scope",at,"回执和书目、站点或语种不一致，或该站点没有转接段");
      const legPendingOf = (leg: RouteLeg) => leg.total-leg.cancelled-leg.received;
      const chosen = siteLegs.find(entry=>legPendingOf(entry.leg)>=row.copies) ?? siteLegs[0];
      const legIndex = chosen.index;
      const leg = chosen.leg;
      const legPending = legPendingOf(leg);
      requireInput(legPending >= row.copies,"ticket_balance",at,"处理份数多于新站尚未点收份数");
      requireInput(leg.actions.length < 512,"ticket_history",at,"回执所含明细超过允许数量");
      const grant = this.declaration(leg.declaration);
      requireInput(grant && grant.complete,"grant_incomplete",at,"转接依据声明不完整");
      requireInput(this.batch.date >= grant.earliest,"grant_date",at,"早于声明允许的最早转接日期");
      const nextLegs = before.legs.map((current,index)=>index===legIndex ? {
        ...current,
        actions:[...current.actions,reference],
        ...(row.kind==="return" ? {cancelled:current.cancelled+row.copies} : {received:current.received+row.copies}),
      } : current);
      const after: Ticket = {...before,legs:nextLegs,actions:[...before.actions,reference]};
      if (row.kind === "return") {
        this.markTransition(row.site,row.language,-row.copies,grant,at);
        this.delta.stock.set(sk,{...item,dispatched:item.dispatched-row.copies});
      } else {
        this.catalog.collect(this.catalog.source(this.batch.source,at),row.language,at);
      }
      this.delta.tickets.set(id,after);
      return;
    }
    const pending = before.total-before.cancelled-before.received-before.redirected;
    requireInput(pending >= row.copies,"ticket_balance",at,"处理份数多于尚未点收份数");
    requireInput(before.actions.length < 512,"ticket_history",at,"回执所含明细超过允许数量");
    const after = {...before,actions:[...before.actions,reference]};
    if (row.kind === "return") {
      this.mark(row.site,row.language,-row.copies,at);
      this.delta.stock.set(sk,{...item,dispatched:item.dispatched-row.copies});
      after.cancelled += row.copies;
    } else {
      this.catalog.deliver(this.catalog.source(this.batch.source,at),row.site,row.language,at);
      after.received += row.copies;
    }
    this.delta.tickets.set(id,after);
  }
}

export class Ledger {
  private readonly data: Data = {stock:new Map(),tickets:new Map(),quota:new Map(),declarations:new Map()};
  private readonly known = new Map<string,string>();
  private readonly recent = new Map<string,{edition:number;date:string}>();
  private readonly receipts: Receipt[] = [];

  constructor(readonly catalog: Catalog) {}

  books(): Stock[] {
    return [...this.data.stock.values()];
  }

  tickets(): Ticket[] {
    return [...this.data.tickets.values()];
  }

  declarations(): Declaration[] {
    return [...this.data.declarations.values()];
  }

  declaration(id: string): Declaration | undefined {
    return this.data.declarations.get(id);
  }

  history(): Receipt[] {
    return [...this.receipts];
  }

  occupancy(site: string, locale: string): number {
    return this.data.quota.get(quotaId(site,locale)) ?? 0;
  }

  accept(transfer: Transfer): void {
    const {batch,bytes} = transfer;
    const {id,source,edition,date} = batch;
    const at = bytes.from;
    requireInput(this.receipts.length < 4000,"ledger_capacity",at,"单次交换的批次收据超过上限");
    this.catalog.source(source,at);
    const hash = semantics(transfer);
    const key = [source,id].join("/");
    const previous = this.known.get(key);
    if (previous !== undefined) {
      requireInput(previous === hash,"batch_identity",at,"同一批次编号的内容发生改变");
      this.receipts.push({source,batch:id,edition,date,bytes,outcome:"duplicate",digest:hash});
      return;
    }
    const recent = this.recent.get(source);
    requireInput(!recent || (recent.edition < edition && recent.date <= date),"batch_order",at,"来源批次版次或日期倒退");
    if (!transfer.cancelled) {
      const transaction = new Change(this.data,this.catalog,batch);
      for (const grant of transfer.grants) transaction.grant(grant);
      for (const row of transfer.entries) {
        if (row.kind === "book") transaction.book(row);
        else transaction.allocation(row);
      }
      const {stock,tickets,quota,declarations} = transaction.delta;
      const newStock = [...stock.keys()].filter(key=>!this.data.stock.has(key)).length;
      const newTickets = [...tickets.keys()].filter(key=>!this.data.tickets.has(key)).length;
      const newDeclarations = [...declarations.keys()].filter(key=>!this.data.declarations.has(key)).length;
      requireInput(this.data.stock.size+newStock <= 12000 && this.data.tickets.size+newTickets <= 24000 &&
        this.data.declarations.size+newDeclarations <= 4096,
        "ledger_capacity",at,"相异书目、回执或转接声明数超过允许范围");
      for (const [id,row] of stock) this.data.stock.set(id,row);
      for (const [id,row] of tickets) this.data.tickets.set(id,row);
      for (const [id,value] of quota) this.data.quota.set(id,value);
      for (const [id,row] of declarations) this.data.declarations.set(id,row);
    }
    this.known.set(key,hash);
    this.recent.set(source,{edition,date});
    this.receipts.push({source,batch:id,edition,date,bytes,outcome:transfer.cancelled?"cancelled":"accepted",digest:hash});
  }
}

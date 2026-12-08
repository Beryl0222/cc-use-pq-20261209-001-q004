import { type Ledger, type Stock, type Ticket } from "./ledger.js";
import { identifier, language, whole } from "./exchange.js";
import { requireInput } from "./markup.js";
import { handoverState } from "./transition.js";

export type TicketStatus = "in_transit" | "partial" | "completed" | "withdrawn";
export interface Demand {
  site: string;
  language: string;
  maximum: number;
  minimumEdition: number;
  preferred: string[];
}

function pending(ticket: Ticket) {
  return ticket.total-ticket.cancelled-ticket.received-ticket.redirected;
}

function legPending(leg: Ticket["legs"][number]) {
  return leg.total-leg.cancelled-leg.received;
}

export function ticketStatus(ticket: Ticket): TicketStatus {
  const outstanding = pending(ticket)+ticket.legs.reduce((sum,leg)=>sum+legPending(leg),0);
  const receivedAll = ticket.received+ticket.legs.reduce((sum,leg)=>sum+leg.received,0);
  if (outstanding === 0) return receivedAll > 0 ? "completed" : "withdrawn";
  return receivedAll ? "partial" : "in_transit";
}

const order=(left:string,right:string)=>left<right?-1:Number(left>right);
const byTicket=(left:Ticket,right:Ticket)=>order(left.site,right.site) || order(left.source,right.source) || order(left.ticket,right.ticket);

interface WaitingRow {
  source:string; ticket:string; sku:string; language:string;
  pending:number; status:TicketStatus; proof:Ticket["proof"];
  declaration?:string;
}

export function siteReport(ledger: Ledger, id: string) {
  const site = ledger.catalog.site(id);
  requireInput(site,"site",0,"未登记的书屋");
  const all = ledger.tickets().sort(byTicket);
  const summary = [...site.languages.entries()].sort(([a],[b])=>order(a,b)).map(([locale,limit]) => {
    const reservations = ledger.occupancy(id,locale);
    let received = 0;
    let notArrived = 0;
    for (const row of all) {
      if (row.language !== locale) continue;
      if (row.site === id) {
        received += row.received;
        notArrived += pending(row);
      }
      for (const leg of row.legs) {
        if (leg.site === id) {
          received += leg.received;
          notArrived += legPending(leg);
        }
      }
    }
    if (reservations !== received+notArrived) throw new Error("账目中书屋使用量与回执不一致");
    return {language:locale,limit,reservations,received,pending:notArrived,remaining:limit-reservations};
  });
  const waiting: WaitingRow[] = [];
  for (const row of all) {
    if (row.site === id) {
      const amount = pending(row);
      if (amount > 0) waiting.push({
        source:row.source,ticket:row.ticket,sku:row.sku,language:row.language,
        pending:amount,status:ticketStatus(row),proof:row.proof,
      });
    }
    for (const leg of row.legs) {
      if (leg.site !== id) continue;
      const amount = legPending(leg);
      if (amount > 0) waiting.push({
        source:row.source,ticket:row.ticket,sku:row.sku,language:row.language,
        pending:amount,status:leg.received>0?"partial":"in_transit",proof:leg.proof,
        declaration:leg.declaration,
      });
    }
  }
  return {site:id,name:site.name,summary,waiting};
}

export function ticketReport(ledger: Ledger, options: {after?:string;limit:number;site?:string;status?:TicketStatus | "transferred"}) {
  const limit=whole(options.limit,1,200,"page_size",0);
  if (options.site) requireInput(ledger.catalog.site(options.site),"site",0,"未登记的书屋");
  const matchesStatus=(row:Ticket)=>{
    if(options.status===undefined) return true;
    if(options.status==="transferred") return handoverState(row)==="transferred";
    return options.status===ticketStatus(row);
  };
  const rows=ledger.tickets().filter(row=>(options.site === undefined || options.site===row.site) && matchesStatus(row)).sort(byTicket);
  const key=(row:Ticket)=>[row.site,row.source,row.ticket].join("/");
  const last=options.after===undefined ? -1 : rows.findIndex(row=>key(row)===options.after);
  requireInput(options.after===undefined || last>=0,"after",0,"翻页位置不属于当前结果");
  const page=rows.slice(last+1,last+1+limit);
  const next=last+1+page.length<rows.length ? key(page[page.length-1]) : null;
  return {entries:page.map(row=>({...row,pending:pending(row)+row.legs.reduce((sum,leg)=>sum+legPending(leg),0),
    status:ticketStatus(row),state:handoverState(row)})),next};
}

export function statusOption(value?: string): TicketStatus | "transferred" | undefined {
  const values: Array<TicketStatus | "transferred"> = ["in_transit","partial","completed","withdrawn","transferred"];
  const selected=values.find(status=>status===value);
  requireInput(value===undefined || selected,"status",0,"所选回执状态无效");
  return selected;
}

function readDemand(value: unknown, index:number): Demand {
  requireInput(value && typeof value === "object" && !Array.isArray(value),"demand",index,"需要书目需求对象");
  const row=value as Record<string,unknown>;
  const required=["site","language","maximum","minimumEdition","preferred"];
  requireInput(Object.keys(row).length===required.length && required.every(key=>Object.hasOwn(row,key)),
    "demand",index,"书目需求字段不完整");
  requireInput(Array.isArray(row.preferred) && row.preferred.length<=120,"demand",index,"书目清单过长");
  const preferred=row.preferred.map(entry=>identifier(entry,"sku",index));
  requireInput(new Set(preferred).size===preferred.length,"demand",index,"重复选择同一书目");
  return {site:identifier(row.site,"site",index),language:language(row.language,index),
    maximum:whole(row.maximum,1,3000,"maximum",index),minimumEdition:whole(row.minimumEdition,1,9999,"edition",index),preferred};
}

export function readDemands(value: unknown): Demand[] {
  requireInput(Array.isArray(value) && value.length>0 && value.length<=256,"demand",0,"一次需要 1 到 256 项书目需求");
  const rows=value.map(readDemand);
  requireInput(new Set(rows.map(item=>item.site+"/"+item.language)).size===rows.length,"demand",0,"同点同语种的需求重复");
  return rows;
}

function compareBooks(rank:Map<string,number>,a:Stock,b:Stock): number {
  return (rank.get(a.sku) ?? rank.size) - (rank.get(b.sku) ?? rank.size) ||
    order(a.sku,b.sku) || b.edition-a.edition || order(a.source,b.source);
}

export { handoverReport, declarationViews } from "./transition.js";

export function plan(ledger:Ledger, demands:Demand[]) {
  const available = new Map(ledger.books().map(row=>[row,row.total-row.dispatched]));
  const output = [];
  for (const request of demands) {
    const {site,language:locale,maximum,minimumEdition,preferred}=request;
    const limit=ledger.catalog.site(site)?.languages.get(locale);
    requireInput(limit!==undefined,"site_language",0,"书屋没有登记此语种");
    const rank=new Map(preferred.map((id,index)=>[id,index]));
    let vacant=Math.min(maximum,limit-ledger.occupancy(site,locale));
    const desired=vacant;
    const choices=[...available.keys()].filter(row=>row.language===locale && row.edition>=minimumEdition &&
      (!preferred.length || rank.has(row.sku)) && ledger.catalog.source(row.source,0).sites.has(site))
      .sort((a,b)=>compareBooks(rank,a,b));
    const proposed=[];
    for(const row of choices) {
      if (!vacant) break;
      const free=available.get(row)!;
      const copies=Math.min(vacant,free);
      if(!copies) continue;
      available.set(row,free-copies);
      vacant-=copies;
      proposed.push({sku:row.sku,language:locale,edition:row.edition,source:row.source,title:row.title,copies,proof:row.proof});
    }
    output.push({site,language:locale,requested:maximum,capacity:desired,proposed,
      constrainedBySpace:maximum-desired,shortOfStock:vacant});
  }
  return output;
}

import { requireInput, type Bytes, type Token } from "./markup.js";

export interface Batch {
  source: string;
  id: string;
  edition: number;
  date: string;
}

export interface Book {
  kind: "book";
  sku: string;
  language: string;
  title: string;
  copies: number;
  edition: number;
  bytes: Bytes;
  titleBytes: Bytes;
}

export interface Allocation {
  kind: "send" | "return" | "receive" | "redirect";
  sku: string;
  language: string;
  site: string;
  ticket: string;
  copies: number;
  /** 转接所依据的合并声明编号（缺省时由账目按适用声明唯一匹配） */
  basis?: string;
  bytes: Bytes;
}

export interface GrantAllowance {
  language: string;
  limit: number;
}

/**
 * 合并转接审批的一个分段。同一份声明（id）由 part/total 个分段组成，
 * 各分段携带最早可转接日期、旧站→新站以及允许承接的语种容量。
 */
export interface GrantRecord {
  kind: "grant";
  id: string;
  part: number;
  total: number;
  oldSite: string;
  newSite: string;
  earliest: string;
  allowances: GrantAllowance[];
  bytes: Bytes;
}

export interface Transfer {
  batch: Batch;
  entries: (Book | Allocation)[];
  grants: GrantRecord[];
  bytes: Bytes;
  cancelled: boolean;
}

export function identifier(value: unknown, name: string, at: number): string {
  requireInput(typeof value === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,47}$/.test(value),name,at,"编号不符合约定");
  return value;
}

export function whole(value: unknown, min: number, max: number, name: string, at: number): number {
  requireInput(typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max,
    name,at,"数值超出允许范围");
  return value;
}

function quantity(value: string, min: number, max: number, name: string, at: number): number {
  requireInput(/^(0|[1-9][0-9]{0,7})$/.test(value),name,at,"数量需要规范的整数");
  return whole(Number(value),min,max,name,at);
}

export function date(value: unknown, at: number): string {
  requireInput(typeof value === "string" && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value),
    "date",at,"需要年月日");
  const day = Date.parse(value);
  requireInput(Number.isFinite(day) && new Date(day).toISOString().slice(0,10) === value,
    "date",at,"日期无效");
  return value;
}

export function language(value: unknown, at: number): string {
  requireInput(typeof value === "string" && /^[a-z]{2,3}(?:-[A-Z]{2})?$/.test(value),
    "language",at,"语种需使用固定简码");
  return value;
}

function shape(token: Token, expected: string[]): Record<string,string> {
  const all = Object.keys(token.fields);
  requireInput(all.length === expected.length && expected.every(key => Object.hasOwn(token.fields,key)),
    "fields",token.bytes.from,"书目标签的字段与交换约定不符");
  return token.fields;
}

function batchFrom(token: Token): Batch {
  const row = shape(token,["source","id","edition","date"]);
  const at = token.bytes.from;
  return {source:identifier(row.source,"source",at),id:identifier(row.id,"batch",at),
    edition:quantity(row.edition,1,9_999_999,"edition",at),date:date(row.date,at)};
}

function allocation(token: Token, kind: Allocation["kind"]): Allocation {
  const at = token.bytes.from;
  const required = ["sku","language","site","ticket","copies"];
  let siteValue: string;
  if (kind === "redirect") {
    const siteAliases = ["site","to","destination","target"];
    const allowed = new Set(["sku","language","ticket","copies",...siteAliases,
      "grant","declaration","basis","authorization"]);
    for (const key of Object.keys(token.fields)) {
      requireInput(allowed.has(key),"fields",at,"转接记录的字段与交换约定不符");
    }
    for (const key of ["sku","language","ticket","copies"]) {
      requireInput(Object.hasOwn(token.fields,key),"fields",at,"转接记录缺少字段 "+key);
    }
    const siteKey = siteAliases.find(name=>Object.hasOwn(token.fields,name));
    requireInput(siteKey,"fields",at,"转接记录缺少目的站点");
    siteValue = token.fields[siteKey];
  } else {
    shape(token,required);
    siteValue = token.fields.site;
  }
  const row = token.fields;
  const result: Allocation = {kind, sku:identifier(row.sku,"sku",at),language:language(row.language,at),
    site:identifier(siteValue,"site",at),ticket:identifier(row.ticket,"ticket",at),
    copies:quantity(row.copies,1,3000,"copies",at),bytes:token.bytes};
  if (kind === "redirect") {
    const basis = token.fields.grant ?? token.fields.declaration ?? token.fields.basis ?? token.fields.authorization;
    if (basis !== undefined) result.basis = identifier(basis,"grant",at);
  }
  return result;
}

/** 审批分段标签的规范名与可接受的别名。 */
export const GRANT_TAGS = new Set(["grant","declaration","transition","approval","authorization","authorisation","merge"]);
export const REDIRECT_TAGS = new Set(["redirect","transfer","handover","reroute"]);

const GRANT_KEYS = new Set([
  "id","declaration","grant","code",
  "part","segment","index","seq",
  "total","parts","count","segments",
  "old","from","old-site","oldsite","origin","source-site",
  "new","to","new-site","newsite","destination","target","new-site-id",
  "earliest","effective","effective-date","from-date","start","start-date","date",
  "language","lang","locale",
  "limit","capacity","quota","maximum","max","copies","allowance",
  "languages","allowances","langs",
]);

function pick(row: Record<string,string>, ...names: string[]): string | undefined {
  for (const name of names) if (Object.hasOwn(row,name)) return row[name];
  return undefined;
}

function allowanceList(text: string, at: number): GrantAllowance[] {
  const parts = text.split(",").map(item=>item.trim()).filter(Boolean);
  requireInput(parts.length>0 && parts.length<=32,"grant_languages",at,"声明的语种清单为空或过长");
  const seen = new Set<string>();
  const rows = parts.map(part=>{
    const match = /^([a-z]{2,3}(?:-[A-Z]{2})?)\s*[:=]\s*([0-9]{1,7})$/.exec(part);
    requireInput(match,"grant_languages",at,"语种容量需写成 语种:份数");
    const locale = language(match[1],at);
    requireInput(!seen.has(locale),"grant_languages",at,"声明中同一语种重复");
    seen.add(locale);
    return {language:locale,limit:whole(Number(match[2]),0,100000,"limit",at)};
  });
  return rows;
}

function grantFrom(token: Token): GrantRecord {
  const at = token.bytes.from;
  for (const key of Object.keys(token.fields)) {
    requireInput(GRANT_KEYS.has(key),"fields",at,"转接声明标签的字段与交换约定不符");
  }
  const row = token.fields;
  const idText = pick(row,"id","declaration","grant","code");
  const partText = pick(row,"part","segment","index","seq");
  const totalText = pick(row,"total","parts","count","segments");
  const oldText = pick(row,"old","from","old-site","oldsite","origin","source-site");
  const newText = pick(row,"new","to","new-site","newsite","destination","target");
  const earliestText = pick(row,"earliest","effective","effective-date","from-date","start","start-date","date");
  requireInput(idText!==undefined && partText!==undefined && totalText!==undefined &&
    oldText!==undefined && newText!==undefined && earliestText!==undefined,
    "grant_fields",at,"转接声明缺少编号、分段、站点或最早日期");
  const part = quantity(partText,1,64,"part",at);
  const total = quantity(totalText,1,64,"total",at);
  requireInput(part<=total,"part_order",at,"分段序号超出声明总分段数");
  const oldSite = identifier(oldText,"old",at);
  const newSite = identifier(newText,"new",at);
  requireInput(oldSite!==newSite,"grant_sites",at,"转接的旧站与新站不能相同");
  const earliest = date(earliestText,at);
  const listText = pick(row,"languages","allowances","langs");
  let allowances: GrantAllowance[];
  if (listText !== undefined) {
    allowances = allowanceList(listText,at);
  } else {
    const localeText = pick(row,"language","lang","locale");
    const limitText = pick(row,"limit","capacity","quota","maximum","max","copies","allowance");
    requireInput(localeText!==undefined && limitText!==undefined,"grant_language",at,"声明未给出允许承接的语种与容量");
    allowances = [{language:language(localeText,at),limit:quantity(limitText,0,100000,"limit",at)}];
  }
  return {kind:"grant",id:identifier(idText,"grant",at),part,total,oldSite,newSite,earliest,allowances,bytes:token.bytes};
}

interface Opening {
  batch: Batch;
  entries: Transfer["entries"];
  grants: GrantRecord[];
  from: number;
  cancelled: boolean;
}

interface Title {
  sku: string;
  language: string;
  copies: number;
  edition: number;
  start: Bytes;
  value: string;
  valueBytes: Bytes | null;
}

export class Exchange {
  private open: Opening | null = null;
  private book: Title | null = null;

  constructor(private readonly accept: (item: Transfer)=>void) {}

  private beginBook(token: Token) {
    const row = shape(token,["sku","language","copies","edition"]);
    const at = token.bytes.from;
    this.book = {sku:identifier(row.sku,"sku",at),language:language(row.language,at),
      copies:quantity(row.copies,1,3000,"copies",at),edition:quantity(row.edition,1,9999,"book_edition",at),
      start:token.bytes,value:"",valueBytes:null};
  }

  private record(item: Transfer["entries"][number]) {
    const batch = this.open;
    requireInput(batch && !batch.cancelled,"closed",item.bytes.from,"批次已经撤回");
    requireInput(batch.entries.length < 2048,"entry_limit",item.bytes.from,"单批书目超过上限");
    batch.entries.push(item);
  }

  private recordGrant(item: GrantRecord) {
    const batch = this.open;
    requireInput(batch && !batch.cancelled,"closed",item.bytes.from,"批次已经撤回");
    requireInput(batch.grants.length < 256,"grant_limit",item.bytes.from,"单批转接声明分段超过上限");
    batch.grants.push(item);
  }

  private title(token: Token): void {
    const item = this.book!;
    const at = token.bytes.from;
    if (token.kind === "text") {
      requireInput(!item.valueBytes && Array.from(token.value).length <= 280,"title_limit",at,"书名超出允许长度");
      item.valueBytes = token.bytes;
      item.value = token.value.normalize("NFC");
      return;
    }
    requireInput(token.kind === "close" && token.name === "book","title",at,"书名内不能嵌入其他标记");
    requireInput(item.valueBytes && item.value.trim() && !/[\r\n\t]/.test(item.value),"title",at,"书名为空或跨行");
    this.record({kind:"book",sku:item.sku,language:item.language,copies:item.copies,edition:item.edition,title:item.value,
      bytes:{from:item.start.from,to:token.bytes.to}, titleBytes:item.valueBytes});
    this.book = null;
  }

  step(token: Token): void {
    const at = token.bytes.from;
    if (this.book) {
      this.title(token);
      return;
    }
    if (token.kind === "text") {
      requireInput(/^[\r\n\t ]*$/.test(token.value),"text",at,"只有书名可携带正文");
      return;
    }
    if (token.kind === "open" && token.name === "batch") {
      requireInput(!this.open,"overlap",at,"当前批次尚未收尾");
      this.open = {batch:batchFrom(token),entries:[],grants:[],from:at,cancelled:false};
      return;
    }
    const current = this.open;
    requireInput(current,"batch",at,"书目记录应在批次内");
    if (token.kind === "close" && token.name === "batch") {
      this.accept({batch:current.batch,entries:current.entries,grants:current.grants,
        cancelled:current.cancelled,
        bytes:{from:current.from,to:token.bytes.to}});
      this.open = null;
      return;
    }
    requireInput(!current.cancelled,"cancelled",at,"撤回后不能追加书目");
    if (token.kind === "empty" && token.name === "cancel") {
      shape(token,[]);
      current.cancelled = true;
      return;
    }
    if (token.kind === "empty" && GRANT_TAGS.has(token.name)) {
      this.recordGrant(grantFrom(token));
      return;
    }
    if (token.kind === "open" && token.name === "book") {
      this.beginBook(token);
      return;
    }
    if (token.kind === "empty" && REDIRECT_TAGS.has(token.name)) {
      this.record(allocation(token,"redirect"));
      return;
    }
    requireInput(token.kind === "empty" && (token.name === "send" || token.name === "return" || token.name === "receive"),
      "record",at,"交换材料内出现未知的书目记录");
    this.record(allocation(token,token.name as Allocation["kind"]));
  }

  finish(at: number): void {
    requireInput(!this.open && !this.book,"open_batch",at,"最后一批材料没有完整收尾");
  }
}

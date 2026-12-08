import { date,identifier,language,whole,Exchange } from "./exchange.js";
import { Catalog } from "./catalog.js";
import { Ledger } from "./ledger.js";
import { requireInput,Scanner } from "./markup.js";

interface Book {
  kind:"book";
  sku:string;
  language:string;
  title:string;
  copies:number;
  edition:number;
}

interface Movement {
  kind:"send" | "return" | "receive" | "redirect" | "transfer";
  sku:string;
  language:string;
  copies:number;
  site:string;
  ticket:string;
  grant?:string;
}

interface GrantInput {
  id:string;
  part:number;
  total:number;
  old:string;
  new:string;
  earliest:string;
  language:string;
  limit:number;
}

type Entry = Book | Movement;

interface Record {
  source:string;
  id:string;
  date:string;
  edition:number;
  entries:Entry[];
  grants:GrantInput[];
  cancelled:boolean;
}

function object(value:unknown,keys:string[],index:number):{[key:string]:unknown} {
  requireInput(value && typeof value==="object" && !Array.isArray(value),"encoding",index,"材料必须是对象");
  const row=value as {[key:string]:unknown};
  requireInput(Object.keys(row).length===keys.length && keys.every(key=>Object.hasOwn(row,key)),
    "encoding",index,"字段与当前材料格式不符");
  return row;
}

/** 必需字段齐全，且只允许 allowedExtra 中的可选字段。 */
function objectMaybe(value:unknown,required:string[],allowedExtra:string[],index:number):{[key:string]:unknown} {
  requireInput(value && typeof value==="object" && !Array.isArray(value),"encoding",index,"材料必须是对象");
  const row=value as {[key:string]:unknown};
  for (const key of required) requireInput(Object.hasOwn(row,key),"encoding",index,"缺少字段 "+key);
  for (const key of Object.keys(row)) {
    requireInput(required.includes(key) || allowedExtra.includes(key),"encoding",index,"字段与当前材料格式不符");
  }
  return row;
}

function entry(value: unknown,index:number):Entry {
  const base=value as {kind?:unknown} | undefined;
  const type=base?.kind;
  requireInput(type==="book" || type==="send" || type==="return" || type==="receive" ||
    type==="redirect" || type==="transfer",
    "kind",index,"材料记录类型无效");
  if(type==="book"){
    const row=object(value,["kind","sku","language","title","copies","edition"],index);
    const title=row.title;
    requireInput(typeof title==="string" && title.trim() && Array.from(title).length<=280 &&
      !/[\u0000-\u001f\uD800-\uDFFF]/u.test(title),"title",index,"书名字数或字符无效");
    return {kind:type,sku:identifier(row.sku,"sku",index), language:language(row.language,index),
      title:title.normalize("NFC"),copies:whole(row.copies,1,3000,"copies",index),
      edition:whole(row.edition,1,9999,"edition",index)};
  }
  const row=type==="redirect"||type==="transfer"
    ? objectMaybe(value,["kind","sku","language","copies","site","ticket"],["grant"],index)
    : object(value,["kind","sku","language","copies","site","ticket"],index);
  const movement:Movement={kind:type==="transfer"?"redirect":type,
    sku:identifier(row.sku,"sku",index),language:language(row.language,index),
    copies:whole(row.copies,1,3000,"copies",index),site:identifier(row.site,"site",index),
    ticket:identifier(row.ticket,"ticket",index)};
  if (row.grant !== undefined) movement.grant=identifier(row.grant,"grant",index);
  return movement;
}

function grantInput(value: unknown,index:number):GrantInput {
  const row=object(value,["id","part","total","old","new","earliest","language","limit"],index);
  const part=whole(row.part,1,64,"part",index);
  const total=whole(row.total,1,64,"total",index);
  requireInput(part<=total,"part_order",index,"转接声明分段序号超出总数");
  return {id:identifier(row.id,"grant",index),part,total,
    old:identifier(row.old,"old",index),new:identifier(row.new,"new",index),
    earliest:date(row.earliest,index),language:language(row.language,index),
    limit:whole(row.limit,0,100000,"limit",index)};
}

function parseBatch(value:unknown,index:number):Record {
  const row=objectMaybe(value,["source","id","date","edition","entries","cancelled"],["grants"],index);
  requireInput(typeof row.cancelled==="boolean" && Array.isArray(row.entries) && row.entries.length<=2048,
    "encoding",index,"批次记录容量或收尾标识不正确");
  const grants=row.grants===undefined ? [] : (()=>{
    requireInput(Array.isArray(row.grants) && row.grants.length<=256,"encoding",index,"转接声明分段数量不正确");
    return (row.grants as unknown[]).map((item:unknown)=>grantInput(item,index));
  })();
  return {source:identifier(row.source,"source",index),id:identifier(row.id,"batch",index),
    date:date(row.date,index),edition:whole(row.edition,1,9999999,"edition",index),
    entries:(row.entries as unknown[]).map(entry),grants,cancelled:row.cancelled as boolean};
}

function escape(text:string) {
  return text.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;")
    .replaceAll('"',"&quot;").replaceAll("'","&apos;");
}

function serialize(row:Entry) {
  const common=' sku="'+row.sku+'" language="'+row.language+'" copies="'+row.copies+'"';
  if(row.kind==="book") return "<book"+common+' edition="'+row.edition+'">'+escape(row.title)+"</book>";
  const basis=row.grant ? ' grant="'+row.grant+'"' : "";
  return "<"+row.kind+common+' site="'+row.site+'" ticket="'+row.ticket+'"'+basis+'/>';
}

function serializeGrant(row:GrantInput) {
  return '<grant id="'+row.id+'" part="'+row.part+'" total="'+row.total+
    '" old="'+row.old+'" new="'+row.new+'" earliest="'+row.earliest+
    '" language="'+row.language+'" limit="'+row.limit+'"/>';
}

export function exportMaterials(input:unknown,catalog:Catalog) {
  requireInput(Array.isArray(input) && input.length>=1 && input.length<=4000,
    "encoding",0,"请选择1到4000笔书目批次");
  const scanner=new Scanner();
  const ledger=new Ledger(catalog);
  const exchange=new Exchange(transfer=>ledger.accept(transfer));
  const bytes:Buffer[]=[];
  let size=0;
  for(const [index,value] of input.entries()) {
    const batch=parseBatch(value,index);
    const encoded=['<batch source="'+batch.source+'" id="'+batch.id+'" edition="'+batch.edition+'" date="'+batch.date+'">\n',
      ...batch.grants.map(row=>serializeGrant(row)+"\n"),
      ...batch.entries.map(row=>serialize(row)+"\n"),batch.cancelled?"<cancel/>\n":"","</batch>\n"].join("");
    const block=Buffer.from(encoded);
    size+=block.length;
    requireInput(size<=16*1024*1024,"encoding",index,"生成的交换原件超过容量");
    scanner.push(block,token=>exchange.step(token));
    bytes.push(block);
  }
  scanner.finish(token=>exchange.step(token));
  exchange.finish(scanner.at);
  return {data:Buffer.concat(bytes,size),records:ledger.history().length};
}

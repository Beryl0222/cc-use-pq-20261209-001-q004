import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Catalog } from "../src/catalog.js";
import { InputError } from "../src/markup.js";
import { scanFile } from "../src/recovery.js";
import { exportMaterials } from "../src/writer.js";
import { handoverReport } from "../src/transition.js";
import { reconcile, tallyFrom } from "../src/reconcile.js";
import { flows } from "../src/flows.js";
import { batch, book, load, move, place, temp } from "./fixtures.js";

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const runCli = (...args: string[]) =>
  JSON.parse(execFileSync(process.execPath, [cli, ...args], { encoding: "utf8" })) as any;

/** 两屋合并场景的目录：旧站 sun、合并新站 union；来源静态授权仍只有旧站。 */
const mergeDefinition = {
  sources: [
    { id: "donor", languages: ["zh", "km"], sites: ["sun", "river"], maximum: 20 },
    { id: "local", languages: ["km"], sites: ["river"], maximum: 12 },
  ],
  sites: [
    { id: "river", name: "河畔书屋", capacity: [{ language: "zh", limit: 4 }, { language: "km", limit: 5 }] },
    { id: "sun", name: "晴日书屋（旧站）", capacity: [{ language: "zh", limit: 6 }, { language: "km", limit: 3 }] },
    { id: "union", name: "合阅书屋（合并新站）", capacity: [{ language: "zh", limit: 6 }, { language: "km", limit: 4 }] },
  ],
};
const mergeCatalog = () => new Catalog(structuredClone(mergeDefinition));

const GRANT_ZH = `<grant id="MergeSunUnion" part="1" total="2" old="sun" new="union" earliest="2026-12-09" language="zh" limit="4"/>`;
const GRANT_KM = `<grant id="MergeSunUnion" part="2" total="2" old="sun" new="union" earliest="2026-12-09" language="km" limit="3"/>`;
const redirectTag = (ticket: string, copies: number, basis: string, locale = "zh", sku = "Myths", site = "union") =>
  `<redirect sku="${sku}" language="${locale}" copies="${copies}" site="${site}" ticket="${ticket}" grant="${basis}"/>`;
const grantTag = (id: string, part: number, total: number, extra = "") =>
  `<grant id="${id}" part="${part}" total="${total}" old="sun" new="union" earliest="2026-12-09" language="zh" limit="4" ${extra}/>`;

/** 与 samples/transition-material.json 等价的内联材料：新书与已有回执移交同批。 */
function scenarioExchange(): string {
  return [
    batch("Winter", 1,
      book("Myths", "zh", 7, 2, "山谷 &amp; 河流") +
      book("Garden", "km", 4, 1, "សួនតូច") +
      move("send", "First", 5, "sun", "zh", "Myths"),
      "donor", "2026-12-01"),
    batch("Audit", 2,
      move("receive", "First", 2, "sun", "zh", "Myths") +
      move("return", "First", 1, "sun", "zh", "Myths"),
      "donor", "2026-12-02"),
    batch("GardenSend", 3, move("send", "GardenTicket", 3, "sun", "km", "Garden"), "donor", "2026-12-03"),
    batch("ApprovalOne", 4, GRANT_ZH, "donor", "2026-12-06"),
    batch("ApprovalTwo", 5, GRANT_KM, "donor", "2026-12-07"),
    batch("Handover", 6,
      book("Bridge", "zh", 3, 1, "桥与岸") +
      redirectTag("First", 2, "MergeSunUnion") +
      move("send", "Second", 1, "sun", "zh", "Myths") +
      move("send", "Gone", 2, "sun", "zh", "Bridge"),
      "donor", "2026-12-09"),
    batch("UnionReceive", 7, move("receive", "First", 1, "union", "zh", "Myths"), "donor", "2026-12-10"),
    batch("Withdraw", 8, move("return", "Gone", 2, "sun", "zh", "Bridge"), "donor", "2026-12-11"),
  ].join("");
}

test("合并场景：分段声明、转接、新站点签收与交接分类全程守恒", () => {
  const catalog = mergeCatalog();
  const ledger = load(scenarioExchange(), catalog, 1);

  const declarations = ledger.declarations();
  assert.equal(declarations.length, 1);
  const declaration = declarations[0];
  assert.equal(declaration.id, "MergeSunUnion");
  assert.equal(declaration.complete, true);
  assert.equal(declaration.segments.length, 2);
  assert.deepEqual(declaration.allowances.map(item => [item.language, item.limit]), [["zh", 4], ["km", 3]]);

  assert.equal(ledger.occupancy("sun", "zh"), 3);
  assert.equal(ledger.occupancy("sun", "km"), 3);
  assert.equal(ledger.occupancy("union", "zh"), 2);
  assert.equal(ledger.occupancy("union", "km"), 0);

  const first = ledger.tickets().find(row => row.ticket === "First")!;
  assert.equal(first.site, "sun", "原回执归属仍是旧站点");
  assert.equal(first.received, 2, "旧站点已经发生的点收保持原归属");
  assert.equal(first.cancelled, 1);
  assert.equal(first.redirected, 2);
  assert.equal(first.legs.length, 1);
  assert.deepEqual(first.legs.map(leg => [leg.site, leg.declaration, leg.total, leg.received]),
    [["union", "MergeSunUnion", 2, 1]]);

  const report = handoverReport(ledger, { date: "2026-12-11" });
  assert.deepEqual(report.summary, {
    tickets: 4,
    withdrawn: 1,
    inTransit: 2,
    transferred: 1,
    completed: 0,
    transferable: 2,
    oldPendingCopies: 4,
    transferableCopies: 4,
    declarationsComplete: 1,
    declarationsPartial: 0,
  });
  const byTicket = Object.fromEntries(report.tickets.map(row => [row.ticket, row]));
  assert.equal(byTicket.First.state, "transferred");
  assert.equal(byTicket.First.oldPending, 0);
  assert.equal(byTicket.First.legs[0].pending, 1);
  assert.equal(byTicket.GardenTicket.state, "in_transit");
  assert.equal(byTicket.GardenTicket.transferable, true);
  assert.equal(byTicket.GardenTicket.eligibleGrant?.newSite, "union");
  assert.equal(byTicket.GardenTicket.eligibleGrant?.capacityRemaining, 3);
  assert.equal(byTicket.Second.transferable, true);
  assert.equal(byTicket.Second.eligibleGrant?.capacityRemaining, 2);
  assert.equal(byTicket.Gone.state, "withdrawn");
  assert.equal(byTicket.Gone.transferable, false);

  const before = handoverReport(ledger, { date: "2026-12-08" });
  assert.equal(before.summary.transferable, 0);

  const sunResult = reconcile(ledger, tallyFrom({ site: "sun", counts: [
    { shelf: "A", source: "donor", ticket: "First", language: "zh", received: 2 },
  ] }));
  assert.equal(sunResult.rows.find(row => row.ticket === "First")?.outcome, "matched");

  const unionResult = reconcile(ledger, tallyFrom({ site: "union", counts: [
    { shelf: "U1", source: "donor", ticket: "First", language: "zh", received: 1 },
  ] }));
  const unionFinding = unionResult.rows.find(row => row.ticket === "First")!;
  assert.equal(unionFinding.outcome, "matched");
  assert.equal(unionFinding.committed, 1);
  assert.equal(unionFinding.proof?.batch, "Handover");

  const unionFlows = flows(ledger, { site: "union" });
  assert.deepEqual(unionFlows.summary, { dispatched: 2, returned: 0, received: 1, inTransit: 1, open: 1 });
  assert.equal(unionFlows.routes[0].legs, 1);
});

test("声明分段未收齐、日期未到、语种不符或容量不足都不能转接", () => {
  const catalog = mergeCatalog();
  const rejects = (data: string, code: string) =>
    assert.throws(() => load(data, catalog, 3),
      (error: unknown) => error instanceof InputError && error.code === code, code);

  rejects(
    batch("A", 1, book() + move("send", "R", 5)) +
    batch("G1", 2, grantTag("M", 1, 2), "donor", "2026-12-06") +
    batch("T1", 3, redirectTag("R", 2, "M"), "donor", "2026-12-09"),
    "grant_incomplete");

  rejects(
    batch("A", 1, book() + move("send", "R", 5)) +
    batch("G1", 2, grantTag("M", 1, 2), "donor", "2026-12-06") +
    batch("G2", 3, grantTag("M", 2, 2), "donor", "2026-12-07") +
    batch("T1", 4, redirectTag("R", 2, "M"), "donor", "2026-12-08"),
    "grant_date");

  rejects(
    batch("A", 1, book("Garden", "km", 4, 1) + move("send", "R", 3, "sun", "km", "Garden")) +
    batch("G1", 2, `<grant id="MK" part="1" total="1" old="sun" new="union" earliest="2026-12-09" language="zh" limit="3"/>`, "donor", "2026-12-06") +
    batch("T1", 3, redirectTag("R", 1, "MK", "km", "Garden"), "donor", "2026-12-09"),
    "grant_scope");

  const capData =
    batch("A", 1, book() + move("send", "R", 5)) +
    batch("G1", 2, `<grant id="MC" part="1" total="1" old="sun" new="union" earliest="2026-12-09" language="zh" limit="2"/>`, "donor", "2026-12-06") +
    batch("T1", 3, redirectTag("R", 2, "MC"), "donor", "2026-12-09") +
    batch("T2", 4, redirectTag("R", 1, "MC"), "donor", "2026-12-10");
  rejects(capData, "grant_capacity");

  rejects(
    batch("A", 1, book() + move("send", "R", 2)) +
    batch("G1", 2, `<grant id="M" part="1" total="1" old="sun" new="union" earliest="2026-12-09" language="zh" limit="9"/>`, "donor", "2026-12-06") +
    batch("T1", 3, redirectTag("R", 3, "M"), "donor", "2026-12-09"),
    "ticket_balance");

  rejects(batch("A", 1, book() + move("send", "R", 5)) +
    batch("U1", 2, move("receive", "R", 1, "union", "zh", "Myths")), "ticket_scope");

  rejects(
    batch("A", 1, book() + move("send", "R", 5)) +
    batch("G1", 2, grantTag("M", 1, 2), "donor", "2026-12-06") +
    batch("G2", 3, grantTag("M", 1, 2), "donor", "2026-12-07"),
    "grant_segment");
});

test("别名标签与唯一适用声明自动匹配，新站点签收落在转接段上", () => {
  const catalog = mergeCatalog();
  const data =
    batch("A", 1, book() + move("send", "R", 5) + move("receive", "R", 2)) +
    batch("G1", 2, `<declaration id="M2" part="1" total="1" old="sun" new="union" earliest="2026-12-09" language="zh" limit="5"/>`, "donor", "2026-12-06") +
    batch("T1", 3, `<transfer sku="Myths" language="zh" copies="2" site="union" ticket="R" grant="M2"/>`, "donor", "2026-12-09") +
    batch("U1", 4, move("receive", "R", 1, "union", "zh", "Myths"), "donor", "2026-12-10");
  const ledger = load(data, catalog, 1);
  const ticket = ledger.tickets()[0];
  assert.equal(ticket.redirected, 2);
  assert.equal(ticket.received, 2);
  assert.equal(ticket.legs[0].declaration, "M2");
  assert.equal(ticket.legs[0].received, 1);
  assert.equal(handoverReport(ledger, { date: "2026-12-11" }).tickets[0].state, "transferred");

  const auto =
    batch("A", 1, book() + move("send", "R", 5)) +
    batch("G1", 2, `<grant id="M" part="1" total="1" old="sun" new="union" earliest="2026-12-09" language="zh" limit="9"/>`, "donor", "2026-12-06") +
    batch("T1", 3, `<redirect sku="Myths" language="zh" copies="2" site="union" ticket="R"/>`, "donor", "2026-12-09");
  assert.equal(load(auto, catalog, 5).tickets()[0].legs[0].declaration, "M");
});

test("同一新站的多个转接段分别点收，新站撤销释放声明容量与站点占用", () => {
  const definition = structuredClone(mergeDefinition);
  for (const site of definition.sites) for (const cap of site.capacity) if (cap.language === "zh") cap.limit = 30;
  const catalog = new Catalog(definition);
  const grant = `<grant id="M" part="1" total="1" old="sun" new="union" earliest="2026-12-09" language="zh" limit="5"/>`;
  const data =
    batch("A", 1, book("Myths", "zh", 8) + move("send", "R", 8)) +
    batch("G1", 2, grant, "donor", "2026-12-06") +
    batch("T1", 3, redirectTag("R", 2, "M"), "donor", "2026-12-09") +
    batch("T2", 4, redirectTag("R", 1, "M"), "donor", "2026-12-10") +
    batch("U1", 5, move("receive", "R", 2, "union", "zh", "Myths"), "donor", "2026-12-11") +
    batch("U2", 6, move("return", "R", 1, "union", "zh", "Myths"), "donor", "2026-12-12");
  const ledger = load(data, catalog, 7);
  const ticket = ledger.tickets()[0];
  assert.equal(ticket.legs.length, 2);
  assert.equal(ticket.redirected, 3);
  assert.equal(ticket.legs[0].received, 2);
  assert.equal(ticket.legs[1].cancelled, 1);
  assert.equal(ledger.occupancy("union", "zh"), 2);
  assert.equal(ledger.occupancy("sun", "zh"), 5);
  const view = handoverReport(ledger, { date: "2026-12-12" });
  const row = view.tickets.find(item => item.ticket === "R")!;
  assert.equal(row.state, "transferred");
  assert.equal(row.legs.reduce((sum, leg) => sum + leg.pending, 0), 0);
  const grantView = view.declarations[0].languages.find(item => item.language === "zh")!;
  assert.deepEqual([grantView.limit, grantView.used, grantView.remaining], [5, 2, 3]);

  const again = load(data + batch("T3", 7, redirectTag("R", 3, "M"), "donor", "2026-12-13"), catalog, 7);
  assert.equal(again.tickets()[0].redirected, 6);
  assert.equal(again.occupancy("union", "zh"), 5);
});

test("writer 把 grant 分段与 redirect 条目编码后仍受同一接收规则约束", () => {
  const catalog = mergeCatalog();
  const material = [{
    source: "donor", id: "E1", date: "2026-12-06", edition: 1, cancelled: false,
    grants: [{ id: "M", part: 1, total: 1, old: "sun", new: "union", earliest: "2026-12-09", language: "zh", limit: 4 }],
    entries: [
      { kind: "book", sku: "Myths", language: "zh", title: "小书", copies: 5, edition: 1 },
      { kind: "send", sku: "Myths", language: "zh", copies: 5, site: "sun", ticket: "R" },
      { kind: "redirect", sku: "Myths", language: "zh", copies: 2, site: "union", ticket: "R", grant: "M" },
    ],
  }];
  // 转接批次日期早于声明最早日：编码时的同一套校验应拒绝。
  assert.throws(() => exportMaterials(material, catalog), /最早转接|grant_date/);
  const later = structuredClone(material);
  later[0].date = "2026-12-09";
  const output = exportMaterials(later, catalog);
  const ledger = load(output.data, catalog, 1);
  assert.equal(output.records, 1);
  assert.equal(ledger.declarations()[0].complete, true);
  assert.equal(ledger.tickets()[0].legs[0].site, "union");
});

test("含失败转接的批次整体不提交，先前批次的声明与占用保持已收齐状态", async () => {
  const catalog = mergeCatalog();
  await temp(async dir => {
    const good =
      batch("A", 1, book() + move("send", "R", 5)) +
      batch("G1", 2, `<grant id="M" part="1" total="1" old="sun" new="union" earliest="2026-12-09" language="zh" limit="4"/>`, "donor", "2026-12-06");
    const bad = batch("T1", 3, redirectTag("R", 2, "M") + redirectTag("R", 9, "M"), "donor", "2026-12-09");
    const file = await place(dir, "flow", good + bad);
    const result = await scanFile(file, catalog, 2, true);
    assert.equal(result.fault?.code, "ticket_balance");
    assert.equal(result.committed, Buffer.byteLength(good));
    const ticket = result.ledger.tickets().find(row => row.ticket === "R")!;
    assert.equal(ticket.redirected, 0);
    assert.equal(ticket.legs.length, 0);
    assert.equal(result.ledger.occupancy("union", "zh"), 0);
    assert.equal(result.ledger.occupancy("sun", "zh"), 5);
    assert.equal(result.ledger.declarations()[0].complete, true);
    assert.equal(result.ledger.history().length, 2);
  });
});

test("转接全链路 CLI：handover、declarations、site、reconcile、certify、verify、compare、trace 与别名", async () => {
  await temp(async dir => {
    const catalogPath = await place(dir, "catalog.json", JSON.stringify(mergeDefinition));
    const file = await place(dir, "exchange", scenarioExchange());
    const proof = join(dir, "transition.proof");
    const selectionPath = await place(dir, "selection.json", JSON.stringify({
      source: "donor", sku: "Myths", language: "zh", receipts: [{ source: "donor", ticket: "First" }],
    }));
    const sunTallyPath = await place(dir, "sun-tally.json", JSON.stringify({ site: "sun", counts: [
      { shelf: "A", source: "donor", ticket: "First", language: "zh", received: 2 },
    ] }));
    const unionTallyPath = await place(dir, "union-tally.json", JSON.stringify({ site: "union", counts: [
      { shelf: "U1", source: "donor", ticket: "First", language: "zh", received: 1 },
    ] }));
    const base = ["--catalog", catalogPath, "--file", file];

    const handover = runCli("handover", ...base, "--date", "2026-12-11");
    assert.deepEqual(handover.summary, {
      tickets: 4, withdrawn: 1, inTransit: 2, transferred: 1, completed: 0,
      transferable: 2, oldPendingCopies: 4, transferableCopies: 4,
      declarationsComplete: 1, declarationsPartial: 0,
    });

    const aliased = runCli("transition", ...base, "--old", "sun", "--new", "union", "--date", "2026-12-11");
    assert.equal(aliased.summary.tickets, 3);
    assert.deepEqual(aliased.tickets.map((row: any) => row.ticket).sort(), ["First", "GardenTicket", "Second"]);
    assert.equal(runCli("merge", ...base, "--date", "2026-12-11").summary.transferred, 1);
    assert.equal(runCli("transfer", ...base, "--date", "2026-12-11").summary.tickets, 4);

    const declarations = runCli("declarations", ...base, "--id", "MergeSunUnion");
    assert.equal(declarations.declarations[0].complete, true);
    assert.equal(declarations.declarations[0].languages.length, 2);
    assert.equal(runCli("grants", ...base).declarations.length, 1);
    assert.equal(runCli("approvals", ...base).declarations.length, 1);
    const grantEvidence = runCli("grant", ...base, "--id", "MergeSunUnion");
    assert.equal(grantEvidence.evidence.length, 2);
    assert.match(grantEvidence.evidence[0].raw, /<grant /);

    const transferredTickets = runCli("tickets", ...base, "--status", "transferred", "--limit", "20");
    assert.deepEqual(transferredTickets.entries.map((row: any) => row.ticket), ["First"]);
    const inTransitTickets = runCli("tickets", ...base, "--status", "in_transit", "--limit", "20");
    assert.deepEqual(inTransitTickets.entries.map((row: any) => row.ticket).sort(), ["GardenTicket", "Second"]);

    const sun = runCli("site", ...base, "--id", "sun");
    assert.deepEqual(sun.summary.find((row: any) => row.language === "zh"),
      { language: "zh", limit: 6, reservations: 3, received: 2, pending: 1, remaining: 3 });
    const union = runCli("site", ...base, "--id", "union");
    assert.deepEqual(union.summary.find((row: any) => row.language === "zh"),
      { language: "zh", limit: 6, reservations: 2, received: 1, pending: 1, remaining: 4 });
    assert.equal(union.waiting[0].declaration, "MergeSunUnion");

    assert.equal(runCli("reconcile", ...base, "--tally", sunTallyPath).rows
      .find((row: any) => row.ticket === "First").outcome, "matched");
    assert.equal(runCli("reconcile", ...base, "--tally", unionTallyPath).rows
      .find((row: any) => row.ticket === "First").outcome, "matched");

    const cert = runCli("certify", ...base, "--selection", selectionPath, "--save", proof);
    assert.equal(cert.evidence.length, 6);
    assert.equal(cert.tickets[0].redirected, 2);
    assert.equal(cert.tickets[0].routes[0].site, "union");
    const verified = runCli("verify", ...base, "--certificate", proof);
    assert.equal(verified.verified, true);
    assert.equal(verified.seal, cert.seal);

    const ticket = runCli("ticket", ...base, "--source", "donor", "--id", "First");
    const raws = ticket.evidence.map((entry: any) => entry.raw);
    assert.ok(raws.some((raw: string) => raw.includes("<redirect ")));
    assert.ok(raws.some((raw: string) => raw.includes('site="union"') && raw.includes("<receive ")));
    const keys = ticket.evidence.map((entry: any) => `${entry.reference.bytes.from}-${entry.reference.bytes.to}`);
    assert.equal(new Set(keys).size, keys.length);

    const compared = runCli("compare", ...base, "--widths", "1,13,2456");
    assert.equal(compared.match, true);
    assert.equal(new Set(compared.results.map((row: any) => row.fingerprint)).size, 1);

    const grantSpan = declarations.declarations[0].proof.bytes;
    const traced = runCli("trace", ...base, "--from", String(grantSpan.from), "--to", String(grantSpan.to));
    assert.equal(traced.declarations.length, 1);
    assert.equal(traced.declarations[0].id, "MergeSunUnion");
  });
});

# 多语书屋增补材料台

用本地命令接收合成的捐赠书目，核对指定来源是否可以投放、书屋实收及尚未到达份数，并按字节查回所引用的材料。示例里包含中文和高棉文图册。

```sh
npm ci
npm run build
npm start -- --help
npm test
npm run acceptance
```

## 从清单生成交换材料

```sh
npm start -- encode --catalog samples/catalog.json --material samples/material.json --output /tmp/books.exchange
npm start -- inspect --catalog samples/catalog.json --file /tmp/books.exchange --chunk 13
npm start -- compare --catalog samples/catalog.json --file /tmp/books.exchange --widths 1,57,4096
```

输入是受限的标记格式。一个材料包由若干 `batch` 依次组成，包含来源、批次号、递增版次与日期。每条 `book` 包含书号、语种、版次及份数，正文为书名，允许五种基本实体转义。调拨、点收和撤销尚未点收的部分分别用 `send`、`receive`、`return` 空标记，引用同一书号、语种、目的站和回执号。批次内还可以携带合并转接审批的分段 `<grant/>` 与把已有回执改投新站的 `<redirect/>`（别名 `<declaration/>`、`<transfer/>` 等）。只在批次完整收尾后更新库存；批次尾前的 `cancel` 记取消回执。原始文字和范围是半开的 UTF-8 字节位置。

`inspect --partial yes` 保留坏材料之前已经正式收齐的状态和停止原因。通常读入失败会将诊断写到标准错误并返回状态码 2。生成材料与保存证明需要独立的新路径，以防覆盖既有文件。

## 查看可发范围和收件

所有查询需要 `--catalog` 和 `--file`。`site --id sun` 可查站点未收数量和容量。`tickets` 按站点、来源和回执排序，支持按 `--status` 筛选及用 `--after` 接续。可用 `plan --demand samples/demand.json` 看建议，以输入顺序分配余量；`reconcile --tally samples/tally.json` 按书架材料核对实收。建议和盘点报告是查询，实际变动通过新交换批次记录。

`book` 可回看当前书名的原文，`ticket` 返回正式调拨和相关动作的原始范围。`certify --selection samples/selection.json --save /tmp/books.proof` 保存供复算的证明，再用 `verify --certificate /tmp/books.proof` 检查所使用的材料及有效的库存与回执。证明的哈希用于检查一致性，证据源和登记仍应由值班员保管。

`trace` 按字节区间反查关联状态，`receipts` 按原接收顺序分页，`inventory` 查书目库存，`flows` 汇总各站点往返，`availability` 判断某目的地实际可收的书目份数，`window` 检查已登记版次中的缺口。

## 两屋合并后的转接交接

旧站点仍有在途和未接受材料时，转接依据不再只看记录里写出的站点，而是材料中随批次分段送达的合并声明。每份声明用同一 `id` 的若干 `<grant/>` 分段组成，每段写明 `part/total`、`old`（旧站）、`new`（合并新站）、`earliest`（最早可转接日期）以及一个 `language` 与该语种本次允许的 `limit` 容量（也可用 `languages="zh:4,km:3"` 一次列出）。

```xml
<grant id="MergeSunUnion" part="1" total="2" old="sun" new="union"
       earliest="2026-12-09" language="zh" limit="4"/>
<grant id="MergeSunUnion" part="2" total="2" old="sun" new="union"
       earliest="2026-12-09" language="km" limit="3"/>
```

- `part=1..total` 全部分段到齐且表头一致，声明才 `complete`；完整之前，新站点不能签收，引用该声明的转接一律按 `grant_incomplete` 拒绝。
- 转接批次日期不得早于 `earliest`（`grant_date`）；旧站、新站和语种必须落在声明范围内（`grant_scope`）；同一声明同一语种的在途转接占用不得超过 `limit`（`grant_capacity`）。新站即使不在来源的静态授权站点清单中，也可凭完整声明承接，但仍须在目录中登记且不超过目录登记容量。
- 把已有回执的未处理份额改投新站用 `<redirect/>`（可写 `grant="声明编号"`；缺省时在唯一适用的完整声明中自动匹配，多份则报 `grant_ambiguous`）。它从旧站预留中划出份数、在新站建立带声明依据的转接段（`legs`），原回执的 `site`、已发生的 `receive`/`return` 与旧站书架盘点归属不变；新站随后用引用同一回执号和新站点的 `receive`/`return` 在转接段上点收或撤销。
- 任何批次都是收尾时一次性提交：批次内有一条记录不合法，整批的库存、回执、额度和声明分段都不会入账；`inspect --partial yes` 仍保留此前已收齐批次的状态。
- 交接查询：`handover`（别名 `transition`、`merge`、`transfer`）按回执给出 `withdrawn`（撤回）、`in_transit`（仍在旧站在途）、`transferred`（已转给新站）、`completed` 状态，以及当前日期下哪些回执 `transferable`、适用声明和剩余容量；可用 `--old`、`--new`、`--date` 过滤。`declarations`（别名 `grants`、`approvals`、`authorizations`）查看分段收齐情况与各语种已用/剩余容量，`grant --id`（别名 `declaration`）回读声明各分段的原始字节。

```sh
npm start -- encode --catalog samples/merge-catalog.json --material samples/transition-material.json --output /tmp/merge.exchange
npm start -- handover --catalog samples/merge-catalog.json --file /tmp/merge.exchange --date 2026-12-11
npm start -- declarations --catalog samples/merge-catalog.json --file /tmp/merge.exchange
npm start -- site --catalog samples/merge-catalog.json --file /tmp/merge.exchange --id union
```

`samples/merge-catalog.json` 登记了旧站 `sun` 与合并新站 `union`，`samples/transition-material.json` 覆盖新书与已有回执同批送达、两段审批、转接、新站点签收和撤回的完整故事；`tests/agent-transition.test.ts` 以内联目录和材料固定上述规则与 CLI 全链路（`npm test` 会一并运行）。旧报告和证明仍按当时确认的原件字节复算（`book`、`ticket`、`certify`、`verify` 已把转接段范围纳入证据链）。

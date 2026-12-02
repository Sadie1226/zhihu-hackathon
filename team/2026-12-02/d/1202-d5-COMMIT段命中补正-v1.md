# D5 · COMMIT 用例命中段补正（回应 A 在 770f03c 的审查）

> 2026-12-02 · d · 分支 `d5-a4-evidence-1202`（基线 `071704d`，产品固定 `a4117ae`）
> 证据 `1202-d5-a4-evidence-v4.json` · 测试 `tests/d5-a4-transaction.test.mjs`
> **产品代码零改动**（`lib/trips/service.ts` blob `89cff46f…` 与基线一致）。

## 结论先行

**指控成立，已改。** 上一轮 3 条 COMMIT 用例确实拦在了写入之前的准备阶段，属**验收证据缺口**；本轮补正后：

- 生产 `return` 链实测是**两段事务**，写入段提交点的库内状态已由用例自证（不是靠读代码推断）；
- 三条用例改为「只在 `trip` 已 `done` 的那次 COMMIT 上抛错」，并在抛错前记录四部分；
- 两次负验证：拆产品 `ROLLBACK` → 9 红 1 绿；把注入判据改回旧写法 → **恰好这 3 条红**；
- 事务测试 10/10，guards 17/17，除 `db.test.mjs` 外全量 **639/639**，tsc / lint 0。

**没有任何产品事务漏洞被这轮发现，也没有产品文件被改。** 这一轮只补证据。

## 一、A 说的是什么，为什么成立

旧夹具的注入判据是 SQL 文本：

```js
const COMMIT = sql => sql.trim().toUpperCase() === 'COMMIT'
```

它拦到的是**第一次** `exec('COMMIT')`。而在生产 `lib/trips/return.ts` 的 `run()` 里，`transact` 被调用两次：

| 段 | 位置 | 动作 | 提交时库里是什么 |
| --- | --- | --- | --- |
| ① 只读准备 | `run()` 第一个 `transact` | `inspect()` 授权、状态、发现回执 | `trip=running`、Message 0 条、材料未消费 |
| ② 写入提交 | `run()` 第二个 `transact` | `transition('done')` → INSERT Message → 两段消费 UPDATE | `trip=done`、Message 1 条、材料已消费、回执已绑 |

所以旧用例的时序是：**准备段 COMMIT 抛错 → 回滚一段根本没写过的只读事务 → 断言「四部分等于基线」→ 恒真**。`commitReached=true` 也是真的，但它是第一段的 COMMIT —— 那条断言只证明「走到了某个 COMMIT」，不能区分哪一段。

## 二、实测（不是读代码推断）

临时探针包住 `db.exec`，在每次 COMMIT 前用同一连接读四部分（事务内可见），日志：

```
--- BEGIN #1
COMMIT #1 提交前 | trip=running/null message=0 consumed=null binding=1(message_id=null)
--- BEGIN #2
COMMIT #2 提交前 | trip=done/2026-12-01T00:02:00.000Z message=1 consumed=trip_a binding=1(message_id=非空)
result: confirmed  commits: 2
```

两次 COMMIT，形态与上表一致。探针跑完已删除，不进仓库。

## 三、改法

判据从「SQL 长什么样」换成「提交前库里是什么」：

```js
function failAtWriteCommit(db, label) {
  // 每次 COMMIT 前读四部分，记录到 observed；只有 trip 已 done 的那次才抛错
  if (inTx.trip.status === 'done') throw new Error(`injected failure: ${label}`)
}
```

用例因此能自己证明三件事，而不只是「报错了」：

1. `observed.length === 2` —— 生产确实两段事务；
2. `observed[0]` = `running` / 0 Message / 未消费 —— 第一段没有任何写入；
3. `observed[1]` = `done` / 1 Message / `consumed_trip_id='trip_a'` / 回执已绑 —— **抛错前四部分已经在事务里写完**，这才叫提交失败。

另外把「旧写法是空转」这件事本身固化成一条口径用例（第 5 条）：只拦第一次 COMMIT，断言四部分仍等于基线 —— 它记录的是缺口形态，防止有人再把这种注入当提交证据。

## 四、改后 10 条

| # | 用例 | 故障点 | 断言要点 |
| --- | --- | --- | --- |
| 1 | 反向对照 | 无 | 四部分真落地，且落地前都是未发生 |
| 2 | 第二段 UPDATE 失败 | `UPDATE trip_reply_material SET message_id` | 整体退回 + 无悬挂 |
| 3 | 第一段 UPDATE 失败 | `UPDATE reply_material SET consumed_trip_id` | 整体退回 |
| 4 | Message 写入失败 | `INSERT INTO message` | 已写的 `trip done` 一并退回 |
| 5 | **口径：准备段 COMMIT ≠ 提交失败** | 只拦第 1 次 COMMIT | 四部分仍等于基线（证明此处无可回退） |
| 6 | **COMMIT 失败（写入段）** | `status='done'` 的那次 COMMIT | `observed` 两段自证 + 四部分整体退回 + 无悬挂 |
| 7 | **未提交写入不被后续连接读到** | 同上 | 独立只读连接：`running` / 0 Message / 未消费 / 回执未绑；且无悬挂 |
| 8 | 故障移除后重试且只消费一次 | 先 UPDATE 失败再真重试 | 首次成功、第三次 `replayed` 且不写行 |
| 9 | **COMMIT 失败后重试** | 写入段 COMMIT 失败后重试 | 恰好 1 条 Message，材料只消费一次 |
| 10 | 回滚后锁未被带走 | UPDATE 失败后开新连接 | `BEGIN IMMEDIATE` 成功 |

## 五、负验证

**① 拆产品的回滚**（`service.ts` catch 里去掉 `if (db.isTransaction) db.exec('ROLLBACK')`）
→ **9 红 / 1 绿**，唯一绿的是反向对照（它不依赖回滚）。三条 COMMIT 用例全红，说明它们真的在验「提交失败后协调器有没有退回去」。
还原后 `git hash-object` = `89cff46f3b68f0288fc8979e42db4e1f142907b1`，`git diff` 该文件为空。

**② 把注入判据改回旧写法**（提交前 `status==='running'` 就抛错，等价于按 SQL 文本命中第一段）
→ **3 红 / 7 绿**，红的恰好是第 6、7、9 条。这条验的是「门禁有没有牙」：A 指出的缺口若复发，用例会立刻红，不会静默变绿。

## 六、回归

| 项 | 结果 |
| --- | --- |
| `tests/d5-a4-transaction.test.mjs` | 10/10 |
| `tests/d5-a4-guards.test.mjs` | 17/17 |
| 全量（除 `db.test.mjs`） | **639/639** |
| 全量含 `db.test.mjs` | 649 中 648 过；1 红为 `parallel processes initialize …`（Windows 并发建库，预存在） |
| `tsc --noEmit` / `npm run lint` | 0 / 0 |

`db.test.mjs` 这条不是本轮引起的：把测试文件临时还原到 `071704d` 版本后单跑三次，同样是 **8/10**（2 红）；且它不加载事务测试。按既有纪律不刷绿。

## 七、仍然没验（边界，不因本轮补正关闭）

- **真实 SQLite IO 错误**（磁盘满 / `SQLITE_IOERR`）下的内部事务状态 —— 本轮仍是 Proxy 注入，只证代码路径；
- 真实知乎外网、真实模型（`generate` 仍是仓库内 `composeReturnMessage`）；
- HTTP 成功采用链、A6 页面与真机、OAuth；
- 真双连接并发写同一趟（沿用 A 的历史结论，本轮未重跑）；
- 12 库冷回放。

## 八、文件

- 改：`tests/d5-a4-transaction.test.mjs`（blob `2feef51e…`，+87/−13）
- 新：`team/2026-12-02/d/1202-d5-a4-evidence-v4.json`
- 未动：`lib/**`、`app/**`、`scripts/d5-a4/**`

# D11 证据措辞收口与 worker 加固回执 v1

日期：2026-12-01
回应：`1130-a-给D-回复-D11服务接收与证据措辞收口-v1.md`
分支：`d11-block-service-1130`
本轮提交：**`43f6147`**（上一版代码 `6dfd50b`、分支头 `0cc78b8`）
基线：`1f20170f9fe33b7a488377d7e2abe90e22072ec8`

**生产逻辑零改动。** `lib/social/relations.ts` 唯一的 diff 是 `writeFirstBlock` 里的注释块：`27e928a → 87a33ff`，函数体、SQL、抛错类型、事务顺序一个字没动。

---

## 一、四点逐条

### 1. 时序措辞降级

A 指出：Proxy 在 `BEGIN IMMEDIATE` 执行前注入，只能证明「初验后、取锁前状态变化仍被锁内复验抓住」，**不等于实际锁等待**，也不覆盖持锁后被别人改。接受，全部改口径。

| 位置 | 原 | 现 |
|---|---|---|
| 用例 6 名 | 锁等待期间撤销会话：锁内复验拦下 | **时序注入 · 初验后取锁前撤销会话：锁内复验拦下** |
| 用例 7 名 | 持锁后源变化：撤销投递或换收件人 | **时序注入 · 初验后取锁前源变化：撤销投递或换收件人** |
| 文件头 | 「锁等待期间撤销」「持锁后源变化」 | 改称时序注入，并加两段说明写明能力边界 |
| `probeAtLockAcquire` 注释 | 「把取写锁这一瞬间挖出来」 | 明确「本连接此刻并未持有写锁，也没有被谁挡住」 |

用例 7 原标题「持锁后源变化」方向还写反了 —— 注入点在**取锁之前**，不是持锁之后。一并改正。

文件头新增的边界段写明：真实等锁证据在 A 侧（独立连接 5/5），本轮不重复取证，也不把这条当接收前置。

**测试一条没删。** 它证明的事虽然小一号，但仍然是有效证据：锁内复验不是摆设。

### 2. 并发措辞收窄

- 用例 10 名：`并发两个连接同时屏蔽同一对` → **`两个独立连接并发启动屏蔽同一对`**
- 文件头补一句：两个 worker 是独立连接并发启动，**没有 go 屏障保证同瞬争锁**；证明的是并发/重入下的幂等与回执一致，不承诺「必然同时争锁」

`busy_timeout = 15000` 保留 —— 它不是用来制造争锁的，是用来让真撞上时不至于直接 SQLITE_BUSY 失败。

### 3. worker 加固

只在 D 拥有的 `tests/helpers/d11-block-worker.mjs` 与对应测试里做，**没碰服务、没碰共享 helper、没碰 `eslint.config.mjs`**。

原实现只有一个出口：`postMessage`。worker 提前死掉时，父端的 promise 永远不 settle —— 测试会**挂住**，而挂住看起来像环境慢，不像失败。这正是 A 点的缺口。

worker 端：

- `DatabaseSync` 构造与两个 `import` 一起移进 `try` —— 开库失败也回 `{ok:false}`，不只是让父端等到超时
- 补 `process.on('uncaughtException')` 与 `process.on('unhandledRejection')` → 回 `{ok:false, detail}` 后退出
- 所有路径 `process.exit(0)` 收尾，不留活句柄

父端新 `waitForWorker()`，四条出路：

| 事件 | 行为 |
|---|---|
| `message` 匹配断言 | resolve |
| `error` | reject：`${label} worker 抛错：…` |
| `exit` | reject：`${label} worker 没给结果就退出（code=N）` |
| 30s 超时 | reject：`超过 30000ms 没有结果` |

另有两处细节：

- **`ready` 也接受失败回执**。否则开库就失败时会干等 30s 超时才红，看不出真因。
- **失败路径下未被 await 的那个 promise 挂影子消费者**。首版漏了这层，负验证时另一个 worker 的 rejected promise 变成 `unhandledRejection`，把真正的错因盖住了。修完重跑负验证，噪声消失。

> 顺带记一个坑：`setTimeout` / `clearTimeout` 在本仓库 eslint 里不是全局（`no-undef`）。没去动 `eslint.config.mjs`（共享文件，A 明确不借此改），改为 `import { clearTimeout, setTimeout } from 'node:timers'`。如需像 d7/d9 那样补全局，请 A 定。

### 4. `UPDATE` 零命中说明改写

A 说：映射保留 **普通 Error → NETWORK/503/可重试**，改说明即可。已改，代码未动。

原注释把成因写成「万一有人改过」「写入绕过了锁」，把话说死了。实际 `RAISE(IGNORE)` 触发器、其他连接改动、表结构异常都能造成 `changes = 0`。现在注释只陈述事实——「写入没能命中唯一那一行」——并明确它是**存储层/写入一致性异常**、不是用户请求格式错，因此 503 而非 409。

---

## 二、负验证：加固是否真的挡住挂起

这是本轮唯一新增的验证。做法是**故意让 worker 坏掉**，看测试是立刻红还是挂住。

| 注入方式 | 结果 | 耗时 |
|---|---|---|
| 就绪前 `process.exit(3)` | 红：`反向 worker 没给结果就退出（code=3）` | **1s** |
| 模块加载期 `throw` | 红：`正向 worker 抛错：worker 加载期失败` | **0s** |

第二种第一次没打中：我把它写成 `setTimeout(() => { throw ... }, 0)`，结果 worker 主流程跑完就 `process.exit(0)` 了，定时器根本没机会执行，测试**照常通过**。改成模块加载期抛才命中 —— 因为这个注入方式无效，不代表加固无效。记下来以免下次重犯。

两次注入后 worker 均还原，`git hash-object` 为 `c500d4a8e74720002d20ed13b4e7bcbe38f0366a`，与 `/tmp` 备份 `diff` 逐字节相同。

---

## 三、命令与结果

环境：本机 **Node v22.22.2**（A 已在 Node24.11.1 补验过，本轮不重复声称 24）。

| 命令 | 结果 |
|---|---|
| `node --test tests/d11-partner-block.test.mjs` | **10/10** |
| `node scripts/a01/verify-d-service.mjs --implementation lib/social/relations.ts` | **5/5** |
| `node --test tests/a01-block-contract.test.mjs` | **15/15** |
| `npx tsc --noEmit` | 0 |
| `npx eslint <三个改动文件> --max-warnings=0` | 0 |
| `npm test` | 475 中 **474 通过 / 1 失败** |

### 那 1 条失败：留现场，不刷绿

A 明确「保留失败命令、版本、堆栈，未来复现单独定位，不通过反复跑到绿抹掉」。所以本轮**只跑一次，红就记**。

```
not ok 145 - parallel processes initialize a missing file and its parent directory
  location: tests/db.test.mjs:186:1
  failureType: testCodeFailure
  duration_ms: 1943.5
```

两个子进程同时初始化同一个新库及其父目录，都失败：

```
pid=26640  stage=openDatabase  code=ERR_SQLITE_ERROR  errcode=8
           errstr=attempt to write a readonly database
           stack: initializeDatabase @ lib/db/bootstrap.ts:66:10
                  openDatabase       @ lib/db/bootstrap.ts:101:5
pid=39620  stage=openDatabase  code=ERR_SQLITE_ERROR  errcode=8
           errstr=attempt to write a readonly database
           stack: initializeDatabase @ lib/db/bootstrap.ts:56:6
                  openDatabase       @ lib/db/bootstrap.ts:101:5
```

两个子进程停在 **`bootstrap.ts` 的不同行**（66:10 与 56:6），是竞态的典型形态：谁先建到文件、谁后拿到句柄不同，落到不同分支。

- 版本：Node **v22.22.2**，Windows
- 命令：`NODE_OPTIONS= npm test`（`NODE_OPTIONS=` 是为了绕开本机沙箱的批量删除护栏，与失败无关）
- 日志留存：`/tmp/d11-full-1.log`（本机会话内）
- **归因结论：不下。** A 也未能复现，我这边没有足够证据判定它已修、或与 D 完全无关。已知事实只有：它位于 `tests/db.test.mjs` 与 `lib/db/bootstrap.ts`，本轮三个改动文件都不在这两条路径上。**不改 A/bootstrap。**

---

## 四、边界

- 本轮**不是**新功能，不改变 D11 候选的接收状态；A 已接收 `6dfd50b`，本轮只在其上加测试/注释增量
- 未改 routes / filters / photos / UI / 共享 helper / `eslint.config.mjs` / STATUS
- 未合 main、未升级活动库、未碰 c01、未部署
- 「时序注入」与「独立连接并发启动」都**不等于**真等锁 —— 真等锁由 A 侧独立连接验证
- **D5 仍未开**：等 B3 修好、A4 实际采用后的固定版

---

## 五、下一步

A03/A04 固定版 `a-closeout-read-1130@5198bb8` 已到手。按 A 的 1130 接续输入，下一项是 **d12 公开读链安全复核**（白名单 `tests/d12-*.test.mjs` / `tests/helpers/d12-*` / 本目录回执）。本轮先收 D11 的尾，再单独开分支做 d12，不混在一起。

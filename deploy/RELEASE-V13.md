# 12/05 上线准备：测试与正式环境

已审产品基线：`d5061f3c36b24e9f369c877039cfd584246704a6`。
聊天仅保存、私有读取主人原文，不接入 AI 模型。合并代码不等于已切换线上。
产品已合并为 `988f81a265f5b62c6ecd355a49247081e593c555`，部署固定该 SHA，不追随浮动分支。
后续准备回执仅追加文档，不改变这个已构建发布包的产品代码。

## 两个环境，共用一个代码版本

| 项目 | 测试版本 | 正式版本 |
| --- | --- | --- |
| 访问入口 | 本机 `http://localhost:3213` | `https://kanshan.caribbeanseaturtle.top` |
| 运行方式 | next dev | next start，Nginx HTTPS 反代至 127.0.0.1:3000 |
| NODE_ENV | development | production |
| APP_IDENTITY_PROVIDER | development | zhihu |
| APP_DATABASE_MODE | autonomy-v13 | autonomy-v13 |
| DATABASE_PATH | 独立绝对路径，文件名 a5-development-autonomy-*.sqlite | /var/lib/kanshan/app-v13.sqlite |
| 上传目录 | 独立测试目录 | /var/lib/kanshan/uploads |
| 登录 | 开发测试身份 | 真实知乎 OAuth |
| 提前归来 | 显式开关为 1 才开放，页面标为测试 | 关闭；生产即使误设开关仍返回 404 |
| 预览路由 | 开发环境可用 | 开发登录、预览页面及提前归来不可用 |
| 聊天 | 只记录主人文字 | 只记录主人文字 |

使用同一 SHA，通过配置与数据隔离；不维护两个长期漂移的产品分支。
测试应用和 worker 不得指向正式库、正式上传目录；测试库不得覆盖正式数据。
此本机入口不会自动成为公网测试站点。

测试启动：从项目目录，在 PowerShell 设置环境；不要覆盖正式环境文件。

```powershell
$env:NODE_ENV='development'
$env:APP_IDENTITY_PROVIDER='development'
$env:APP_DATABASE_MODE='autonomy-v13'
$env:DATABASE_PATH='E:\Hackathon\runtime-v13-test\a5-development-autonomy-test.sqlite'
$env:UPLOAD_DIR='E:\Hackathon\runtime-v13-test\uploads'
$env:AUTONOMY_TEST_EARLY_RETURN='1'
$env:A4_ISOLATED_CANDIDATE='0'
$env:B8_ISOLATED_CANDIDATE='0'
$env:CLOSEOUT_ISOLATED_CANDIDATE='0'
New-Item -ItemType Directory -Force 'E:\Hackathon\runtime-v13-test' | Out-Null
npm.cmd run dev -- --hostname 127.0.0.1 --port 3213
```

另一终端设置相同测试环境后运行 `node scripts/autonomy/worker.mjs`。
示例没有真实搜索密钥，搜索服务未配置时不能当作真实发现成功；真实搜索按私有配置接入。
正式配置取 `deploy/autonomy.env.example`，保留现有 OAuth/搜索凭据，不配置聊天模型。

## 验收依据

固定 d5061f3：800/800 全量测试、lint、生产 webpack 构建、契约与邮箱检查通过；
实际 Next + Chrome 32/32，覆盖主人文字保存、零模型调用、等待/倒计时、隔离快进及 worker。
独立环境隔离检查 26/26 通过。浏览器搜索是受控上游，真实公网链路仍需上线验收。

## 线上现状与发布顺序

准备阶段 SSH 只读核对：kanshan 正常，current 指向
`/opt/kanshan/releases/5460195a4e74aaeddd73f2196b56a8020b8556da`；
autonomy worker 未运行，Node 24.11.1，磁盘约 47 GiB 可用。
活动库按此前部署记录为 v12；切换前必须现场再次核版本。

**不能只拉取新 main 并重启当前服务。** 新旅途需要 v13，新代码在旧 v12 下拒绝新建/推进旅途。
详细迁移与恢复规则见 [AUTONOMY-V13.md](AUTONOMY-V13.md)。

1. 固定最终合并 SHA，留存旧代码实际目录、私有配置版本、数据库和上传目录。不能仅信 RELEASE_SHA 文本标记。
2. 独立 release 目录安装依赖、Linux 构建；不在 `/opt/kanshan/current` 原地覆盖或构建。
3. 先在可丢弃副本演练 v12→v13、全部旧表逐行比较、integrity/FK 与旧库配对恢复。
4. 正式窗口停应用及全部 worker，确认无写入进程；用一致备份脚本保存快照、manifest 和 SHA256。
   保留原库关联 WAL/SHM；照片另行备份并核文件完整和相对引用。
5. `scripts/autonomy/migrate-copy.mjs` 从已确认 v12 的快照复制到不存在的新目标
   `/var/lib/kanshan/app-v13.sqlite`；已有目标时停止调查，不覆盖。
6. 独立比较全部旧表行、身份、外观、旅途、发现、信件、材料、回应与照片链接；新表允许新增。
   工具内置部分计数及旅途检查不能代替全部旧表核对。
7. 私有环境设为 production/zhihu/autonomy-v13 及新库路径，关闭测试开关和旧候选标志。
   OAuth 回调保留 `https://kanshan.caribbeanseaturtle.top/auth/callback`。
8. 核对两个 systemd 单元的 Node 路径、相同 release/正式库、用户及写入权限。
   先启动应用并验证 health/登录/私有读取，再启动 kanshan-autonomy.service。
9. 验证真实 OAuth、主人文字保存/刷新、跨用户隔离、真实知乎搜索、30 分钟等待及只一封归来信件、
   关闭浏览器后 worker 推进、上海每日 5 次上限、计划开关、照片/屏蔽/未读及邀请回应闭环。
   正式环境的预览/开发登录/提前归来必须拒绝；不在正式库制造快进记录。

## 恢复与正式放行

新库产生真实写入前，可停应用和 worker，恢复旧代码、旧配置与配套 v12 快照，
完整核对后只启动旧代码/旧库组合。旧代码不得打开 v13。
新库已有真实写入后，先停写并备份 v13，优先前向修复；退回旧快照会丢失新事实，
须明确进行数据协调，不能无声回滚。保留所有数据库和恢复证据。

迁移、正式配置、服务、真实链路和恢复演练均有回执后，才标记“已上线并通过验收”。
## 合并后准备回执

固定合并版 988f81a 已在服务器独立 release 目录安装依赖并完成 Linux 生产构建，
Linux 800/800 测试和五道提交检查通过。线上一致快照的 v12→v13 复制迁移演练通过，
全部 24 张旧表逐行一致，integrity/FK 正常；原 v12 快照保持不变。
旧代码打开独立恢复副本并核对全表通过，不代表已执行服务回滚。

新构建以正式身份配置、独立迁移演练库、127.0.0.1:3313 临时启动，
health/home 为 200；开发登录、三个预览路由、提前归来、旧回复接口均为 404。临时进程已退出。
正式环境候选文件单独预置，权限 0600，现有 OAuth/搜索凭据已确认存在且未输出；
应用/worker 单元已暂存并通过 systemd 验证，未安装或重启。

current 和活动库仍保持原 v12 组合，worker 未启动。演练使用运行中库的一致快照，
**不能代替切换窗口停写后的最终备份与迁移**。完整真实 30 分钟、真实 OAuth/搜索交互及
双物理手机仍需在正式发布版本上验收，不沿用旧版本证据代签。

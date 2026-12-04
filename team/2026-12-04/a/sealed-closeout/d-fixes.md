# A 直接修 D 的两处测试

日期：2026-12-04，Asia/Shanghai。用户明确要求A直接修补并写合并记录，不再退回D。共享工作树E:\Hackathon\a6-sealed-closeout-1204，基线完整faa5067。

## 迁移范围

从D f050088aaf1058edcf8aaafdbb34eed1cd695053读取15份新增测试/runner：tests/a6-d01～d10、tests/helpers/a6-d-fixtures.mjs与a6-d-react-host.mjs、scripts/d5-a4/a6-d-browser.mjs/http.mjs/preload.cjs。只复制测试差异，不迁D个人回执，不删除A mobile-compat交付目录，不覆盖产品文件。D基线890d82b与faa5067产品相同。

## 直接修正

1. tests/a6-d09-cancel-recovery.test.mjs：S4旧身份gate启用onAbort:'defer'和settleDespiteAbort:true；新身份挂载后显式放旧成功，随后断言oldView.calls.deliveredAfterAbort长度1及原tripId，证明成功真的越过宿主，现有时序/旧广播为空/新页不变/新身份可继续全部保留。
2. scripts/d5-a4/a6-d-browser.mjs：确切A advance路径允许无结束事件或明确ABORTED取消，仍要求无正常finished；不将某次Chrome无requestfailed的环境观察锁成通用硬要求。原响应为0与A done后B终态检查全部保留，注释/断言文案已改成实际边界。

## 验证

Node v24.11.1。A6D_JSDOM=E:\Hackathon\validation-1204\d-review\runtime\node_modules\jsdom。

- D57 + A UUID7 + A取消5 = 69/69，exit0，d-tests.log。
- 迁移15文件定向eslint --max-warnings=0，exit0，d-lint.log。
- S4双向负验证只用仓库外loader移除settleDespiteAbort:true，保留新delivery前置断言；4项中3绿1红，S4精确红在0 !== 1，exit1（预期）。d-negative-loader.mjs、d-negative-register.mjs与d-s4-negative.log。源工作树未被负验证改写。
- git diff --check通过。

未git提交/暂存/切分支、未启动服务、未跑全量/build、未改产品或共享记录。父代理正在做journal实现和真实页面验证，next-env等并行变化不属于本任务。真实browser34和HTTP层由父代理集成后复跑；本报告不代签其结果。

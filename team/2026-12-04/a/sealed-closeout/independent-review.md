# 第3项封存展示独立审查

日期：2026-12-04，Asia/Shanghai。只读审查 E:\Hackathon\a6-sealed-closeout-1204，基线faa5067；未改产品或测试、未做Git操作、未启动服务。检查实际journal-view差异、isSealed/entryBody/shouldMarkRead模型、InTransitLetter和迁入D11用例。

## 结论

未发现此产品差异需返修的问题。封存收件只保留单一InTransitLetter，外层图标/标题/状态被跳过，peer信息与“在路上”分组保留。非封存卡分支保留原标题、状态、图标；未送达发件仍由原entryBody显示自己附言，且不会出现拆信按钮。后端DTO、统一过滤、送达与已读判断未改，未加动画。

InTransitLetter只接sentAt与可选peerLabel，不接body/photo；本次仍由entryBody对sealed返回null，不将秘密正文插入DOM。已到达收件仍保留openLetter原授权/read路径。仅前端条件分支变化不能单独代签真实后端照片授权/未读计数/物理设备全链。

## 独立执行

Node24.11.1；A6D_JSDOM=E:\Hackathon\validation-1204\d-review\runtime\node_modules\jsdom。
node --test tests\a6-d11-journal-sealed.test.mjs tests\e7-journal.test.mjs tests\a05-journal-pages.test.mjs →31/31，exit0。
日志independent-tests.log。

## 一处非产品阻断的测试口径建议

迁入tests/a6-d11-journal-sealed.test.mjs的到达例（约107行）标题带“不重复写已读”，但clientFor.read总是计数后throw，测试不核read次数，也不核read成功时间。JournalView在非closeout模式会先打开正文、随后保存失败也仍显示，所以当前绿色只能证“到达卡可打开正文”，无法证成功保存或不重复写已读。前置assert“有朋友的近况，或正文不存在”第二分支较弱，直接核标题/卡更清楚。

建议主代理本轮直接最小收紧，毋须退回D：让到达例read返回含readAt的该exchange；首次拆开核read次数1/正文/回应，收好后再拆核仍1。未到达例记录client对象并核read次数0；非到达发件核read0。若不改用例，应将名称改为实际渲染范围，真实read写入由正式Next runner独立证明。

本审查不改写测试，也不签真实Next流程、真人静态审美、物理微信/Safari或真实知乎/OAuth。主代理应以实际journal/mailbox页验证单卡唯一标题/徽章/图标、未到达无正文照片入口、寄出附言保留、已到达读回及已读存储、三档静态无横溢后交付。

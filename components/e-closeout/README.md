# E 收尾展示组件 · 独立草稿

这是用户要求先写的 E 展示层准备，不是 A 已给出固定 HTTP 合同或正式文件写权的证明。基线 main `833fbd91f916cce2dafbc1c3db3faacb57876535`，依据请求区 `a56994fa28523264270cf9ddf84bd3a183a75f12` 的 E 个人请求。四个组件未导入正式页面；没有修改 mailbox/journal 主文件、route、wiring、DTO、迁移或默认 schema8。A 如已完成最小展示，应只做视觉复核，不重复实现。

## 外层控制与接缝

| 组件 | E 只负责 | A 固定合同后负责 |
|---|---|---|
| PartnerBlockMenu | 详情右上角单项菜单、确认、等待、失败、焦点恢复 | 当前源与伙伴归属、真实请求/幂等、权限/屏蔽持久回执；成功关闭详情并统一刷新与过滤 |
| ReplyReading | 读取中/空/不可见/错误/原文/照片插槽/时间排版 | G05 可见数据来源，邀请本人/交换双方权限、受控照片读取和失效、当前身份隔离 |
| InTransitLetter | 仅元数据提示，不接 payload/title/body/photo/children | G08 的 arrived/sealed DTO 判别；按固定新类型分支选择组件，不假设 payload 恒在 |
| HistoryControls | 更早/刷新/忙碌/失败重试控件，不维护记录 | G09/G10 cursor、去重、请求取消/乱序、回前台刷新、51+不漏重与数据所有权 |

这些 props 只是 E 的 React 展示参数，不是另定的网络 DTO 或服务签名。组件不 fetch，不持久化业务数据，不判断授权、不生成 cursor、不修改列表/计数、不把 Reply 拷贝到 payload/Snapshot。正式接口须由 A 固定后做映射，不能从本组件反推接口合同。

## 屏蔽结果规则

- `phase` 由调用方完整控制。确认按钮只发 `onConfirm()` 意图；调用方须同步置 `pending`，不能等网络返回才锁按钮。
- 只有服务端持久回执核实成功后才传 `confirmed`。失败必须传 `failed`，原详情/列表/计数继续保留，不先隐藏假称成功。
- A 负责对同一 owner/dog/source/partner 绑定请求与展示；切换身份或源时按 scope key 重建，晚响应不得写入新详情。
- 确认期间允许返回来信，提示关闭不会撤回已提交操作；继续处理请求的生命周期由 A 负责。
- 菜单 Esc 只收起菜单；确认窗 cancel 停止 React 向外层 dialog 传播，避免把小屋浮层一起关闭。浏览器仍待实际验证。
- 外层收到成功后须关闭该伙伴详情、清缓存并刷新来信/礼物/等待/回应照片/手账/未读计数。这里不宣称后端过滤或旧照片链接权限已实现。
- 不含举报、解除屏蔽、管理中心或伙伴资料页。

## 视觉

沿用当前扩展像素字库、米白信纸、木棕与朱红，以及现有信封、聊天气泡图标。119 个新展示中文字符均在当前字体 cmap 中；这不是浏览器字形绘制或三视口验证。

## 独立试样与离线查看

脚本不进入 Next 的 route 或导航，不加载业务后端，不连接数据库。八种读取/历史状态和屏蔽成功/失败均是明确的本地夹具，不可当真实产品闭环或后端屏蔽证据。

交付包含自包含的 `preview.html`，字体和素材均内嵌，可双击查看，不需安装依赖。离线试样未经过云端浏览器验收。

源码预览需要独立工具 esbuild（不改变项目依赖）：`E_UI_ESBUILD_MODULE` 指向外部已安装的 esbuild 模块目录或入口文件，再运行 `node scripts/e-closeout/preview.mjs`。默认 `127.0.0.1:3220` 是运行电脑本机地址，不能直接当作手机链接。可通过 `E_UI_PORT`、`E_UI_HOST` 指定独立服务；现有应用服务保持不动。

`node scripts/e-closeout/export-offline.mjs` 从前一步的预览构建输出生成离线 HTML；输出默认在仓库外。源码/离线文件变更后均要重新出帧，不将旧截图当新视觉通过。

## 验收入口

- `node --test tests/e-closeout-ui.test.mjs`：使用项目已有 TypeScript 编译真实组件，CSS import 仅做样式 mock；检查 SSR 输出、敏感字段忽略、状态分离、不自动调用 callback。不是 DOM 点击/浏览器布局测试。
- `node scripts/e-closeout/verify-preview-http.mjs`：自身启动独立纯静态服务，检查 HTML/JS/CSS/字体/图标和无 API 写入入口。
- `node scripts/e-closeout/verify-browser.mjs`：320/375/1440 截图及交互补验。环境变量 `E_UI_BASE_URL`、`E_UI_PLAYWRIGHT_MODULE`、`E_UI_CHROME`、`E_UI_EVIDENCE_DIR`。本轮未运行成功，不可记通过。

正式接线前仍需 A 固定合同/文件交接→静态关键帧→A 过程检查→用户视觉确认。实际授权、屏蔽双向过滤/照片新请求、真实 Reply、51+分页、双真人物理手机及集成回归另验。

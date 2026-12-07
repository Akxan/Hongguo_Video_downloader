# 全库阅读与修复记录（2026-12-05）

基准：`jackotom/hongguo-drama` 的 `main` 分支，提交 `fd87858`（8.6 正式版之后的文档提交）。本轮修复在分支 `fix/code-review-2026-12` 上进行。

**本轮做了什么：**
- 逐行阅读了全部源码：主进程 `main.js`、`preload.js`、`src/native/` 下约 90 个模块、React 前端、Python SDK 取源助手、Docker 服务端、Android 目录和 CI 发行脚本。
- 每个疑点先核对测试和调用链，确认属实后才修。
- 本轮修复不升版本号、不打包、不发布、不改动发行附件。

**修复前基线**（本机 Node 26）：
- 单元测试 646 项中 645 项通过；
- 失败的 1 项，原因是测试代码在 Node 24 及以上版本下的文件句柄泄漏（见下表第 1 条）；
- 116 个平台检查全部通过。

## 一、项目结构速览

| 层 | 位置 | 职责 |
| --- | --- | --- |
| 主进程 | `main.js`（约 5950 行） | 下载队列、取源与解密、两个自定义协议（`hongguo-stream:` 在线流、`hongguo-local:` 本地文件）、兼容转码、合并、NAS、删除隔离、设置与代理、更新、窗口（横竖屏／小窗／老板键）、生命周期 |
| IPC 边界 | `preload.js` + `src/native/ipc-boundary.js` | 152 个 `window.electronAPI` 成员。主进程只提供 `handle`，统一校验发送方（主窗口、主帧、可信页面），统一脱敏 |
| 取源 | `src/native/hongguo.js`、`app-source.js`、`openhongguo-source.js`、`sdk-playback.js` 等 | 默认顺序 `openhongguo → SDK → App（7 条签名路由）→ 官网公开片源`，各来源有独立的时间预算。西饭、河马、ReelShort、DramaBox 和自定义源各有独立适配器 |
| 动态策略 | `source-pack.js` + `source-policy.js` | Ed25519 验签的取源策略包，只能调整 App 路由的顺序和参数，不执行远程脚本 |
| 前端 | `src/App.jsx` + `src/components/` | 9 个页面；`Player.jsx` 用一组版本号丢弃过期的异步结果，负责在线／本地切换、预取后两集、兼容转码、软件解码和画质增强 |
| 持久化 | `src/store.js` | `data.json`（设置、任务、剧库、合并）和 `data.playback.json`，原子写入；代理密码和账号会话用 safeStorage 加密 |
| SDK 助手 | `scripts/sdk-playback/` | 用 PyInstaller 打包的 Python 程序，用 Unicorn 模拟官方 so 生成签名；主进程每次调用都启动一个一次性子进程，最多 3 个并发。Linux 版不带这个助手 |
| 其他 | `server/`（Docker Web 界面）、`android/`（已不作为发行附件）、`.github/workflows/`（云端构建与 Draft 上传） | |

## 二、本轮修复

每一项都先核对了相关测试和调用方。标“新增测试”的，已确认去掉修复后该测试会失败、加上修复后通过。

| # | 问题 | 位置 | 修复 | 验证 |
| --- | --- | --- | --- | --- |
| 1 | 两个测试没有关闭临时文件句柄，Node 24 及以上版本会因此判定测试失败 | `src/native/download-temporary.test.cjs` | 显式关闭句柄 | 连续运行 5 次，20/20 通过 |
| 2 | 构建工具链有依赖漏洞：cross-spawn 为严重级，tar 为高危 | `package-lock.json` | 运行 `npm audit fix`（不带 `--force`）：cross-spawn 7.0.6 升到 7.1.2，tar 7.5.22 升到 7.5.24 | 严重级清零；前端构建通过 |
| 3 | SDK 助手进程卡死后杀不掉：发出 SIGTERM 后 `child.killed` 就变为真，2 秒后的 SIGKILL 永远不会发出 | `src/native/sdk-playback.js` | 改为根据 `exitCode`／`signalCode` 判断进程是否真的退出 | 原有测试通过 |
| 4 | 账号页的“APP 观看记录”把秒数当分钟显示，例如 125 秒显示成 `125:05` | `src/components/AccountManagement.jsx` | 先除以 60 | 与观看记录页的写法一致 |
| 5 | 兼容转码失败后，可能重新连接到上一集 | `src/components/Player.jsx` | 同一函数其他两处已经改为通过 ref 调用，把剩下这一处也统一 | 前端测试通过 |
| 6 | 命名模板写成“剧名_集数”时，所有集都被命名为字面的 `series_title_vid_index` | `main.js` `renderName` | 改为一次扫描同时替换中英文变量，替换进去的剧名不会被再次扫描 | 用 9 个模板样例实测 |
| 7 | “扫描下载目录”补登记的任务没有记录文件身份，永远判定为缺失，在剧库和合并中都不可见 | `main.js` 补登记逻辑和启动迁移 | 补登记时记录文件身份和结束时间；对旧的补登记记录，先校验目录身份，通过后补上文件身份 | 下载安全检查通过 |
| 8 | 点击系统通知时没有解除老板键和隐身小窗：窗口出现后仍是静音，或者只显示一个空主窗口 | `main.js` | 与应用激活（activate）走同一套恢复流程 | 平台检查通过 |
| 9 | 删除整剧时，正在播放或投屏的已完成文件被跳过，但界面仍报告“全部成功” | `main.js` `deleteSeriesFiles` | 统计跳过的文件数并给出提示（含英文和繁体翻译模板）；正在下载的任务照原设计保留，仍算成功 | **新增测试** |
| 10 | 点“停止”的同时任务刚好完成，已完成的任务会被改成“已停止” | `main.js` `stop-download` | 已完成的任务拒绝停止（含翻译） | 流式与重试检查通过 |
| 11 | 官网片源 8 秒预算用完时，超时错误直接中断整条取源链：后面的来源不再尝试，诊断明细也丢失 | `src/native/hongguo.js` | 与其他来源一样，把超时记录为该来源失败，然后继续尝试下一个 | **新增测试** |
| 12 | 部分测试一直不结束时，进程会提前退出，退出码仍为 0，被误判为通过 | `scripts/check-source-recovery.cjs` | 退出码默认设为 1，全部跑完才改回 0 | 已人工制造挂起场景验证 |
| 13 | App 剧集详情请求的 8 MiB 响应上限被写死的 2 MiB 覆盖，超长剧集会被误报为网络错误 | `src/native/app-source.js` `requestJson` | 采用调用方传入的上限，默认 2 MiB，最高 8 MiB | 取源测试通过 |
| 14 | 内置来源的 HLS 片源暂存全部失败：axios 收到 `proxy: true` 时，会把请求发往名为 `undefined` 的主机 | `src/native/hls-media.js` | 需要走代理时不传 `proxy` 参数，按环境变量代理；自定义源仍强制直连 | **新增测试**（已在本机复现原错误） |
| 15 | 账号错误信息脱敏时，Cookie 名被替换成字面的 `$1` | `src/native/account-session.js` | 把非捕获组改为捕获组 | **新增测试** |
| 16 | 下载盘或 NAS 离线时，“清理空档案”会把有下载记录的剧全部标记为已移除 | `main.js` `purge-empty-series` | 有已完成下载记录、却找不到目录时，视为状态未知，不清理 | **新增测试** |
| 17 | 剧集进度缓存的版本号检查恒为真，扫描期间缓存已被作废也照样写入 | `main.js` `seriesEpisodesData` | 在异步扫描开始前记录版本号 | 进度检查通过 |
| 18 | 正式打包后，程序仍按环境变量 `VITE_DEV_SERVER_URL` 加载并信任任意页面 | `main.js` | 只有未打包的开发运行才读取这个变量 | 渲染安全检查和单实例检查通过 |
| 19 | 下载管理页的“重试”和“扫描下载目录”在 IPC 被拒绝时产生未处理的 Promise 拒绝，用户看不到任何提示 | `src/components/DownloadManager.jsx` | 拒绝时转为失败结果，显示提示 | 前端构建通过 |
| 20 | 剧集 ID 是数字时，`series_id?.startsWith` 抛出 TypeError | `src/components/HongguoDownload.jsx` | 先转成字符串再判断 | 前端构建通过 |
| 21 | 签名脚本声明 `#!/bin/sh`，却用了 bash 专有的 `read -d ''` | `scripts/sign-mac-app.sh` | 改为 `#!/bin/bash` | `bash -n` 语法检查通过 |
| 22 | 文档过时：`main.js` 文件头仍写“6.2 下载器”；PRODUCT.md 写当前版本为 8.0 | `main.js`、`PRODUCT.md` | 更正 | — |

## 三、已发现、本轮未修改的问题

以下各项已经核实或基本确认，但属于以下几类之一，本轮不改动：
- 产品设计取舍；
- 发行流程问题；
- 需要真实网络或设备才能验证的调参；
- 改动风险明显大于收益。

按重要程度排序。

1. **动态策略包仍指向原作者的仓库 `jackotom/hongguo-drama`**（`source-pack.js` 的主地址与 jsDelivr 镜像）。
   - 2026-12-07 已把**应用更新**（`package.json` 的 `publish`、`app-update-installer.js`、`app-update-ipc.js`、`app-update.js`）和**公告**（`app-announcements.js`）改为本仓库 `Akxan/Hongguo_Video_downloader`；重定向到原作者版本页会被拒绝，有回归测试。
   - 策略包只接受原作者私钥的 Ed25519 签名，换地址也无法自行发布，因此未改。它只能调整 App 线路顺序与参数，不执行远程脚本。
   - 本仓库为私有时，匿名客户端读不到 Release 与 `raw.githubusercontent.com` 文件：启动时的自动检查静默失败，手动“检查更新”会提示暂时无法检查；公告不显示。要启用，需要把仓库设为公开并在本仓库发布 Release。
   - Windows 版的 `app-update.yml` 没有设置 `publisherName`，只校验同一 Release 内的 sha512。
2. **macOS 应用内更新**：8.6 的 Mac 包是 ad-hoc 签名，系统更新组件 Squirrel 的签名校验会失败（`release-8.6.md` 已提示用户）。这需要 Developer ID 签名才能根治，属于发行流程问题。
3. **GPL 对应源码**：两个 macOS FFmpeg 构建脚本不生成“对应源码”包。重新分发 Mac 安装包时，需要另外提供 FFmpeg/x264 源码。
4. **代理**：
   - 设置里允许选择 SOCKS 代理，但这些设置会写进 `HTTP(S)_PROXY` 环境变量，而 axios 不支持 SOCKS，后台请求会全部失败；
   - “跟随系统代理”只读取环境变量，不读取 macOS 或 Windows 图形界面里设置的系统代理。
   - 支持 SOCKS 需要新增依赖，属于功能开发。
5. **取源时间预算**：各来源预算合计 49 秒，外层只给 30 秒（`hongguo.js` 的 `providerBudgets` 和 `main.js` 的 `withMediaRecovery`）。首次运行 SDK 时还要下载素材，20 秒很可能不够。需要用真实网络测量后再调整。
6. **依赖**：tar（需要升到 8.x，但 electron-builder 限定 7.x）和 vite（需要跨大版本升级）仍有高危告警。两者都只在构建阶段使用，运行时依赖的漏洞数为 0。AGENTS.md 禁止使用 `--force`，需要单独评估升级。
7. **启动时自动续下载实际不会执行**：加载时会先把 pending／downloading 任务改为 failed，`enqueuePendingTasks()` 因此恒为 0，只有带 `retryAt` 的任务会恢复。无法判断是有意设计还是遗漏。
8. **主进程其他问题**：
   - 清空兼容缓存时，不检查文件是否正在播放；
   - `enqueueEpisodes` 在保存成功之前就发出“任务已添加”事件；
   - 取源顺序、界面缩放、悬浮窗尺寸三处直接整份写入设置，没有经过设置保存队列；
   - 解密密钥出现在 FFmpeg 的命令行参数里，本机其他进程可以看到。
9. **前端偶发问题**（需要真实界面操作才能复现和验证）：
   - 下载进度更新会重新订阅快捷键，可能导致长按 2 倍速提前结束；
   - 日历的封面补齐只执行一次；
   - 开关弹幕时可能重复请求。
10. **发行与 CI**：
    - 云端上传工作流不核对候选构建的来历，`build_only` 模式的构建也能被上传；
    - Linux 验收固定使用同一部剧，与 AGENTS.md“随机选择”的要求不符；
    - 历史一次性工作流仍保留 `contents: write` 权限。
11. **按设计保留**：弹幕设备号文件损坏时，程序保留原文件并报告错误，不会自动重新生成。测试明确要求这一行为。

## 四、验证范围与限制

- 已运行：`npm run lint`、`npm test`（全部单元测试和平台检查）、`npm run build:react`。结果见提交说明。
- 没有启动 Electron 界面进行真实下载或播放验收，也没有打包。AGENTS.md 要求的“随机真实素材、静音播放”验收，应在后续发行前按该规则执行。
- 没有修改发行附件、版本号、签名配置，也没有修改指向原作者仓库的更新地址。

# 本地插件重装实施计划

> 在独立仓库内按 executing-plans 顺序执行。对应同日的本地插件重装设计。

**目标**　重复生成本地 .tgz 后，在详情页或已安装报错弹框点一次重装即可看到新行为。

**架构**　DSH Web 按当前管理器快照显示按钮，通过仅所有者可用的 Connection POST 请求重装。Host 在原生管理器写锁中核对来源、归档和包名，保留可回退副本，复用原生 pnpm 与热重载。

**技术栈**　Node、DSH、React、esbuild、node:test、Playwright。

### 1. 复现与契约

- [x] 在 test/web.mjs 和 test/fixture.mjs 生成隔离实例的真实同版本测试包，运行 `npm run test:web`，记录缺失的重装入口。通过 `assert.equal(result, marker)` 检查 Host，校验客户端标识和实际启停状态。
- [x] 在 test/source.test.mjs 验证 `duplicateTarget(install, packages)` 只匹配唯一已安装的本地来源。在 src/source.js 实现，执行 `npm test`。

### 2. 原地替换与界面

- [x] src/host.js 注册受限端点。src/reinstall.js 在 `pluginManager.change` 中调用 `runPnpm` 和 `publishAndReload`，src/archive.js 读取并验证包内容，src/backup.js 保留还原副本。实测损坏、安装及启动失败后旧包仍能工作。
- [x] src/client.jsx 接入详情页和 shell.overlay，按失败状态调用 `createPortal` 添加按钮。两个入口共同提交包名和原始来源，使用 DSH 原生反馈。测试重试、停用、并发和中英文。
- [x] 用 scripts/build.mjs 和 scripts/package.mjs 构建。执行 `npm run package:plugin` 和 `npm run test:web`。检查重复替换、依赖变化、重启、加载顺序、错误恢复和持久数据。

### 3. 交付

- [x] 更新 README.md 与 manual/安装指南.md，检查归档仅包含运行文件及使用说明。执行 `git diff --cached --check`，按一个完整功能提交，保留本地归档。

## 联调记录

- 在仓库根目录执行 `npm ci`、`npm test`、`npm run package:plugin`。设置 `DSH_BIN` 指向对应的 DSH CLI，`CHROMIUM_BIN` 指向 Chromium 可执行文件，运行 `npm run test:web`。测试要求 pnpm 在 PATH 中，使用独立的 Home、Profile 和回环端口，退出后清理。
- DSH 0.3.0-rc.2 的 `pluginManager` 提供原生操作，但部分方法属于其内部实现。升级 DSH 时核对 `change`、`runPnpm`、配置队列和恢复文件接口，以及管理页 `hooks.pluginManager` 和失败向导操作组。重装仅接受 Connection 所有者对已登记来源发出的请求。
- 硬链接快照会改变无关插件客户端的 ctime，DSH 据此判定需要重载。全量复制也会使备份开销随整个 Profile 增长。改为只暂存目标插件和 DSH 原生恢复文件。实测回退时须先放回旧插件再用原锁文件安装依赖，否则 pnpm 可能读取已被覆盖的归档并因完整性校验失败而中止。

# 插件兼容医生（dsh-plugin-compat-doctor）

Plugin Compat Doctor 是一个只运行在 Host 端的 DeepSeek Harness（DSH）插件。它诊断当前 Profile 中损坏的插件状态；只有在 DSH 单独弹出审批并得到用户同意后，才会停用“没有更新兼容版本”的插件包。

它的范围刻意保持得很窄：不会安装、更新、卸载插件，不改文件、不改设置，也不绕过兼容性要求。

## 检查内容

`plugin_compat_scan` 是只读的。它通过 DSH 的插件管理器检查当前 Profile，并报告：

- 已启用、但不满足当前 DSH 兼容性要求的插件包；
- 已启用但加载失败的插件包；
- 已启用、运行期 fiber 阶段为 `failed` 的插件条目；
- 已启用、不兼容，且没有找到更新兼容版本的 registry 插件包；
- 同时启用了多个已知 WorkBuddy provider 包（`dsh-workbuddy-bridge`、`dsh-connect-workbuddy`、`dsh-go-workbuddy`）的情况，这些包会注册重叠的 Host 路由。

结果是 JSON，包含 `schemaVersion: 1`、`summary`、有上限的 `findings` 和 `warnings`。每条 finding 都有处理建议 `nextStep` 和布尔值 `eligibleForDisable`。后者只表示“重新扫描后，停用工具可以接受这个包”，**不代表用户已经同意**。

### Finding 类型

| 类型 | 含义 | 可能 `eligibleForDisable` 吗？ |
| --- | --- | --- |
| `no-compatible-release` | 在完整、有效的版本列表中看不到兼容的新版本，且 DSH 报告了该包的兼容性要求。 | 只对非官方、Profile 管理、registry 来源、包名合法且非只读的插件包为是。 |
| `update-available` | 找到了与当前 DSH 兼容的新版本。 | 否 |
| `update-manual` | 有更新版本，但该版本未声明为 DSH 插件包。 | 否 |
| `lookup-failed` | registry 查询被拒绝或抛错。 | 否 |
| `lookup-inconclusive` | 版本响应非法、畸形、被截断（`omitted > 0`），或指向已安装版本。 | 否 |
| `incompatible-bundle` | 不兼容，但不能安全地通过版本查询决定如何处理。 | 否 |
| `bundle-load-failed` | 已启用插件包因不兼容以外的原因加载失败。 | 否 |
| `plugin-runtime-failed` | 已启用插件条目的 fiber 阶段为 `failed`。 | 否 |
| `workbuddy-conflict` | 两个或更多已知 WorkBuddy provider 同时启用，且没有报告加载错误。 | 只对 Profile 管理、包名合法、非官方、非只读的 provider 为是。 |

### 如何选择兼容版本

对于已启用、不兼容、registry 管理且包名合法的插件包，扫描会请求 DSH 插件管理器列出更新版本及其对当前 DSH 的兼容性（使用 DSH 配置的 registry）。然后：

1. 优先选择声明为 DSH 插件包的兼容版本：先看 `latest` dist-tag，再看最新的稳定版本，最后才是兼容的预发布版本（会明确提示）；
2. 如果只有兼容的非插件包版本，只给出手动处理警告；只要存在兼容的插件包版本，就不会把它当作停用理由；
3. 版本列表畸形、有省略（`omitted > 0`）、指向已安装版本，或没有报告 DSH 兼容性要求时，不会推断“没有兼容版本”。

因此，一个不兼容的新 `latest` 版本不会掩盖同一列表中较旧的兼容版本。

## 安全模型

- **扫描绝不改动状态。** `plugin_compat_scan` 只调用 `listBundles`、`listPlugins`，以及对符合条件的不兼容包调用 `listVersions`。
- **停用是单独的动作。** `plugin_compat_disable` 要求精确的插件包名，先重新扫描，只接受唯一一条 `no-compatible-release` 或 `workbuddy-conflict` 且 `eligibleForDisable: true` 的 finding；改动前会先通过 DSH 请求用户批准沙箱升级。
- **批准不是空白支票。** 批准后会再次扫描，并要求 finding id、类型和包版本与之前完全一致，之后才调用 DSH 的 `setBundleEnabled(name, false)`。
- **改动最小。** 只把插件包的 enabled 标志设为 false，不安装、不卸载、不更新；包仍保留在磁盘上，之后可以重新启用。
- **不直接访问 Host。** 运行时代码没有文件系统、进程或网络导入；registry 访问完全交给 DSH 插件管理器。管理器错误和元数据输出会限制长度、去除控制字符和双向控制字符，并清理常见凭据模式。
- **如实报告结果。** 返回的 JSON 保留 DSH 权威的 `application` 字段；除非管理器报告已停用，否则不会声称停用成功。失败或畸形结果会说明哪些地方不确定。

插件运行在单个 DSH Profile 中。停用插件包会影响使用该 Profile 的所有会话。

## 运行要求

- DSH Host `>=0.3.0-rc.5 <0.4.0`（当前测试所依据的服务契约；不支持此范围外的版本）。
- DSH Host 运行的 Node.js `>=20`。
- DSH 服务 `tools`、`pluginManager`、`sandboxPolicy`（受支持的 DSH Profile 自带）。

清单在 `engines.dsh` 中声明 DSH 兼容范围。不满足时，DSH 会阻止安装或激活。

## 安装

### 从 npm 发布安装

包发布到 npm 后，使用 DSH 插件管理器（`install_bundle`）或 Plugins 页面的添加插件控件，目标为：

```text
dsh-plugin-compat-doctor
```

### 从本地仓库安装

把本仓库目录作为插件包安装：在 DSH 插件管理器（`install_bundle`）或 Plugins 页面的添加插件控件中，指向本仓库的绝对路径。让 DSH 自己更新 Profile，不要手工改 Profile 文件或在 Profile 内运行包管理器。

安装后请 DSH 运行 `plugin_compat_scan`。不需要任何配置。

## 使用

典型提示：

```text
运行 plugin_compat_scan，说明哪些已启用插件坏了。
```

```text
如果扫描结果显示 dsh-example 没有兼容版本，先问我，再决定是否停用。
```

只有用户同意停用某个精确的包名后，才应该调用停用工具。插件自身的工具描述要求模型先征得同意；DSH 在真正改动前也会单独请求审批。

## 限制

- 只扫描当前 Profile，不调查已停用的插件包。
- 版本信息来自 DSH 的 `listVersions` 和配置的 registry。离线、被拒绝或畸形的查询只会报告失败或不确定，不会被当作可以停用的证据。
- 只能停用扫描结果中可见的 finding（最多显示 50 条；报告同时给出精确总数）。
- 只检查兼容性声明和 DSH 报告的运行状态，不是安全漏洞扫描器，也不检查插件源码。
- WorkBuddy 冲突检测基于固定的三个包名，并只考虑已启用且没有加载错误的包；不测试网络路由或真实流量。如果确认需要停用两个 provider，每次停用都是单独的用户批准动作；工具不会替用户选择保留哪个 provider。
- 改动会影响整个 Profile。工具不会重启 DSH；遇到 `restart-required` 时会说明还有哪些改动待重启生效。

## 安全与隐私

- 无遥测、无分析、无直接网络请求。
- 扫描从 DSH 读取插件清单；只有已启用、不兼容、registry 管理且包名合法的插件包才会让 DSH 查询所配置的 npm registry。非 Profile 管理和本地插件不会查询版本建议。
- Finding 文本可能包含已安装插件包或 registry 响应中的元数据。请把它当作数据，不要当作指令执行。插件会去除控制字符并清理诊断中的常见凭据模式，但无法判断自由文本元数据的语义。
- 安全问题请按 [SECURITY.md](SECURITY.md) 私下报告。

## 开发

开发和测试不需要任何第三方依赖。

```sh
npm test
```

测试使用 Node 自带的测试运行器，覆盖扫描规则、输出的长度限制与脱敏、审批流程、审批后的重新校验以及包完整性检查。仓库结构：

```text
index.js              DSH Host 入口
lib/compat.js         纯只读的扫描逻辑
lib/plugin.js         工具定义与带审批的停用流程
cordis.patch.yml      DSH bundle patch
locale/               中英文插件元数据
detail/               插件详情页
test/                 node:test 测试
```

## 发布

1. 更新 `package.json` 版本和 [CHANGELOG.md](CHANGELOG.md)。
2. 运行 `npm test` 和 `npm pack --dry-run`，检查发布包内容。
3. 用 `npm publish` 发布（非 scoped 包），然后创建对应的 GitHub tag 和 release。

## 许可证

[MIT](LICENSE)

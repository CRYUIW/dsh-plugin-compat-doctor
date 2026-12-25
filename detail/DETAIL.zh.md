# 插件兼容医生

诊断当前 DeepSeek Harness Profile 中损坏的插件兼容性。扫描是只读的；唯一会改变状态的动作，是在已经扫描并向用户请求批准后停用单个插件包。

## 工具

- `plugin_compat_scan`：只读 JSON 报告，列出已启用但不兼容的插件包、加载失败、运行期失败的插件条目、registry 可用性，以及重叠的 WorkBuddy provider。
- `plugin_compat_disable`：只停用一条最新扫描结果中标记为 `eligibleForDisable` 的插件包。需要用户通过 DSH 沙箱升级审批同意，绝不安装、卸载或更新包。

## 默认安全

扫描不改变任何插件状态。如果存在兼容的新版本，会建议升级而不是停用。版本列表被截断、畸形、查询失败或结论不确定时，插件包不会被标记为可停用。停用前会请求批准并重新扫描，finding 必须完全匹配。停用成功只把插件包的 enabled 标志设为 false，包仍然保留安装。

## 要求

DSH Host `>=0.3.0-rc.5 <0.4.0`，以及 Host 服务 `tools`、`pluginManager`、`sandboxPolicy`。不需要配置。工具只作用于当前 Profile；改动会影响使用该 Profile 的所有会话。

## 文档

Finding 类型、版本选择规则、限制、安装方法和安全模型见仓库 README。安全问题请遵循 `SECURITY.md` 私下报告。

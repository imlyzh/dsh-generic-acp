# Generic ACP Bridge for DeepSeek Harness

[English](./README.md) | 简体中文

> 面向 [DeepSeek Harness](https://github.com/deepseek-ai/dsh)（`^0.4.0-alpha.1`）的配置驱动通用 **ACP v1（Agent Client Protocol）** 桥接插件。
> 将任意本机外部 ACP v1 Agent 接入为**主控（Lead）与子代理（Subagent）全对称**的模型提供方，同时完整保留 DSH 的审批流、OS 沙箱、PTC（`run_code`）、Timeline 与技能生态。

## 核心特性

- **主/从全对称模型路由**：通过 `ctx.llm`（`acp.<id>`）接入任意外部 ACP v1 服务，可与 DSH 内置模型自由混排，既可作为主控模型，也可作为 `spawn` 子代理并发调度。
- **DSH 保持唯一执行权威**：外部 ACP Agent 仅作为推理后端运行在每会话隔离的回环 MCP 桥后，所有文件读写、命令执行与子代理编排统一经过 DSH 审批、沙箱与会话日志。
- **纯基础模型列表 + 独立思考强度**：自动折叠上游带强度后缀的模型变体为干净的基础模型列表，并在 DSH 选择器中独立提供每个模型精确支持的思考强度（`reasoning.efforts`）。
- **统一设置页 + 单一数据源**：在 **设置 → 通用 ACP**（或 **插件** 页）中一站式完成预置选用、自定义添加、本机探测、Agent 开关、单模型勾选过滤（`hiddenModels`）与控制策略编辑，所有变更与模型选择器实时同步（单一配置文件 `~/.dsh/generic-acp.json`）。
- **多模态图片与工具期宿主事件**：通过 DSH 附件服务将真实图片像素透传为 ACP/MCP `image` 块（纯文本 Agent 自动优雅降级），并将工具执行期间到达的子代理汇报、后台任务结果与系统提示封装为 `<dsh-mid-turn-events>` 一并送达模型。
- **完善的定制与安全控制策略**：内置 `<dsh-tool-signatures>` 工具参数签名注入、宿主密钥环境变量剥离（`scrubHostSecrets`）、自定义 `policyPrompt`、可选原生工具白名单（`allowedNativeTools`）、连续未授权原生调用熔断（`ACP_NATIVE_TOOL_REFUSED`）以及可选的 CLI 净化 Profile。
- **全平台支持（macOS / Linux / Windows）**：跨平台本机可执行文件探测（自动处理 `PATH`/`Path` 大小写与 `PATHEXT`，不假设 `npx`）、Windows `.cmd`/`.bat` 安全启动与防黑窗（`windowsHide: true`）、Windows 进程树清理（`taskkill /T /F`）以及跨平台原子配置写入。

## 安装

### 环境要求

- **DeepSeek Harness** `^0.4.0-alpha.1`
- **Node.js** `>= 22.0.0`
- 本机已安装至少一个支持 stdio 的 ACP v1 Agent 程序

### 从源码构建并安装到 DSH

```bash
git clone https://github.com/imlyzh/dsh-generic-acp.git
cd dsh-generic-acp
pnpm install
pnpm run build
```

随后在 DSH 插件管理器中安装该目录（或发布到 npm 后安装 `@imlyzh/dsh-generic-acp`），启用插件并刷新 DSH 页面即可。

## 快速上手

1. 打开 DSH **设置 → 通用 ACP**（或在 **插件** 列表点开本插件）。
2. 选择内置快速预置，或点击 **+ 添加自定义 Agent** 填入任意本机 ACP v1 命令与参数。
3. 点击 **测试并刷新模型**，自动探测能力、基础模型与支持的思考强度。
4. 通过复选框实时开关 Agent 或单个模型，顶部模型选择器即刻同步。
5. 如需让主控把任务派发给外部 ACP 子代理，在 **设置 → 子代理模型选择** 中勾选对应路由即可。

## 配置说明（`~/.dsh/generic-acp.json`）

完整示例见 [examples/generic-acp.example.json](./examples/generic-acp.example.json)。配置文件采用 **fail-closed** 策略（JSON 损坏或字段非法时拒绝静默覆盖），并可通过 `DSH_HOME` 环境变量自定义根目录。

### 控制与隔离策略字段

- `customizationProfile`（`"none"` / `"agy-minimal"` / `"codex-isolated"`）：可选托管 CLI 净化配置，文件生成在 `~/.dsh/generic-acp-profiles/<id>/`，零侵入用户工作区。
- `includeToolSignatures`（默认 `true`）：首轮自动注入紧凑的 `<dsh-tool-signatures>` 工具参数契约。
- `policyPrompt`：向 `<dsh-acp-policy>` 追加针对该 Agent 的自定义控制规则。
- `allowedNativeTools`（默认 `[]`）：`ctx.llm` 路径下允许放行的外部原生工具白名单（留空表示全部拒绝）。
- `nativeRefusalLimit`（默认 `3`，`0` 禁用）：外部 Agent 连续触发未授权原生工具权限请求达到阈值时自动熔断并报错 `ACP_NATIVE_TOOL_REFUSED`。
- `scrubHostSecrets`（默认 `true`）：拉起外部子进程前自动剥离 DSH 宿主密钥环境变量，防止凭据泄露。
- `sanitizeToolSchemas`（默认 `false`，可选开关）：开启后在 MCP `tools/list` 时自动展开 `$ref`/`$defs`、清理装饰字段并消毒非 RE2 正则，兼容严格 Schema 校验后端。
- `persistSessions`（默认 `false`，可选开关）：开启后将会话映射原子写入 `~/.dsh/generic-acp-sessions.json`（`0o600`），DSH 重启后在前缀未压缩时自动尝试 `session/resume` / `session/load` 接续，失败时无缝回退新建。
- **原生 `session/fork` 优先与安全回退**：当新 DSH 会话（如分叉或侧聊）从空闲父会话的精确 HEAD 切点分叉且上游支持 `sessionCapabilities.fork` 时，自动走 `session/fork` 并仅发增量消息；切点不符、触发压缩或 RPC 失败时无缝回退 `session/new` + 完整历史重放。
- **限流与配额错误友好提示**：自动识别上游 `429` / `RESOURCE_EXHAUSTED` / 配额耗尽等错误（错误码 `ACP_RATE_LIMITED`），仅在报错明确给出重置时间或等待秒数时换算展示（绝不臆测重置周期），并自动脱敏凭据信息。

## 开发与测试

```bash
pnpm install
pnpm run check
node --check dist/client.js
```

## 开源协议

[MIT](./LICENSE) © 2026 imlyzh

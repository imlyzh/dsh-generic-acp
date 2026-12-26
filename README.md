# Generic ACP Bridge for DeepSeek Harness

English | [简体中文](./README.zh-CN.md)

> Config-driven **Agent Client Protocol (ACP v1)** bridge for [DeepSeek Harness](https://github.com/deepseek-ai/dsh) (`^0.4.0-alpha.1`).
> Connect any local external ACP v1 agent as a symmetric Lead or Subagent LLM provider — while keeping DSH's agent loop, approvals, OS sandbox, PTC (`run_code`), Timeline, and skills completely intact.

## Why Generic ACP?

- **Symmetric Lead & Subagent Routing**: Register any external ACP v1 server on `ctx.llm` (`acp.<id>`). Mix and match built-in DSH models and external ACP models freely as either the main controller or spawned subagents.
- **DSH Remains the Single Authority**: External ACP agents run purely as LLM backends behind a per-session loopback MCP bridge. Every filesystem edit, command execution, and subagent call flows through DSH's own approvals, OS sandbox, and session journal.
- **Clean Model List + Independent Reasoning Efforts**: Effort-suffixed model variants exposed by upstream ACP servers are automatically collapsed into clean base models, with exact per-model reasoning efforts exposed independently in DSH's reasoning selector.
- **Unified Settings UI + Single Source of Truth**: Manage agents, run connection probes, filter active agents and individual models (`hiddenModels`), and edit control policies from **Settings → Generic ACP** (backed by `~/.dsh/generic-acp.json`).
- **Multimodal Images & Mid-Turn Host Events**: Passes real DSH image attachments through ACP `image` content blocks (with graceful fallback on text-only agents), returns multimodal MCP image tool results, and bundles mid-turn DSH host events (subagent completions, background jobs, reminders) inside `<dsh-mid-turn-events>`.
- **Built-in Control & Isolation Policies**: Tool parameter signature injection (`<dsh-tool-signatures>`), host secret environment scrubbing, optional native tool allowlist, repeated unauthorized native-tool circuit breaker (`ACP_NATIVE_TOOL_REFUSED`), and optional CLI customization profiles.
- **Cross-Platform (macOS / Linux / Windows)**: Native executable discovery across `PATH`/`Path` (`PATHEXT` aware) and standard user/package-manager directories without assuming `npx`, safe `.cmd`/`.bat` shim spawning (`windowsHide: true`), Windows process-tree cleanup, and cross-platform atomic file writes.

## Architecture

```text
DeepSeek Harness (dsh-agent-loop / approvals / OS sandbox / PTC / Timeline)
   │
   ├── ctx.llm (GenericAcpLlmAdapter, provider: acp.<id>)
   │     ├── AcpProcessPool (per-session isolated subprocesses with idle recycle)
   │     │     └── AcpProcessClient (stdio JSON-RPC 2.0, host secret scrubbing)
   │     ├── PerSessionMcpBridge (127.0.0.1 Streamable HTTP + 32-byte Bearer token)
   │     │     └── bin/mcp-bridge.mjs (zero-secret-persistence stdio↔HTTP bridge)
   │     └── AcpPromptTurn (parked tool calls, native permission gate & circuit breaker)
   │
   ├── ctx.subagents (optional NativeAcpSubagentProvider: acp-<id>)
   └── Web Settings UI (/api/generic-acp ↔ ~/.dsh/generic-acp.json)
```

## Cross-Platform Support

| Platform | Executable Discovery | Subprocess & Shim Launch | Atomic Config & Permissions | Process Cleanup |
| --- | --- | --- | --- | --- |
| **macOS** | `PATH` + Homebrew (`/opt/homebrew`), `~/.local/bin`, Cargo, Nix, Volta, Bun, pnpm/npm | Direct `spawn` | `0o600` temp-file rename | `SIGTERM` → grace → `SIGKILL` |
| **Linux** | `PATH` + `/usr/local/bin`, Linuxbrew, `~/.local/bin`, Cargo, Nix, Volta, Bun, pnpm/npm | Direct `spawn` | `0o600` temp-file rename | `SIGTERM` → grace → `SIGKILL` |
| **Windows** | `Path`/`PATH` (`PATHEXT` aware) + `%APPDATA%\npm`, `%LOCALAPPDATA%\pnpm`, Scoop, Cargo, Volta, Bun | `.cmd`/`.bat` via `%ComSpec% /d /s /c` + `windowsHide: true` | Safe rename-with-fallback | `taskkill /T /F` process tree |

## Installation

### Requirements

- **DeepSeek Harness** `^0.4.0-alpha.1`
- **Node.js** `>= 22.0.0`
- At least one locally installed ACP v1 compatible stdio agent

### Install from GitHub / Local Clone

```bash
git clone https://github.com/imlyzh/dsh-generic-acp.git
cd dsh-generic-acp
pnpm install
pnpm run build
```

Then install the built package into your DSH profile using DSH's Plugin Manager (pointing to the local directory, or from npm once published as `@imlyzh/dsh-generic-acp`), enable it, and refresh the DSH Web/Desktop UI.

## Quick Start

1. Open **Settings → Generic ACP** (or **Plugins → Generic ACP Bridge**).
2. Choose a quick-start preset or click **+ Custom Agent** to register any stdio ACP v1 binary.
3. Click **Test & Refresh** to probe capabilities, base models, and reasoning effort levels.
4. Use the checkboxes to show/hide individual Agents or specific models — changes apply immediately to the DSH model selector.
5. *(Optional)* Enable external routes under **Settings → Subagent model selection** to let the Lead delegate work to external ACP models symmetrically.

## Configuration (`~/.dsh/generic-acp.json`)

The plugin stores all server entries in `~/.dsh/generic-acp.json` (override base directory via `DSH_HOME`). The store is **fail-closed**: malformed JSON or invalid schema prevents destructive overwrites until fixed. See [examples/generic-acp.example.json](./examples/generic-acp.example.json) for a full template.

### Server Entry Fields

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `id` | `string` | *(required)* | Unique server identifier (`[a-zA-Z0-9._-]+`). |
| `label` | `string` | *(required)* | Display name in Settings and DSH model selector. |
| `command` | `string` | *(required)* | Executable name (auto-resolved from `PATH`/user bin dirs) or absolute path. |
| `args` | `string[]` | `[]` | Command-line arguments passed to the ACP server. |
| `env` | `Record<string, string>` | `{}` | Explicit environment variables layered onto the spawned process. |
| `providerId` | `string` | `acp.<id>` | Custom DSH provider route identifier. |
| `multiplex` | `"per-session"` | `"per-session"` | Always isolates one subprocess per DSH session (legacy `"shared"` entries are automatically normalized to `"per-session"`). |
| `mcpTransport` | `"auto" \| "http" \| "stdio-bridge"` | `"auto"` | Loopback HTTP MCP, or zero-secret-persistence `stdio-bridge` (`bin/mcp-bridge.mjs`). |
| `defaultContextWindow` | `number` | *(optional)* | Advertised context window (set ~85–90% of upstream cap so DSH compacts first). |
| `hiddenModels` | `string[]` | `[]` | Base model IDs hidden from DSH model selectors. |
| `exposeAsLlm` | `boolean` | `true` | Register as a symmetric `ctx.llm` model provider. |
| `exposeAsNativeSubagent` | `boolean` | `false` | Also register a native one-shot `ctx.subagents` provider (`acp-<id>`). |
| `nativePermission` | `"reject" \| "auto"` | `"reject"` | Permission handling on the native one-shot subagent bypass path. |
| `customizationProfile` | `"none" \| "agy-minimal" \| "codex-isolated"` | `"none"` | Optional managed CLI isolation profile (zero writes to user workspace). |
| `includeToolSignatures` | `boolean` | `true` | Inject concise `<dsh-tool-signatures>` parameter contracts in first-turn prompts. |
| `policyPrompt` | `string` | *(optional)* | Extra instructions appended inside `<dsh-acp-policy>`. |
| `allowedNativeTools` | `string[]` | `[]` | Explicit allowlist of external native tools permitted on the `ctx.llm` path. |
| `nativeRefusalLimit` | `number` | `3` | Abort turn with `ACP_NATIVE_TOOL_REFUSED` after N denied native tool attempts (`0` disables). |
| `scrubHostSecrets` | `boolean` | `true` | Strip DSH host credential env vars before spawning the external ACP process. |
| `sanitizeToolSchemas` | `boolean` | `false` | Optional: inline `$ref`/`$defs`, strip decorative JSON Schema fields, and sanitize non-RE2 regex patterns for strict backends. |
| `persistSessions` | `boolean` | `false` | Optional: persist ACP session mappings to `~/.dsh/generic-acp-sessions.json` (`0o600`) to attempt `session/resume` / `session/load` across DSH restarts. |
| `enabled` | `boolean` | `true` | Temporarily disable an agent without deleting its configuration. |

## Security & Compaction Architecture

- **Zero-Secret-Persistence MCP Bridge**: Loopback `127.0.0.1` server binds an ephemeral port with per-session 32-byte random Bearer tokens verified via `crypto.timingSafeEqual`. When using `stdio-bridge`, `bin/mcp-bridge.mjs` reads credentials from environment variables (`DSH_GENERIC_ACP_MCP_URL` / `DSH_GENERIC_ACP_MCP_TOKEN`) and explicitly rejects `--token` / `--url` CLI arguments.
- **Host Secret Scrubbing**: Strips DSH host secrets (`DEEPSEEK_API_KEY`, `DEEPSEEK_ACCOUNT_*`, `DSH_*_(API_KEY|SECRET|TOKEN|PASSWORD|ACCOUNT_)`, etc.) before spawning child ACP processes while preserving explicit `server.env` overrides.
- **DSH Single Compaction Authority**: Auxiliary requests (`purpose: "compaction"`, title generation, etc.) run in isolated ephemeral sessions. When DSH compacts or prunes tool results in place, the adapter tears down and recreates a fresh ACP session (`reset-fresh`) to prevent double compaction.
- **Native `session/fork` Fast-Path**: When a new DSH conversation forks from an idle active or persisted session at its exact HEAD cut-point (verified by durable prefix + assistant output hash) and the upstream ACP server advertises `sessionCapabilities.fork`, the adapter calls `session/fork` and sends only the incremental tail messages. Any cut-point mismatch, compaction checkpoint, or RPC failure falls back seamlessly to `session/new` + full history replay.
- **Friendly Rate-Limit & Quota Errors**: Detects upstream `429` / `RESOURCE_EXHAUSTED` / quota errors (`ACP_RATE_LIMITED`), extracts only explicitly reported reset timestamps or retry delays (never guessing reset cycles), redacts credentials from summaries, and forwards `providerRetryAfterMs` to DSH.

## Development

```bash
pnpm install
pnpm run check          # tsc --noEmit + build + vitest run
node --check dist/client.js
```

## License

[MIT](./LICENSE) © 2026 imlyzh

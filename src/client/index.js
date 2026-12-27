/* DSH Web Client Settings UI for @imlyzh/dsh-generic-acp */
window.__ModuleLoader__.load({
  id: "@imlyzh/dsh-generic-acp",
  factory(require) {
    const ReactMod = require("react");
    const React = ReactMod && ReactMod.default ? ReactMod.default : ReactMod;
    const { useState, useEffect, useCallback, useMemo } = React;
    const h = React.createElement;

    const PACKAGE_NAME = "@imlyzh/dsh-generic-acp";
    const API_PATH = "api/generic-acp";

    function apiUrl() {
      const base = typeof document === "undefined" ? "http://127.0.0.1/" : document.baseURI;
      return new URL(API_PATH, base).toString();
    }

    async function callApi(method, body) {
      const res = await fetch(apiUrl(), {
        method,
        credentials: "same-origin",
        headers: body === undefined ? undefined : { "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      let payload;
      try {
        payload = await res.json();
      } catch {
        throw new Error("HTTP " + res.status + " (invalid JSON response)");
      }
      if (!res.ok || !payload || payload.ok !== true) {
        throw new Error((payload && payload.error && payload.error.message) || ("HTTP " + res.status));
      }
      return payload.value;
    }

    function detectZh(ctx) {
      try {
        const loc = ctx.get && ctx.get("locale");
        const lang = (loc && (loc.current || loc.language || (typeof loc.getLanguage === "function" && loc.getLanguage()))) || (typeof navigator !== "undefined" ? navigator.language : "en");
        return String(lang || "").toLowerCase().startsWith("zh");
      } catch {
        return false;
      }
    }

    function AcpNavIcon(props) {
      const size = (props && props.size) || 16;
      return h(
        "svg",
        { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true" },
        h("rect", { x: 3, y: 3, width: 7, height: 6, rx: 1.5 }),
        h("rect", { x: 14, y: 3, width: 7, height: 6, rx: 1.5 }),
        h("rect", { x: 8.5, y: 15, width: 7, height: 6, rx: 1.5 }),
        h("path", { d: "M6.5 9v2.5c0 1.5 1 2.5 2.5 2.5h6c1.5 0 2.5-1 2.5-2.5V9M12 14v1" }),
      );
    }

    function parseEnvText(text) {
      const out = {};
      for (const rawLine of String(text || "").split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        const eq = line.indexOf("=");
        if (eq <= 0) throw new Error("Invalid env line (expected KEY=VALUE): " + line);
        const k = line.slice(0, eq).trim();
        const v = line.slice(eq + 1);
        if (!k) throw new Error("Empty env key in line: " + line);
        out[k] = v;
      }
      return out;
    }

    function formatEnvText(env) {
      return Object.entries(env || {}).map(([k, v]) => k + "=" + v).join("\n");
    }

    function parseArgsText(text) {
      const lines = String(text || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (lines.length === 1 && lines[0].includes(" ")) {
        return lines[0].split(/\s+/).filter(Boolean);
      }
      return lines;
    }

    function emptyDraft() {
      return {
        id: "",
        label: "",
        command: "",
        argsText: "",
        envText: "",
        providerId: "",
        mcpTransport: "auto",
        defaultContextWindow: "200000",
        promptTimeoutMs: "600000",
        exposeAsLlm: true,
        exposeAsNativeSubagent: false,
        nativePermission: "reject",
        enabled: true,
        hiddenModels: [],
        customizationProfile: "none",
        includeToolSignatures: true,
        scrubHostSecrets: true,
        sanitizeToolSchemas: false,
        enableNativeImageGeneration: false,
        persistSessions: false,
        nativeRefusalLimit: "3",
        allowedNativeToolsText: "",
        policyPrompt: "",
      };
    }

    function parseListText(text) {
      return String(text || "")
        .split(/[,\n]+/)
        .map((s) => s.trim())
        .filter(Boolean);
    }

    function configToDraft(cfg) {
      return {
        id: cfg.id || "",
        label: cfg.label || "",
        command: cfg.command || "",
        argsText: (cfg.args || []).join("\n"),
        envText: formatEnvText(cfg.env),
        providerId: cfg.providerId || "",
        mcpTransport: cfg.mcpTransport || "auto",
        defaultContextWindow: cfg.defaultContextWindow ? String(cfg.defaultContextWindow) : "",
        promptTimeoutMs: cfg.promptTimeoutMs ? String(cfg.promptTimeoutMs) : "600000",
        exposeAsLlm: cfg.exposeAsLlm !== false,
        exposeAsNativeSubagent: Boolean(cfg.exposeAsNativeSubagent),
        nativePermission: cfg.nativePermission || "reject",
        enabled: cfg.enabled !== false,
        hiddenModels: Array.isArray(cfg.hiddenModels) ? [...cfg.hiddenModels] : [],
        customizationProfile: cfg.customizationProfile || "none",
        includeToolSignatures: cfg.includeToolSignatures !== false,
        scrubHostSecrets: cfg.scrubHostSecrets !== false,
        sanitizeToolSchemas: Boolean(cfg.sanitizeToolSchemas),
        enableNativeImageGeneration: Boolean(cfg.enableNativeImageGeneration),
        persistSessions: Boolean(cfg.persistSessions),
        nativeRefusalLimit: cfg.nativeRefusalLimit !== undefined ? String(cfg.nativeRefusalLimit) : "3",
        allowedNativeToolsText: Array.isArray(cfg.allowedNativeTools) ? cfg.allowedNativeTools.join(", ") : "",
        policyPrompt: cfg.policyPrompt || "",
      };
    }

    const CSS_TEXT = [
      ".gacp-root { display: flex; flex-direction: column; gap: 16px; padding: 4px 0 24px; color: inherit; font-size: 13px; }",
      ".gacp-card { border: 1px solid var(--dsh-border, rgba(128,128,128,0.24)); border-radius: 10px; padding: 14px 16px; background: var(--dsh-surface, rgba(128,128,128,0.05)); }",
      ".gacp-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }",
      ".gacp-title { font-size: 15px; font-weight: 600; margin: 0; }",
      ".gacp-sub { opacity: 0.72; font-size: 12px; margin: 2px 0 0; }",
      ".gacp-btn { cursor: pointer; border: 1px solid var(--dsh-border, rgba(128,128,128,0.32)); background: transparent; color: inherit; border-radius: 6px; padding: 5px 10px; font-size: 12px; font-weight: 500; }",
      ".gacp-btn:hover { background: rgba(128,128,128,0.12); }",
      ".gacp-btn-primary { background: var(--dsh-accent, #2563eb); color: #fff; border-color: transparent; }",
      ".gacp-btn-primary:hover { opacity: 0.92; background: var(--dsh-accent, #2563eb); }",
      ".gacp-btn-danger { color: #ef4444; border-color: rgba(239,68,68,0.35); }",
      ".gacp-badge { display: inline-flex; align-items: center; padding: 2px 7px; border-radius: 999px; font-size: 11px; border: 1px solid var(--dsh-border, rgba(128,128,128,0.28)); opacity: 0.86; }",
      ".gacp-badge-on { border-color: rgba(16,185,129,0.45); color: #10b981; }",
      ".gacp-presets { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 10px; margin-top: 10px; }",
      ".gacp-preset { border: 1px solid var(--dsh-border, rgba(128,128,128,0.24)); border-radius: 8px; padding: 10px 12px; display: flex; flex-direction: column; gap: 6px; }",
      ".gacp-input { width: 100%; box-sizing: border-box; border: 1px solid var(--dsh-border, rgba(128,128,128,0.32)); background: transparent; color: inherit; border-radius: 6px; padding: 6px 8px; font-size: 12px; font-family: inherit; }",
      ".gacp-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 10px; }",
      ".gacp-field { display: flex; flex-direction: column; gap: 4px; }",
      ".gacp-field label { font-size: 11px; opacity: 0.78; font-weight: 500; }",
      ".gacp-models { display: flex; flex-direction: column; gap: 6px; margin-top: 10px; border-top: 1px solid var(--dsh-border, rgba(128,128,128,0.18)); padding-top: 10px; }",
      ".gacp-model-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 5px 8px; border-radius: 6px; background: rgba(128,128,128,0.05); }",
      ".gacp-err { border: 1px solid rgba(239,68,68,0.45); background: rgba(239,68,68,0.08); color: #ef4444; border-radius: 8px; padding: 10px 12px; font-size: 12px; }",
      ".gacp-ok { border: 1px solid rgba(16,185,129,0.4); background: rgba(16,185,129,0.08); color: #10b981; border-radius: 8px; padding: 8px 12px; font-size: 12px; }",
    ].join("\n");

    function GenericAcpSettingsPage(props) {
      const ctx = props.ctx;
      const zh = detectZh(ctx);
      const t = (en, cn) => (zh ? cn : en);

      const [state, setState] = useState(null);
      const [loading, setLoading] = useState(true);
      const [busyId, setBusyId] = useState(null);
      const [error, setError] = useState("");
      const [notice, setNotice] = useState("");
      const [agentQuery, setAgentQuery] = useState("");
      const [modelQueries, setModelQueries] = useState({});
      const [expanded, setExpanded] = useState({});
      const [draft, setDraft] = useState(null);
      const [editingExistingId, setEditingExistingId] = useState(null);

      const loadState = useCallback(async () => {
        setLoading(true);
        setError("");
        try {
          const next = await callApi("GET");
          setState(next);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setLoading(false);
        }
      }, []);

      useEffect(() => {
        void loadState();
      }, [loadState]);

      const existingIds = useMemo(() => new Set((state && state.servers ? state.servers : []).map((s) => s.config.id)), [state]);

      const filteredServers = useMemo(() => {
        const list = (state && state.servers) || [];
        const q = agentQuery.trim().toLowerCase();
        if (!q) return list;
        return list.filter((s) =>
          s.config.id.toLowerCase().includes(q) ||
          s.config.label.toLowerCase().includes(q) ||
          s.config.command.toLowerCase().includes(q),
        );
      }, [state, agentQuery]);

      const handleToggleEnabled = async (serverId, enabled) => {
        setBusyId(serverId); setError(""); setNotice("");
        try {
          const next = await callApi("POST", { action: "setServerEnabled", id: serverId, enabled });
          setState(next);
          setNotice(t("Updated agent status.", "已更新 Agent 启用状态，模型选择器已同步刷新。"));
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBusyId(null);
        }
      };

      const handleUpdateHiddenModels = async (serverId, nextHidden) => {
        setBusyId(serverId); setError(""); setNotice("");
        try {
          const next = await callApi("POST", { action: "setHiddenModels", id: serverId, hiddenModels: nextHidden });
          setState(next);
          setNotice(t("Updated visible models.", "已更新模型过滤列表，模型选择器已同步刷新。"));
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBusyId(null);
        }
      };

      const handleProbe = async (serverId) => {
        setBusyId(serverId); setError(""); setNotice("");
        try {
          const res = await callApi("POST", { action: "probeServer", id: serverId, force: true });
          if (res.state) setState(res.state);
          setExpanded((prev) => ({ ...prev, [serverId]: true }));
          if (res.ok) {
            setNotice(t("Probe succeeded in " + res.durationMs + "ms.", "探测成功（" + res.durationMs + "ms），模型目录已刷新。"));
          } else {
            setError(t("Probe failed: ", "探测失败：") + (res.error || "Unknown error"));
          }
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBusyId(null);
        }
      };

      const handleDelete = async (serverId) => {
        setBusyId(serverId); setError(""); setNotice("");
        try {
          const next = await callApi("POST", { action: "deleteServer", id: serverId });
          setState(next);
          setNotice(t("Removed ACP agent " + serverId, "已删除 ACP Agent：" + serverId));
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBusyId(null);
        }
      };

      const handleSaveDraft = async () => {
        if (!draft) return;
        setBusyId("__draft__"); setError(""); setNotice("");
        try {
          const server = {
            id: draft.id.trim(),
            label: draft.label.trim(),
            command: draft.command.trim(),
            args: parseArgsText(draft.argsText),
            env: parseEnvText(draft.envText),
            ...(draft.providerId.trim() ? { providerId: draft.providerId.trim() } : {}),
            multiplex: "per-session",
            mcpTransport: draft.mcpTransport,
            ...(draft.defaultContextWindow.trim() ? { defaultContextWindow: Number(draft.defaultContextWindow.trim()) } : {}),
            ...(draft.promptTimeoutMs.trim() ? { promptTimeoutMs: Number(draft.promptTimeoutMs.trim()) } : {}),
            exposeAsLlm: Boolean(draft.exposeAsLlm),
            exposeAsNativeSubagent: Boolean(draft.exposeAsNativeSubagent),
            nativePermission: draft.nativePermission,
            enabled: Boolean(draft.enabled),
            hiddenModels: draft.hiddenModels || [],
            customizationProfile: draft.customizationProfile || "none",
            includeToolSignatures: Boolean(draft.includeToolSignatures),
            scrubHostSecrets: Boolean(draft.scrubHostSecrets),
            sanitizeToolSchemas: Boolean(draft.sanitizeToolSchemas),
            enableNativeImageGeneration: Boolean(draft.enableNativeImageGeneration),
            persistSessions: Boolean(draft.persistSessions),
            ...(draft.nativeRefusalLimit.trim() !== "" ? { nativeRefusalLimit: Number(draft.nativeRefusalLimit.trim()) } : {}),
            allowedNativeTools: parseListText(draft.allowedNativeToolsText),
            ...(draft.policyPrompt.trim() ? { policyPrompt: draft.policyPrompt.trim() } : {}),
          };
          const next = await callApi("POST", { action: "upsertServer", server });
          setState(next);
          setDraft(null);
          setEditingExistingId(null);
          setExpanded((prev) => ({ ...prev, [server.id]: true }));
          setNotice(t("Saved ACP agent " + server.id, "已保存 ACP Agent：" + server.id + "，正在后台探测模型。"));
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBusyId(null);
        }
      };

      const renderEditor = () => {
        if (!draft) return null;
        const upd = (patch) => setDraft((prev) => ({ ...prev, ...patch }));
        return h(
          "div",
          { className: "gacp-card" },
          h("div", { className: "gacp-row", style: { marginBottom: 12 } },
            h("h4", { className: "gacp-title" }, editingExistingId ? t("Edit ACP Agent: " + editingExistingId, "编辑 ACP Agent：" + editingExistingId) : t("Add ACP Agent", "添加 ACP Agent")),
            h("button", { className: "gacp-btn", onClick: () => { setDraft(null); setEditingExistingId(null); } }, t("Cancel", "取消")),
          ),
          h("div", { className: "gacp-grid" },
            h("div", { className: "gacp-field" },
              h("label", null, t("Agent ID", "Agent ID（唯一标识）")),
              h("input", { className: "gacp-input", value: draft.id, disabled: Boolean(editingExistingId), placeholder: "e.g. my-agent", onChange: (e) => upd({ id: e.target.value }) }),
            ),
            h("div", { className: "gacp-field" },
              h("label", null, t("Display Label", "显示名称")),
              h("input", { className: "gacp-input", value: draft.label, placeholder: "e.g. My Agent (ACP)", onChange: (e) => upd({ label: e.target.value }) }),
            ),
            h("div", { className: "gacp-field" },
              h("label", null, t("Command", "启动命令")),
              h("input", { className: "gacp-input", value: draft.command, placeholder: "my-agent-acp / /path/to/bin", onChange: (e) => upd({ command: e.target.value }) }),
            ),
            h("div", { className: "gacp-field" },
              h("label", null, t("MCP Bridge Transport", "MCP 桥接传输")),
              h("select", { className: "gacp-input", value: draft.mcpTransport, onChange: (e) => upd({ mcpTransport: e.target.value }) },
                h("option", { value: "auto" }, "auto"),
                h("option", { value: "http" }, "http"),
                h("option", { value: "stdio-bridge" }, "stdio-bridge"),
              ),
            ),
            h("div", { className: "gacp-field" },
              h("label", null, t("Default Context Window (tokens)", "默认上下文窗口（防双重压缩）")),
              h("input", { className: "gacp-input", value: draft.defaultContextWindow, placeholder: "200000", onChange: (e) => upd({ defaultContextWindow: e.target.value }) }),
            ),
          ),
          h("div", { className: "gacp-grid", style: { marginTop: 10 } },
            h("div", { className: "gacp-field" },
              h("label", null, t("Arguments (one per line)", "命令参数（每行一个，或空格分隔）")),
              h("textarea", { className: "gacp-input", rows: 3, value: draft.argsText, placeholder: "acp\n--disable-telemetry", onChange: (e) => upd({ argsText: e.target.value }) }),
            ),
            h("div", { className: "gacp-field" },
              h("label", null, t("Environment Variables (KEY=VALUE per line)", "环境变量（每行 KEY=VALUE）")),
              h("textarea", { className: "gacp-input", rows: 3, value: draft.envText, placeholder: "KEY=VALUE", onChange: (e) => upd({ envText: e.target.value }) }),
            ),
          ),
          h("div", { className: "gacp-grid", style: { marginTop: 10, paddingTop: 10, borderTop: "1px solid var(--dsh-border, rgba(128,128,128,0.18))" } },
            h("div", { className: "gacp-field" },
              h("label", null, t("Customization Profile", "CLI 净化 Profile")),
              h("select", { className: "gacp-input", value: draft.customizationProfile, onChange: (e) => upd({ customizationProfile: e.target.value }) },
                h("option", { value: "none" }, t("none (generic ACP)", "none（纯通用策略）")),
                h("option", { value: "agy-minimal" }, t("agy-minimal (isolated agent + PreToolUse deny)", "agy-minimal（极简代理 + PreToolUse 拦截）")),
                h("option", { value: "codex-isolated" }, t("codex-isolated (read-only mode + no suggestions)", "codex-isolated（只读模式 + 禁后台建议）")),
              ),
            ),
            h("div", { className: "gacp-field" },
              h("label", null, t("Native Tool Refusal Limit (0 = off)", "原生工具违规熔断阈值（0 禁用）")),
              h("input", { className: "gacp-input", type: "number", min: 0, max: 50, value: draft.nativeRefusalLimit, placeholder: "3", onChange: (e) => upd({ nativeRefusalLimit: e.target.value }) }),
            ),
            h("div", { className: "gacp-field" },
              h("label", null, t("Allowed Native Tools (comma-separated)", "原生工具白名单（逗号分隔，留空全禁）")),
              h("input", { className: "gacp-input", value: draft.allowedNativeToolsText, placeholder: "e.g. generate_image", onChange: (e) => upd({ allowedNativeToolsText: e.target.value }) }),
            ),
          ),
          h("div", { className: "gacp-field", style: { marginTop: 10 } },
            h("label", null, t("Custom Policy Prompt (appended to <dsh-acp-policy>)", "附加控制策略提示（追加到 <dsh-acp-policy>）")),
            h("textarea", { className: "gacp-input", rows: 2, value: draft.policyPrompt, placeholder: t("Optional extra instructions for this ACP agent…", "可选：对此 Agent 生效的额外规则或偏好…"), onChange: (e) => upd({ policyPrompt: e.target.value }) }),
          ),
          h("div", { className: "gacp-row", style: { marginTop: 12 } },
            h("div", { style: { display: "flex", gap: 14, flexWrap: "wrap" } },
              h("label", { style: { display: "inline-flex", alignItems: "center", gap: 6 } },
                h("input", { type: "checkbox", checked: draft.includeToolSignatures, onChange: (e) => upd({ includeToolSignatures: e.target.checked }) }),
                t("Inject Tool Signatures", "注入工具参数签名"),
              ),
              h("label", { style: { display: "inline-flex", alignItems: "center", gap: 6 } },
                h("input", { type: "checkbox", checked: draft.scrubHostSecrets, onChange: (e) => upd({ scrubHostSecrets: e.target.checked }) }),
                t("Scrub Host Secrets", "隔离宿主密钥 Env"),
              ),
              h("label", { style: { display: "inline-flex", alignItems: "center", gap: 6 } },
                h("input", { type: "checkbox", checked: draft.sanitizeToolSchemas, onChange: (e) => upd({ sanitizeToolSchemas: e.target.checked }) }),
                t("Sanitize Tool Schemas (optional)", "工具 Schema 消毒（可选）"),
              ),
              h("label", { style: { display: "inline-flex", alignItems: "center", gap: 6 } },
                h("input", { type: "checkbox", checked: draft.enableNativeImageGeneration, disabled: draft.customizationProfile !== "agy-minimal", onChange: (e) => upd({ enableNativeImageGeneration: e.target.checked }) }),
                t("Native Image Generation (agy-minimal only, with path checks)", "原生生图（仅 agy-minimal 生效，带路径守卫）"),
              ),
              h("label", { style: { display: "inline-flex", alignItems: "center", gap: 6 } },
                h("input", { type: "checkbox", checked: draft.persistSessions, onChange: (e) => upd({ persistSessions: e.target.checked }) }),
                t("Persist Sessions Across Restarts (optional)", "跨重启会话持久化（可选）"),
              ),
              h("label", { style: { display: "inline-flex", alignItems: "center", gap: 6 } },
                h("input", { type: "checkbox", checked: draft.enabled, onChange: (e) => upd({ enabled: e.target.checked }) }),
                t("Enabled", "启用"),
              ),
              h("label", { style: { display: "inline-flex", alignItems: "center", gap: 6 } },
                h("input", { type: "checkbox", checked: draft.exposeAsLlm, onChange: (e) => upd({ exposeAsLlm: e.target.checked }) }),
                t("Symmetric LLM (Main & Subagent)", "主/从对称 LLM"),
              ),
              h("label", { style: { display: "inline-flex", alignItems: "center", gap: 6 } },
                h("input", { type: "checkbox", checked: draft.exposeAsNativeSubagent, onChange: (e) => upd({ exposeAsNativeSubagent: e.target.checked }) }),
                t("Native One-Shot Subagent", "原生一次性旁路"),
              ),
            ),
            h("button", { className: "gacp-btn gacp-btn-primary", disabled: busyId === "__draft__", onClick: handleSaveDraft },
              busyId === "__draft__" ? t("Saving…", "保存中…") : t("Save Agent", "保存 Agent"),
            ),
          ),
        );
      };

      return h(
        "div",
        { className: "gacp-root" },
        h("style", null, CSS_TEXT),
        h("div", { className: "gacp-card" },
          h("div", { className: "gacp-row" },
            h("div", null,
              h("h3", { className: "gacp-title" }, t("Generic ACP Agents & Models", "通用 ACP Agent 与模型管理")),
              h("p", { className: "gacp-sub" },
                t("Add any ACP v1 agent, filter active agents and models, and configure independent reasoning efforts.", "支持预置与任意自定义 ACP v1 Agent，按需过滤启用的 Agent 与纯模型列表，思考强度在选择器中独立调节。"),
              ),
              state && state.configFilePath ? h("p", { className: "gacp-sub" }, t("Config file: ", "配置文件：") + state.configFilePath) : null,
            ),
            h("div", { style: { display: "flex", gap: 8 } },
              h("button", { className: "gacp-btn", onClick: () => void loadState(), disabled: loading }, loading ? t("Loading…", "加载中…") : t("Refresh", "刷新")),
              h("button", { className: "gacp-btn gacp-btn-primary", onClick: () => { setEditingExistingId(null); setDraft(emptyDraft()); } }, t("+ Custom Agent", "+ 添加自定义 Agent")),
            ),
          ),
          state && state.presets && state.presets.length > 0
            ? h("div", { className: "gacp-presets" },
                state.presets.map((preset) => {
                  const tmpl = preset.resolvedTemplate || preset.template;
                  const alreadyAdded = existingIds.has(tmpl.id);
                  return h("div", { key: preset.presetId, className: "gacp-preset" },
                    h("div", { className: "gacp-row" },
                      h("strong", null, zh ? preset.titleZh : preset.title),
                      h("div", { style: { display: "flex", gap: 4, flexWrap: "wrap" } },
                        preset.detected
                          ? h("span", { className: "gacp-badge gacp-badge-on" }, t("Local Found", "已检测到本机"))
                          : h("span", { className: "gacp-badge" }, t("Not Found", "未检测到本机")),
                        alreadyAdded ? h("span", { className: "gacp-badge gacp-badge-on" }, t("Added", "已添加")) : null,
                      ),
                    ),
                    h("div", { className: "gacp-sub" }, zh ? preset.descriptionZh : preset.description),
                    preset.detectedPath
                      ? h("div", { className: "gacp-sub", style: { wordBreak: "break-all", opacity: 0.85 } }, t("Detected: ", "本机路径：") + preset.detectedPath)
                      : h("div", { className: "gacp-sub" },
                          (preset.companionDetectedPath ? t("Found base CLI: ", "已检测到基础 CLI：") + preset.companionDetectedPath + " · " : "") +
                          (zh ? (preset.installHintZh || "") : (preset.installHint || "")),
                        ),
                    h("div", { style: { marginTop: "auto", paddingTop: 4 } },
                      h("button", {
                        className: "gacp-btn",
                        onClick: () => {
                          if (alreadyAdded) {
                            const found = (state.servers || []).find((s) => s.config.id === tmpl.id);
                            if (found) { setEditingExistingId(found.config.id); setDraft(configToDraft(found.config)); }
                          } else {
                            setEditingExistingId(null);
                            setDraft(configToDraft(tmpl));
                          }
                        },
                      }, alreadyAdded ? t("Configure", "去配置") : t("+ Use Preset", "+ 一键预置")),
                    ),
                  );
                }),
              )
            : null,
        ),

        state && state.fileError ? h("div", { className: "gacp-err" }, t("Config file locked due to error: ", "配置文件格式有误（已锁定写入防止覆盖）：") + state.fileError) : null,
        error ? h("div", { className: "gacp-err" }, error) : null,
        notice ? h("div", { className: "gacp-ok" }, notice) : null,

        renderEditor(),

        h("div", { className: "gacp-row" },
          h("strong", null, t("Configured Agents", "已配置的 ACP Agent") + " (" + ((state && state.servers && state.servers.length) || 0) + ")"),
          h("input", {
            className: "gacp-input",
            style: { maxWidth: 240 },
            value: agentQuery,
            placeholder: t("Filter agents…", "搜索过滤 Agent…"),
            onChange: (e) => setAgentQuery(e.target.value),
          }),
        ),

        filteredServers.length === 0 && !loading
          ? h("div", { className: "gacp-card gacp-sub" }, t("No matching ACP agents yet. Pick a preset above or click + Custom Agent.", "暂无匹配的 ACP Agent。可从上方一键选择预置，或点击「+ 添加自定义 Agent」。"))
          : filteredServers.map((entry) => {
              const cfg = entry.config;
              const isBusy = busyId === cfg.id;
              const isOpen = expanded[cfg.id] !== false;
              const visibleCount = entry.models.filter((m) => m.visible).length;
              const mq = (modelQueries[cfg.id] || "").trim().toLowerCase();
              const shownModels = mq
                ? entry.models.filter((m) => m.id.toLowerCase().includes(mq) || m.name.toLowerCase().includes(mq))
                : entry.models;

              return h("div", { key: cfg.id, className: "gacp-card" },
                h("div", { className: "gacp-row" },
                  h("div", { style: { display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" } },
                    h("input", {
                      type: "checkbox",
                      checked: cfg.enabled,
                      disabled: isBusy || entry.source !== "file",
                      title: t("Enable or hide this Agent in DSH", "开关此 Agent"),
                      onChange: (e) => void handleToggleEnabled(cfg.id, e.target.checked),
                    }),
                    h("strong", null, cfg.label),
                    h("span", { className: "gacp-badge" + (cfg.enabled ? " gacp-badge-on" : "") }, cfg.providerId),
                    h("span", { className: "gacp-badge" }, cfg.mcpTransport),
                    cfg.customizationProfile && cfg.customizationProfile !== "none" ? h("span", { className: "gacp-badge gacp-badge-on" }, cfg.customizationProfile) : null,
                    cfg.sanitizeToolSchemas ? h("span", { className: "gacp-badge" }, t("Schema Sanitize", "Schema 消毒")) : null,
                    cfg.customizationProfile === "agy-minimal" && cfg.enableNativeImageGeneration ? h("span", { className: "gacp-badge" }, t("Native Image Generation", "原生生图")) : null,
                    cfg.persistSessions ? h("span", { className: "gacp-badge" }, t("Persist Session", "会话持久化")) : null,
                    Array.isArray(cfg.allowedNativeTools) && cfg.allowedNativeTools.length > 0 ? h("span", { className: "gacp-badge" }, "native+:" + cfg.allowedNativeTools.length) : null,
                    h("span", { className: "gacp-badge" }, t("Models: ", "模型：") + visibleCount + "/" + entry.models.length),
                  ),
                  h("div", { style: { display: "flex", gap: 6, flexWrap: "wrap" } },
                    h("button", { className: "gacp-btn", disabled: isBusy, onClick: () => void handleProbe(cfg.id) }, isBusy ? t("Probing…", "探测中…") : t("Test & Refresh", "测试并刷新模型")),
                    entry.source === "file" ? h("button", { className: "gacp-btn", disabled: isBusy, onClick: () => { setEditingExistingId(cfg.id); setDraft(configToDraft(cfg)); } }, t("Edit", "编辑")) : null,
                    h("button", { className: "gacp-btn", onClick: () => setExpanded((p) => ({ ...p, [cfg.id]: !isOpen })) }, isOpen ? t("Hide Models", "收起模型") : t("Filter Models", "过滤模型")),
                    entry.source === "file" ? h("button", { className: "gacp-btn gacp-btn-danger", disabled: isBusy, onClick: () => void handleDelete(cfg.id) }, t("Delete", "删除")) : null,
                  ),
                ),
                h("div", { className: "gacp-sub", style: { marginTop: 4 } }, cfg.command + (cfg.args && cfg.args.length ? " " + cfg.args.join(" ") : "")),
                isOpen
                  ? h("div", { className: "gacp-models" },
                      h("div", { className: "gacp-row" },
                        h("input", {
                          className: "gacp-input",
                          style: { maxWidth: 240 },
                          value: modelQueries[cfg.id] || "",
                          placeholder: t("Filter models…", "搜索过滤模型…"),
                          onChange: (e) => setModelQueries((p) => ({ ...p, [cfg.id]: e.target.value })),
                        }),
                        entry.source === "file" && entry.models.length > 0
                          ? h("div", { style: { display: "flex", gap: 6 } },
                              h("button", { className: "gacp-btn", disabled: isBusy, onClick: () => void handleUpdateHiddenModels(cfg.id, []) }, t("Enable All", "全选")),
                              h("button", { className: "gacp-btn", disabled: isBusy, onClick: () => void handleUpdateHiddenModels(cfg.id, entry.models.map((m) => m.id)) }, t("Hide All", "全不选")),
                            )
                          : null,
                      ),
                      shownModels.length === 0
                        ? h("div", { className: "gacp-sub" }, t("No models discovered yet. Click Test & Refresh to probe this agent.", "尚未探测到模型，点击「测试并刷新模型」自动发现。"))
                        : shownModels.map((m) =>
                            h("label", { key: m.id, className: "gacp-model-row" },
                              h("div", { style: { display: "flex", alignItems: "center", gap: 8 } },
                                h("input", {
                                  type: "checkbox",
                                  checked: m.visible,
                                  disabled: isBusy || entry.source !== "file",
                                  onChange: (e) => {
                                    const nextSet = new Set(cfg.hiddenModels || []);
                                    if (e.target.checked) nextSet.delete(m.id);
                                    else nextSet.add(m.id);
                                    void handleUpdateHiddenModels(cfg.id, [...nextSet]);
                                  },
                                }),
                                h("span", { style: { fontWeight: 500 } }, m.name),
                                h("span", { className: "gacp-sub", style: { margin: 0 } }, m.id),
                              ),
                              m.efforts && m.efforts.length > 0
                                ? h("span", { className: "gacp-badge" }, m.efforts.join(" · "))
                                : null,
                            ),
                          ),
                    )
                  : null,
              );
            }),
      );
    }

    return {
      inject: ["slots"],
      apply(ctx) {
        function BoundSettingsPage(props) {
          return h(GenericAcpSettingsPage, { ...props, ctx });
        }
        BoundSettingsPage.displayName = "GenericAcpSettingsPage";

        ctx.slots.inject("settings.section", () =>
          ctx.slots.register(
            {
              name: "settings.section",
              id: "generic-acp",
              order: 45,
              label: () => (detectZh(ctx) ? "通用 ACP" : "Generic ACP"),
            },
            BoundSettingsPage,
          ),
        );
        ctx.slots.inject("settings.section.icon", () =>
          ctx.slots.register({ name: "settings.section.icon", id: "generic-acp" }, AcpNavIcon),
        );
        ctx.slots.inject("plugins.bundle.config", () =>
          ctx.slots.register({ name: "plugins.bundle.config", key: PACKAGE_NAME }, BoundSettingsPage),
        );
      },
    };
  },
});

# Generic ACP Bridge (`@imlyzh/dsh-generic-acp`)

Config-driven ACP v1 bridge for DeepSeek Harness with symmetric Lead/Subagent model routing, per-agent and per-model filtering, independent reasoning-effort controls, cross-platform process management, and strict DSH sandbox/approval preservation.

## Using This Plugin in DSH

1. Open **Settings → Generic ACP** (or open this plugin's page in **Plugins**).
2. Pick a quick-start template or click **+ Custom Agent** to configure any local stdio ACP v1 server.
3. Click **Test & Refresh** to discover clean base models and their supported reasoning-effort levels.
4. Toggle individual Agents and base models live; changes sync immediately with the DSH model selector via `~/.dsh/generic-acp.json`.
5. Configure per-agent control policies (CLI customization profile, tool signature injection, host secret scrubbing, optional native tool allowlist, and native refusal circuit breaker) directly in the Agent editor.
6. Optionally toggle **Sanitize Tool Schemas** (for strict RE2/Schema validators) and **Persist Sessions Across Restarts** (`session/resume` / `session/load`) per Agent in the editor.
7. To let the Lead delegate to external ACP models as subagents alongside built-in models, enable the desired routes in **Settings → Subagent model selection**.

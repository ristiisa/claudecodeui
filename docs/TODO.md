# TODO (ristiisa fork)

All open work for this fork lives here.

## Antigravity CLI (`agy`) provider

Goal: `agy` is a fifth chat provider in CloudCLI (next to claude, codex, cursor, opencode), driven through `agy acp`
(Agent Client Protocol, JSON-RPC over stdio). The sessions are Google's own `agy` sessions; CloudCLI only acts as the client.
Protocol details: `docs/agy-acp-notes.md`.

Plan:
1. [x] Explore the real binary and capture real ACP shapes (`docs/agy-acp-notes.md`).
2. [x] Image: `Dockerfile.selfhost` installs agy system-wide (`--dir /usr/local/bin`); a copy in `~/.local/bin`
       (volume) wins when present (`resolveAgyCommand`, `AGY_PATH` overrides both).
3. [x] Server: `server/modules/providers/list/agy/`
       - `agy-acp-client.ts`: one `agy acp` child, NDJSON JSON-RPC.
       - runtime: one process per turn; `session/new` or `session/load` (replay suppressed), model/thought_level/mode
         via `session/set_config_option`, `session/prompt`; permission requests go to the chat (bypassPermissions
         answers them itself); `session/cancel` + kill for abort; usage persisted in `~/.cloudcli/agy-usage.json`.
       - `agy-update-translator.ts`: `session/update` → normalized messages (live and history modes).
       - auth: `agy login --status`; login command `agy login` in the login modal.
       - sessions: history via `session/load` replay, cached per `last_modified_time`.
       - synchronizer: `~/.gemini/antigravity-cli/conversation_summaries.db` (nesting_depth 0 only).
       - mcp: `~/.gemini/config/mcp_config.json` (user scope); skills: `.agents/skills`, `~/.gemini/config/skills`.
       - `provider_models` CHECK widened with a migration (`widenProviderModelsProviderCheck`).
4. [x] Busy probe: `/healthz/busy` adds `agyTurns` (conversations with `not_fully_idle = 1`).
5. [x] Frontend: provider id, logo, labels, pickers, settings/auth panel, MCP/skills constants.
6. [ ] Build, deploy to silver, test with the silver@randomforest.ee login: new chat, resume, tool permission
       allow/deny, stop, history after reload, token usage, model/effort/mode change, Shell tab `agy`.

Open items:
- Not verified against agy: `workspace_uris` format in `conversation_summaries.db`, `agent_thought_chunk` shape,
  tool arg names for read/search/fetch kinds (mapping in `agy-update-translator.ts` guesses `Path`/`Query`/`Url`).
- Agent API (`/api/agent`, `AGENT_RUN_PROVIDERS`) and git commit-message generation do not offer agy.
- Upstream CloudCLI removed the old Gemini provider; keep the agy provider self-contained so upstream merges stay easy.

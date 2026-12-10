# agy ACP notes (probed 2026-12-10, agy 1.5.28, linux arm64)

Install: `bash install.sh` (needs bash, not sh) puts the binary at `~/.local/bin/agy`; PATH is not changed.
Data dir: `~/.gemini/antigravity-cli/` (conversation_summaries.db SQLite, conversations/, brain/, log/acp-server-*.log,
crashes/), config in `~/.gemini/config/`. In the CloudCLI container `~` is the /home/node volume, so it persists.

`agy acp` = ACP protocol version 1, newline-delimited JSON-RPC 2.0 over stdio.

`initialize` reply (no auth needed):
- agentCapabilities: loadSession true; promptCapabilities image/audio/embeddedContext;
  sessionCapabilities resume, close, load, list, additionalDirectories, fork; mcpCapabilities http; auth.logout;
  _meta.antigravity: tier, systemPrompt.append, autoReview.
- agentInfo: "Antigravity ACP Server" 1.5.28.
- authMethods: oauth-personal, oauth-business, gemini-api-key, agent-platform.

Without credentials `session/list` and `session/new` return `{"code":-32000,"message":"Authentication required"}`.

Useful flags: `--disable-telemetry`, `--process-per-session`, `--dangerously-skip-permissions`, `--login`
(interactive Google login with pasted code, then exit), `--app-data-dir`, `--log-file`. Top-level `agy login` / `agy logout` exist.

## With a login (silver@randomforest.ee, 2026-12-10)

Login: `agy login` (paste-code flow, works over `ssh -t ... docker exec -it`), `agy login --status`.

`session/list {}` -> `{sessions:[{sessionId, cwd, title, updatedAt}]}`.

`session/new {cwd, mcpServers:[]}` -> `{sessionId, models:{availableModels:[{modelId,name}], currentModelId},
modes:{currentModeId, availableModes:[{id,name,description}]}, configOptions:[...]}`.
- modes: default (ask before edits and commands), accept-edits, auto, plan.
- configOptions: `model` (select), `thought_level` (low/medium/high/xhigh), `mode`. This account only offered
  gemini-4-hydrogen (high/xhigh/medium/low as models).
- `session/set_config_option {sessionId, configId, value}` -> `{configOptions}` plus a `config_option_update` notification.

`session/prompt {sessionId, prompt:[{type:'text',text}]}` -> at end of turn
`{stopReason:'end_turn', usage:{inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, thoughtTokens, totalTokens}}`.

`session/update` notifications (`params.update.sessionUpdate`):
- `usage_update {used, size}`: context used / window (size 1048576).
- `session_info_update {title}`: auto title.
- `available_commands_update`: slash commands.
- `agent_message_chunk {content:{type:'text',text}, messageId:'step-N'}`; `agent_thought_chunk` same shape (expected).
- `user_message_chunk {content}`: only on replay.
- `tool_call {toolCallId, name, args, status:'in_progress'|'pending', kind:'edit'|'execute'|..., title, locations?, rawInput}`.
- `tool_call_update` same fields plus `rawOutput` and `content:[{type:'diff',path,newText}]` or
  `[{type:'content',content:{type:'text',text}}]`; status pending -> in_progress -> completed.
- `config_option_update`.

Permission: agent request `session/request_permission {sessionId, toolCall:{...tool_call fields}, options:[
{optionId:'allow',name:'Allow',kind:'allow_once'},{optionId:'deny',name:'Deny',kind:'reject_once'}]}` (id is a string).
Reply `{outcome:{outcome:'selected', optionId}}`. In default mode the write_file edit ran without asking; run_command asked.

`session/load {sessionId, cwd, mcpServers}` replays history as user_message_chunk / agent_message_chunk / tool_call
notifications, then returns the same shape as session/new.

`agy conversations list` / `agy conversations clean -y <id>` manage the stored conversations.

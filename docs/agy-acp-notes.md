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

Not yet seen (needs a working login): session/update notification shapes, session/request_permission params,
model/effort session options, usage/context reporting.

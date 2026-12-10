# TODO (ristiisa fork)

All open work for this fork lives here.

## Antigravity CLI (`agy`) provider

Goal: `agy` is a fifth chat provider in CloudCLI (next to claude, codex, cursor, opencode), driven through `agy acp`
(Agent Client Protocol, JSON-RPC over stdio). The sessions are Google's own `agy` sessions; CloudCLI only acts as the client.

Plan:
1. [x] Explore the real binary in a throwaway container (linux arm64, same image): `agy --version`, `agy acp --help`,
       ACP `initialize` reply (protocolVersion, agentCapabilities, authMethods, session options), method names for
       new/load/resume/list/close/cancel, notification shapes. Write findings to `docs/agy-acp-notes.md`.
2. [ ] Image: install `agy` in `Dockerfile.selfhost` (install.sh -> `~/.local/bin` lives on the /home/node volume, so
       install system-wide instead with `--dir /usr/local/bin`, or put `~/.local/bin` on PATH). Decide which.
3. [ ] Server: `server/modules/providers/list/agy/` modelled on the cursor/opencode providers:
       - `agy.provider.ts` (registry), add `'agy'` to `LLMProvider` (`server/shared/types.ts:69`) and every switch.
       - runtime: ACP client over a long-lived `agy acp` child; map `session/update` notifications to the normalized
         message stream (text chunks, thinking chunks, tool calls and updates, plan), map `session/request_permission`
         to CloudCLI's tool-approval flow, `session/cancel` for abort.
       - auth: status via ACP (`Authentication required`, -32000); login with the paste-code flow (`agy acp --login`)
         shown in the UI or the Shell tab.
       - models: from the ACP session model options (fallback `agy models`).
       - sessions + synchronizer: list via ACP session listing or `agy conversations list`; history via `session/load` replay.
       - mcp, skills: no-op at first.
4. [ ] Busy probe: count running `agy` turns in `/healthz/busy` so the waker does not stop a working container.
5. [ ] Frontend: provider id, logo, labels, model picker, settings/auth panel (32 files reference `opencode` today).
6. [ ] Build, deploy to the eneli or silver container, test with a working account.

Open items:
- Both Google accounts are blocked (403 ToS) until the appeal goes through; real prompts cannot be tested before that
  unless another login works (GEMINI_API_KEY with `"modelProvider": "gemini"`, or Vertex ADC).
- Token usage / context window: not documented for ACP; headless `-p --output-format json` reports `usage`.
  Check whether ACP sends usage at all.
- Where `agy` keeps conversations on disk (`~/.gemini/antigravity-cli/`?) and whether that dir must be on the volume
  (it is: /home/node).
- Upstream CloudCLI removed the old Gemini provider; keep the agy provider self-contained so upstream merges stay easy.

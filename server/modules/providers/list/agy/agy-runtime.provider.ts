import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AgyAcpClient } from '@/modules/providers/list/agy/agy-acp-client.js';
import { AgyUpdateTranslator } from '@/modules/providers/list/agy/agy-update-translator.js';
import { notifyRunFailed, notifyRunStopped } from '@/modules/notifications/index.js';
import { appendFilesInputTag, appendImagesInputTag } from '@/shared/image-attachments.js';
import type {
  AnyRecord,
  ProviderPermissionDecision,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
} from '@/shared/types.js';
import { createCompleteMessage, createNormalizedMessage } from '@/shared/utils.js';

const PROVIDER = 'agy' as const;
const reportRunStopped = notifyRunStopped as (input: AnyRecord) => void;
const reportRunFailed = notifyRunFailed as (input: AnyRecord) => void;

/** How long a stopped turn may take to wind down before its process is killed. */
const ABORT_GRACE_MS = 4000;

type PendingPermission = {
  requestId: string;
  sessionId: string;
  toolName: string;
  input: unknown;
  context: AnyRecord;
  receivedAt: Date;
  answer(decision: ProviderPermissionDecision): void;
  cancel(reason: string): void;
};

type AgyTurn = {
  key: string;
  client: AgyAcpClient;
  providerSessionId: string | null;
  aborted: boolean;
  finished: Promise<void>;
};

const activeTurns = new Map<string, AgyTurn>();
const pendingPermissions = new Map<string, PendingPermission>();

// ---------------------------------------------------------------------------
// Token usage
// ---------------------------------------------------------------------------

type AgyUsage = { used: number; size: number; inputTokens: number; outputTokens: number };

const usageFilePath = path.join(os.homedir(), '.cloudcli', 'agy-usage.json');
let usageCache: Record<string, AgyUsage> | null = null;

function loadUsage(): Record<string, AgyUsage> {
  if (!usageCache) {
    try {
      usageCache = JSON.parse(fs.readFileSync(usageFilePath, 'utf8'));
    } catch {
      usageCache = {};
    }
  }
  return usageCache!;
}

function saveUsage(providerSessionId: string, usage: AgyUsage): void {
  const all = loadUsage();
  all[providerSessionId] = usage;
  try {
    fs.mkdirSync(path.dirname(usageFilePath), { recursive: true });
    fs.writeFileSync(usageFilePath, JSON.stringify(all));
  } catch (error) {
    console.warn('[agy] Could not save token usage:', (error as Error).message);
  }
}

function toTokenBudget(usage: AgyUsage) {
  return {
    used: usage.used,
    total: usage.size,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    breakdown: { input: usage.inputTokens, output: usage.outputTokens },
  };
}

/**
 * Last context usage agy reported for a session (`usage_update` carries the
 * real window size, 1M for Gemini). Persisted because agy itself keeps no
 * readable per-session usage. Used by the providers token-usage service.
 */
export function readAgyTokenUsage(providerSessionId: string) {
  const usage = loadUsage()[providerSessionId];
  return usage ? toTokenBudget(usage) : { used: 0, total: 0, inputTokens: 0, outputTokens: 0, breakdown: { input: 0, output: 0 } };
}

// ---------------------------------------------------------------------------
// Turn
// ---------------------------------------------------------------------------

/** CloudCLI permission mode → agy session mode. */
function toAgyMode(permissionMode: unknown): string {
  switch (permissionMode) {
    case 'acceptEdits':
      return 'accept-edits';
    case 'bypassPermissions':
      return 'auto';
    case 'plan':
      return 'plan';
    default:
      return 'default';
  }
}

function pickOption(options: AnyRecord[], allow: boolean): string | null {
  const wanted = allow ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always'];
  for (const kind of wanted) {
    const option = options.find((candidate) => candidate?.kind === kind);
    if (option?.optionId) {
      return String(option.optionId);
    }
  }
  return null;
}

async function trySetConfig(client: AgyAcpClient, sessionId: string, configId: string, value: string): Promise<void> {
  try {
    await client.request('session/set_config_option', { sessionId, configId, value });
  } catch (error) {
    console.warn(`[agy] Could not set ${configId}=${value}:`, (error as Error).message);
  }
}

async function runAgyTurn(
  command: string,
  options: AnyRecord,
  writer: ProviderRuntimeWriter,
  context: ProviderRuntimeContext,
): Promise<void> {
  const { sessionId, projectPath, cwd, effort, sessionSummary, images, files, permissionMode } = options;
  const appSessionId = typeof sessionId === 'string' && sessionId ? sessionId : null;
  const resumeSessionId = context.resolveProviderSessionId(appSessionId);
  const model = await context.resolveResumeModel(appSessionId ?? undefined, options.model);
  const workingDir: string = cwd || projectPath || process.cwd();
  const userId = writer?.userId ?? null;

  const client = new AgyAcpClient(workingDir);
  let finishTurn!: () => void;
  const turn: AgyTurn = {
    key: appSessionId ?? resumeSessionId ?? `agy-${Date.now()}`,
    client,
    providerSessionId: resumeSessionId,
    aborted: false,
    finished: new Promise<void>((resolve) => {
      finishTurn = resolve;
    }),
  };
  activeTurns.set(turn.key, turn);

  const turnSessionId = () => appSessionId ?? turn.providerSessionId ?? turn.key;
  const send = (message: unknown) => writer.send(message);
  const translator = new AgyUpdateTranslator('live', turnSessionId());
  // `session/load` replays the whole history first; none of it is news to the chat.
  let replaying = false;
  let lastUsage: AgyUsage | null = null;

  client.onNotification = (method, params) => {
    if (method !== 'session/update' || replaying) {
      return;
    }
    const update: AnyRecord = params.update ?? {};
    if (update.sessionUpdate === 'usage_update') {
      lastUsage = {
        used: Number(update.used) || 0,
        size: Number(update.size) || 0,
        inputTokens: lastUsage?.inputTokens ?? 0,
        outputTokens: lastUsage?.outputTokens ?? 0,
      };
      send(createNormalizedMessage({
        kind: 'status',
        text: 'token_budget',
        tokenBudget: toTokenBudget(lastUsage),
        sessionId: turnSessionId(),
        provider: PROVIDER,
      }));
      return;
    }
    for (const message of translator.translate(update)) {
      send(message);
    }
  };

  client.onAgentRequest = async (method, params) => {
    if (method !== 'session/request_permission') {
      throw new Error(`Unsupported agent request ${method}`);
    }
    const permissionOptions: AnyRecord[] = Array.isArray(params.options) ? params.options : [];
    if (permissionMode === 'bypassPermissions') {
      const optionId = pickOption(permissionOptions, true);
      return optionId ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } };
    }
    return askChat(params.toolCall ?? {}, permissionOptions);
  };

  const askChat = (toolCall: AnyRecord, permissionOptions: AnyRecord[]): Promise<AnyRecord> => {
    const requestId = `agy-perm-${String(toolCall.toolCallId ?? Date.now())}-${Math.random().toString(36).slice(2, 8)}`;
    const toolName = toolCall.kind === 'execute' ? 'Bash' : String(toolCall.name ?? toolCall.title ?? 'tool');
    const args: AnyRecord = toolCall.args ?? toolCall.rawInput ?? {};
    const input = toolCall.kind === 'execute'
      ? { command: args.CommandLine ?? toolCall.title, description: args.toolSummary }
      : args;

    return new Promise((resolve) => {
      const settle = (reason?: string) => {
        pendingPermissions.delete(requestId);
        send(createNormalizedMessage({
          kind: reason ? 'permission_cancelled' : 'permission_resolved',
          requestId,
          ...(reason ? { reason } : {}),
          sessionId: turnSessionId(),
          provider: PROVIDER,
        }));
      };
      pendingPermissions.set(requestId, {
        requestId,
        sessionId: turnSessionId(),
        toolName,
        input,
        context: { title: toolCall.title },
        receivedAt: new Date(),
        answer: (decision) => {
          settle();
          const optionId = pickOption(permissionOptions, decision.allow);
          resolve(optionId ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } });
        },
        cancel: (reason) => {
          settle(reason);
          resolve({ outcome: { outcome: 'cancelled' } });
        },
      });
      send(createNormalizedMessage({
        kind: 'permission_request',
        requestId,
        toolName,
        input,
        context: { title: toolCall.title },
        sessionId: turnSessionId(),
        provider: PROVIDER,
      }));
    });
  };

  let failure: string | null = null;
  try {
    await client.initialize();

    let sessionInfo: AnyRecord;
    if (resumeSessionId) {
      replaying = true;
      try {
        sessionInfo = await client.request('session/load', { sessionId: resumeSessionId, cwd: workingDir, mcpServers: [] });
      } finally {
        replaying = false;
      }
    } else {
      sessionInfo = await client.request('session/new', { cwd: workingDir, mcpServers: [] });
      const newId = String(sessionInfo.sessionId ?? '');
      if (!newId) {
        throw new Error('agy did not create a session.');
      }
      turn.providerSessionId = newId;
      if (!appSessionId) {
        activeTurns.delete(turn.key);
        turn.key = newId;
        activeTurns.set(turn.key, turn);
      }
      translator.setSessionId(turnSessionId());
      writer.setSessionId?.(newId);
      send(createNormalizedMessage({ kind: 'session_created', newSessionId: newId, sessionId: newId, provider: PROVIDER }));
    }

    const providerSessionId = turn.providerSessionId!;
    const currentModel = sessionInfo.models?.currentModelId;
    if (model && model !== currentModel) {
      await trySetConfig(client, providerSessionId, 'model', model);
    }
    if (typeof effort === 'string' && effort) {
      await trySetConfig(client, providerSessionId, 'thought_level', effort);
    }
    const mode = toAgyMode(permissionMode);
    if (mode !== sessionInfo.modes?.currentModeId) {
      await trySetConfig(client, providerSessionId, 'mode', mode);
    }

    if (turn.aborted) {
      throw new Error('aborted');
    }

    // Attachments ride along as path lists agy can open with its own tools.
    const promptText = appendFilesInputTag(appendImagesInputTag(command || '', images), files);
    const result = await client.request('session/prompt', {
      sessionId: providerSessionId,
      prompt: [{ type: 'text', text: promptText }],
    });

    for (const message of translator.finish()) {
      send(message);
    }

    const usage: AnyRecord = result.usage ?? {};
    // Assigned from the notification handler, which TypeScript cannot see.
    const reported = lastUsage as AgyUsage | null;
    if (reported || usage.totalTokens) {
      const merged: AgyUsage = {
        used: reported?.used ?? (Number(usage.totalTokens) || 0),
        size: reported?.size ?? 0,
        inputTokens: Number(usage.inputTokens ?? 0) + Number(usage.cachedReadTokens ?? 0),
        outputTokens: Number(usage.outputTokens ?? 0) + Number(usage.thoughtTokens ?? 0),
      };
      saveUsage(providerSessionId, merged);
      send(createNormalizedMessage({
        kind: 'status',
        text: 'token_budget',
        tokenBudget: toTokenBudget(merged),
        sessionId: turnSessionId(),
        provider: PROVIDER,
      }));
    }

    if (result.stopReason === 'refusal') {
      failure = 'agy refused the request.';
    }
  } catch (error) {
    if (!turn.aborted) {
      failure = (error as Error).message || 'agy failed';
    }
  } finally {
    for (const pending of [...pendingPermissions.values()]) {
      if (pending.sessionId === turnSessionId()) {
        pending.cancel(turn.aborted ? 'aborted' : 'turn_ended');
      }
    }
    await client.close();
    if (activeTurns.get(turn.key) === turn) {
      activeTurns.delete(turn.key);
    }
    finishTurn();
  }

  // An aborted run's terminal `complete` comes from the abort handler.
  if (turn.aborted) {
    reportRunStopped({ userId, provider: PROVIDER, sessionId: turnSessionId(), sessionName: sessionSummary, stopReason: 'aborted' });
    return;
  }

  if (failure) {
    send(createNormalizedMessage({ kind: 'error', content: failure, sessionId: turnSessionId(), provider: PROVIDER }));
    send(createCompleteMessage({ provider: PROVIDER, sessionId: turnSessionId(), exitCode: 1 }));
    reportRunFailed({ userId, provider: PROVIDER, sessionId: turnSessionId(), sessionName: sessionSummary, error: failure });
    return;
  }

  send(createCompleteMessage({ provider: PROVIDER, sessionId: turnSessionId(), exitCode: 0 }));
  reportRunStopped({ userId, provider: PROVIDER, sessionId: turnSessionId(), sessionName: sessionSummary, stopReason: 'completed' });
}

async function abortAgySession(sessionId: string): Promise<boolean> {
  const turn = activeTurns.get(sessionId);
  if (!turn) {
    return false;
  }
  if (!turn.aborted) {
    turn.aborted = true;
    for (const pending of [...pendingPermissions.values()]) {
      if (pending.sessionId === sessionId) {
        pending.cancel('aborted');
      }
    }
    if (turn.providerSessionId) {
      turn.client.notify('session/cancel', { sessionId: turn.providerSessionId });
    }
    const killTimer = setTimeout(() => void turn.client.close(0), ABORT_GRACE_MS);
    await turn.finished;
    clearTimeout(killTimer);
    return true;
  }
  await turn.finished;
  return true;
}

/**
 * The agy runtime facet: chat turns, stop, and the chat's permission answers.
 * Used by the agy provider wrapper, through which providerRuntimeService runs it.
 */
export const agyRuntime = {
  run: runAgyTurn,
  abort: abortAgySession,
  permissions: {
    resolve(requestId: string, decision: ProviderPermissionDecision): void {
      pendingPermissions.get(requestId)?.answer(decision);
    },
    listPending(sessionId: string) {
      return [...pendingPermissions.values()]
        .filter((pending) => pending.sessionId === sessionId)
        .map((pending) => ({
          requestId: pending.requestId,
          toolName: pending.toolName,
          input: pending.input,
          context: pending.context,
          sessionId,
          receivedAt: pending.receivedAt,
        }));
    },
  },
};

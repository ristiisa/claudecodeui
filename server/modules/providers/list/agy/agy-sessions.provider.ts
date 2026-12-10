import os from 'node:os';

import { AgyAcpClient } from '@/modules/providers/list/agy/agy-acp-client.js';
import { readAgySummaries } from '@/modules/providers/list/agy/agy-session-synchronizer.provider.js';
import { AgyUpdateTranslator } from '@/modules/providers/list/agy/agy-update-translator.js';
import type { IProviderSessions } from '@/shared/interfaces.js';
import type { AnyRecord, FetchHistoryOptions, FetchHistoryResult, NormalizedMessage } from '@/shared/types.js';
import { sliceTailPage } from '@/shared/utils.js';

const LOAD_TIMEOUT_MS = 60_000;

/**
 * agy keeps transcripts in its own protobuf store; the supported way to read
 * one is `session/load`, which replays it as `session/update` notifications.
 * Each read starts a short-lived `agy acp` process.
 */
async function loadTranscript(providerSessionId: string, cwd: string): Promise<NormalizedMessage[]> {
  const client = new AgyAcpClient(cwd);
  const translator = new AgyUpdateTranslator('history', providerSessionId);
  const messages: NormalizedMessage[] = [];
  client.onNotification = (method, params) => {
    if (method === 'session/update') {
      messages.push(...translator.translate((params as AnyRecord).update ?? {}));
    }
  };
  let timer: NodeJS.Timeout | undefined;
  try {
    await client.initialize();
    await Promise.race([
      client.request('session/load', { sessionId: providerSessionId, cwd, mcpServers: [] }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('agy session/load timed out')), LOAD_TIMEOUT_MS);
      }),
    ]);
    messages.push(...translator.finish());
    return messages;
  } finally {
    clearTimeout(timer);
    await client.close();
  }
}

export class AgySessionsProvider implements IProviderSessions {
  // Keyed by provider session id; reused while the conversation's
  // last-modified time in agy's index stays the same.
  private readonly cache = new Map<string, { modifiedAt: string; messages: NormalizedMessage[] }>();

  normalizeMessage(raw: unknown, sessionId: string | null): NormalizedMessage[] {
    const update = raw as AnyRecord;
    if (!update || typeof update.sessionUpdate !== 'string') {
      return [];
    }
    return new AgyUpdateTranslator('live', sessionId ?? '').translate(update);
  }

  async fetchHistory(sessionId: string, options: FetchHistoryOptions = {}): Promise<FetchHistoryResult> {
    const { limit = null, offset = 0 } = options;
    const providerSessionId = options.providerSessionId || sessionId;
    const cwd = options.projectPath || os.homedir();
    const modifiedAt = readAgySummaries('AND conversation_id = ?', [providerSessionId])[0]?.last_modified_time ?? '';

    let entry = this.cache.get(providerSessionId);
    if (!entry || entry.modifiedAt !== modifiedAt) {
      try {
        entry = { modifiedAt, messages: await loadTranscript(providerSessionId, cwd) };
      } catch (error) {
        console.warn('[agy] Could not load session history:', (error as Error).message);
        return { messages: [], total: 0, hasMore: false, offset: 0, limit };
      }
      this.cache.set(providerSessionId, entry);
    }

    const { page, hasMore } = sliceTailPage(entry.messages, limit, offset);
    return { messages: page, total: entry.messages.length, hasMore, offset, limit };
  }
}

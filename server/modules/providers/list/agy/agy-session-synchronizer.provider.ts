import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';

import { sessionsDb } from '@/modules/database/index.js';
import { getAgyDataDirectory } from '@/modules/providers/list/agy/agy-acp-client.js';
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';
import { normalizeSessionName } from '@/shared/utils.js';

const SUMMARIES_FILE = 'conversation_summaries.db';

type SummaryRow = {
  conversation_id: string;
  title: string;
  preview: string;
  workspace_uris: string;
  last_modified_time: string;
  last_user_input_time: string;
};

/** `workspace_uris` holds `file://` URIs, as a JSON list or a plain string. */
function readWorkspacePath(raw: string): string | null {
  let candidates: unknown[] = [];
  try {
    const parsed = JSON.parse(raw);
    candidates = Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    candidates = raw.split(/[\s,]+/);
  }
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate) {
      continue;
    }
    if (candidate.startsWith('file://')) {
      try {
        return fileURLToPath(candidate);
      } catch {
        continue;
      }
    }
    if (path.isAbsolute(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Reads agy's conversation index (`conversation_summaries.db`). Used by the
 * synchronizer below and by the busy probe (through the providers barrel).
 */
export function readAgySummaries(where = '', params: unknown[] = []): SummaryRow[] {
  const dbPath = path.join(getAgyDataDirectory(), SUMMARIES_FILE);
  if (!fs.existsSync(dbPath)) {
    return [];
  }
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    // Subagent conversations (nesting_depth > 0) are not chats of their own.
    return db.prepare(
      `SELECT conversation_id, title, preview, workspace_uris, last_modified_time, last_user_input_time
       FROM conversation_summaries WHERE nesting_depth = 0 ${where}`,
    ).all(...params) as SummaryRow[];
  } catch {
    return [];
  } finally {
    db.close();
  }
}

/**
 * Number of agy conversations still working (`not_fully_idle`), whether they
 * run from the chat or from agy in a terminal. Used by the busy probe so an
 * idle-stopper never stops a container while agy is mid-turn.
 */
export function countBusyAgyConversations(): number {
  return readAgySummaries('AND not_fully_idle = 1').length;
}

export class AgySessionSynchronizer implements IProviderSessionSynchronizer {
  private readonly provider = 'agy' as const;

  async synchronize(since?: Date): Promise<number> {
    const rows = since
      ? readAgySummaries('AND last_modified_time >= ?', [since.toISOString()])
      : readAgySummaries();
    let processed = 0;
    for (const row of rows) {
      if (this.upsert(row)) {
        processed += 1;
      }
    }
    return processed;
  }

  async synchronizeFile(filePath: string): Promise<string | null> {
    // SQLite may write through its -wal/-journal side files.
    if (!path.basename(filePath).startsWith(SUMMARIES_FILE)) {
      return null;
    }
    let first: string | null = null;
    for (const row of readAgySummaries()) {
      const id = this.upsert(row);
      first ??= id;
    }
    return first;
  }

  private upsert(row: SummaryRow): string | null {
    const projectPath = readWorkspacePath(row.workspace_uris ?? '');
    if (!projectPath) {
      return null;
    }
    const name = normalizeSessionName(row.title || row.preview, 'Antigravity session');
    return sessionsDb.createSession(
      row.conversation_id,
      this.provider,
      projectPath,
      name,
      row.last_user_input_time || row.last_modified_time,
      row.last_modified_time,
      null,
    );
  }
}

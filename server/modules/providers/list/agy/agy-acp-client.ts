import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { AnyRecord } from '@/shared/types.js';

/**
 * Resolves the Antigravity CLI binary. `AGY_PATH` wins; otherwise the copy the
 * official installer drops in `~/.local/bin` (it does not touch PATH), and
 * finally a bare `agy` looked up on PATH.
 *
 * Used by every facet of the agy provider (runtime, auth, history) so they all
 * run the same binary.
 */
export function resolveAgyCommand(): string {
  if (process.env.AGY_PATH) {
    return process.env.AGY_PATH;
  }
  const installerCopy = path.join(os.homedir(), '.local', 'bin', 'agy');
  return fs.existsSync(installerCopy) ? installerCopy : 'agy';
}

/**
 * Antigravity's data directory: conversation index (`conversation_summaries.db`),
 * transcripts and logs. Used by the session synchronizer, the busy probe and
 * the watcher configuration.
 */
export function getAgyDataDirectory(): string {
  return path.join(os.homedir(), '.gemini', 'antigravity-cli');
}

type PendingRequest = {
  resolve(value: AnyRecord): void;
  reject(error: Error): void;
};

type AgentRequestHandler = (method: string, params: AnyRecord) => Promise<AnyRecord>;
type NotificationHandler = (method: string, params: AnyRecord) => void;

/**
 * One `agy acp` process speaking Agent Client Protocol v1: newline-delimited
 * JSON-RPC 2.0 over stdio. The client side (this app) sends requests such as
 * `session/new` and `session/prompt`; the agent sends `session/update`
 * notifications and `session/request_permission` requests back.
 *
 * Used by the agy runtime (one process per chat turn) and the agy sessions
 * facet (one short-lived process per history read).
 */
export class AgyAcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private stdoutBuffer = '';
  private stderrTail = '';
  private exited = false;
  private readonly exitPromise: Promise<void>;

  onNotification: NotificationHandler = () => {};
  onAgentRequest: AgentRequestHandler = async () => {
    throw new Error('Unsupported agent request');
  };

  constructor(cwd: string) {
    this.child = spawn(resolveAgyCommand(), ['acp', '--disable-telemetry'], {
      cwd,
      env: { ...process.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.exitPromise = new Promise((resolve) => {
      const finish = (error?: Error) => {
        if (this.exited) {
          return;
        }
        this.exited = true;
        const reason = error ?? new Error(this.describeExit());
        for (const request of this.pending.values()) {
          request.reject(reason);
        }
        this.pending.clear();
        resolve();
      };
      this.child.on('error', (error) => finish(error));
      this.child.on('close', () => finish());
    });

    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => {
      this.stdoutBuffer += chunk;
      const lines = this.stdoutBuffer.split('\n');
      this.stdoutBuffer = lines.pop() ?? '';
      for (const line of lines) {
        this.handleLine(line.trim());
      }
    });

    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => {
      // Only the tail is kept: it explains an unexpected exit.
      this.stderrTail = (this.stderrTail + chunk).slice(-2000);
    });
  }

  /** Performs the ACP handshake; returns the agent's capabilities. */
  initialize(): Promise<AnyRecord> {
    return this.request('initialize', {
      protocolVersion: 1,
      // No client-side fs or terminal: agy then uses its own tools directly.
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'cloudcli', version: '1' },
    });
  }

  request(method: string, params: AnyRecord): Promise<AnyRecord> {
    if (this.exited) {
      return Promise.reject(new Error(this.describeExit()));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: AnyRecord): void {
    if (!this.exited) {
      this.write({ jsonrpc: '2.0', method, params });
    }
  }

  /** Ends the process: stdin is closed first, a kill follows if it lingers. */
  async close(graceMs = 1500): Promise<void> {
    if (this.exited) {
      return;
    }
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill('SIGTERM'), graceMs);
    await this.exitPromise;
    clearTimeout(timer);
  }

  get isExited(): boolean {
    return this.exited;
  }

  private describeExit(): string {
    const detail = this.stderrTail.trim().split('\n').slice(-3).join(' ').trim();
    return detail ? `agy acp exited: ${detail}` : 'agy acp exited';
  }

  private write(message: AnyRecord): void {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private handleLine(line: string): void {
    if (!line) {
      return;
    }
    let message: AnyRecord;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }

    // A reply to one of our requests.
    if (message.id !== undefined && message.method === undefined) {
      const request = this.pending.get(Number(message.id));
      if (!request) {
        return;
      }
      this.pending.delete(Number(message.id));
      if (message.error) {
        request.reject(new Error(String(message.error.message ?? 'agy request failed')));
      } else {
        request.resolve(message.result ?? {});
      }
      return;
    }

    // A request from the agent (its ids are strings): it waits for our answer.
    if (message.id !== undefined && typeof message.method === 'string') {
      const id = message.id;
      this.onAgentRequest(message.method, message.params ?? {}).then(
        (result) => this.write({ jsonrpc: '2.0', id, result }),
        (error: Error) => this.write({ jsonrpc: '2.0', id, error: { code: -32603, message: error.message } }),
      );
      return;
    }

    if (typeof message.method === 'string') {
      this.onNotification(message.method, message.params ?? {});
    }
  }
}

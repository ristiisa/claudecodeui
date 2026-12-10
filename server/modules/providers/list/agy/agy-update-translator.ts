import type { AnyRecord, NormalizedMessage } from '@/shared/types.js';
import { createNormalizedMessage } from '@/shared/utils.js';

const PROVIDER = 'agy' as const;

type ToolState = {
  fields: AnyRecord;
  useEmitted: boolean;
  resultEmitted: boolean;
  /** History mode: the emitted tool_use row, completed in place once the result arrives. */
  historyMessage?: NormalizedMessage;
};

function readText(content: unknown): string {
  if (!content || typeof content !== 'object') {
    return '';
  }
  const block = content as AnyRecord;
  return block.type === 'text' && typeof block.text === 'string' ? block.text : '';
}

function stringify(value: unknown): string {
  if (value === undefined || value === null) {
    return '';
  }
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

/** The first diff block of a tool call, if agy attached one. */
function findDiff(fields: AnyRecord): AnyRecord | null {
  const content = Array.isArray(fields.content) ? fields.content : [];
  return content.find((block: AnyRecord) => block?.type === 'diff') ?? null;
}

/** Plain-text output of a finished tool call. */
function readToolOutput(fields: AnyRecord): string {
  const content = Array.isArray(fields.content) ? fields.content : [];
  const parts: string[] = [];
  for (const block of content) {
    if (block?.type === 'content') {
      const text = readText(block.content);
      if (text) {
        parts.push(text);
      }
    } else if (block?.type === 'diff' && block.path) {
      parts.push(`Updated ${block.path}`);
    }
  }
  if (parts.length > 0) {
    return parts.join('\n');
  }
  return stringify(fields.rawOutput);
}

/**
 * Maps one agy tool call onto the tool names the chat already knows how to
 * draw (Bash, Read, Edit, Write, Grep, WebFetch); anything else keeps agy's
 * own name and is shown with the generic parameter view.
 */
function mapTool(fields: AnyRecord): { toolName: string; toolInput: unknown } {
  const args: AnyRecord = fields.args ?? fields.rawInput ?? {};
  const firstLocation = Array.isArray(fields.locations) ? fields.locations[0]?.path : undefined;
  const filePath = args.Path ?? args.AbsolutePath ?? args.TargetFile ?? args.File ?? firstLocation;

  switch (fields.kind) {
    case 'execute':
      return {
        toolName: 'Bash',
        toolInput: { command: args.CommandLine ?? args.Command ?? fields.title ?? '', description: args.toolSummary },
      };
    case 'edit': {
      const diff = findDiff(fields);
      const path = diff?.path ?? filePath;
      if (diff && typeof diff.oldText === 'string' && diff.oldText.length > 0) {
        return { toolName: 'Edit', toolInput: { file_path: path, old_string: diff.oldText, new_string: diff.newText ?? '' } };
      }
      return { toolName: 'Write', toolInput: { file_path: path, content: diff?.newText ?? args.Content ?? args.CodeContent ?? '' } };
    }
    case 'read':
      return { toolName: 'Read', toolInput: { file_path: filePath ?? fields.title } };
    case 'search':
      return { toolName: 'Grep', toolInput: { pattern: args.Query ?? args.Pattern ?? fields.title, path: args.SearchPath ?? filePath } };
    case 'fetch':
      return { toolName: 'WebFetch', toolInput: { url: args.Url ?? args.URL ?? fields.title } };
    default:
      return { toolName: String(fields.name ?? fields.title ?? 'tool'), toolInput: args };
  }
}

/**
 * Turns agy `session/update` notifications into the app's normalized messages.
 *
 * `live` mode streams assistant text as `stream_delta`/`stream_end` and sends
 * tool results as their own rows, the way a running chat expects. `history`
 * mode (a `session/load` replay) collects every text into one complete row and
 * attaches each tool result to its tool_use row, the way a transcript reads.
 *
 * Used by the agy runtime (live) and the agy sessions facet (history).
 */
export class AgyUpdateTranslator {
  private userText = '';
  private assistantText = '';
  private thoughtText = '';
  private streamOpen = false;
  private readonly tools = new Map<string, ToolState>();
  private counter = 0;

  constructor(
    private readonly mode: 'live' | 'history',
    private sessionId: string,
  ) {}

  setSessionId(sessionId: string): void {
    this.sessionId = sessionId;
  }

  /** Translates one `params.update` object. */
  translate(update: AnyRecord): NormalizedMessage[] {
    const out: NormalizedMessage[] = [];
    switch (update.sessionUpdate) {
      case 'user_message_chunk':
        this.flushAssistant(out);
        this.flushThought(out);
        this.userText += readText(update.content);
        break;
      case 'agent_message_chunk': {
        this.flushUser(out);
        this.flushThought(out);
        const text = readText(update.content);
        if (!text) {
          break;
        }
        if (this.mode === 'live') {
          this.streamOpen = true;
          out.push(this.message({ kind: 'stream_delta', content: text }));
        } else {
          this.assistantText += text;
        }
        break;
      }
      case 'agent_thought_chunk':
        this.flushUser(out);
        this.flushAssistant(out);
        this.thoughtText += readText(update.content);
        break;
      case 'tool_call':
      case 'tool_call_update':
        this.flushUser(out);
        this.flushThought(out);
        this.flushAssistant(out);
        this.handleTool(update, out);
        break;
      default:
        break;
    }
    return out;
  }

  /** Emits whatever text is still buffered; call once the turn or replay ends. */
  finish(): NormalizedMessage[] {
    const out: NormalizedMessage[] = [];
    this.flushUser(out);
    this.flushThought(out);
    this.flushAssistant(out);
    return out;
  }

  private message(fields: AnyRecord): NormalizedMessage {
    this.counter += 1;
    return createNormalizedMessage({
      id: `agy-${this.sessionId}-${this.mode}-${this.counter}-${Date.now()}`,
      sessionId: this.sessionId,
      provider: PROVIDER,
      ...fields,
    } as never);
  }

  private flushUser(out: NormalizedMessage[]): void {
    if (this.userText.trim()) {
      out.push(this.message({ kind: 'text', role: 'user', content: this.userText }));
    }
    this.userText = '';
  }

  private flushThought(out: NormalizedMessage[]): void {
    if (this.thoughtText.trim()) {
      out.push(this.message({ kind: 'thinking', content: this.thoughtText }));
    }
    this.thoughtText = '';
  }

  private flushAssistant(out: NormalizedMessage[]): void {
    if (this.mode === 'live') {
      if (this.streamOpen) {
        out.push(this.message({ kind: 'stream_end' }));
        this.streamOpen = false;
      }
      return;
    }
    if (this.assistantText.trim()) {
      out.push(this.message({ kind: 'text', role: 'assistant', content: this.assistantText }));
    }
    this.assistantText = '';
  }

  private handleTool(update: AnyRecord, out: NormalizedMessage[]): void {
    const toolId = String(update.toolCallId ?? '');
    if (!toolId) {
      return;
    }
    let state = this.tools.get(toolId);
    if (!state) {
      state = { fields: {}, useEmitted: false, resultEmitted: false };
      this.tools.set(toolId, state);
    }
    // Updates repeat or omit fields; later values win, missing ones are kept.
    for (const [key, value] of Object.entries(update)) {
      if (value !== undefined && value !== null) {
        state.fields[key] = value;
      }
    }

    const status = String(state.fields.status ?? '');
    const finished = status === 'completed' || status === 'failed';
    // An edit's diff only arrives with its final update, so its card waits for it.
    const ready = state.fields.kind !== 'edit' || finished;

    if (!state.useEmitted && ready) {
      state.useEmitted = true;
      const { toolName, toolInput } = mapTool(state.fields);
      const toolUse = this.message({ kind: 'tool_use', toolName, toolInput, toolId });
      if (this.mode === 'history') {
        state.historyMessage = toolUse;
      }
      out.push(toolUse);
    }

    if (finished && state.useEmitted && !state.resultEmitted) {
      state.resultEmitted = true;
      const content = readToolOutput(state.fields);
      const isError = status === 'failed';
      if (this.mode === 'history' && state.historyMessage) {
        state.historyMessage.toolResult = { content, isError };
      } else {
        out.push(this.message({ kind: 'tool_result', toolId, content, isError }));
      }
    }
  }
}

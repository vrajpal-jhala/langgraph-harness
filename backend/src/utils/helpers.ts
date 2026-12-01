import { type AIMessage, ToolMessage } from '@langchain/core/messages';
import type { MCPAdapter } from '@langchain/mcp-adapters';
import { DynamicStructuredTool } from 'langchain';

import type { GitProvider, ToolCallSpec } from '#types.js';

const mcpPrefixSeparator = '__';

export const mcpToolName = (prefix: GitProvider, name: string) =>
  `${prefix}${mcpPrefixSeparator}${name}`;

export const mcpToolFilter =
  (allowList: Set<string>, prefix: GitProvider) =>
  (tool: DynamicStructuredTool) =>
    allowList.has(tool.name.replace(`${prefix}${mcpPrefixSeparator}`, ''));

export const matchesToolCall = (
  spec: ToolCallSpec,
  call: { name: string; args?: unknown },
) =>
  call.name === spec.name &&
  (!spec.method ||
    (call.args as { method?: string } | undefined)?.method === spec.method);

const describeToolCall = (spec: ToolCallSpec) =>
  spec.method
    ? `\`${spec.name}\` with method \`${spec.method}\``
    : `\`${spec.name}\``;

export const describeToolCalls = (specs: ToolCallSpec[]) =>
  specs.map(describeToolCall).join(', ');

export const listMcpTools = (
  adapter: MCPAdapter,
  server: string,
  url: string,
  urlVariable: string,
) =>
  adapter.listTools().catch((err: unknown) => {
    throw new Error(
      `Couldn't list tools from the ${server} MCP server at ${url} (${urlVariable}): ${err instanceof Error ? err.message : String(err)}`,
    );
  });

// mcp-adapters 2.0.1 joins the server-name prefix with '_', but additionalToolNamePrefix still with '__'
export const mcpToolNameOptions = (prefix: GitProvider) => ({
  prefixToolNameWithServerName: false,
  additionalToolNamePrefix: prefix,
});

export function assertMcpToolNames(
  tools: DynamicStructuredTool[],
  prefix: GitProvider,
): DynamicStructuredTool[] {
  const mismatched = tools.filter(
    (tool) => !tool.name.startsWith(`${prefix}${mcpPrefixSeparator}`),
  );

  if (mismatched.length) {
    throw new Error(
      `MCP tool names don't match the expected "${prefix}${mcpPrefixSeparator}" prefix: ${mismatched.map((tool) => tool.name).join(', ')}`,
    );
  }

  return tools;
}

// mcp-adapters 2.0 returns server-reported errors as a ToolMessage instead of throwing; callers that rely on a throw (direct .invoke() bookkeeping, the {error} JSON the frontend keys on) need the 1.x behavior back.
export function throwOnToolError(
  tools: DynamicStructuredTool[],
): DynamicStructuredTool[] {
  for (const tool of tools) {
    const call = tool.func.bind(tool);

    tool.func = async (...args) => {
      const out: unknown = await call(...args);
      const message = Array.isArray(out) ? (out[0] as unknown) : out;

      if (ToolMessage.isInstance(message) && message.status === 'error') {
        throw new Error(messageContent(message.content));
      }

      return out;
    };
  }

  return tools;
}

// Retries `fn` with exponential backoff (±25% jitter), calling `onAttemptFailed` on every failed attempt (including the last) before rethrowing on exhaustion.
export async function retryWithBackoff<T>(
  fn: () => T | Promise<T>,
  options: {
    maxRetries: number;
    onAttemptFailed?: (attempt: number, error: unknown) => void;
    signal?: AbortSignal;
  },
): Promise<{ result: T; attempt: number }> {
  const { maxRetries, onAttemptFailed, signal } = options;
  const INITIAL_RETRY_DELAY_MS = 1000;
  const RETRY_BACKOFF_FACTOR = 2;
  const MAX_RETRY_DELAY_MS = 60_000;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return { result: await fn(), attempt };
    } catch (error) {
      onAttemptFailed?.(attempt, error);

      // Checked on the signal, not the error: a per-call timeout also throws a TimeoutError, and that one is worth retrying.
      if (signal?.aborted) throw error;

      if (attempt === maxRetries) {
        // Only escapes here after exhausting every retry — lets a caller with no resolved value read that off the error instead.
        if (error && typeof error === 'object') {
          (error as { retries?: number }).retries = maxRetries;
        }
        throw error;
      }

      const base = Math.min(
        INITIAL_RETRY_DELAY_MS * RETRY_BACKOFF_FACTOR ** attempt,
        MAX_RETRY_DELAY_MS,
      );
      const jitterAmount = base * 0.25;
      const delayMs = Math.max(
        0,
        base + (Math.random() * 2 - 1) * jitterAmount,
      );

      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  throw new Error(
    'unreachable: retryWithBackoff loop exited without returning',
  );
}

// Ollama's `done_reason` and OpenAI-compatible providers' `finish_reason` both use 'length' to mean the model was cut off by budget, not a genuine stopping point — so a no-tool-calls turn with this reason isn't really "finished".
export function wasTruncatedByLength(message: AIMessage): boolean {
  const meta = message.response_metadata as
    { done_reason?: string; finish_reason?: string } | undefined;

  return (meta?.done_reason ?? meta?.finish_reason) === 'length';
}

// Catches a tool (ours or third-party) that reports failure via content instead of status/throw — e.g. an MCP server returning isError:false with an error body.
export function toolErrorContent(msg: ToolMessage): string | undefined {
  try {
    const parsed: unknown = JSON.parse(messageContent(msg.content));
    const error =
      parsed && typeof parsed === 'object'
        ? (parsed as { error?: unknown }).error
        : undefined;
    return error ? String(error) : undefined;
  } catch {
    return undefined;
  }
}

export function messageContent(content: ToolMessage['content']): string {
  return typeof content === 'string'
    ? content
    : content.map((block) => ('text' in block ? block.text : '')).join('');
}

// A bare substring would also match `@bot-fan` or `a@bot.com`; usernames on both providers can contain `-`, `_` and `.`.
export function mentionsUser(text: string, username: string): boolean {
  if (!username) return false;
  const escaped = username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\w-])@${escaped}(?![\\w-]|\\.\\w)`, 'i').test(text);
}

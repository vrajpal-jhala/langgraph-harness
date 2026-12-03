import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { createMiddleware } from 'langchain';

import {
  emitCorrectiveNudgeEndEvent,
  emitCorrectiveNudgeStartEvent,
} from '#components/workflows/emit.js';
import type { WorkflowRuntime } from '#components/workflows/mr-review/state.js';

const SEARCH_TOOL = 'search_project_memories';

const MEMORY_SEARCH_PROMPT = `Before posting, approving or finishing: this repository has project memories that aren't in your prompt, and you haven't searched them. Call ${SEARCH_TOOL} now with keywords for what this change actually touches — the modules, libraries and patterns you've seen in the diff — and check your conclusions against what comes back before you continue.`;

export function memorySearchNudgeMiddleware(writeToolNames: string[]) {
  const writes = new Set(writeToolNames);

  return createMiddleware({
    name: 'MemorySearchNudge',
    wrapModelCall: async (request, handler) => {
      const result = await handler(request);
      const memorySearch = (request.runtime as WorkflowRuntime).configurable
        ?.memorySearch;
      if (!memorySearch?.hidden || memorySearch.nudged) return result;

      const calls = result.tool_calls ?? [];
      const concluding =
        !calls.length || calls.some((call) => writes.has(call.name));
      if (!concluding) return result;

      const searched = request.messages.some(
        (m) =>
          AIMessage.isInstance(m) &&
          m.tool_calls?.some((call) => call.name === SEARCH_TOOL),
      );
      if (searched || calls.some((call) => call.name === SEARCH_TOOL))
        return result;

      memorySearch.nudged = true;
      const id = crypto.randomUUID();
      emitCorrectiveNudgeStartEvent(request.runtime, {
        id,
        middleware: 'MemorySearchNudge',
        prompt: MEMORY_SEARCH_PROMPT,
      });
      try {
        // The concluding reply is dropped, not kept: its tool calls would need results before the model could be asked anything else.
        return await handler({
          ...request,
          messages: [
            ...request.messages,
            new HumanMessage(MEMORY_SEARCH_PROMPT),
          ],
        });
      } finally {
        emitCorrectiveNudgeEndEvent(request.runtime, { id, error: '' });
      }
    },
  });
}

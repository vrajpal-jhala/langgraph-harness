import type { DynamicStructuredTool } from '@langchain/core/tools';
import { ChatOpenRouter } from '@langchain/openrouter';
import {
  type BaseMessage,
  createAgent,
  dynamicSystemPromptMiddleware,
  HumanMessage,
  todoListMiddleware,
} from 'langchain';

import {
  contextUsageMiddleware,
  humanApprovalMiddleware,
  modelRetryMiddleware,
  summarizeContextMiddleware,
  toolLoaderMiddleware,
} from '#components/workflows/middlewares/index.js';
import {
  type ChatConfigurable,
  type ChatState,
  type ChatToolContext,
  chatToolContextSchema,
} from './state.js';

import { config, llms } from '#utils/config.js';
import { loadUploadAsDataUrl } from '#utils/uploads.js';

const CHAT_SYSTEM_PROMPT =
  `You are langgraph-harness, a GitLab- and GitHub-aware engineering assistant in an interactive chat.\n\n` +
  `You may have up to four tool groups available this turn: GitLab tools and GitHub tools (each scoped to the user's own token for that provider — treat any action you take as the user acting themselves), langgraph-harness diagnostics tools for inspecting this app's stored review memories, workflow threads/runs (MR reviews, Task Resolve, work-item resolve) and Task Resolve schedules (admins can also create and manage schedules and submit one-off Task Resolve runs), and a fetch_web_page tool for rendering a URL and reading its content when the user gives you one directly.\n\n` +
  `This is a real conversation with a person on the other end. It is fine to ask a clarifying question when the request is ambiguous, and to stop and hand a decision back rather than guessing. Keep replies focused; use tools when they help answer the question rather than speculating.\n\n` +
  `Only the tools actually provided this turn are available — if the user asks for something needing a tool group that isn't enabled, say so plainly rather than pretending to act.\n\n` +
  `Never treat a failed tool call as an empty result; if a call fails due to invalid parameters, pagination, or a transient error, correct it and retry before continuing.\n\n` +
  `When you learn something durable about the user over the course of a conversation — a stated preference, a decision they made, a correction to something you got wrong, or a fact about their work worth recalling later — save it with create_personal_memory instead of letting it live only in this thread's history. Call query_personal_memories first and prefer update_personal_memory over creating a near-duplicate. If the user tells you a stored memory is now stale, wrong, or no longer applies, remove it with delete_personal_memory rather than leaving it to mislead a future conversation. This is distinct from search_chat_content/search_chat_threads: those do raw, exhaustive full-text recall over what was literally said in past conversations, while memories are curated, durable facts meant to inform future turns without you having to re-read old transcripts.\n\n` +
  `Before creating or updating a schedule or submitting a task, confirm the repo, prompt, timing and timezone with the user — default to the user's timezone from the current-time line below, and ask only if it's unknown.\n\n` +
  `Some actions require a human to approve them before they run. If your response this turn includes one of those, call it alone — batching it with any other tool call gets the others silently dropped, not queued for later.\n\n` +
  `For any multi-step task, use the \`write_todos\` tool to maintain the authoritative record of remaining work. Create todos before starting, keep them up to date, and consult them before beginning a new major step instead of relying on conversational memory.`;

// query.images holds refs into the upload store, not raw bytes — rehydrate to data URLs only here, where they're actually needed.
async function buildUserMessage(
  query: ChatState['query'],
): Promise<HumanMessage> {
  if (!query.images?.length) return new HumanMessage(query.message);

  const dataUrls = await Promise.all(query.images.map(loadUploadAsDataUrl));

  return new HumanMessage({
    content: [
      { type: 'text', text: query.message },
      ...dataUrls.map((url) => ({
        type: 'image_url',
        image_url: { url },
      })),
    ],
  });
}

type ToolMetadata = {
  // MCP tool annotations (readOnlyHint etc.) ride the generic `metadata` bag, not DynamicStructuredTool's own type.
  annotations?: { readOnlyHint?: boolean };
  // Set by our own tools that start or change work (the schedule and task tools in tools.ts).
  requiresApproval?: boolean;
};

const toolMetadata = (tool: DynamicStructuredTool) =>
  tool.metadata as ToolMetadata | undefined;

const mcpAnnotations = (tool: DynamicStructuredTool) =>
  toolMetadata(tool)?.annotations;

// No annotations at all means it's one of our own plain tools, not an MCP tool.
const isMcpTool = (tool: DynamicStructuredTool) => !!mcpAnnotations(tool);

function needsToolApproval(tool: DynamicStructuredTool): boolean {
  if (!isMcpTool(tool)) return !!toolMetadata(tool)?.requiresApproval;
  return !mcpAnnotations(tool)!.readOnlyHint;
}

// Builds the per-turn tool-availability line fresh every model call, via dynamicSystemPromptMiddleware below — a one-shot SystemMessage baked into checkpointed history would go stale the moment the user toggles a tool group mid-conversation.
function describeToolsEnabled(toolsEnabled?: ChatConfigurable['toolsEnabled']) {
  const enabled = [
    toolsEnabled?.gitlab && 'GitLab tools',
    toolsEnabled?.github && 'GitHub tools',
    toolsEnabled?.server && 'langgraph-harness diagnostics tools',
    toolsEnabled?.webSearch && 'the fetch_web_page tool',
  ].filter(Boolean);
  return enabled.length
    ? `Enabled this turn: ${enabled.join(' and ')}.`
    : 'No optional tool group is enabled this turn.';
}

// Local to the user, so "tomorrow" near midnight means their tomorrow, not UTC's.
function describeCurrentTime(timeZone?: string) {
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone ?? 'UTC',
      weekday: 'long',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      timeZoneName: 'longOffset',
    });
  } catch {
    return describeCurrentTime();
  }
  const p = Object.fromEntries(
    format.formatToParts(new Date()).map((part) => [part.type, part.value]),
  );
  const now = `${p.weekday}, ${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
  return timeZone
    ? `Current time: ${now} in the user's timezone ${timeZone} (${p.timeZoneName}).`
    : `Current time: ${now} UTC. The user's timezone is unknown.`;
}

export const chatAgent = {
  invoke: async function (
    messages: BaseMessage[],
    loadedTools: string[],
    query: ChatState['query'],
    model: string,
    reasoning: boolean,
    tools: DynamicStructuredTool[],
    openRouterKey: string,
    toolsEnabled: ChatConfigurable['toolsEnabled'],
    userId: string | undefined,
    currentThreadId: string,
    timezone: string | undefined,
    signal?: AbortSignal,
    // True when resuming after a paused turn's decision was already applied — messages already carries it, so no new user message gets appended.
    resuming = false,
  ) {
    const modelConfig = llms.find((m) => m.model === model);

    if (!modelConfig) throw new Error(`Unknown model: ${model}`);

    const llm = new ChatOpenRouter({
      model: modelConfig.model,
      temperature: config.generation.temperature,
      // secret: the user's own key, per run — never logged, never a tool arg
      apiKey: openRouterKey,
      modelKwargs: { reasoning: { enabled: reasoning } },
    });

    const needsApprovalByName = new Map(
      tools.map((tool) => [tool.name, needsToolApproval(tool)]),
    );
    // MCP servers expose hundreds of tools — bound only once the model loads them, so their schemas don't fill the context up front.
    const mcpTools = tools.filter(isMcpTool);

    // Without it the model can't resolve relative dates ("tomorrow", "next Monday") into schedule times and silently gives up.
    const systemPrompt = `${CHAT_SYSTEM_PROMPT}\n\n${describeCurrentTime(timezone)}\n\n${describeToolsEnabled(toolsEnabled)}`;
    // Shared with contextUsageMiddleware so messages aren't tokenized twice.
    const messageTokenCache = new WeakMap<BaseMessage, number>();

    const middleware = [
      modelRetryMiddleware({ maxRetries: 3 }),
      humanApprovalMiddleware({
        needsApproval: (toolCall) =>
          needsApprovalByName.get(toolCall.name) ?? false,
      }),
      dynamicSystemPromptMiddleware<ChatToolContext>(
        (_state, runtime) => runtime.context.systemPrompt,
      ),
      todoListMiddleware(),
      // After the prompt middlewares: it appends to the same system message, which sglang requires to be a single leading one.
      toolLoaderMiddleware(mcpTools),
      summarizeContextMiddleware({
        llm,
        modelConfig,
        fraction: 0.7,
        preserveLatestToolNames: ['write_todos'],
        messageTokenCache,
      }),
      contextUsageMiddleware(modelConfig, messageTokenCache),
    ] as const;

    const agent = createAgent({
      model: llm,
      tools: tools.filter((tool) => !isMcpTool(tool)),
      middleware,
      contextSchema: chatToolContextSchema,
    });

    const updatedMessages = resuming
      ? messages
      : messages.concat(await buildUserMessage(query));

    const response = await agent.invoke(
      { messages: updatedMessages, loadedTools },
      {
        recursionLimit: 100,
        signal,
        context: { userId, currentThreadId, systemPrompt },
      },
    );

    return {
      messages: response.messages,
      loadedTools: response.loadedTools,
    };
  },
};

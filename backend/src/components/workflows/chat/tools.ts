import {
  type DynamicStructuredTool,
  tool,
  type ToolRuntime,
} from '@langchain/core/tools';
import type { MCPAdapter } from '@langchain/mcp-adapters';
import { z } from 'zod';

import {
  MEMORY_CATEGORIES,
  type MemoryCategory,
  RunKind,
  RunStatus,
  type SearchMode,
  type Session,
  type TaskSchedule,
  WORKFLOW_RUN_KINDS,
} from '#types.js';

import { analyticsService } from '#components/analytics/service.js';
import { memoriesDal } from '#components/memories/dal.js';
import { runsDal } from '#components/runs/dal.js';
import { schedulesService } from '#components/schedules/service.js';
import { threadsDal } from '#components/threads/dal.js';
import { createGithubMcpAdapter } from '#components/workflows/github-mcp.js';
import {
  createGitlabMcpAdapter,
  terminateGitlabSession,
} from '#components/workflows/gitlab-mcp.js';
import { submitTask } from '#components/workflows/task-resolve/queue.js';
import { fetchWebPage } from '#components/workflows/web-fetch.js';
import type { ChatToolContext } from './state.js';

import { isAdmin } from '#utils/auth.js';
import { config, supermemoryProjects } from '#utils/config.js';
import { AppError } from '#utils/errors.js';
import { assertMcpToolNames, throwOnToolError } from '#utils/helpers.js';
import { logger } from '#utils/logger.js';

const searchModeSchema = z
  .enum(['substring', 'regex', 'fuzzy'])
  .optional()
  .describe(
    "Match style: 'substring' (default, literal text anywhere), 'regex' (case-insensitive POSIX regex), or 'fuzzy' (typo-tolerant similarity).",
  );

const CONTENT_SNIPPET_RADIUS = 80;
const CONTENT_SNIPPET_RADIUS_MAX = 2000;

const snippetControlSchema = {
  radius: z
    .number()
    .min(20)
    .max(CONTENT_SNIPPET_RADIUS_MAX)
    .optional()
    .default(CONTENT_SNIPPET_RADIUS)
    .describe(
      'Characters of context around the match. Widen this if the default snippet cuts off the part you need.',
    ),
  full: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      'Return the full matched input+events JSON instead of a snippet — overrides radius. Use when you need the complete message, not a preview.',
    ),
};

const queryProjectMemoriesSchema = z.object({
  projectId: z
    .string()
    .optional()
    .describe(
      'Project key: a GitLab project path (e.g. group/repo) or @github/owner/repo for GitHub. Omit for a per-project count overview.',
    ),
  categories: z
    .array(z.enum(MEMORY_CATEGORIES as [string, ...string[]]))
    .optional(),
});

// Read-only view over the project memories the MR-review workflow accumulates.
const queryProjectMemories = tool(
  async ({ projectId, categories }) => {
    if (!projectId) return { counts: await memoriesDal.countsByProject() };
    return {
      memories: await memoriesDal.listByProject(
        projectId,
        categories as MemoryCategory[] | undefined,
      ),
    };
  },
  {
    name: 'query_project_memories',
    description:
      "Inspect harness's stored per-project review memories. With a projectId, returns that project's memories (optionally filtered by category); without one, returns memory counts per project.",
    schema: queryProjectMemoriesSchema,
  },
);

interface SupermemorySearchResult {
  memory: string;
  similarity: number;
  metadata: Record<string, string> | null;
}

const listProjects = tool(
  async () => ({
    projects: supermemoryProjects.map(({ name, description }) => ({
      name,
      description,
    })),
  }),
  {
    name: 'list_projects',
    description:
      "List the GitLab projects whose issue/discussion history is searchable via search_project_history and get_project_issue. Call this first if the user's question names or clearly implies one specific project, so you can scope to it — omitting `project` on search_project_history searches all of them, which is slower and can mix results from unrelated projects.",
    schema: z.object({}),
  },
);

const searchProjectHistorySchema = z.object({
  query: z
    .string()
    .describe(
      "Natural-language question about a project's GitLab issue and discussion history — e.g. who requested a feature and why, who worked on something, or its current status.",
    ),
  project: z
    .string()
    .optional()
    .describe(
      'Restrict the search to one project by name (see list_projects). Omit to search across all ingested projects.',
    ),
  limit: z.number().min(1).max(20).optional().default(5),
});

const searchProjectHistory = tool(
  async ({ query, project, limit }) => {
    const targets = project
      ? supermemoryProjects.filter((p) => p.name === project)
      : supermemoryProjects;
    if (project && !targets.length) {
      return {
        error: `Unknown project "${project}". Call list_projects to see available projects.`,
      };
    }

    const perProject = await Promise.all(
      targets.map(async (p) => {
        try {
          const res = await fetch(`${config.supermemory.url}/v4/search`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${config.supermemory.apiKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              q: query,
              containerTag: p.containerTag,
              searchMode: 'memories',
              include: { relatedMemories: true },
              limit,
            }),
          });

          if (!res.ok) {
            return { project: p.name, error: `HTTP ${res.status}` };
          }

          const data = (await res.json()) as {
            results: SupermemorySearchResult[];
          };
          return {
            project: p.name,
            results: data.results.map((r) => ({
              fact: r.memory,
              similarity: r.similarity,
              project: p.name,
              issue: r.metadata?.iid,
              author: r.metadata?.author,
              state: r.metadata?.state,
              webUrl: r.metadata?.web_url,
            })),
          };
        } catch (err) {
          return {
            project: p.name,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    );

    const errors = perProject.filter((p) => 'error' in p);
    const results = perProject
      .flatMap((p) => p.results ?? [])
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, limit);

    return {
      results,
      ...(errors.length && {
        failedProjects: errors.map((e) => `${e.project}: ${e.error}`),
      }),
    };
  },
  {
    name: 'search_project_history',
    description:
      "Search extracted facts from ingested GitLab issue and discussion history (who reported/requested/fixed what, and when) — sourced from supermemory, not live GitLab. Each result is a short standalone fact, not the full discussion — it can be partial or lose context out of the surrounding thread. Before asserting anything consequential (a requirement's origin, who's responsible, current status), follow up with get_project_issue on the relevant issue's IID (and project) to verify against the full source rather than trusting one fact in isolation.",
    schema: searchProjectHistorySchema,
  },
);

const getProjectIssueSchema = z.object({
  project: z
    .string()
    .describe(
      'Project name, from a search_project_history result or list_projects.',
    ),
  iid: z
    .string()
    .describe(
      'GitLab issue IID to fetch full context for (the "issue" field from a search_project_history result).',
    ),
});

const getProjectIssue = tool(
  async ({ project, iid }) => {
    const target = supermemoryProjects.find((p) => p.name === project);
    if (!target) {
      return {
        error: `Unknown project "${project}". Call list_projects to see available projects.`,
      };
    }
    const projectId = target.containerTag.split(':')[1];
    try {
      const res = await fetch(
        `${config.supermemory.url}/v3/documents/issue-${projectId}-${iid}`,
        { headers: { Authorization: `Bearer ${config.supermemory.apiKey}` } },
      );

      if (res.status === 404) {
        return { error: `No ingested document for issue ${iid}` };
      }
      if (!res.ok) {
        return { error: `supermemory fetch failed: HTTP ${res.status}` };
      }

      const doc = (await res.json()) as { content: string };
      return { content: doc.content };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  },
  {
    name: 'get_project_issue',
    description:
      "Fetch the full GitLab issue description and discussion thread for a specific issue, given its project and IID from a search_project_history result. Use this to verify a fact before relying on it — the full source may confirm it, add missing context, or show it doesn't actually answer the question (e.g. the origin/reasoning may genuinely not be recorded anywhere in the issue).",
    schema: getProjectIssueSchema,
  },
);

const queryPersonalMemoriesSchema = z.object({
  categories: z
    .array(z.enum(MEMORY_CATEGORIES as [string, ...string[]]))
    .optional(),
});

const queryPersonalMemories = tool(
  async ({ categories }, runtime: ToolRuntime<unknown, ChatToolContext>) => {
    const userId = runtime.context?.userId;
    if (!userId) {
      logger.warn(
        'query_personal_memories called without a userId on this run — dropping it',
      );
      return { error: 'no signed-in user for this run' };
    }
    return {
      memories: await memoriesDal.listByUser(
        userId,
        categories as MemoryCategory[] | undefined,
      ),
    };
  },
  {
    name: 'query_personal_memories',
    description:
      'Look up your own stored personal memories — durable facts, preferences, or decisions about the user, not tied to any project — optionally filtered by category. Call this before create_personal_memory to check whether something similar is already recorded.',
    schema: queryPersonalMemoriesSchema,
  },
);

const createPersonalMemorySchema = z.object({
  category: z
    .enum(MEMORY_CATEGORIES as [string, ...string[]])
    .describe(
      'knowledge = durable fact about the user or their work; preference = a stated preference to respect; lesson = a correction or misunderstanding worth avoiding next time; decision = a durable decision the user made',
    ),
  title: z.string().describe('Short title for this fact'),
  content: z
    .string()
    .describe(
      'The fact itself, with enough detail to be useful in a future, unrelated conversation',
    ),
  evidence: z
    .array(z.string())
    .default([])
    .describe('Direct quotes from this conversation backing this up'),
});

const createPersonalMemory = tool(
  async (
    { category, title, content, evidence },
    runtime: ToolRuntime<unknown, ChatToolContext>,
  ) => {
    const userId = runtime.context?.userId;
    if (!userId) {
      logger.warn(
        'create_personal_memory called without a userId on this run — dropping it',
      );
      return { error: 'no signed-in user for this run' };
    }
    const memory = await memoriesDal.insert({
      category: category as MemoryCategory,
      title,
      content,
      evidence,
      user_id: userId,
      project_id: null,
      source: {
        workflow: 'chat',
        threadId: runtime.context?.currentThreadId ?? '',
      },
    });
    return { created: true, id: memory.id };
  },
  {
    name: 'create_personal_memory',
    description:
      'Save a durable, personal fact worth remembering across future conversations. Call query_personal_memories first — if something similar already exists, call update_personal_memory instead of creating a duplicate.',
    schema: createPersonalMemorySchema,
  },
);

const updatePersonalMemorySchema = z.object({
  id: z
    .string()
    .describe(
      'id of the personal memory to update, from query_personal_memories',
    ),
  category: z.enum(MEMORY_CATEGORIES as [string, ...string[]]).optional(),
  title: z.string().optional(),
  content: z.string().optional(),
  evidence: z.array(z.string()).optional(),
});

const updatePersonalMemory = tool(
  async (
    { id, category, title, content, evidence },
    runtime: ToolRuntime<unknown, ChatToolContext>,
  ) => {
    const userId = runtime.context?.userId;
    if (!userId) {
      logger.warn(
        'update_personal_memory called without a userId on this run — dropping it',
      );
      return { error: 'no signed-in user for this run' };
    }
    const updated = await memoriesDal.updateByIdForUser(id, userId, {
      ...(category !== undefined && { category: category as MemoryCategory }),
      ...(title !== undefined && { title }),
      ...(content !== undefined && { content }),
      ...(evidence !== undefined && { evidence }),
    });
    if (!updated) return { error: 'Memory not found' };
    return { updated: true };
  },
  {
    name: 'update_personal_memory',
    description:
      'Update an existing personal memory in place — prefer this over create_personal_memory to avoid duplicates.',
    schema: updatePersonalMemorySchema,
  },
);

const deletePersonalMemorySchema = z.object({
  id: z
    .string()
    .describe(
      'id of the personal memory to delete, from query_personal_memories',
    ),
});

const deletePersonalMemory = tool(
  async ({ id }, runtime: ToolRuntime<unknown, ChatToolContext>) => {
    const userId = runtime.context?.userId;
    if (!userId) {
      logger.warn(
        'delete_personal_memory called without a userId on this run — dropping it',
      );
      return { error: 'no signed-in user for this run' };
    }
    const deleted = await memoriesDal.deleteByIdForUser(id, userId);
    if (!deleted) return { error: 'Memory not found' };
    return { deleted: true };
  },
  {
    name: 'delete_personal_memory',
    description:
      'Permanently remove a personal memory that is stale, wrong, or no longer relevant. Call query_personal_memories first to confirm the id.',
    schema: deletePersonalMemorySchema,
  },
);

const workflowKindsSchema = z
  .array(z.enum(WORKFLOW_RUN_KINDS))
  .optional()
  .describe(
    "Workflows to include: 'mr_review' (MR/PR reviews), 'task_resolve' (Task Resolve runs, scheduled or one-off), 'work_item_resolve' (issue resolution). Omit for all of them.",
  );

const queryWorkflowThreadsSchema = z.object({
  kinds: workflowKindsSchema,
  projects: z.array(z.string()).optional(),
  statuses: z
    .array(z.enum(Object.values(RunStatus) as [string, ...string[]]))
    .optional(),
  pattern: z
    .string()
    .optional()
    .describe('Match against thread title. Omit to list without filtering.'),
  mode: searchModeSchema,
  limit: z.number().min(1).max(50).optional().default(20),
  offset: z.number().min(0).optional().default(0),
});

// Chat threads are excluded: the list DAL only returns them when a session id is supplied, which it isn't here.
const queryWorkflowThreads = tool(
  async ({ kinds, projects, statuses, pattern, mode, limit, offset }) => {
    const { data, total } = await threadsDal.list({
      kinds,
      projects,
      statuses,
      title: pattern
        ? { pattern, mode: mode as SearchMode | undefined }
        : undefined,
      limit,
      offset,
    });
    return {
      total,
      threads: data.map((t) => ({
        id: t.id,
        kind: t.kind,
        title: t.title,
        status: t.latest_run_status,
        run_count: t.run_count,
        failure_count: t.failure_count,
        updated_at: t.updated_at,
      })),
    };
  },
  {
    name: 'query_workflow_threads',
    description:
      "Inspect langgraph-harness workflow threads (MR reviews, Task Resolve, work-item resolve): a filterable, paginated list of threads (id, kind, title, status, run/failure counts), optionally matching a title pattern. Threads spawned by a schedule aren't listed here — find those via get_schedule. Use query_workflow_thread_runs on a specific thread id to see its run history.",
    schema: queryWorkflowThreadsSchema,
  },
);

const searchChatThreadsSchema = z.object({
  pattern: z.string().describe('Match against past chat thread titles.'),
  mode: searchModeSchema,
  limit: z.number().min(1).max(50).optional().default(20),
  offset: z.number().min(0).optional().default(0),
});

const searchChatThreads = tool(
  async (
    { pattern, mode, limit, offset },
    runtime: ToolRuntime<unknown, ChatToolContext>,
  ) => {
    const userId = runtime.context?.userId;
    if (!userId) {
      logger.warn(
        'search_chat_threads called without a userId on this run — dropping it',
      );
      return { error: 'no signed-in user for this run' };
    }

    const { data, total } = await threadsDal.list({
      kinds: [RunKind.Chat],
      userId,
      title: { pattern, mode: mode as SearchMode | undefined },
      // Never surface the conversation the user is currently in as a "past" result.
      excludeId: runtime.context?.currentThreadId,
      limit,
      offset,
    });
    return {
      total,
      threads: data.map((t) => ({
        id: t.id,
        title: t.title,
        updated_at: t.updated_at,
      })),
    };
  },
  {
    name: 'search_chat_threads',
    description:
      "Search the current user's own past chat conversations by title pattern. Never returns another user's conversations.",
    schema: searchChatThreadsSchema,
  },
);

// Returns null for both "not found" and "found but it's a chat thread" — the caller shouldn't be able to tell the two apart.
async function findWorkflowThread(threadId: string) {
  const thread = await threadsDal.findById(threadId);
  if (!thread || thread.kind === RunKind.Chat) return null;
  return thread;
}

const queryWorkflowThreadRunsSchema = z.object({
  threadId: z.string(),
  limit: z.number().min(1).max(50).optional().default(20),
  offset: z.number().min(0).optional().default(0),
});

// Summaries only; use query_workflow_run for a specific run's full event transcript.
const queryWorkflowThreadRuns = tool(
  async ({ threadId, limit, offset }) => {
    if (!(await findWorkflowThread(threadId))) {
      return { error: 'Thread not found' };
    }

    const { runs, total } = await runsDal.getByThreadPage(
      threadId,
      limit,
      offset,
    );

    return {
      total,
      runs: runs.map((r) => ({
        id: r.id,
        status: r.status,
        error: r.error,
        model: r.input.model,
        created_at: r.created_at,
        started_at: r.started_at,
        updated_at: r.updated_at,
      })),
    };
  },
  {
    name: 'query_workflow_thread_runs',
    description:
      "List a workflow thread's runs (status, model, timings, errors), paginated oldest-first.",
    schema: queryWorkflowThreadRunsSchema,
  },
);

const queryWorkflowRunSchema = z.object({
  runId: z.string(),
  limit: z.number().min(1).max(50).optional().default(20),
  offset: z.number().min(0).optional().default(0),
});

const queryWorkflowRun = tool(
  async ({ runId, limit, offset }) => {
    const run = await runsDal.findById(runId);
    if (!run || !(await findWorkflowThread(run.thread_id))) {
      return { error: 'Run not found' };
    }

    const total = run.events.length;
    const end = Math.max(0, total - offset);
    const start = Math.max(0, end - limit);

    return {
      id: run.id,
      status: run.status,
      error: run.error,
      model: run.input.model,
      created_at: run.created_at,
      started_at: run.started_at,
      updated_at: run.updated_at,
      totalEvents: total,
      events: run.events.slice(start, end),
    };
  },
  {
    name: 'query_workflow_run',
    description:
      "Inspect a specific workflow run's full event transcript (messages, tool calls, tool outputs), paginated from the tail: offset 0 returns the most recent events (usually the run's conclusion), a larger offset walks back toward the start.",
    schema: queryWorkflowRunSchema,
  },
);

const searchWorkflowContentSchema = z.object({
  pattern: z
    .string()
    .describe(
      'Text to search for within workflow run transcripts (messages, tool calls, tool outputs) — not just titles. Matches literal text only, not meaning — if a multi-word phrase finds nothing, retry with a single keyword or a regex OR-pattern (e.g. "hardware|PC") before giving up.',
    ),
  mode: z
    .enum(['substring', 'regex'])
    .optional()
    .describe(
      "'substring' (default, literal text) or 'regex' (case-insensitive POSIX regex). Fuzzy matching isn't supported for content search.",
    ),
  kinds: workflowKindsSchema,
  projects: z.array(z.string()).optional(),
  limit: z.number().min(1).max(50).optional().default(20),
  ...snippetControlSchema,
});

// Matches against the same JSON text runsDal.searchContent already filtered on (input and events combined) — good enough for a preview snippet, not meant to be byte-exact.
function extractSnippet(
  content: unknown,
  pattern: string,
  mode?: 'substring' | 'regex',
  radius = CONTENT_SNIPPET_RADIUS,
  full = false,
): string | null {
  const text = JSON.stringify(content);
  if (full) return text;

  let index: number;
  let length: number;

  if (mode === 'regex') {
    const match = new RegExp(pattern, 'i').exec(text);
    if (!match) return null;
    index = match.index;
    length = match[0].length;
  } else {
    index = text.toLowerCase().indexOf(pattern.toLowerCase());
    if (index === -1) return null;
    length = pattern.length;
  }

  const start = Math.max(0, index - radius);
  const end = Math.min(text.length, index + length + radius);
  return (
    (start > 0 ? '...' : '') +
    text.slice(start, end) +
    (end < text.length ? '...' : '')
  );
}

const searchWorkflowContent = tool(
  async ({ pattern, mode, kinds, projects, limit, radius, full }) => {
    const rows = await runsDal.searchContent({
      pattern,
      mode,
      kinds,
      projects,
      limit,
    });
    return {
      results: rows.map((r) => ({
        threadId: r.threadId,
        runId: r.runId,
        title: r.title,
        created_at: r.createdAt,
        snippet: extractSnippet(
          { input: r.input, events: r.events },
          pattern,
          mode,
          radius,
          full,
        ),
      })),
    };
  },
  {
    name: 'search_workflow_content',
    description:
      'Search within what was actually said in past workflow runs — MR reviews, Task Resolve, work-item resolve (assistant messages, tool calls, tool outputs), not just thread titles. Returns matching runs with a short snippet; use query_workflow_run for the full transcript.',
    schema: searchWorkflowContentSchema,
  },
);

const searchChatContentSchema = z.object({
  pattern: z
    .string()
    .describe(
      'Text to search for within your own past chat messages — not just titles. Matches literal text only, not meaning — if a multi-word phrase finds nothing, retry with a single keyword or a regex OR-pattern (e.g. "hardware|PC") before giving up.',
    ),
  mode: z
    .enum(['substring', 'regex'])
    .optional()
    .describe(
      "'substring' (default, literal text) or 'regex' (case-insensitive POSIX regex). Fuzzy matching isn't supported for content search.",
    ),
  limit: z.number().min(1).max(50).optional().default(20),
  ...snippetControlSchema,
});

const searchChatContent = tool(
  async (
    { pattern, mode, limit, radius, full },
    runtime: ToolRuntime<unknown, ChatToolContext>,
  ) => {
    const userId = runtime.context?.userId;
    if (!userId) {
      logger.warn(
        'search_chat_content called without a userId on this run — dropping it',
      );
      return { error: 'no signed-in user for this run' };
    }

    const rows = await runsDal.searchChatContent({
      pattern,
      mode,
      userId,
      excludeId: runtime.context?.currentThreadId,
      limit,
    });
    return {
      results: rows.map((r) => ({
        threadId: r.threadId,
        runId: r.runId,
        title: r.title,
        created_at: r.createdAt,
        snippet: extractSnippet(
          { input: r.input, events: r.events },
          pattern,
          mode,
          radius,
          full,
        ),
      })),
    };
  },
  {
    name: 'search_chat_content',
    description:
      "Search within what was actually said in your own past chat conversations, not just titles. Returns matching runs with a short snippet. Never returns another user's conversations.",
    schema: searchChatContentSchema,
  },
);

const analyticsWindowSchema = {
  kind: z
    .enum(Object.values(RunKind) as [RunKind, ...RunKind[]])
    .describe('Which workflow to report on.'),
  since: z
    .union([z.iso.date(), z.iso.datetime({ offset: true })])
    .optional()
    .describe(
      'ISO 8601 date or datetime for the start of the window. Omit for the last 30 days, the same window the analytics dashboard uses.',
    ),
};

const getRunAnalytics = tool(
  ({ kind, since }) =>
    analyticsService.getOverview({
      kind,
      since: since ? new Date(since) : undefined,
    }),
  {
    name: 'get_run_analytics',
    description:
      'Aggregate stats for one workflow over a time window: run count, success count, failures by error kind, duration percentiles, average LLM/tool calls, average tokens and context size per run, queue wait. Counts finished runs only (succeeded or failed), not queued or running ones. Durations are milliseconds; success rate is successful / total.',
    schema: z.object(analyticsWindowSchema),
  },
);

const getRunAnalyticsByRepo = tool(
  ({ kind, since, projectId, limit, offset }) =>
    analyticsService.getByRepo({
      kind,
      since: since ? new Date(since) : undefined,
      projectId,
      limit,
      offset,
    }),
  {
    name: 'get_run_analytics_by_repo',
    description:
      'Per-repo breakdown for one workflow over a time window: total and failed runs, thread count, average duration and runs per thread. Paginated; total is the number of repos.',
    schema: z.object({
      ...analyticsWindowSchema,
      projectId: z
        .string()
        .optional()
        .describe('Repo path (e.g. group/repo) to report on just that repo.'),
      limit: z.number().min(1).max(100).optional().default(25),
      offset: z.number().min(0).optional().default(0),
    }),
  },
);

const getRunTrend = tool(
  ({ kind, since }) =>
    analyticsService.getTrend(kind, since ? new Date(since) : undefined),
  {
    name: 'get_run_trend',
    description:
      'Day-by-day series for one workflow over a time window: runs, success rate, failures by error kind, average duration and waits. Days with no runs are omitted.',
    schema: z.object(analyticsWindowSchema),
  },
);

const getUsageTotals = tool(() => analyticsService.getUsage(), {
  name: 'get_usage_totals',
  description:
    'All-time totals: users, MR reviews, chats, project memories and personal memories.',
  schema: z.object({}),
});

// Read by needsToolApproval in agent.ts — every tool here that starts or changes work must be approved by the user first.
const requiresApproval = { requiresApproval: true };

// Service-layer AppErrors (not found, already cancelled, bad repo URL) are answers the model should relay, not crashes.
async function asToolResult<T>(fn: () => Promise<T>) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof AppError) return { error: err.message };
    throw err;
  }
}

function isValidTimeZone(timeZone: string) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

function zonedOffsetMs(instant: number, timeZone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .formatToParts(instant)
      .map((p) => [p.type, Number(p.value)]),
  );
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  return asUtc - instant;
}

// The schedules API takes a UTC instant the browser already converted; the model gets wall-clock time instead so it never does tz arithmetic itself.
function localToUtc(local: string, timeZone: string): Date {
  const [date, time] = local.split('T');
  const [y, mo, d] = date.split('-').map(Number);
  const [h, mi] = time.split(':').map(Number);
  const wallAsUtc = Date.UTC(y, mo - 1, d, h, mi);
  const firstGuess = wallAsUtc - zonedOffsetMs(wallAsUtc, timeZone);
  // Second pass corrects a guess that landed on the other side of a DST transition.
  return new Date(wallAsUtc - zonedOffsetMs(firstGuess, timeZone));
}

const localDateTimeSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/)
  .describe(
    'Local wall-clock time in the schedule timezone, "YYYY-MM-DDTHH:mm" — not UTC, no offset.',
  );

const timeSchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
  .describe('24-hour local time, "HH:mm".');

const recurrenceSchema = z.discriminatedUnion('freq', [
  z.object({ freq: z.literal('daily'), time: timeSchema }),
  z.object({
    freq: z.literal('weekly'),
    time: timeSchema,
    daysOfWeek: z
      .array(z.number().int().min(0).max(6))
      .min(1)
      .describe('0 = Sunday … 6 = Saturday.'),
  }),
  z.object({
    freq: z.literal('monthly'),
    time: timeSchema,
    dayOfMonth: z.number().int().min(1).max(28),
  }),
]);

const scheduleFieldsSchema = z.object({
  title: z.string().min(1).max(200),
  prompt: z
    .string()
    .min(1)
    .max(20_000)
    .describe('The task the agent will carry out in the repo on each run.'),
  timezone: z
    .string()
    .min(1)
    .max(100)
    .refine(isValidTimeZone, 'Not a valid IANA timezone')
    .describe(
      "IANA timezone (e.g. Europe/Rome) the times are in. Use the user's timezone from the current-time line unless they name another.",
    ),
  scheduledFor: localDateTimeSchema
    .optional()
    .describe(
      'One-time schedule: when it fires, as local "YYYY-MM-DDTHH:mm". Give exactly one of scheduledFor or recurrence.',
    ),
  recurrence: recurrenceSchema
    .optional()
    .describe(
      'Recurring schedule cadence. Give exactly one of scheduledFor or recurrence.',
    ),
  endDate: localDateTimeSchema
    .optional()
    .describe('Recurring only: no occurrences after this local date-time.'),
});

type ScheduleFields = z.infer<typeof scheduleFieldsSchema>;

function toServiceBody(fields: ScheduleFields) {
  const { title, prompt, timezone, scheduledFor, recurrence, endDate } = fields;
  if (!scheduledFor === !recurrence) {
    throw new AppError(400, 'Give exactly one of scheduledFor or recurrence');
  }
  if (scheduledFor) {
    if (endDate) {
      throw new AppError(400, 'endDate only applies to recurring schedules');
    }
    const fireAt = localToUtc(scheduledFor, timezone);
    if (fireAt.getTime() <= Date.now()) {
      throw new AppError(400, `scheduledFor ${scheduledFor} is in the past`);
    }
    return { title, prompt, timezone, scheduledFor: fireAt.toISOString() };
  }
  return {
    title,
    prompt,
    timezone,
    recurrence: recurrence!,
    ...(endDate && { endDate: localToUtc(endDate, timezone).toISOString() }),
  };
}

function summarizeSchedule(schedule: TaskSchedule) {
  return {
    id: schedule.id,
    title: schedule.title,
    status: schedule.status,
    provider: schedule.provider,
    project: schedule.project_path,
    recurrence: schedule.recurrence,
    scheduled_for: schedule.recurrence ? undefined : schedule.scheduled_for,
    timezone: schedule.timezone,
    end_date: schedule.end_date,
  };
}

const scheduleIdSchema = z.object({
  id: z.string().describe('Schedule id, from list_schedules.'),
});

const listSchedules = tool(
  async () => {
    const schedules = await schedulesService.list();
    return {
      schedules: schedules.map((s) => ({
        ...summarizeSchedule(s),
        nextRun: s.nextRun,
        repoUrl: s.repoUrl,
      })),
    };
  },
  {
    name: 'list_schedules',
    description:
      'List every Task Resolve schedule (one-time and recurring): status, repo, cadence, timezone and next run. Use get_schedule for one schedule’s prompt and the runs it has spawned.',
    schema: z.object({}),
  },
);

const getSchedule = tool(
  ({ id }) =>
    asToolResult(async () => {
      const schedule = await schedulesService.getById(id);
      return {
        ...summarizeSchedule(schedule),
        prompt: schedule.prompt,
        created_by: schedule.created_by,
        nextRun: schedule.nextRun,
        repoUrl: schedule.repoUrl,
        runs: schedule.runs.map((t) => ({
          threadId: t.id,
          title: t.title,
          status: t.latest_run_status,
          started_at: t.latest_run_started_at,
          completed_at: t.latest_run_completed_at,
        })),
      };
    }),
  {
    name: 'get_schedule',
    description:
      'Inspect one Task Resolve schedule: its prompt, cadence, next run, and the threads its runs created (most recent first). Pass a threadId to query_workflow_thread_runs to dig into a run.',
    schema: scheduleIdSchema,
  },
);

// Built per run around the caller's session, and only for admins — a non-admin's model never sees these tools at all.
function buildAdminScheduleTools(session: Session): DynamicStructuredTool[] {
  const createSchedule = tool(
    ({ repoUrl, ...fields }) =>
      asToolResult(async () =>
        summarizeSchedule(
          await schedulesService.create(
            { ...toServiceBody(fields), repoUrl },
            session,
          ),
        ),
      ),
    {
      name: 'create_schedule',
      description:
        'Create a Task Resolve schedule that runs an agent against a repo with the given prompt, either once at scheduledFor or on a recurrence. Confirm the repo, prompt, timing and timezone with the user before calling.',
      schema: scheduleFieldsSchema.extend({
        repoUrl: z
          .string()
          .min(1)
          .max(2048)
          .describe('Full repo URL, e.g. https://gitlab.com/group/repo.'),
      }),
      metadata: requiresApproval,
    },
  );

  const updateSchedule = tool(
    ({ id, ...fields }) =>
      asToolResult(async () =>
        summarizeSchedule(
          (await schedulesService.update(id, toServiceBody(fields)))!,
        ),
      ),
    {
      name: 'update_schedule',
      description:
        "Replace a schedule's title, prompt, timing and timezone for every future occurrence (the repo can't change). Send the full set of fields, not just the changed ones — call get_schedule first to fill in the rest.",
      schema: scheduleFieldsSchema.extend(scheduleIdSchema.shape),
      metadata: requiresApproval,
    },
  );

  const scheduleAction = (
    name: string,
    description: string,
    action: (id: string) => Promise<TaskSchedule | undefined>,
  ) =>
    tool(
      ({ id }) =>
        asToolResult(async () => summarizeSchedule((await action(id))!)),
      {
        name,
        description,
        schema: scheduleIdSchema,
        metadata: requiresApproval,
      },
    );

  const runScheduleNow = tool(
    ({ id }) =>
      asToolResult(async () => {
        const { thread, run } = await schedulesService.runNow(id);
        return { threadId: thread.id, runId: run.id, status: run.status };
      }),
    {
      name: 'run_schedule_now',
      description:
        "Fire a schedule's task immediately, once, without changing its cadence. Returns the new thread and run ids.",
      schema: scheduleIdSchema,
      metadata: requiresApproval,
    },
  );

  const submitTaskTool = tool(
    (body) =>
      asToolResult(async () => {
        const { thread, run } = await submitTask(body, session);
        return { threadId: thread.id, runId: run.id, status: run.status };
      }),
    {
      name: 'submit_task',
      description:
        'Submit a one-off Task Resolve run right now (no schedule): an agent works the prompt in the repo and may open a merge/pull request. Returns the new thread and run ids — use query_workflow_thread_runs / query_workflow_run to follow it.',
      schema: z.object({
        title: z.string().min(1).max(200),
        repoUrl: z
          .string()
          .min(1)
          .max(2048)
          .describe('Full repo URL, e.g. https://gitlab.com/group/repo.'),
        prompt: z.string().min(1).max(20_000),
      }),
      metadata: requiresApproval,
    },
  );

  return [
    createSchedule,
    updateSchedule,
    scheduleAction(
      'pause_schedule',
      'Pause an active schedule; no occurrences fire until it is resumed.',
      schedulesService.pause,
    ),
    scheduleAction(
      'resume_schedule',
      'Resume a paused schedule.',
      schedulesService.resume,
    ),
    scheduleAction(
      'cancel_schedule',
      'Permanently cancel a schedule. It cannot be resumed afterwards.',
      schedulesService.cancel,
    ),
    runScheduleNow,
    submitTaskTool,
  ];
}

function buildScheduleTools(session?: Session) {
  return [
    listSchedules,
    getSchedule,
    ...(session && isAdmin(session) ? buildAdminScheduleTools(session) : []),
  ];
}

type BuildChatToolsOptions = {
  server: boolean;
  gitlab: boolean;
  github: boolean;
  webSearch: boolean;
  gitlabToken?: string;
  githubToken?: string;
  session?: Session;
};

// Built fresh per run, not a module singleton like the workflows' shared bot connections — the user's token rides as a per-request header, so the MCP client must be constructed and torn down within the run's own lifetime.
export async function buildChatTools({
  server,
  gitlab,
  github,
  webSearch,
  gitlabToken,
  githubToken,
  session,
}: BuildChatToolsOptions): Promise<{
  tools: DynamicStructuredTool[];
  close: () => Promise<void>;
}> {
  // Recall about this user's own conversations — memory and search alike — isn't an optional diagnostics tool, always available, like write_todos.
  const tools: DynamicStructuredTool[] = [
    queryPersonalMemories,
    createPersonalMemory,
    updatePersonalMemory,
    deletePersonalMemory,
    searchChatThreads,
    searchChatContent,
  ];
  let gitlabAdapter: MCPAdapter | null = null;
  let githubAdapter: MCPAdapter | null = null;

  const close = async () => {
    // Must terminate before close(): close() aborts the transport's request signal, which would cancel the DELETE terminateSession() sends.
    try {
      await terminateGitlabSession(gitlabAdapter);
      await gitlabAdapter?.close();
    } finally {
      await githubAdapter?.close();
    }
  };

  // Not configured everywhere (PoC) — skip rather than register tools that can only ever error.
  if (config.supermemory.apiKey && supermemoryProjects.length) {
    tools.push(listProjects, searchProjectHistory, getProjectIssue);
  }

  if (server) {
    tools.push(
      queryProjectMemories,
      queryWorkflowThreads,
      queryWorkflowThreadRuns,
      queryWorkflowRun,
      searchWorkflowContent,
      getRunAnalytics,
      getRunAnalyticsByRepo,
      getRunTrend,
      getUsageTotals,
      ...buildScheduleTools(session),
    );
  }

  // No token → no GitLab client at all, so we never open an unusable connection.
  if (gitlab && gitlabToken) {
    gitlabAdapter = createGitlabMcpAdapter(gitlabToken);

    let gitlabTools: DynamicStructuredTool[];

    try {
      gitlabTools = await gitlabAdapter.listTools();
    } catch (err) {
      // not close(): its getClient() re-runs discovery, retrying the connection that just failed
      await gitlabAdapter.close();
      throw err;
    }

    try {
      assertMcpToolNames(gitlabTools, 'gitlab');
    } catch (err) {
      // buildChatTools throws before returning close(), so the caller can't release this session
      await close();
      throw err;
    }

    tools.push(...throwOnToolError(gitlabTools));
  }

  if (github && githubToken) {
    githubAdapter = createGithubMcpAdapter(
      githubToken,
      'context,repos,issues,pull_requests',
    );

    try {
      const githubTools = assertMcpToolNames(
        await githubAdapter.listTools(),
        'github',
      );
      tools.push(...throwOnToolError(githubTools));
    } catch (err) {
      await close();
      throw err;
    }
  }

  if (webSearch) {
    tools.push(fetchWebPage);
  }

  return { tools, close };
}

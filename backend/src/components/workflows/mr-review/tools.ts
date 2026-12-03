import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BaseMessage, HumanMessage } from '@langchain/core/messages';
import {
  DynamicStructuredTool,
  tool,
  type ToolRuntime,
} from '@langchain/core/tools';
import { createAgent } from 'langchain';
import z from 'zod';

import {
  type AgentPromptEvent,
  GitProvider,
  type SubagentErrorEvent,
} from '#types.js';

import { memoriesDal } from '#components/memories/dal.js';
import { createMemoryCandidateTool } from '#components/memories/tool.js';
import { gitService } from '#components/repositories/service.js';
import { githubMcp } from '#components/workflows/github-mcp.js';
import { gitlabMcp } from '#components/workflows/gitlab-mcp.js';
import {
  contextUsageMiddleware,
  duplicateCallGuardMiddleware,
  llmBackendLimiterMiddleware,
  modelRetryMiddleware,
  noToolCallGuardMiddleware,
  toolOutputCapMiddleware,
  trailingQuestionGuardMiddleware,
} from '#components/workflows/middlewares/index.js';
import {
  createTranslateState,
  translateChunk,
} from '#components/workflows/stream-translator.js';
import type {
  VerifierAgentConfigurable,
  WorkflowConfigurable,
} from './state.js';

import { createBm25Index, parseQuery } from '#utils/bm25.js';
import { config, llms } from '#utils/config.js';
import {
  type DiffLineMap,
  parseDiffLineMap,
  validateSidedPosition,
} from '#utils/diff.js';
import {
  findRepeatedText,
  generationLoopReason,
  IDLE_TOOL_CALL_MS,
  REPEATED_TEXT_THRESHOLD,
} from '#utils/generation-loop.js';
import {
  createPullRequestReview,
  fetchPullRequestFilePatch,
  fetchReviewThreadTarget,
  replyToReviewComment,
  setReviewThreadResolved,
} from '#utils/github.js';
import { mcpToolFilter, mcpToolName, messageContent } from '#utils/helpers.js';
import { buildChatModel } from '#utils/llm.js';
import { logger } from '#utils/logger.js';
import { resolveWithinWorktree } from '#utils/worktree-path.js';

// fileURLToPath (not URL.pathname) — on Windows the latter yields "/D:/...", which resolve() mangles into a doubled drive prefix ("D:\D:\...").
const skillsPath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../skills',
);

type GitToolRuntime = ToolRuntime<unknown, unknown> & {
  configurable?: Partial<WorkflowConfigurable>;
};

const CODE_REVIEW_SKILL = 'code-review';
const fragmentsPath = join(skillsPath, CODE_REVIEW_SKILL, 'fragments');

// Steps that name host tools; `{variant}` picks local git or the host's own diff, depending on whether the branch survived.
const FRAGMENT_FILES = {
  '{{EXISTING_STATE_STEP}}': 'existing-state',
  '{{CHANGED_FILES_STEP}}': 'changed-files-{variant}',
  '{{DIFF_STEP}}': 'diff-{variant}',
  '{{COMMENT_STEP}}': 'comments',
  '{{RESOLVE_STEP}}': 'resolve',
  '{{APPROVE_STEP}}': 'approve',
};

const loadSkill = tool(
  async ({ path: skillPath }, runtime: GitToolRuntime) => {
    try {
      let content = await readFile(
        join(skillsPath, skillPath, `${skillPath}.md`),
        'utf-8',
      );

      if (skillPath === CODE_REVIEW_SKILL) {
        const { host, revived = false } =
          runtime.configurable as WorkflowConfigurable;
        const providerPath = join(fragmentsPath, host.provider);
        const variant = revived ? 'revived' : 'local';
        const fragments = await Promise.all(
          Object.entries(FRAGMENT_FILES).map(async ([placeholder, file]) => {
            const path = join(
              providerPath,
              `${file.replace('{variant}', variant)}.md`,
            );
            return [placeholder, (await readFile(path, 'utf-8')).trim()];
          }),
        );

        for (const [placeholder, fragment] of fragments) {
          content = content.replace(placeholder, fragment);
        }
        content = content
          .replaceAll('{{HOST}}', host.name)
          .replaceAll('{{CODE_CHANGE_REQUEST}}', host.codeChangeRequestName)
          .replaceAll('{{BOT_USERNAME}}', config[host.provider].username);
      }

      return { content };
    } catch (err) {
      logger.error({ err }, `Error loading skill from path ${skillPath}`);

      return {
        error: `Skill not found: ${skillPath}. Available skills: ${CODE_REVIEW_SKILL}`,
      };
    }
  },
  {
    name: 'load_skill',
    description: `Load step-by-step workflow instructions from a skill file. Call this first when you need guidance on how to perform a specific workflow. Available skills: ${CODE_REVIEW_SKILL}`,
    schema: z.object({
      path: z
        .string()
        .describe(
          `Skill path without .md extension, e.g. "${CODE_REVIEW_SKILL}"`,
        ),
    }),
  },
);

const createMemoryCandidate = createMemoryCandidateTool<WorkflowConfigurable>({
  description:
    'Flag a durable, repo-specific fact worth remembering for future reviews of this repository — a coding convention, a recurring false positive, a team preference surfaced in discussion, or an architectural decision.',
  buildSource: (configurable) => ({
    workflow: 'code-review',
    codeChangeRequestNumber: configurable.codeChangeRequestNumber ?? '',
  }),
});

const MEMORY_SEARCH_MATCHES = 5;

// The system prompt inlines only what fits its budget; this reads the rest by exact title or keywords.
const searchProjectMemories = tool(
  async ({ query }, runtime: GitToolRuntime) => {
    const memories = await memoriesDal.listByProject(
      runtime.configurable?.repoKey ?? '',
    );
    const found = new Map<string, (typeof memories)[number]>();

    // Titles often contain commas and brackets, so match whole titles before parseQuery splits and strips the rest.
    let rest = (
      Array.isArray(query) ? query.join(',') : (query ?? '')
    ).toLowerCase();
    for (const m of memories) {
      const title = m.title.toLowerCase();
      if (!rest.includes(title)) continue;
      found.set(m.id, m);
      rest = rest.replace(title, '');
    }

    const items = parseQuery(rest);
    if (!found.size && !items.length) {
      throw new Error(
        'search_project_memories needs memory titles or keywords as one comma-separated string.',
      );
    }

    const search = createBm25Index(memories, (m) => ({
      title: m.title,
      body: m.content,
    }));
    for (const item of items) {
      for (const m of search(item, MEMORY_SEARCH_MATCHES)) found.set(m.id, m);
    }

    if (!found.size) {
      throw new Error(
        `No project memory matched ${items.map((i) => `"${i}"`).join(', ')}. Try different keywords.`,
      );
    }

    return [...found.values()]
      .map((m) => `[${m.category}] ${m.title}: ${m.content}`)
      .join('\n\n');
  },
  {
    name: 'search_project_memories',
    description:
      "Read this repository's stored review memories that aren't shown in full in the system prompt. Pass exact titles from the memory index and/or keywords for the area you're reviewing, as one comma-separated string.",
    schema: z.object({
      // Array-tolerant so a malformed call from a local model reaches the friendly error above instead of a schema failure.
      query: z
        .union([z.string(), z.array(z.string())])
        .optional()
        .describe(
          'Comma-separated memory titles or keywords, e.g. "Use shared date helpers, i18n keys"',
        ),
    }),
  },
);

// base = merge-base(source, target) unless overridden, head = source: the net change of the MR, not the moving target branch.
async function diffRange(
  config: WorkflowConfigurable,
  input: { base?: string },
  signal?: AbortSignal,
) {
  const path = config.worktreePath;
  const head = config.sourceBranch;
  const mergeBase = await gitService.mergeBase(
    path,
    head,
    config.targetBranch,
    signal,
  );
  if (!input.base) return { path, base: mergeBase, head };

  // Diffing from the old head would also show what target-branch merges brought in, so compare the MR's own patch then and now instead.
  const oldMergeBase = await gitService.mergeBase(
    path,
    input.base,
    config.targetBranch,
    signal,
  );
  const [then, now] = await Promise.all([
    gitService.diff(path, oldMergeBase, input.base, signal),
    gitService.diff(path, mergeBase, head, signal),
  ]);
  const before = patchesByFile(then);
  const mrPaths = [...patchesByFile(now)]
    .filter(([file, patch]) => before.get(file) !== patch)
    .map(([file]) => file);
  return { path, base: mergeBase, head, mrPaths };
}

// Keyed by new path; index lines and hunk line numbers are dropped so a target-branch edit elsewhere in the file doesn't count as a change.
function patchesByFile(diff: string): Map<string, string> {
  return new Map(
    diff
      .split(/(?=^diff --git )/m)
      .filter(Boolean)
      .map((fileDiff) => [
        fileDiff.match(/^diff --git a\/.+ b\/(.+)$/m)?.[1] ?? '',
        fileDiff.replace(/^index .*\n/m, '').replace(/^@@ [^@]* @@/gm, '@@'),
      ]),
  );
}

const diffRangeSchema = z.object({
  base: z
    .string()
    .optional()
    .describe(
      "Optional prior version's head_commit_sha (list_merge_request_versions) to scope the result to what changed since that round: only files whose change in this MR differs from that version, each with its full current patch. Target-branch merges since then are left out.",
    ),
});

const gitChangedFiles = tool(
  async (input, runtime: GitToolRuntime) => {
    try {
      const { path, base, head, mrPaths } = await diffRange(
        runtime.configurable as WorkflowConfigurable,
        input,
        runtime.signal,
      );
      return {
        files: await gitService.changedFiles(
          path,
          base,
          head,
          runtime.signal,
          mrPaths,
        ),
      };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  },
  {
    name: 'git_changed_files',
    description:
      'The authoritative list of files this MR changes (name + status), diffed against the merge-base with the target branch. Start here to scope the change.',
    schema: diffRangeSchema,
  },
);

// Full-MR diffs can be tens of thousands of lines (lockfiles, generated code) — cap and let git_file_diff cover whatever gets cut.
const MAX_DIFF_LINES = 2000;

// Splits on `diff --git` boundaries so the cap never lands mid-hunk; the first file is always kept even if it alone exceeds the cap.
function capDiffByFile(
  diff: string,
  maxLines: number,
): { diff: string; omittedFiles: string[] } {
  const fileDiffs = diff.split(/(?=^diff --git )/m).filter(Boolean);
  const kept: string[] = [];
  const omittedFiles: string[] = [];
  let lineCount = 0;

  for (const fileDiff of fileDiffs) {
    const path =
      fileDiff.match(/^diff --git a\/.+ b\/(.+)$/m)?.[1] ?? 'unknown file';
    const lines = fileDiff.split('\n').length;

    if (kept.length > 0 && lineCount + lines > maxLines) {
      omittedFiles.push(path);
      continue;
    }
    if (kept.length === 0 && lines > maxLines) {
      // This one file alone blows the cap — keep a line-level preview of it and still flag it for git_file_diff.
      kept.push(fileDiff.split('\n').slice(0, maxLines).join('\n'));
      omittedFiles.push(path);
      lineCount = maxLines;
      continue;
    }

    kept.push(fileDiff);
    lineCount += lines;
  }

  return { diff: kept.join(''), omittedFiles };
}

const gitDiff = tool(
  async (input, runtime: GitToolRuntime) => {
    try {
      const { path, base, head, mrPaths } = await diffRange(
        runtime.configurable as WorkflowConfigurable,
        input,
        runtime.signal,
      );
      const fullDiff = await gitService.diff(
        path,
        base,
        head,
        runtime.signal,
        mrPaths,
      );
      const { diff, omittedFiles } = capDiffByFile(fullDiff, MAX_DIFF_LINES);

      return omittedFiles.length
        ? {
            diff,
            truncated: `Capped at ${MAX_DIFF_LINES} lines — call git_file_diff for the full diff of: ${omittedFiles.join(', ')}.`,
          }
        : { diff };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  },
  {
    name: 'git_diff',
    description:
      "The MR's full patch, diffed against the merge-base with the target branch (net change, not per-commit), capped at large sizes. A capped result names the files it had to leave out — fetch those individually with git_file_diff instead of retrying git_diff. Read surrounding code with the filesystem tools for context the patch omits — callers, callees, shared helpers.",
    schema: diffRangeSchema,
  },
);

const gitFileDiff = tool(
  async (input, runtime: GitToolRuntime) => {
    try {
      const { path, base, head, mrPaths } = await diffRange(
        runtime.configurable as WorkflowConfigurable,
        input,
        runtime.signal,
      );
      const diff =
        mrPaths && !mrPaths.includes(input.path)
          ? ''
          : await gitService.fileDiff(
              path,
              base,
              head,
              input.path,
              runtime.signal,
            );
      return diff
        ? { diff }
        : {
            diff,
            hint: "No changes to review for this file: either this MR doesn't change it (a target-branch merge did), or with base set, its change is the same as in that version. Don't call this again.",
          };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  },
  {
    name: 'git_file_diff',
    description:
      "One file's patch, diffed against the merge-base with the target branch. Use this for a file git_diff's truncated notice named, or to re-check a single file's change without re-fetching the whole MR.",
    schema: diffRangeSchema.extend({
      path: z
        .string()
        .describe(
          'File path relative to the repo root, from git_changed_files or a git_diff truncated notice',
        ),
    }),
  },
);

function worktreeOf(runtime: GitToolRuntime): string {
  return (runtime.configurable as WorkflowConfigurable).worktreePath;
}

const MAX_READ_LINES = 300;

const readTextFile = tool(
  async ({ path, offset, limit }, runtime: GitToolRuntime) => {
    try {
      const abs = await resolveWithinWorktree(worktreeOf(runtime), path);
      const raw = await readFile(abs, 'utf-8');
      const lines = raw.split('\n');
      if (offset == null && limit == null && lines.length <= MAX_READ_LINES) {
        return { content: raw };
      }

      // Windowed (or capped) read: number lines so they line up with git_grep's file:line matches.
      const start = Math.max((offset ?? 1) - 1, 0);
      const requestedEnd = limit != null ? start + limit : lines.length;
      const end = Math.min(requestedEnd, start + MAX_READ_LINES);
      const content = lines
        .slice(start, end)
        .map((line, i) => `${start + i + 1}\t${line}`)
        .join('\n');

      return end < requestedEnd
        ? {
            content,
            truncated: `Capped at ${MAX_READ_LINES} lines — call again with offset: ${end + 1} to continue.`,
          }
        : { content };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  },
  {
    name: 'read_text_file',
    description:
      'Read a UTF-8 text file from the checked-out worktree, path relative to the repo root (e.g. "src/api.ts"). Read the code around a change — callers, callees, shared helpers — that the diff alone omits. Run git_grep first and pass its file:line match as offset — do not read a whole file unscoped unless you already know it\'s short. Reads over 300 lines come back capped — page through with offset.',
    schema: z.object({
      path: z.string().describe('File path relative to the repo root'),
      offset: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          '1-indexed line to start reading from (e.g. a git_grep match); omit to read from the top',
        ),
      limit: z
        .number()
        .int()
        .positive()
        .optional()
        .describe('Max lines to read from offset; omit to read to the end'),
    }),
  },
);

const readMultipleFiles = tool(
  async ({ paths }, runtime: GitToolRuntime) => {
    const root = worktreeOf(runtime);
    const files = await Promise.all(
      paths.map(async (path) => {
        try {
          const abs = await resolveWithinWorktree(root, path);
          const raw = await readFile(abs, 'utf-8');
          const lines = raw.split('\n');
          if (lines.length <= MAX_READ_LINES) return { path, content: raw };

          // Windowed from the top, numbered so it lines up with git_grep's file:line matches — same convention as read_text_file.
          const content = lines
            .slice(0, MAX_READ_LINES)
            .map((line, i) => `${i + 1}\t${line}`)
            .join('\n');

          return {
            path,
            content,
            truncated: `Capped at ${MAX_READ_LINES} lines — call read_text_file on this path with offset: ${MAX_READ_LINES + 1} to continue.`,
          };
        } catch (err) {
          return {
            path,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    );
    return { files };
  },
  {
    name: 'read_multiple_files',
    description:
      "Read several text files at once, each path relative to the repo root. Prefer this over repeated read_text_file calls when tracing one change across files (a helper plus its callers) — git_grep is how you find those files in the first place. Each file over 300 lines comes back capped from the top — page through a specific one with read_text_file's offset instead.",
    schema: z.object({
      paths: z
        .array(z.string())
        .describe('File paths relative to the repo root'),
    }),
  },
);

const MAX_TREE_DEPTH = 4;

type DirNode = { path: string; type: 'dir' | 'file'; children?: DirNode[] };

async function listDir(
  root: string,
  rel: string,
  depth: number,
): Promise<DirNode[]> {
  const abs = await resolveWithinWorktree(root, rel || '.');
  const entries = await readdir(abs, { withFileTypes: true });
  const nodes: DirNode[] = [];

  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === '.git') continue;
    const childRel = rel
      ? `${rel.replace(/\/$/, '')}/${entry.name}`
      : entry.name;
    const isDir = entry.isDirectory();
    const node: DirNode = { path: childRel, type: isDir ? 'dir' : 'file' };
    if (isDir && depth > 1)
      node.children = await listDir(root, childRel, depth - 1);
    nodes.push(node);
  }

  return nodes;
}

const listDirectory = tool(
  async ({ path = '.', depth = 1 }, runtime: GitToolRuntime) => {
    try {
      const clampedDepth = Math.min(Math.max(depth, 1), MAX_TREE_DEPTH);
      const entries = await listDir(
        worktreeOf(runtime),
        path === '.' ? '' : path,
        clampedDepth,
      );
      return { entries };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  },
  {
    name: 'list_directory',
    description:
      'List a directory in the worktree, path relative to the repo root ("." for the root). Set depth 1–4 (default 1) to recurse. Orient yourself in the repo layout before reading files.',
    schema: z.object({
      path: z
        .string()
        .default('.')
        .describe('Directory relative to the repo root; "." for the root'),
      depth: z
        .number()
        .int()
        .optional()
        .describe('Recursion depth, 1–4 (default 1)'),
    }),
  },
);

// A broad pattern (common identifier, short string) can return thousands of matches — cap and push the model to narrow instead of reading past it.
const MAX_GREP_LINES = 500;

const gitGrep = tool(
  async ({ pattern, path, context, fixed }, runtime: GitToolRuntime) => {
    try {
      const output = await gitService.grep(
        worktreeOf(runtime),
        pattern,
        path,
        context,
        runtime.signal,
        fixed,
      );
      if (!output) return { matches: 'No matches.' };

      const lines = output.split('\n');
      if (lines.length <= MAX_GREP_LINES) return { matches: output };

      return {
        matches: lines.slice(0, MAX_GREP_LINES).join('\n'),
        truncated: `Capped at ${MAX_GREP_LINES} lines — narrow with path or a more specific pattern instead of reading past this.`,
      };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  },
  {
    name: 'git_grep',
    description:
      "Search file contents across the worktree (git grep), returning file:line:text matches, capped at large result sets. This is how you find where something is used or defined — callers of a changed function, other references to a changed symbol, similar patterns elsewhere. Start here before reading a file cold; feed a match's line number into read_text_file's offset instead of reading the whole file. A capped result is a signal to narrow with path or a more specific pattern, not to page through.",
    schema: z.object({
      pattern: z
        .string()
        .describe(
          'Text or POSIX extended regex (ERE) to search for. In ERE, "(", ")", "|", "+", "?", "{" and "}" are special — escape them with a backslash to match them literally. If unsure, or copying an exact snippet from source, set fixed: true instead of hand-escaping it.',
        ),
      path: z
        .string()
        .optional()
        .describe(
          'Optional pathspec (file or dir) to scope the search, relative to the repo root. A directory recurses into every file beneath it, so an uncapped result already covers its children — re-running the same pattern scoped to one of those children returns nothing new.',
        ),
      context: z
        .number()
        .int()
        .min(0)
        .max(20)
        .optional()
        .describe(
          'Lines of context to include before/after each match (git grep -C); omit for match lines only',
        ),
      fixed: z
        .boolean()
        .optional()
        .describe(
          'Set true to match pattern as literal text (git grep --fixed-strings) instead of a regex. Use this for an exact snippet copied from source; leave unset only for genuine regex features like alternation ("useState|useEffect") or anchors ("^import").',
        ),
    }),
  },
);

const VERIFIER_SYSTEM_PROMPT =
  `You verify whether one specific file's change in a merge request is safe. ` +
  `You are given the file path and its diff — do not re-fetch it. Read ` +
  `surrounding code with your tools (callers, callees, shared helpers) to ` +
  `judge whether the change is correct and safe, the same way a careful ` +
  `reviewer would before approving it.\n\n` +
  `Report back only concrete findings: for each concern, state what's wrong, ` +
  `the evidence (file/line, call site), and why it matters. If nothing is ` +
  `wrong, say so plainly — do not invent hedges or speculative concerns to ` +
  `have something to report.`;

const VERIFIER_TOOLS = [
  gitGrep,
  readTextFile,
  readMultipleFiles,
  listDirectory,
];

type CompiledVerifier = ReturnType<typeof createAgent>;

// Bounded by config.llms x reasoning (2) — no eviction needed, same as the reviewer agent's own cache.
const verifierCache = new Map<string, CompiledVerifier>();

function buildVerifier(model: string, reasoning: boolean): CompiledVerifier {
  const modelConfig = llms.find((m) => m.model === model);

  if (!modelConfig) {
    throw new Error(`Unknown model: ${model}`);
  }

  const messageTokenCache = new WeakMap();

  return createAgent({
    model: buildChatModel(modelConfig, reasoning, {
      presencePenalty: config.generation.agentPresencePenalty,
    }),
    tools: VERIFIER_TOOLS,
    systemPrompt: VERIFIER_SYSTEM_PROMPT,
    // Same relative ordering as the reviewer agent's middleware stack (agent.ts): toolOutputCap outermost of the wrapToolCall group, duplicateCallGuard before noToolCallGuard, contextUsage/llmBackendLimiter innermost.
    middleware: [
      modelRetryMiddleware({ maxRetries: 3 }),
      toolOutputCapMiddleware(),
      duplicateCallGuardMiddleware({
        readToolNames: new Set(VERIFIER_TOOLS.map((t) => t.name)),
      }),
      noToolCallGuardMiddleware({
        message:
          "You're concluding without having called a single tool. If the " +
          'change is genuinely trivial enough to judge from the diff alone, ' +
          'say so — otherwise investigate before reporting.',
      }),
      trailingQuestionGuardMiddleware(),
      contextUsageMiddleware(modelConfig, messageTokenCache),
      llmBackendLimiterMiddleware(modelConfig),
    ],
  });
}

function getVerifier(model: string, reasoning: boolean): CompiledVerifier {
  const key = `${model}:${reasoning}`;
  let verifier = verifierCache.get(key);
  if (!verifier) {
    verifier = buildVerifier(model, reasoning);
    verifierCache.set(key, verifier);
  }
  return verifier;
}

const spawnSubagent = tool(
  async ({ path, diff, instructions }, runtime: GitToolRuntime) => {
    // Scoped to this call — a loop detected below aborts only this subagent, not the run.
    const subagentController = new AbortController();
    // Manual relay, not AbortSignal.any(runtime.signal, ...) — that pins a listener on the long-lived run signal until the run ends.
    const onRunAbort = () => subagentController.abort(runtime.signal!.reason);
    runtime.signal?.addEventListener('abort', onRunAbort, { once: true });
    try {
      const { model, reasoning, worktreePath } =
        runtime.configurable as WorkflowConfigurable;
      const verifier = getVerifier(model, reasoning);
      const task = [
        `File: ${path}`,
        `Diff:\n${diff}`,
        instructions && `Specific concern to focus on: ${instructions}`,
      ]
        .filter(Boolean)
        .join('\n\n');

      runtime.writer?.({
        event: 'agent_prompt',
        data: {
          id: crypto.randomUUID(),
          systemPrompt: VERIFIER_SYSTEM_PROMPT,
          humanMessage: task,
          subagentId: runtime.toolCallId,
          timestamp: Date.now(),
        },
      } satisfies AgentPromptEvent);

      const stream = await verifier.stream(
        { messages: [new HumanMessage(task)] },
        {
          signal: subagentController.signal,
          // Ambient callback inheritance (Node's AsyncLocalStorage) would otherwise leak the Verifier's raw tool/message activity into the main agent's own 'tools'/'messages' streams, untagged — we re-translate and re-tag them ourselves below instead.
          callbacks: [],
          streamMode: ['messages', 'tools', 'custom', 'values'],
          configurable: {
            worktreePath,
            subagentId: runtime.toolCallId,
            toolCallCounts: new Map(),
            toolErrorCounts: new Map(),
            trailingQuestionNudged: { nudged: false },
            toolCallMade: { called: false },
            noToolCallNudged: { nudged: false },
          } satisfies VerifierAgentConfigurable,
        },
      );

      // No lc_source-tagged internal calls exist in the Verifier's own middleware stack (it drops summarizeContext/commentCritic/extractProjectMemory), so nothing to recognize here.
      const translateState = createTranslateState();
      let lastState: { messages: BaseMessage[] } | undefined;
      // Local mirror of runs/service.ts's watchdog, scoped to just this call's messages.
      const messageContents = new Map<
        string,
        { content: string; reasoningContent: string }
      >();
      let lastProgressAt = Date.now();
      for await (const [mode, chunk] of stream) {
        if (mode === 'values') {
          lastState = chunk as { messages: BaseMessage[] };
          continue;
        }

        for (const event of translateChunk(
          mode,
          chunk,
          translateState,
          new Set(),
          runtime.toolCallId,
        )) {
          runtime.writer?.(event);

          if (event.event === 'tool_input') lastProgressAt = Date.now();

          if (event.event === 'message') {
            const existing = messageContents.get(event.data.id) ?? {
              content: '',
              reasoningContent: '',
            };
            const updated = {
              content: existing.content + event.data.content,
              reasoningContent:
                existing.reasoningContent + event.data.reasoningContent,
            };
            messageContents.set(event.data.id, updated);

            if (Date.now() - lastProgressAt >= IDLE_TOOL_CALL_MS) {
              // A loop can play out entirely inside the reasoning stream, so both fields need the same scan.
              const repeated =
                findRepeatedText(updated.content, REPEATED_TEXT_THRESHOLD) ??
                findRepeatedText(
                  updated.reasoningContent,
                  REPEATED_TEXT_THRESHOLD,
                );
              if (repeated) {
                subagentController.abort(
                  new DOMException(
                    generationLoopReason(repeated),
                    'GenerationLoopError',
                  ),
                );
              }
            }
          }
        }
      }

      const last = lastState?.messages[lastState.messages.length - 1];
      return { findings: last ? messageContent(last.content) : '' };
    } catch (err) {
      const error = subagentController.signal.aborted
        ? (subagentController.signal.reason as DOMException).message
        : err instanceof Error
          ? err.message
          : String(err);
      runtime.writer?.({
        event: 'subagent_error',
        data: {
          id: crypto.randomUUID(),
          error,
          subagentId: runtime.toolCallId,
          timestamp: Date.now(),
        },
      } satisfies SubagentErrorEvent);
      return { error };
    } finally {
      runtime.signal?.removeEventListener('abort', onRunAbort);
    }
  },
  {
    name: 'spawn_subagent',
    description:
      "Spawn an isolated verifier for one file's change, so its investigation " +
      "(reading callers, related files, etc.) doesn't fill your own context. " +
      'Give it the file path and its diff — already fetched, do not re-fetch ' +
      'it — and it returns findings only. It cannot post comments or see ' +
      'other files; fold its findings into your own review. Depth-capped: it ' +
      'cannot spawn further sub-agents itself.',
    schema: z.object({
      path: z.string().describe('File path relative to the repo root'),
      diff: z
        .string()
        .describe("The file's diff, already fetched — do not re-fetch it"),
      instructions: z
        .string()
        .optional()
        .describe('Optional specific concern to focus the check on'),
    }),
  },
);

async function diffLineMapFor(
  configurable: Partial<WorkflowConfigurable>,
  path: string,
  signal?: AbortSignal,
): Promise<DiffLineMap | null | undefined> {
  const cached = configurable.diffLineMapCache?.get(path);
  if (cached) return cached;

  const {
    worktreePath,
    sourceBranch,
    targetBranch,
    revived,
    projectPath,
    codeChangeRequestNumber,
  } = configurable;
  let diff = '';

  if (!revived && worktreePath && sourceBranch && targetBranch) {
    try {
      const base = await gitService.mergeBase(
        worktreePath,
        sourceBranch,
        targetBranch,
        signal,
      );
      diff = await gitService.fileDiff(
        worktreePath,
        base,
        sourceBranch,
        path,
        signal,
      );
      if (!diff.trim()) return null;
    } catch (err) {
      logger.error(
        { err, path },
        'submit_review local diff for position validation failed — falling back to GitHub',
      );
    }
  }

  // A revived retry's branch is gone, so its diff only exists on GitHub.
  if (!diff.trim() && projectPath && codeChangeRequestNumber) {
    try {
      const patch = await fetchPullRequestFilePatch(
        projectPath,
        codeChangeRequestNumber,
        path,
        signal,
      );
      if (patch === null) return null;
      diff = patch ?? '';
    } catch (err) {
      logger.error(
        { err, path },
        'submit_review failed to fetch the file diff from GitHub — skipping position validation for this comment',
      );
    }
  }

  if (!diff.trim()) return undefined;
  const map = parseDiffLineMap(diff);
  configurable.diffLineMapCache?.set(path, map);
  return map;
}

const side = z
  .enum(['LEFT', 'RIGHT'])
  .describe(
    '"RIGHT" for added or unchanged lines, "LEFT" for removed lines — the side of the diff `line` is on',
  );

const submitReview = tool(
  async ({ event, body, comments, replies }, runtime: GitToolRuntime) => {
    const configurable = runtime.configurable ?? {};
    const { projectPath, codeChangeRequestNumber } = configurable;
    if (!projectPath || !codeChangeRequestNumber)
      return { error: 'No pull request in this run.' };

    const hasBody = !!body?.trim();
    if (event === 'COMMENT' && !comments.length && !replies.length && !hasBody)
      return {
        submitted: false,
        reason:
          "Nothing to submit: a COMMENT review needs at least one comment or reply. With nothing to say, don't submit.",
      };

    const invalid: { path: string; line: number; error: string }[] = [];
    for (const c of comments) {
      const map = await diffLineMapFor(configurable, c.path, runtime.signal);
      if (map === null) {
        invalid.push({
          path: c.path,
          line: c.line,
          error: `${c.path} has no changes in this pull request's diff, so a comment can't be anchored to it. Check the path against the PR's changed files; if the finding really is about a file the PR doesn't change, still post it: anchor it on the changed line that causes it and name the other file in the body.`,
        });
        continue;
      }
      if (!map) {
        logger.warn(
          { path: c.path },
          'submit_review has no diff line map — comment goes to GitHub unchecked',
        );
        continue;
      }
      const verdict = validateSidedPosition(map, {
        line: c.line,
        side: c.side,
        startLine: c.startLine,
        startSide: c.startSide,
      });
      if (verdict.error)
        invalid.push({ path: c.path, line: c.line, error: verdict.error });
    }
    if (invalid.length)
      return {
        error: `${invalid.length} comment(s) aren't on a line of the diff, so nothing was posted. Re-read the diff for those lines and submit again with every comment.`,
        invalid,
      };

    if (config.mock.workflow)
      return {
        review: { state: event },
        commentsPosted: comments.length,
        repliesPosted: replies.length,
      };

    // Replies alone don't need a review; GitHub rejects a COMMENT review with nothing in it.
    const needsReview = comments.length > 0 || hasBody || event !== 'COMMENT';
    let review: { id: number; state: string } | undefined;
    if (needsReview) {
      const { worktreePath, sourceBranch, revived } = configurable;
      // Anchors the comments to the commit their lines were checked against, even if the branch moved since.
      const commitId =
        !revived && worktreePath && sourceBranch
          ? await gitService
              .revParse(worktreePath, sourceBranch, runtime.signal)
              .catch(() => undefined)
          : undefined;
      try {
        review = await createPullRequestReview(
          projectPath,
          codeChangeRequestNumber,
          {
            event,
            ...(hasBody && { body }),
            ...(commitId && { commit_id: commitId }),
            comments: comments.map((c) => ({
              path: c.path,
              body: c.body,
              line: c.line,
              side: c.side,
              ...(c.startLine != null && {
                start_line: c.startLine,
                start_side: c.startSide ?? c.side,
              }),
            })),
          },
        );
      } catch (err) {
        return {
          error: `The review wasn't posted, and neither were its comments or replies: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    const repliesFailed: { commentId: number; error: string }[] = [];
    for (const r of replies) {
      try {
        await replyToReviewComment(
          projectPath,
          codeChangeRequestNumber,
          r.commentId,
          r.body,
        );
      } catch (err) {
        repliesFailed.push({
          commentId: r.commentId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      ...(review && { review }),
      commentsPosted: review ? comments.length : 0,
      repliesPosted: replies.length - repliesFailed.length,
      ...(repliesFailed.length && {
        error: `${repliesFailed.length} reply(s) failed to post — retry only those, with submit_review's replies alone.`,
        repliesFailed,
      }),
    };
  },
  {
    name: 'submit_review',
    description:
      "Posts this pull request's review in one step: its event, its line comments and its replies on existing threads. GitHub posts the comments all together or not at all; a comment whose line isn't on the diff is rejected before anything is posted.",
    schema: z.object({
      event: z
        .enum(['APPROVE', 'COMMENT', 'REQUEST_CHANGES'])
        .describe('The review outcome'),
      body: z
        .string()
        .optional()
        .describe(
          "Only for REQUEST_CHANGES, as the one-line reason an approval is withdrawn, or to answer a comment on the pull request's conversation that tags you",
        ),
      comments: z
        .array(
          z.object({
            path: z.string().describe('File path, as in the diff'),
            line: z
              .number()
              .int()
              .describe(
                'Line number on `side` — the last line, for a ranged comment',
              ),
            side,
            startLine: z
              .number()
              .int()
              .optional()
              .describe('First line of a ranged comment'),
            startSide: side.optional(),
            body: z.string().min(1),
          }),
        )
        .default([])
        .describe('New inline comments'),
      replies: z
        .array(
          z.object({
            commentId: z
              .number()
              .int()
              .describe(
                "The thread's first comment id — the number after #discussion_r in its html_url",
              ),
            body: z.string().min(1),
          }),
        )
        .default([])
        .describe('Replies on existing review threads'),
    }),
  },
);

const resolveReviewThread = tool(
  async ({ threadId, resolved }, runtime: GitToolRuntime) => {
    const { projectPath, codeChangeRequestNumber } = runtime.configurable ?? {};
    if (config.mock.workflow) return { threadId, isResolved: resolved };

    const thread = await fetchReviewThreadTarget(threadId).catch(
      () => undefined,
    );
    if (
      !thread ||
      thread.projectPath.toLowerCase() !== projectPath?.toLowerCase() ||
      String(thread.prNumber) !== codeChangeRequestNumber
    )
      return {
        error: `${threadId} isn't a review thread on this pull request.`,
      };

    try {
      await setReviewThreadResolved(threadId, resolved);
      return { threadId, isResolved: resolved };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  },
  {
    name: 'resolve_review_thread',
    description:
      'Resolves a review thread on this pull request, or reopens one with resolved: false.',
    schema: z.object({
      threadId: z
        .string()
        .describe("The thread's id from get_review_comments (PRRT_…)"),
      resolved: z.boolean().default(true),
    }),
  },
);

const GIT_READ_TOOLS = new Set([
  gitChangedFiles.name,
  gitDiff.name,
  gitFileDiff.name,
]);

const LOCAL_READ_TOOLS = new Set([
  searchProjectMemories.name,
  gitGrep.name,
  readTextFile.name,
  readMultipleFiles.name,
  listDirectory.name,
]);

type ReviewToolSet = {
  read: Set<string>;
  // Separate from read so mock mode can emulate them.
  write: Set<string>;
  // Swapped in for GIT_READ_TOOLS on a revived retry (with dynamicDiffToolsMiddleware); empty when the host's diff lives in a read tool that's always bound.
  revivedDiff: Set<string>;
  // Fetched for middleware to call directly, outside the model's tool loop.
  internal: Set<string>;
};

// Derived from the code-review skill. All others (issues, pipelines, projects, branches, etc.) are excluded to keep the context small.
const REVIEW_TOOLS: Record<GitProvider, ReviewToolSet> = {
  [GitProvider.GitLab]: {
    read: new Set([
      // metadata
      'get_merge_request',
      'get_merge_request_conflicts',
      'get_merge_request_approval_state',
      'mr_discussions',
      // push history
      'list_merge_request_versions',
      // review drafting
      'list_draft_notes',
    ]),
    write: new Set([
      // approval
      'approve_merge_request',
      'unapprove_merge_request',
      // review drafting
      'create_draft_note',
      'bulk_publish_draft_notes',
      'publish_draft_note',
      'create_merge_request_discussion_note',
      // resolve threads
      'resolve_merge_request_thread',
    ]),
    revivedDiff: new Set([
      'get_merge_request_diffs',
      'list_merge_request_changed_files',
    ]),
    internal: new Set([
      'delete_draft_note',
      'mr_discussions',
      'get_merge_request_file_diff',
    ]),
  },
  // Writes go through submit_review and resolve_review_thread instead, which always target the run's own pull request.
  [GitProvider.GitHub]: {
    // One tool covers metadata, files, diff, reviews and comments, picked by `method`.
    read: new Set(['pull_request_read']),
    write: new Set(),
    revivedDiff: new Set(),
    internal: new Set(),
  },
};

const allowedFrom = (
  allTools: DynamicStructuredTool[],
  provider: GitProvider,
) => {
  const { read, write, revivedDiff } = REVIEW_TOOLS[provider];
  return allTools.filter(
    mcpToolFilter(new Set([...read, ...write, ...revivedDiff]), provider),
  );
};

const providerTools: Record<GitProvider, DynamicStructuredTool[]> = {
  [GitProvider.GitLab]: [],
  [GitProvider.GitHub]: [],
};
const internalTools = new Map<string, DynamicStructuredTool>();

const mcpClients = {
  [GitProvider.GitLab]: gitlabMcp,
  [GitProvider.GitHub]: githubMcp,
};

export const tools = {
  init: async () => {
    const baseTools = [
      loadSkill,
      createMemoryCandidate,
      searchProjectMemories,
      gitChangedFiles,
      gitDiff,
      gitFileDiff,
      gitGrep,
      readTextFile,
      readMultipleFiles,
      listDirectory,
      spawnSubagent,
    ];
    for (const provider of Object.values(GitProvider)) {
      if (!config[provider].enabled) continue;
      // A failed MCP connection (bad token, no network) must stop the server from booting — reviews on that host are useless without it.
      const allTools = await mcpClients[provider].getTools();
      for (const t of allTools.filter(
        mcpToolFilter(REVIEW_TOOLS[provider].internal, provider),
      )) {
        internalTools.set(t.name, t);
      }
      providerTools[provider] = [
        ...baseTools,
        ...allowedFrom(allTools, provider),
        ...(provider === GitProvider.GitHub
          ? [submitReview, resolveReviewThread]
          : []),
      ];
    }
  },
  getAll: (provider: GitProvider) => providerTools[provider],
  getMrReadNames: (provider: GitProvider) => {
    const { read, revivedDiff } = REVIEW_TOOLS[provider];
    return [
      ...GIT_READ_TOOLS,
      ...LOCAL_READ_TOOLS,
      ...providerTools[provider]
        .filter(mcpToolFilter(new Set([...read, ...revivedDiff]), provider))
        .map((t) => t.name),
    ];
  },
  getInternal: (name: string) => internalTools.get(name),
  getDiffToolNames: (provider: GitProvider) => ({
    localToolNames: GIT_READ_TOOLS,
    hostToolNames: new Set(
      [...REVIEW_TOOLS[provider].revivedDiff].map((name) =>
        mcpToolName(provider, name),
      ),
    ),
  }),
  getWriteNames: (provider: GitProvider) =>
    providerTools[provider]
      .filter(mcpToolFilter(REVIEW_TOOLS[provider].write, provider))
      .map((t) => t.name),
  cleanup: () => Promise.all([gitlabMcp.close(), githubMcp.close()]),
};

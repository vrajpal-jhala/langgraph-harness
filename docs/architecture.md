# langgraph-harness — Target System Architecture

Layered view of langgraph-harness: the LangGraph **Harness/Loop**, the **Memory layer**, and **LLM Ops**, plus future agents that consume the same foundation.

Four harnesses exist side by side, not one plugging into another:

- **MR Review** (below) — webhook on MR/PR events (GitLab or GitHub) → debounced queue → agent loop over the provider's MCP tools → draft notes (GitLab) or one review submitted with all its comments (GitHub).
- **Work Item Resolve** — webhook on issue assignment + MR/PR comments (GitLab or GitHub) → its own FIFO queue → agent loop inside an ephemeral sandboxed container → draft MR or PR / MR reply.
- **Task Resolve** — admin submits a free-text prompt plus a GitLab or GitHub repo URL via the API, or schedules one to fire once or on a recurring cadence (no issue, no assignment webhook) → opens its own draft MR or PR directly; on GitLab, MR comments on it trigger a reply through the same webhook path Work Item Resolve uses → draft MR or PR / MR reply.
- **Chat** — user message via API, no webhook and no queue at all, runs immediately → agent loop with a human-approval gate on write-capable tool calls → reply streamed to the UI.

They share the Postgres checkpointer, the project/personal-memory store, and the React UI/analytics (which also carries retry/abort/delete actions, not just viewing) — but each harness's tool surface is structurally different:

- **MR Review** — GitLab or GitHub MCP tools (bot token) against a bare worktree, no sandbox.
- **Work Item Resolve and Task Resolve** — sandbox shell + file access, a read+reply MCP allowlist for the run's provider (GitLab or GitHub, bot token), and a web-fetch tool (headless browser + Readability, SSRF-guarded).
- **Chat** — the user's own GitLab and GitHub tokens against those providers' MCP tools, plus personal memory, langgraph-harness workflow-run and schedule tools, and its own web-fetch tools.

So none of them is a variant of another's loop — though Work Item Resolve and Task Resolve go further and share the exact same compiled agent (`agent.ts`: same middleware stack, same tool set), differing only in what triggers a run and what supplies the task.

A deployment runs on GitLab, GitHub, or both. Work Item Resolve, Task Resolve and MR Review take the provider from the run itself (`GitHost` in `utils/git-host.ts`); Chat attaches GitLab and GitHub tools separately, each with the signed-in user's own token.

**Status legend**

- 🟩 **Built** — present in the codebase today
- 🟨 **Partial** — foundations exist, not yet complete
- ⬜ **Pipeline** — planned, not yet built (dashed)

```mermaid
flowchart TB
  subgraph LEGEND["Legend"]
    direction LR
    L1["Built"]:::built
    L2["Partial"]:::partial
    L3["Pipeline"]:::pipeline
  end

  %% ---------- HARNESS ----------
  subgraph HARNESS["Harness — LangGraph runtime"]
    direction TB
    UP["Webhook / API trigger<br/>GitLab MR or GitHub PR events · re-review on push"]
    Q["BullMQ queue<br/>debounce 5m · concurrency 4"]
    WM["Working memory / context<br/>LangGraph state"]
    subgraph LOOP["Agent loop"]
      direction TB
      LLM["LLM agent<br/>OpenRouter / Ollama"]
      TOOLS["GitLab or GitHub MCP tools<br/>read + write allowlist"]
      SUBAGENT["Verifier sub-agent<br/>read-only, per file, parallel · depth-capped, no posting tools"]
      GUARD["End-loop guardrails<br/>position validation · reply-quality critic · no hard comment cap yet"]
    end
    REPLY["Reply<br/>draft notes or one-call review · inline comments · approve"]
    UI["React UI<br/>live runs + history, retry/abort/delete"]
  end

  %% ---------- WORK-ITEM-RESOLVE HARNESS ----------
  subgraph HARNESS2["Work-Item-Resolve Harness — separate LangGraph workflow"]
    direction TB
    UP2["Webhook triggers<br/>issue assignment + MR/PR comments (GitLab or GitHub) · unassign/close stops the run · redeliveries ignored"]
    Q2["Own BullMQ queue<br/>atomic dedup · FIFO-behind-in-flight"]
    SANDBOX["OpenSandbox container<br/>ephemeral · no git host creds · network egress unrestricted"]
    subgraph LOOP2["Agent loop"]
      direction TB
      LLM2["LLM agent<br/>OpenRouter / Ollama"]
      TOOLS2["Sandbox shell + file tools<br/>+ GitLab or GitHub MCP allowlist (read + reply) + web fetch"]
    end
    GUARD2["Reply critic · discussion-check nudge · target pinning<br/>screens post_mr_comment before it posts · re-checks issue/MR discussions before the run concludes · comments only on the run's own issue/MR"]
    REPLY2["Reply<br/>draft MR or PR · auto-flip ready · issue status comment · MR comment"]
  end

  %% ---------- TASK-RESOLVE HARNESS ----------
  subgraph HARNESS4["Task-Resolve Harness — separate LangGraph workflow, shares agent.ts with Work-Item-Resolve"]
    direction TB
    UP4["Admin API or Chat submission, or schedule<br/>free-text prompt + GitLab or GitHub repo, no issue · one-time/recurring schedules fire the same way · MR/PR comments (GitLab or GitHub) trigger a reply via the same webhook as HARNESS2"]
    Q4["Own BullMQ queue<br/>same atomic-dedup pattern as Work-Item-Resolve"]
    SANDBOX4["OpenSandbox container<br/>ephemeral · no git host creds"]
    subgraph LOOP4["Agent loop — same compiled agent as HARNESS2"]
      direction TB
      LLM4["LLM agent<br/>OpenRouter / Ollama"]
      TOOLS4["Sandbox shell + file tools<br/>+ GitLab or GitHub MCP allowlist (read + reply) + web fetch"]
    end
    GUARD4["Reply critic · discussion-check nudge<br/>identical middleware stack to Work-Item-Resolve"]
    REPLY4["Reply<br/>draft MR or PR · auto-flip ready · status comment on it (no issue — nothing to notify)"]
  end

  %% ---------- CHAT HARNESS ----------
  subgraph HARNESS3["Chat Harness — interactive, no queue"]
    direction TB
    UP3["User message via API<br/>no webhook, no queue — runs immediately"]
    subgraph LOOP3["Agent loop"]
      direction TB
      LLM3["LLM agent<br/>OpenRouter only"]
      TOOLS3["Personal memory · chat search ·<br/>workflow-run search + analytics + schedules (server toggle) ·<br/>full GitLab MCP + GitHub MCP<br/>(user's own tokens, loaded on demand) · web fetch"]
    end
    APPROVAL3["Human-approval gate<br/>pauses write-capable tool calls for user decision"]
    REPLY3["Reply<br/>streamed to UI · optional GitLab/GitHub writes as the user"]
  end

  %% ---------- MEMORY ----------
  subgraph MEM["Memory layer"]
    direction TB
    PROC["Procedural memory<br/>skills .md via load_skill"]
    SEM["Semantic memory<br/>LLM-curated store — project + personal, categories + evidence"]
    EPI["Episodic memory<br/>run events + history, retrievable"]
    KG["Evolving memories<br/>Supermemory — chat only, PoC: 2 projects, linked/updated memories over ingested GitLab history"]
    SUM["Summariser agent<br/>cheap local model"]
    CP["Postgres checkpointer"]
  end

  %% ---------- LLM OPS ----------
  subgraph OPS["LLM Ops"]
    direction TB
    TRACE["Trace — self-hosted Langfuse<br/>1 trace / run"]
    OBS["Observe<br/>tokens · latency · errors"]
    EVAL["Eval — LLM-as-judge<br/>golden MR set, precision"]
    DIAG["Diagnose<br/>where / why it broke"]
    GATE{"Gate<br/>eval passed?"}
    REL["Release<br/>prompt / skill / model version"]
  end

  %% ---------- FUTURE AGENTS ----------
  subgraph FUT["Future agents — consume same foundation"]
    direction TB
    ROUTER["Supervisor / router"]
    PLAN["Planner<br/>breaks large issues or tasks into specs before build"]
    A1["Issue triage"]
    A2["Docs / ADR"]
    A3["Security scan"]
    A4["Figma handoff"]
  end

  %% ---------- flows ----------
  UP --> Q --> WM --> LLM
  LLM -->|tool calls| TOOLS
  TOOLS -->|response| LLM
  TOOLS -->|spawn_subagent, one per file, parallel| SUBAGENT
  SUBAGENT -->|findings| TOOLS
  LLM --> GUARD --> REPLY
  REPLY --> UI

  UP2 --> Q2 --> SANDBOX --> LLM2
  LLM2 -->|tool calls| TOOLS2
  TOOLS2 -->|response| LLM2
  LLM2 --> GUARD2 --> REPLY2

  UP4 --> Q4 --> SANDBOX4 --> LLM4
  LLM4 -->|tool calls| TOOLS4
  TOOLS4 -->|response| LLM4
  LLM4 --> GUARD4 --> REPLY4

  UP3 --> LLM3
  LLM3 -->|tool calls| TOOLS3
  TOOLS3 -->|response| LLM3
  LLM3 -->|write-capable call| APPROVAL3
  APPROVAL3 -.->|resume with decision| LLM3
  LLM3 --> REPLY3

  PROC -.->|skills| WM
  SEM -.->|full list into system prompt| WM
  EPI -.->|on-demand search tool, chat only| LLM3
  KG -.->|search tool, chat only| LLM3
  CP <--> LLM

  REPLY -.->|save messages| EPI
  REPLY3 -.->|save messages| EPI
  EPI -.->|consolidate after N| SUM
  SUM -.->|distill facts| SEM
  SUM -.-> KG

  REPLY --> TRACE
  TRACE --> OBS
  TRACE --> EVAL
  OBS --> DIAG
  EVAL --> DIAG
  DIAG --> GATE
  GATE -->|passed| REL
  GATE -->|failed: fix, re-run| DIAG
  REL -.->|improved prompt + config| PROC

  ROUTER --> A1
  ROUTER --> A2
  ROUTER --> A3
  ROUTER --> A4
  ROUTER --> PLAN
  PLAN -.->|specs| UP2
  PLAN -.->|specs| UP4
  MEM -.-> ROUTER
  OPS -.-> ROUTER

  %% ---------- status classes ----------
  classDef built fill:#c8e6c9,stroke:#2e7d32,color:#14351a;
  classDef partial fill:#fff3c4,stroke:#f9a825,color:#5d4037;
  classDef pipeline fill:#f0f0f0,stroke:#9e9e9e,color:#5f5f5f,stroke-dasharray: 5 5;

  class UP,Q,WM,LLM,TOOLS,SUBAGENT,REPLY,UI,PROC,CP,SEM,UP2,Q2,SANDBOX,LLM2,TOOLS2,GUARD2,REPLY2,UP4,Q4,SANDBOX4,LLM4,TOOLS4,GUARD4,REPLY4,UP3,LLM3,TOOLS3,APPROVAL3,REPLY3 built;
  class EPI,GUARD,KG partial;
  class SUM,TRACE,OBS,EVAL,DIAG,GATE,REL,ROUTER,PLAN,A1,A2,A3,A4 pipeline;
```

## Status breakdown

### 🟩 Built — MR Review harness

- Webhook triggers on GitLab MR events and GitHub `pull_request` events (opened/reopened, ready for review, bot requested as reviewer, `synchronize` for re-reviews — with `review.requires_reviewer` on, an earlier review by the bot counts, since GitHub drops a reviewer from the requested list once they review), BullMQ queue (debounce + concurrency), LangGraph workflow + working state
- Agent loop (`createAgent`, `todoListMiddleware`), a per-provider MCP tool allowlist (GitLab or GitHub), tool-call loop; one shared `code-review` skill with per-provider fragments for each host-specific step
- `spawn_subagent` delegates per-file diff verification to an isolated read-only Verifier sub-agent (`read_text_file`/`git_grep`/`read_multiple_files`/`list_directory` only, no posting tools) — one spawn per file, dispatched in parallel in the same turn, depth-capped (no `spawn_subagent` of its own, so no further nesting); it returns findings only, the main agent stays the sole poster/writer
- Position validation before a draft note reaches GitLab or a review reaches GitHub, plus a reply-quality critic that screens every draft comment before publish, dropping hedged/praise-y non-issues — on GitHub the agent posts a review through one `submit_review` call carrying its event, comments and replies, so the critic drops rejected comments from that call and GitHub posts the rest all together or not at all; the one gap left in this pair is a hard numeric cap on comment count, which doesn't exist yet
- Reply path (GitLab: draft notes, inline comments, approve/unapprove; GitHub: one submitted review per pass, approving, commenting, or requesting changes only to withdraw its own earlier approval), Postgres checkpointer + retry
- Comments tagging the bot reach the review thread when no issue or task thread owns the MR/PR: a queued review answers them, otherwise a reply-only run does; a thread-permissions middleware (GitLab and GitHub) lets it reply only in tagged threads, resolve only threads it started, and post no findings or approvals in a reply-only run; the comment critic doesn't screen a reply-only run's answers
- Procedural memory (skills `.md` via `load_skill`), React UI with live SSE

### 🟩 Built — Work-Item-Resolve harness

- Webhook triggers (issue assigned to the bot on GitLab or GitHub; comments on its MR or PR), own BullMQ queue — atomic dedup + FIFO-behind-in-flight, not the debounce-collapse the MR Review queue uses; unassigning the bot or closing the issue stops the current run and cancels any queued one, and a redelivered webhook is handled once (repeats within a day ignored)
- Ephemeral OpenSandbox container per run — shell + file tools, no git host credentials ever inside it, network egress unrestricted (OpenSandbox's egress sidecar needs Kata pod-sandbox grouping, which its Docker backend can't express — see `docs/deployment.md#opensandbox`)
- Reads/replies go through a shared MCP client for the run's provider (bot token) — GitLab's is the same one MR Review uses — restricted to a narrow read+reply allowlist (GitLab: `mr_discussions`, `list_issue_discussions`, `create_merge_request_discussion_note`; GitHub: `issue_read`, `pull_request_read`, `add_issue_comment`, `add_reply_to_pull_request_comment`) rather than the workflow's own bespoke REST calls; the comment/reply tools refuse any target other than the run's own issue and MR/PR, so text in an issue or comment can't steer them elsewhere
- Agent loop (`createAgent`) with a reply-quality critic screening every MR comment before it posts, dropping non-actionable filler, plus a discussion-check nudge that catches a run concluding without ever checking `list_issue_discussions`/`mr_discussions` — covers feedback that lands mid-run, not just what existed when the run started
- `fetch_web_page` (headless browser via Lightpanda + Readability extraction, SSRF-guarded via `ipaddr.js` unicast-allowlisting rather than a hand-rolled denylist) is now part of this sandbox's tool set, not just Chat's — shared with Task Resolve through the same `web-fetch.ts`
- Reply path (draft MR or PR, auto-flip to ready once verification passes, issue status-comment lifecycle notifications); on a private GitHub repo whose plan has no draft PRs, it opens a regular PR and says so in the status comment

### 🟩 Built — Task-Resolve harness

- No issue and no assignment webhook — an admin submits a free-text prompt plus a repo URL via `POST /api/task-resolve/` (`isAdmin`-gated) or Chat's `submit_task` tool (same `submitTask` path); the URL's host picks the provider (GitLab or GitHub), the repo is resolved against that provider's API, and the run opens the draft MR or PR directly
- Or the same prompt/repo pair is saved as a schedule (`schedules` component, `isAdmin`-gated; also manageable from Chat) that fires later via BullMQ — one-time via a delayed job, recurring via a BullMQ job scheduler keyed to a cron pattern derived from the chosen cadence — each fire materializes a fresh Task-Resolve thread/run identical to a direct API submission; schedule-spawned threads are tagged and excluded from the general thread list, visible only under the schedule's own run history; a schedule stores its provider, its repo is fixed once created, a one-time schedule completes once its fire is attempted — the outcome lives on its runs; a schedule whose provider is switched off says so in the UI, worked out from config rather than stored
- Follow-up MR/PR comments (GitLab or GitHub) go through Work Item Resolve's same follow-up path (GitLab note events; GitHub `issue_comment`, `pull_request_review_comment` and `pull_request_review` events): a thread is matched by `{project, codeChangeRequestNumber}`, not by workflow kind, so no separate trigger exists — the comment's text becomes the next run's prompt verbatim (`state.prompt`, last-write-wins, not re-read from an issue like Work Item Resolve does)
- Every run's first step re-resolves the repo (`resolve_repo`): current default branch, and lost access or an empty repo fails the run there with the reason
- Own BullMQ queue (`task-resolve`), same atomic-dedup-by-thread pattern as Work Item Resolve
- Runs on the exact same compiled agent as Work Item Resolve (`agent.ts`'s shared `buildAgent`/`agent.invoke`) — identical middleware stack (reply critic, discussion-check nudge, etc.) and identical sandbox tool surface, including `fetch_web_page`; the only per-workflow pieces are the system-prompt's intro line and identifiers block
- Reply path: draft MR or PR (same no-draft fallback as Work Item Resolve), auto-flip to ready once verification passes, status posted as a comment on the MR/PR only — no issue note (there's no issue), and the MR description is kept static (just the prompt) rather than duplicating the note's status/summary text on the same page

### 🟩 Built — Chat harness

- No webhook, no queue — `startMode: 'immediate'`, runs synchronously when the user sends a message; `interruptible: true` so a paused run can resume later, not just abort
- Tool surface built fresh per run, scoped to the signed-in user: personal-memory CRUD and chat content + thread search always on; workflow-run introspection and content search across MR Review, Work Item Resolve and Task Resolve (`query_workflow_*`/`search_workflow_content`, never chat threads), run analytics (overview, per-repo, daily trend, usage totals — the Analytics page's own queries) and schedule listing gated behind the server toggle — plus, only when the run's session is an admin, schedule create/update/pause/resume/cancel/run-now and one-off Task Resolve submission (non-admins never see these tools; role re-read on every start/retry/resume); the model is given the current UTC time and passes schedule times as local wall-clock plus an IANA timezone, converted to UTC server-side; the full GitLab MCP toolset (not an allowlist, unlike MR Review) gated on the user's own GitLab OAuth token, and GitHub MCP's `context`/`repos`/`issues`/`pull_requests` toolsets gated on their GitHub OAuth token; web-page fetch (headless browser + Readability) gated behind a toggle
- MCP tools are deferred: the model sees only their names plus a `load_tools` tool that loads them by exact name or by BM25 keyword search over names and descriptions, and a call to a tool that isn't loaded yet is refused with an error telling the model to load it first (it never runs on arguments guessed without the schema); the loaded set lives in the chat's checkpointed state, outside the message history, so it survives compaction and resume
- Human-approval gate: any tool call the MCP server itself doesn't mark `readOnlyHint`, and any of Chat's own tools flagged `requiresApproval` (every schedule mutation and task submission), pauses the run for the user to approve/decline before it executes — a real pause/resume via forking the LangGraph checkpoint, not a soft prompt instruction
- Reply streamed to the UI; GitLab writes only ever happen as the signed-in user's own token, never a shared bot credential

### 🟩 Built — shared across all four harnesses

- Semantic memory: an LLM-curated store (project-scoped and personal/chat-scoped), plain Postgres columns (`category`/`title`/`content`/`evidence`, no vector search), loaded into the system prompt rather than retrieved by similarity — MR Review inlines them within a fixed budget (preferences and decisions first, newest first) and lists the rest by title, which it reads with a keyword-search tool (`search_project_memories`, BM25, no embeddings); the other harnesses still load them in full — browsable at `/memories`
- Postgres checkpointer + retry, React UI with live SSE + analytics (retry/abort/delete actions on top of live viewing, not read-only)
- Git providers: sign-in via GitLab or GitHub OAuth (linked into one account by verified email, or from Settings), admin rights from each provider's own username list; each provider is all-or-nothing in config, and one left out is switched off entirely — sign-in, webhook route, MCP tools, the workflows that need it — and its existing runs can't be retried or restarted; every workflow, Chat's git-host tools and analytics' by-repo view work on either provider

### 🟨 Partial

- **Episodic memory** — run events are persisted to Postgres and are retrievable via plain text/regex search (`search_workflow_content`/`search_chat_content`, chat-workflow tools only) — not yet semantic/RAG-based, and not yet consolidated into distilled facts (that's `SUM`'s still-unbuilt job)
- **Guardrails** — the remaining gap is narrower than it used to be: position validation and a reply-quality critic are both built (see above); a hard numeric comment cap is the one piece not yet built
- **Evolving memories (Supermemory)** — real and wired (self-hosted service, ingested via `scrape_issues.ts`, queried by chat's `search_project_history`/`get_project_issue`/`list_projects` tools), linking and updating memories rather than a static one-shot extraction — but the code's own comment calls it a PoC: hardcoded to 2 GitLab projects (`supermemoryProjects` in `config.ts`), chat-only, not available to MR Review, Work Item Resolve, or Task Resolve

### ⬜ Pipeline

Together these close the gaps between the existing harnesses and a software factory: stations that hand work to each other, an eval gate before merge, and a planning step before build.

- **Memory:** scaling evolving memories beyond the 2-project chat-only PoC to every project and all four harnesses; a summariser/consolidation loop distilling episodic run history into durable memories; vector-similarity retrieval over the memory store (today's prompt loading plus MR Review's keyword search are the only retrieval modes); genuine multi-hop graph queries, if evolving memories' linking turns out not to be enough for that
- **LLM Ops:** self-hosted Langfuse tracing, observe, LLM-as-judge evals on a golden MR dataset, diagnose → gate → release loop with prompt/skill/model versioning
- **Planning:** a spec step that breaks large issues or tasks into verifiable pieces before Build starts
- **Multi-agent:** supervisor/router + future agents (triage, docs, security, Figma) as consumers of the shared memory + ops foundation

## Phasing note

- **Phase 1 (low-friction):** episodic memory (retrievable/consolidated, not just persisted) on **existing Postgres**; add Langfuse. Semantic memory (project + personal) is already built and doesn't need `pgvector`. Scale evolving memories (Supermemory) past its 2-project chat-only PoC.
- **Phase 2 (only if evolving memories' linking isn't enough for genuine multi-hop/temporal reasoning):** add a dedicated graph store — Graphiti on **FalkorDB** (Redis module) or `graphiti-postgres`/Apache AGE — avoiding a Neo4j deployment.

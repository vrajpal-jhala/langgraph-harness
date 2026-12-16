<div align="center">

<img src="docs/public/logo.svg" width="72" alt="langgraph-harness logo" />

# langgraph-harness

**Self-hosted AI coding agent platform for GitLab and GitHub, built with LangGraph**

The stations of a software factory, running in production: reviews merge and pull requests, resolves issues and tasks autonomously, and chats with full project context — remembering what matters so every run builds on the last. An open-source alternative to the code review and coding agents in GitLab Duo and GitHub Copilot, running on your own infrastructure. The [roadmap](#roadmap) covers what's still missing for a full factory.

Battle-tested in production since mid-2026 — **133 releases**, 1k+ reviews, 67% comment acceptance rate (Sept 29 2026, [see snapshot](#screenshots)). [Development history →](CHANGELOG.md) every failure and fix, documented.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-26%2B-339933?logo=node.js&logoColor=white)](package.json)
[![Docs](https://img.shields.io/badge/docs-vrajpal--jhala.github.io-6366f1)](https://vrajpal-jhala.github.io/langgraph-harness/)

[Docs](https://vrajpal-jhala.github.io/langgraph-harness/) · [Getting Started](https://vrajpal-jhala.github.io/langgraph-harness/guide/getting-started) · [Features](https://vrajpal-jhala.github.io/langgraph-harness/features) · [Screenshots](https://vrajpal-jhala.github.io/langgraph-harness/screenshots) · [Screencasts](https://vrajpal-jhala.github.io/langgraph-harness/screencasts)

https://github.com/user-attachments/assets/9043c09e-cdfc-4a93-a18b-53c7b6d17bb2

</div>

> Not affiliated with LangChain. See [DISCLAIMER.md](DISCLAIMER.md).

---

## What it does

Four harnesses, one shared foundation:

- 🔍 **MR Review** — fires on webhook events, reads the diff, drafts comments, publishes them. No polling, no manual trigger.
- 🛠️ **Work Item Resolve** — assign a GitLab issue or task and get an agent that runs inside its own Kata Containers VM (a dedicated guest kernel per sandbox, not just syscall interception), opens a draft MR, and keeps responding to follow-up comments on the same branch.
- 📋 **Task Resolve** — the same sandboxed loop, started from a free-text instruction instead of an issue — on demand or on a recurring schedule.
- 💬 **Chat** — an interactive, GitLab- and GitHub-aware assistant with real tool access: GitLab and GitHub data, a headless browser, its own review/chat history; sensitive tool calls pause for explicit human approval before running.

Shared foundation: every drafted comment is screened before it posts; a run that misbehaves (repeats a call, loops, ends on a question, skips a check) gets caught and corrected mid-run — backed by persistent checkpoints, so a run resumes instead of restarting from scratch.

Full breakdown: [Features](https://vrajpal-jhala.github.io/langgraph-harness/features) · [Architecture](https://vrajpal-jhala.github.io/langgraph-harness/architecture)

## Screenshots

<div align="center">
<img src="docs/public/screenshots/analytics-overview.png" width="720" alt="Real production analytics, Sept 29 2026 snapshot: 1k+ reviews, 67% comment acceptance rate" />
<img src="docs/public/screenshots/analytics-detail.png" width="720" alt="Real production analytics detail, Sept 29 2026 snapshot: reliability, efficiency, and guardrail health" />
</div>

More in the [screenshots gallery](https://vrajpal-jhala.github.io/langgraph-harness/screenshots).

## Roadmap

- [x] Automatic MR reviews, issue-to-draft-MR, on-demand tasks, and a GitLab-aware chat
- [x] GitHub support: pull request reviews, issue-to-draft-PR, tasks, schedules and chat tools ([#35](https://github.com/vrajpal-jhala/langgraph-harness/issues/35))
- [x] Isolated sandbox for code-changing runs, with human approval before Chat takes sensitive actions
- [x] Project memory that carries across reviews, and crashed runs that resume instead of restarting
- [x] Recurring scheduled tasks
- [ ] Project memory that keeps itself up to date, with visibility into what it learned ([#2](https://github.com/vrajpal-jhala/langgraph-harness/issues/2))
- [ ] A self-hosted memory engine that links related facts and retrieves them by relevance ([#1](https://github.com/vrajpal-jhala/langgraph-harness/issues/1))
- [ ] Web search, so agents can look things up instead of only fetching a known page ([#24](https://github.com/vrajpal-jhala/langgraph-harness/issues/24))

Toward a software factory:

- [ ] Evals as a quality gate, so a bad run is caught before a human sees it
- [ ] A planning step that breaks big tasks into specs before any code is written
- [ ] Stations that hand work to each other (issue → build → review → fix) without a person moving it along

Everything else is tracked in [open issues](https://github.com/vrajpal-jhala/langgraph-harness/issues).

## Stack

- **Frontend** — React admin UI (Dashboard, Threads, Chat, Workflows) for monitoring runs and chatting directly with the agent
- **Backend** — Elysia API server running a LangGraph agent with persistent checkpoints
- **Agent** — Multi-provider LLM (OpenRouter, Gemini, Groq, Ollama, or sglang) with GitLab and GitHub MCP tools and skill-based workflows
- **Queue** — BullMQ; debounced re-reviews, capped concurrency, live queue state in the UI
- **Memory** — context engineering for GitLab and GitHub repos: durable, project-scoped facts learned across reviews; personal memory in Chat

## Quick Start

**Prerequisites:** Node.js 26+, Docker, a bot account and OAuth app on GitLab, GitHub, or both, and an OpenRouter/Gemini/Groq key or a local Ollama/sglang instance.

```bash
npm install
cp backend/.env.example backend/.env
# fill in SESSION_SECRET, SECRETS_ENCRYPTION_KEY, one of OPENROUTER_API_KEY / GEMINI_API_KEY /
# GROQ_API_KEY / OLLAMA_BASE_URL / SGLANG_BASE_URL, and your provider's variables
npm run dev
```

Frontend at `http://localhost:5173`, API at `http://localhost:3698`.

Full walkthrough — choosing GitLab or GitHub, bot tokens, OAuth apps, webhooks, per-repo `.harness.yml`: [Getting Started](https://vrajpal-jhala.github.io/langgraph-harness/guide/getting-started).

## Deployment & CI/CD

Self-hosted via Docker Compose; production deploys are automated through GitLab CI on push. See [Deployment](https://vrajpal-jhala.github.io/langgraph-harness/deployment) for server setup, and [sglang Deployment](https://vrajpal-jhala.github.io/langgraph-harness/sglang-deployment) if self-hosting the LLM backend.

## The Story

Curious how this got built? [The Story So Far](https://vrajpal-jhala.github.io/langgraph-harness/journey).

## Built On

langgraph-harness stands on these open-source projects:

- [LangGraph.js](https://github.com/langchain-ai/langgraphjs) and [LangChain.js](https://github.com/langchain-ai/langchainjs): the agent graphs, checkpoints, middleware and MCP adapters
- [GitLab MCP server](https://github.com/zereight/gitlab-mcp) and [GitHub MCP server](https://github.com/github/github-mcp-server): the agents' GitLab and GitHub tools
- [OpenSandbox](https://github.com/opensandbox-group/OpenSandbox): isolated sandboxes for code-changing runs
- [Lightpanda](https://github.com/lightpanda-io/browser) and [Readability](https://github.com/mozilla/readability): the headless browser and content extraction behind web fetch
- [supermemory](https://github.com/supermemoryai/supermemory): semantic search over project issue history
- [Elysia](https://github.com/elysiajs/elysia), [Better Auth](https://github.com/better-auth/better-auth), [Kysely](https://github.com/kysely-org/kysely) and [BullMQ](https://github.com/taskforcesh/bullmq): the API server, sign-in, database access and job queues
- [Mantine](https://github.com/mantinedev/mantine): the UI components

---

"LangGraph" is a trademark of LangChain, Inc., used here under nominative fair use to describe the framework this project is built on. GitLab, GitLab Duo, GitHub and GitHub Copilot are trademarks of their respective owners, named here only to describe compatibility and comparison. This project is independent and not affiliated with any of them — see [DISCLAIMER.md](DISCLAIMER.md). Licensed under the [MIT License](LICENSE).

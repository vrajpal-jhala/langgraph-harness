#!/usr/bin/env node
// Seeds a personal GitLab project or GitHub repo with the demo todo app so langgraph-harness
// has something real to review and resolve issues against for product screenshots.
// Every step only creates what's missing, so re-running is safe — it never touches
// a merge/pull request or issue that may already carry real review comments or replies.
// Pass --reset to delete the project and start over from nothing.
//
// GitLab env: GITLAB_TOKEN (personal access token, api scope), GITLAB_NAMESPACE
// (your username, or a group path you own). Optional: GITLAB_HOST, GITLAB_PROJECT.
//
// GitHub (--github) env: GITHUB_TOKEN (repo scope, plus delete_repo for --reset),
// GITHUB_OWNER (your username, or an org you own). Optional: GITHUB_REPO,
// GITHUB_BOT_USERNAME (added as a collaborator so the issue can be assigned to it).

import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));

const RESET = process.argv.includes('--reset');
const FIX_BUG = process.argv.includes('--fix-bug');
const USE_GITHUB = process.argv.includes('--github');

function fail(message) {
  console.error(message);
  process.exit(1);
}

function client(baseUrl, authHeaders) {
  return async (path, opts = {}) => {
    const res = await fetch(`${baseUrl}${path}`, {
      ...opts,
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
        ...opts.headers,
      },
    });
    if (res.status === 404) return null;
    if (!res.ok)
      throw new Error(
        `${opts.method || 'GET'} ${path} -> ${res.status}: ${await res.text()}`,
      );
    return res.status === 204 ? null : res.json();
  };
}

function gitlab() {
  const host = process.env.GITLAB_HOST || 'gitlab.com';
  const token = process.env.GITLAB_TOKEN;
  const namespace = process.env.GITLAB_NAMESPACE;
  if (!token || !namespace)
    fail(
      'Set GITLAB_TOKEN (personal access token, api scope) and GITLAB_NAMESPACE (your username or a group path you own).',
    );
  const name = process.env.GITLAB_PROJECT || 'langgraph-harness-demo';
  const path = `${namespace}/${name}`;
  const api = client(`https://${host}/api/v4`, { 'PRIVATE-TOKEN': token });
  let id;
  const project = () => `/projects/${id}`;

  return {
    path,
    webUrl: `https://${host}/${path}`,
    remoteUrl: `https://oauth2:${token}@${host}/${path}.git`,
    changeRequest: 'MR',
    async find() {
      const found = await api(`/projects/${encodeURIComponent(path)}`);
      id = found?.id;
      return Boolean(found);
    },
    async create() {
      const group = await api(`/groups/${encodeURIComponent(namespace)}`);
      const created = await api('/projects', {
        method: 'POST',
        body: JSON.stringify({
          name,
          path: name,
          namespace_id: group ? group.id : undefined,
          default_branch: 'main',
          visibility: 'public',
        }),
      });
      id = created.id;
    },
    remove: () => api(project(), { method: 'DELETE' }),
    async headMessage(branch) {
      const found = await api(
        `${project()}/repository/branches/${encodeURIComponent(branch)}`,
      );
      return found ? found.commit.message : null;
    },
    async hasOpenChangeRequest(branch) {
      const open = await api(
        `${project()}/merge_requests?source_branch=${encodeURIComponent(branch)}&state=opened`,
      );
      return Boolean(open?.length);
    },
    openChangeRequest: ({ branch, title, description }) =>
      api(`${project()}/merge_requests`, {
        method: 'POST',
        body: JSON.stringify({
          source_branch: branch,
          target_branch: 'main',
          title,
          description,
        }),
      }),
    async hasIssue(title) {
      const found = await api(
        `${project()}/issues?search=${encodeURIComponent(title)}`,
      );
      return Boolean(found?.length);
    },
    createIssue: ({ title, description }) =>
      api(`${project()}/issues`, {
        method: 'POST',
        body: JSON.stringify({ title, description }),
      }),
  };
}

function github() {
  const token = process.env.GITHUB_TOKEN;
  const owner = process.env.GITHUB_OWNER;
  if (!token || !owner)
    fail(
      'Set GITHUB_TOKEN (repo scope) and GITHUB_OWNER (your username or an org you own).',
    );
  const name = process.env.GITHUB_REPO || 'todo-app';
  const bot = process.env.GITHUB_BOT_USERNAME;
  const path = `${owner}/${name}`;
  const api = client('https://api.github.com', {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
  });
  const repo = `/repos/${path}`;

  return {
    path,
    webUrl: `https://github.com/${path}`,
    remoteUrl: `https://x-access-token:${token}@github.com/${path}.git`,
    changeRequest: 'pull request',
    async find() {
      const found = await api(repo);
      // A renamed repo's old name still redirects to it until a new repo takes the name.
      return found?.full_name.toLowerCase() === path.toLowerCase();
    },
    async create() {
      const org = await api(`/orgs/${owner}`);
      await api(org ? `/orgs/${owner}/repos` : '/user/repos', {
        method: 'POST',
        body: JSON.stringify({ name, private: false }),
      });
      if (bot)
        await api(`${repo}/collaborators/${bot}`, {
          method: 'PUT',
          body: JSON.stringify({ permission: 'push' }),
        });
    },
    remove: () => api(repo, { method: 'DELETE' }),
    async headMessage(branch) {
      const found = await api(`${repo}/branches/${encodeURIComponent(branch)}`);
      return found ? found.commit.commit.message : null;
    },
    async hasOpenChangeRequest(branch) {
      const open = await api(
        `${repo}/pulls?head=${encodeURIComponent(`${owner}:${branch}`)}&state=open`,
      );
      return Boolean(open?.length);
    },
    openChangeRequest: ({ branch, title, description }) =>
      api(`${repo}/pulls`, {
        method: 'POST',
        body: JSON.stringify({
          head: branch,
          base: 'main',
          title,
          body: description,
        }),
      }),
    async hasIssue(title) {
      const issues = await api(`${repo}/issues?state=all&per_page=100`);
      return Boolean(
        issues?.some((issue) => !issue.pull_request && issue.title === title),
      );
    },
    createIssue: ({ title, description }) =>
      api(`${repo}/issues`, {
        method: 'POST',
        body: JSON.stringify({ title, body: description }),
      }),
  };
}

const host = USE_GITHUB ? github() : gitlab();

function git(args, cwd) {
  execFileSync('git', args, { cwd, stdio: 'inherit' });
}

function scratchDir() {
  return mkdtempSync(join(tmpdir(), 'seed-demo-'));
}

function pushBaseline() {
  const scratch = scratchDir();
  cpSync(join(HERE, 'todo-app'), scratch, { recursive: true });
  git(['init', '-b', 'main'], scratch);
  git(['add', '.'], scratch);
  git(['commit', '-m', 'Initial commit'], scratch);
  git(['remote', 'add', 'origin', host.remoteUrl], scratch);
  git(['push', '-u', 'origin', 'main'], scratch);
  rmSync(scratch, { recursive: true, force: true });
}

function pushFeatureBranch(branch, overlayDir, commitMessage) {
  const scratch = scratchDir();
  git(['clone', host.remoteUrl, scratch]);
  git(['checkout', '-b', branch, 'origin/main'], scratch);
  cpSync(overlayDir, scratch, { recursive: true });
  git(['add', '-A'], scratch);
  git(['commit', '-m', commitMessage], scratch);
  git(['push', '-u', 'origin', branch], scratch);
  rmSync(scratch, { recursive: true, force: true });
}

// Commits onto an existing branch (rather than branching fresh off main), so
// the fix lands as a follow-up commit on the same MR and triggers a re-review.
function pushFixCommit(branch, overlayDir, commitMessage) {
  const scratch = scratchDir();
  git(['clone', host.remoteUrl, scratch]);
  git(['checkout', branch], scratch);
  cpSync(overlayDir, scratch, { recursive: true });
  git(['add', '-A'], scratch);
  git(['commit', '-m', commitMessage], scratch);
  git(['push', 'origin', branch], scratch);
  rmSync(scratch, { recursive: true, force: true });
}

async function ensureBaseline() {
  if (await host.headMessage('main')) {
    console.log('main already pushed, skipping.');
    return;
  }
  console.log('Pushing baseline todo app...');
  pushBaseline();
}

async function ensureFeatureBranch() {
  const branch = 'feat/due-today-filter';
  if (await host.headMessage(branch)) {
    console.log(`${branch} already exists, skipping.`);
    return branch;
  }
  console.log(`Pushing ${branch}...`);
  pushFeatureBranch(
    branch,
    join(HERE, 'feature-due-today'),
    'Add a due-today filter to the todo list',
  );
  return branch;
}

const FIX_COMMIT_MESSAGE = 'fix: due-today off-by-one, add regression test';

async function ensureBugFix(branch) {
  if ((await host.headMessage(branch))?.startsWith(FIX_COMMIT_MESSAGE)) {
    console.log('Bug fix already pushed, skipping.');
    return;
  }
  console.log('Pushing bug fix...');
  pushFixCommit(branch, join(HERE, 'fix-due-today'), FIX_COMMIT_MESSAGE);
}

async function ensureChangeRequest(branch) {
  if (await host.hasOpenChangeRequest(branch)) {
    console.log(`${host.changeRequest} already open, skipping.`);
    return;
  }
  console.log(`Opening ${host.changeRequest}...`);
  await host.openChangeRequest({
    branch,
    title: 'Add a due-today filter to the todo list',
    description:
      'Adds `GET /todos/due-today` so the UI can highlight what needs doing today.',
  });
}

async function ensureIssue() {
  const title = 'Add a completed-count badge to GET /todos';
  if (await host.hasIssue(title)) {
    console.log('Issue already exists, skipping.');
    return;
  }
  console.log('Creating issue...');
  await host.createIssue({
    title,
    description:
      'Add a `completedCount` field to the `GET /todos` response so clients can show progress without counting client-side.',
  });
}

async function main() {
  let exists = await host.find();
  if (RESET && exists) {
    console.log(`Deleting ${host.path} (--reset)...`);
    await host.remove();
    exists = false;
  }
  if (!exists) {
    console.log(`Creating ${host.path}...`);
    await host.create();
  }

  await ensureBaseline();
  const branch = await ensureFeatureBranch();
  await ensureChangeRequest(branch);
  await ensureIssue();
  if (FIX_BUG) await ensureBugFix(branch);

  console.log(`\nDone: ${host.webUrl}`);
  console.log(
    FIX_BUG
      ? `Fix pushed — the ${host.changeRequest} should re-trigger a review.`
      : `Next: point a webhook at your tunneled dev backend, then assign the issue to your bot user. Once the review demo is done, re-run with --fix-bug to push the fix and trigger a re-review.`,
  );
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});

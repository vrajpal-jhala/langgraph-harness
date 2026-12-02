import { type GitHost, GitProvider } from '#types.js';

import { config } from './config.js';
import { errors } from './errors.js';
import * as github from './github.js';
import * as gitlab from './gitlab.js';
import { mcpToolName } from './helpers.js';

// GitLab namespaces can't start with "@", so this can never collide with a GitLab path.
const GITHUB_REPO_KEY_PREFIX = '@github/';

const gitlabDiscussionNote = mcpToolName(
  GitProvider.GitLab,
  'create_merge_request_discussion_note',
);
const githubPullRequestRead = mcpToolName(
  GitProvider.GitHub,
  'pull_request_read',
);
const githubIssueComment = mcpToolName(GitProvider.GitHub, 'add_issue_comment');
const githubReviewReply = mcpToolName(
  GitProvider.GitHub,
  'add_reply_to_pull_request_comment',
);

const basicAuthHeader = (user: string, token: string) =>
  `Authorization: Basic ${Buffer.from(`${user}:${token}`).toString('base64')}`;

export const gitHosts: Record<GitProvider, GitHost> = {
  [GitProvider.GitLab]: {
    provider: GitProvider.GitLab,
    name: 'GitLab',
    codeChangeRequestName: 'merge request',
    commitIdentity: config.gitlab.commitIdentity,
    webHost: new URL(config.gitlab.apiUrl).host,
    // Bare path, as before GitHub support, so existing repo state stays valid.
    repoKey: (projectPath) => projectPath,
    remoteUrl: (projectPath) =>
      `https://${new URL(config.gitlab.apiUrl).host}/${projectPath}.git`,
    gitAuthHeader: basicAuthHeader('oauth2', config.gitlab.pat),
    repoUrl: (projectPath) =>
      `${new URL(config.gitlab.apiUrl).origin}/${projectPath}`,
    resolveRepo: gitlab.resolveProject,
    formatAlert: (type, title, body) =>
      `> [!${type.toUpperCase()}] ${title}\n> ${body}`,
    codeChangeRequestIdentifier: (mrIid) => `merge_request_iid ${mrIid}`,
    codeChangeRequestRef: (mrIid) => `!${mrIid}`,
    repoIdentifiers: (projectPath) => `project_id "${projectPath}"`,
    issueIdentifiers: (projectPath, issueIid) =>
      `${gitHosts[GitProvider.GitLab].repoIdentifiers(projectPath)}, issue_iid ${issueIid}`,
    issueTools: {
      read: new Set(['mr_discussions', 'list_issue_discussions']),
      write: new Set(['create_merge_request_discussion_note']),
    },
    discussion: {
      issueComments: [
        { name: mcpToolName(GitProvider.GitLab, 'list_issue_discussions') },
      ],
      codeChangeRequestFeedback: [
        { name: mcpToolName(GitProvider.GitLab, 'mr_discussions') },
      ],
      replies: [gitlabDiscussionNote],
      replyGuidance: `call \`${gitlabDiscussionNote}\` with that discussion's id`,
    },
    fetchIssue: (projectPath, issueIid, issueKind, signal) =>
      issueKind === 'work_item'
        ? gitlab.fetchWorkItem(projectPath, issueIid, signal)
        : gitlab.fetchIssue(projectPath, issueIid, signal),
    fetchRepoFile: gitlab.fetchRepoFile,
    upsertIssueComment: gitlab.upsertIssueNote,
    upsertCodeChangeRequestComment: gitlab.upsertMrNote,
    fetchReviewThreads: gitlab.fetchMrDiscussions,
    createDraftCodeChangeRequest: async ({
      projectPath,
      reviewerUsername,
      signal,
      ...rest
    }) => {
      const reviewerId = reviewerUsername
        ? await gitlab.resolveGitlabUserId(reviewerUsername, signal)
        : null;
      const mr = await gitlab.createDraftMergeRequest({
        projectId: projectPath,
        reviewerId,
        ...rest,
      });
      return {
        codeChangeRequestNumber: String(mr.iid),
        codeChangeRequestUrl: mr.webUrl,
        draft: true,
      };
    },
    updateCodeChangeRequest: ({
      projectPath,
      codeChangeRequestNumber,
      ...rest
    }) =>
      gitlab.updateMergeRequest({
        projectId: projectPath,
        mrIid: codeChangeRequestNumber,
        ...rest,
      }),
  },
  [GitProvider.GitHub]: {
    provider: GitProvider.GitHub,
    name: 'GitHub',
    codeChangeRequestName: 'pull request',
    commitIdentity: config.github.commitIdentity,
    webHost: new URL(config.github.webUrl).host,
    repoKey: (projectPath) => `${GITHUB_REPO_KEY_PREFIX}${projectPath}`,
    remoteUrl: (projectPath) =>
      `https://${new URL(config.github.webUrl).host}/${projectPath}.git`,
    gitAuthHeader: basicAuthHeader('x-access-token', config.github.pat),
    repoUrl: (projectPath) => `${config.github.webUrl}/${projectPath}`,
    resolveRepo: github.resolveRepo,
    // GitHub only recognises the marker alone on its line — a title after it turns the whole block into a plain quote.
    formatAlert: (type, title, body) =>
      `> [!${type.toUpperCase()}]\n> **${title}**\n>\n> ${body}`,
    codeChangeRequestIdentifier: (number) => `pullNumber ${number}`,
    codeChangeRequestRef: (number) => `#${number}`,
    repoIdentifiers: (projectPath) => {
      const [owner, repo] = projectPath.split('/');
      return `owner "${owner}", repo "${repo}"`;
    },
    issueIdentifiers: (projectPath, issueNumber) =>
      `${gitHosts[GitProvider.GitHub].repoIdentifiers(projectPath)}, issue_number ${issueNumber}`,
    issueTools: {
      read: new Set(['issue_read', 'pull_request_read']),
      write: new Set([
        'add_issue_comment',
        'add_reply_to_pull_request_comment',
      ]),
    },
    discussion: {
      issueComments: [
        {
          name: mcpToolName(GitProvider.GitHub, 'issue_read'),
          method: 'get_comments',
        },
      ],
      codeChangeRequestFeedback: [
        { name: githubPullRequestRead, method: 'get_comments' },
        { name: githubPullRequestRead, method: 'get_review_comments' },
        { name: githubPullRequestRead, method: 'get_reviews' },
      ],
      replies: [githubIssueComment, githubReviewReply],
      // Unlike GitLab, GitHub has two reply paths depending on where the comment lives.
      replyGuidance: `call \`${githubReviewReply}\` with the comment's id for an inline review comment, or \`${githubIssueComment}\` for a general pull request comment or review`,
    },
    fetchIssue: (projectPath, issueNumber, _issueKind, signal) =>
      github.fetchIssue(projectPath, issueNumber, signal),
    fetchRepoFile: github.fetchRepoFile,
    upsertIssueComment: github.upsertIssueComment,
    // A pull request's conversation comments are issue comments in GitHub's API.
    upsertCodeChangeRequestComment: github.upsertIssueComment,
    fetchReviewThreads: github.fetchReviewThreads,
    createDraftCodeChangeRequest: async ({
      projectPath,
      reviewerUsername,
      ...rest
    }) => {
      const pr = await github.createDraftPullRequest({
        projectPath,
        reviewer: reviewerUsername,
        ...rest,
      });
      return {
        codeChangeRequestNumber: String(pr.number),
        codeChangeRequestUrl: pr.htmlUrl,
        draft: pr.draft,
      };
    },
    updateCodeChangeRequest: ({ codeChangeRequestNumber, ...rest }) =>
      github.updatePullRequest({ prNumber: codeChangeRequestNumber, ...rest }),
  },
};

export async function resolveRepoFromUrl(
  url: string,
  signal?: AbortSignal,
): Promise<{ host: GitHost; projectPath: string; defaultBranch: string }> {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    throw errors.taskResolve.invalidRepo(`Not a valid URL: ${url}`);
  }

  const enabledHosts = Object.values(gitHosts).filter(
    (host) => config[host.provider].enabled,
  );
  const host = Object.values(gitHosts).find(
    (candidate) => candidate.webHost === parsed.host,
  );
  if (!host) {
    throw errors.taskResolve.invalidRepo(
      `Repository must be on ${enabledHosts.map((h) => h.webHost).join(' or ')}, got ${parsed.host || url}`,
    );
  }
  if (!config[host.provider].enabled) {
    throw errors.taskResolve.invalidRepo(
      `${host.name} isn't configured on this deployment`,
    );
  }

  const urlPath = parsed.pathname
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.git$/, '');
  return { host, ...(await host.resolveRepo(urlPath, signal)) };
}

export const parseRepoKey = (
  key: string,
): { host: GitHost; projectPath: string } =>
  key.startsWith(GITHUB_REPO_KEY_PREFIX)
    ? {
        host: gitHosts[GitProvider.GitHub],
        projectPath: key.slice(GITHUB_REPO_KEY_PREFIX.length),
      }
    : { host: gitHosts[GitProvider.GitLab], projectPath: key };

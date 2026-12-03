import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Sandbox } from '@alibaba-group/opensandbox';

import { config } from '#utils/config.js';

type ProjectType = 'node' | 'python' | 'go';

const PROJECT_MARKERS: [string, ProjectType][] = [
  ['package.json', 'node'],
  ['pyproject.toml', 'python'],
  ['requirements.txt', 'python'],
  ['go.mod', 'go'],
];

const PROJECT_IMAGES: Record<ProjectType, string> = {
  node: 'node:22-bookworm',
  python: 'python:3.12-bookworm',
  go: 'golang:1.23-bookworm',
};

async function pathExists(path: string): Promise<boolean> {
  return stat(path)
    .then(() => true)
    .catch(() => false);
}

export async function resolveSandboxConfig(
  worktreePath: string,
): Promise<{ image: string }> {
  for (const [marker, type] of PROJECT_MARKERS) {
    if (await pathExists(join(worktreePath, marker))) {
      return { image: PROJECT_IMAGES[type] };
    }
  }

  // Monorepos keep their manifests in subfolders; the node image also has git and python3.
  return { image: PROJECT_IMAGES.node };
}

// The sandbox only ever sees this; the egress proxy swaps in the real token as the request leaves.
const CREDENTIAL_PLACEHOLDER = 'injected-by-sandbox-proxy';

export async function createSandbox({
  repoKey,
  image,
  volumes,
  signal,
}: {
  repoKey: string;
  image: string;
  volumes: {
    name: string;
    hostPath: string;
    mountPath: string;
    readOnly?: boolean;
  }[];
  signal?: AbortSignal;
}): Promise<Sandbox> {
  const { egressAllow } = config.openSandbox;
  const credentials = config.openSandbox.credentials[repoKey] ?? [];
  const allowedHosts = [
    ...new Set([...egressAllow, ...credentials.map((c) => c.host)]),
  ];

  const sandbox = await Sandbox.create({
    connectionConfig: {
      domain: config.openSandbox.url,
      apiKey: config.openSandbox.apiKey,
      requestTimeoutSeconds: config.openSandbox.requestTimeoutSeconds,
      useServerProxy: config.openSandbox.useServerProxy,
    },
    image,
    resource: config.openSandbox.resource,
    timeoutSeconds: config.openSandbox.timeoutSeconds,
    volumes: volumes.map((v) => ({
      name: v.name,
      host: { path: v.hostPath },
      mountPath: v.mountPath,
      readOnly: v.readOnly ?? false,
    })),
    env: Object.fromEntries(
      credentials.map((c) => [c.env, CREDENTIAL_PLACEHOLDER]),
    ),
    // credentialProxy is rejected without a networkPolicy, so credentials alone get an allow-all one.
    ...((egressAllow.length || credentials.length) && {
      networkPolicy: egressAllow.length
        ? {
            defaultAction: 'deny',
            egress: allowedHosts.map((target) => ({ action: 'allow', target })),
          }
        : { defaultAction: 'allow', egress: [] },
    }),
    ...(credentials.length && { credentialProxy: { enabled: true } }),
    signal,
  });

  if (credentials.length) {
    try {
      await sandbox.credentialVault.create({
        credentials: credentials.map((c, i) => ({
          name: `cred-${i}`,
          source: { value: c.token },
        })),
        // bearer replaces any Authorization the client sends, so tools that insist on a token (npm's ENEEDAUTH) can use the placeholder.
        bindings: credentials.map((c, i) => ({
          name: `bind-${i}`,
          match: { hosts: [c.host] },
          auth: { type: 'bearer', credential: `cred-${i}` },
        })),
      });
    } catch (err) {
      await sandbox.kill().catch(() => {});
      throw err;
    }
  }

  return sandbox;
}

// The sandbox always writes as root — skip if the backend is root too (prod), a no-op there.
export async function reclaimSandboxWrites(
  sandbox: Sandbox,
  paths: string[],
): Promise<void> {
  if (process.getuid === undefined || process.getuid() === 0) return;
  try {
    await sandbox.commands.run(
      `chown -R ${process.getuid()}:${process.getgid!()} ${paths.join(' ')}`,
      { timeoutSeconds: 30 },
    );
  } catch {
    // Best-effort — a cleanup hiccup shouldn't fail an otherwise-successful run.
  }
}

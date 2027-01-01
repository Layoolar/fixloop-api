import { createPrivateKey, type KeyObject } from "node:crypto";
import { SignJWT } from "jose";

// GitHub App client (Plan §9). Installation tokens live in memory only, are never logged
// and are never returned to the frontend. The App has no Contents permission.

export interface GitHubRepo {
  id: number;
  fullName: string;
  defaultBranch: string;
  private: boolean;
  /** GitHub topics, e.g. "fixloop-system-acme" (used to import a system). */
  topics?: string[];
  /** The repo's own description and main language on GitHub. */
  description?: string | null;
  language?: string | null;
}

export interface GitHubInstallationInfo {
  id: number;
  account: { id: number; login: string; type: string };
}

export interface DispatchResult {
  runId?: number;
  runUrl?: string;
}

export interface GitHubApi {
  getInstallation(installationId: number): Promise<GitHubInstallationInfo>;
  listInstallationRepos(installationId: number): Promise<GitHubRepo[]>;
  deleteInstallation(installationId: number): Promise<void>;
  /** "present" | "missing" for .github/workflows/<file> (Actions read permission). */
  getWorkflowStatus(installationId: number, fullName: string, file: string): Promise<"present" | "missing">;
  dispatchWorkflow(
    installationId: number,
    fullName: string,
    file: string,
    ref: string,
    inputs: Record<string, string>,
  ): Promise<DispatchResult>;
  exchangeOAuthCode(code: string): Promise<string>;
  listUserInstallationIds(userToken: string): Promise<number[]>;
  /** How `head` relates to `base` (commits or tags): "ahead" or "identical" means head includes base. */
  compareCommits(installationId: number, fullName: string, base: string, head: string): Promise<"ahead" | "behind" | "identical" | "diverged">;
  /** Issue tracker (needs the Issues read and write permission on the App). */
  createIssue(installationId: number, fullName: string, issue: { title: string; body: string }): Promise<{ number: number; url: string }>;
  commentOnIssue(installationId: number, fullName: string, number: number, body: string): Promise<void>;
  /** The repo's Actions public key, for sealing secrets (Secrets read permission). */
  getSecretsPublicKey(installationId: number, fullName: string): Promise<{ keyId: string; key: string }>;
  /** Names of the repo's Actions secrets (never values). */
  listSecretNames(installationId: number, fullName: string): Promise<string[]>;
  /** Names of organization secrets shared with the repo (never values). */
  listOrgSecretNames(installationId: number, fullName: string): Promise<string[]>;
  /** Saves an already sealed value (Secrets write permission). */
  putSecret(installationId: number, fullName: string, name: string, encryptedValue: string, keyId: string): Promise<void>;
  deleteSecret(installationId: number, fullName: string, name: string): Promise<void>;
}

export class GitHubError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

interface ClientOptions {
  appId: string;
  privateKeyPem: string;
  clientId: string;
  clientSecret: string;
  apiBase?: string;
  webBase?: string;
}

export function createGitHubClient(opts: ClientOptions): GitHubApi {
  const apiBase = opts.apiBase ?? "https://api.github.com";
  const webBase = opts.webBase ?? "https://github.com";
  let key: KeyObject | undefined;
  const tokenCache = new Map<number, { token: string; expiresAt: number }>();

  async function appJwt(): Promise<string> {
    if (!opts.privateKeyPem.includes("BEGIN")) throw new GitHubError("GitHub App private key is not configured", 500);
    // createPrivateKey accepts both PKCS#1 (GitHub's format) and PKCS#8.
    key ??= createPrivateKey(opts.privateKeyPem);
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({})
      .setProtectedHeader({ alg: "RS256" })
      .setIssuedAt(now - 60)
      .setExpirationTime(now + 9 * 60)
      .setIssuer(opts.appId)
      .sign(key);
  }

  async function request<T>(
    method: string,
    path: string,
    auth: string,
    body?: unknown,
  ): Promise<{ status: number; data: T }> {
    let res: Response;
    try {
      res = await fetch(`${apiBase}${path}`, {
        method,
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${auth}`,
          "x-github-api-version": "2022-11-28",
          "user-agent": "fixloop-api",
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      throw new GitHubError(`GitHub ${method} ${path.split("?")[0]} failed (network)`, 502);
    }
    const text = await res.text();
    let data: unknown = undefined;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = undefined;
      }
    }
    if (!res.ok) {
      const msg = (data as { message?: string } | undefined)?.message ?? res.statusText;
      throw new GitHubError(`GitHub ${method} ${path.split("?")[0]}: ${String(msg).slice(0, 200)}`, res.status);
    }
    return { status: res.status, data: data as T };
  }

  async function installationToken(installationId: number): Promise<string> {
    const cached = tokenCache.get(installationId);
    if (cached && cached.expiresAt - Date.now() > 5 * 60 * 1000) return cached.token;
    const { data } = await request<{ token: string; expires_at: string }>(
      "POST",
      `/app/installations/${installationId}/access_tokens`,
      await appJwt(),
    );
    tokenCache.set(installationId, { token: data.token, expiresAt: Date.parse(data.expires_at) });
    return data.token;
  }

  return {
    async getInstallation(installationId) {
      const { data } = await request<{ id: number; account: { id: number; login: string; type: string } }>(
        "GET",
        `/app/installations/${installationId}`,
        await appJwt(),
      );
      return { id: data.id, account: { id: data.account.id, login: data.account.login, type: data.account.type } };
    },

    async listInstallationRepos(installationId) {
      const token = await installationToken(installationId);
      const repos: GitHubRepo[] = [];
      for (let page = 1; page <= 20; page++) {
        const { data } = await request<{
          repositories: Array<{ id: number; full_name: string; default_branch: string; private: boolean; topics?: string[]; description?: string | null; language?: string | null }>;
        }>("GET", `/installation/repositories?per_page=100&page=${page}`, token);
        for (const r of data.repositories) {
          repos.push({ id: r.id, fullName: r.full_name, defaultBranch: r.default_branch, private: r.private, topics: r.topics ?? [], description: r.description ?? null, language: r.language ?? null });
        }
        if (data.repositories.length < 100) break;
      }
      return repos;
    },

    async deleteInstallation(installationId) {
      tokenCache.delete(installationId);
      await request("DELETE", `/app/installations/${installationId}`, await appJwt());
    },

    async getWorkflowStatus(installationId, fullName, file) {
      const token = await installationToken(installationId);
      try {
        await request("GET", `/repos/${fullName}/actions/workflows/${encodeURIComponent(file)}`, token);
        return "present";
      } catch (err) {
        if (err instanceof GitHubError && err.status === 404) return "missing";
        throw err;
      }
    },

    async dispatchWorkflow(installationId, fullName, file, ref, inputs) {
      const token = await installationToken(installationId);
      const { status, data } = await request<{ workflow_run_id?: number; html_url?: string } | undefined>(
        "POST",
        `/repos/${fullName}/actions/workflows/${encodeURIComponent(file)}/dispatches`,
        token,
        { ref, inputs },
      );
      // Current API returns 200 with run details; older versions return 204 with no body.
      if (status === 200 && data?.workflow_run_id) return { runId: data.workflow_run_id, runUrl: data.html_url };
      return {};
    },

    async compareCommits(installationId, fullName, base, head) {
      const token = await installationToken(installationId);
      const { data } = await request<{ status: "ahead" | "behind" | "identical" | "diverged" }>(
        "GET",
        `/repos/${fullName}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}?per_page=1`,
        token,
      );
      return data.status;
    },

    async createIssue(installationId, fullName, issue) {
      const token = await installationToken(installationId);
      const { data } = await request<{ number: number; html_url: string }>("POST", `/repos/${fullName}/issues`, token, issue);
      return { number: data.number, url: data.html_url };
    },

    async commentOnIssue(installationId, fullName, number, body) {
      const token = await installationToken(installationId);
      await request("POST", `/repos/${fullName}/issues/${number}/comments`, token, { body });
    },

    async getSecretsPublicKey(installationId, fullName) {
      const token = await installationToken(installationId);
      const { data } = await request<{ key_id: string; key: string }>("GET", `/repos/${fullName}/actions/secrets/public-key`, token);
      return { keyId: data.key_id, key: data.key };
    },

    async listSecretNames(installationId, fullName) {
      const token = await installationToken(installationId);
      const { data } = await request<{ secrets: Array<{ name: string }> }>("GET", `/repos/${fullName}/actions/secrets?per_page=100`, token);
      return data.secrets.map((s) => s.name);
    },

    async listOrgSecretNames(installationId, fullName) {
      const token = await installationToken(installationId);
      const { data } = await request<{ secrets: Array<{ name: string }> }>("GET", `/repos/${fullName}/actions/organization-secrets?per_page=100`, token);
      return data.secrets.map((s) => s.name);
    },

    async putSecret(installationId, fullName, name, encryptedValue, keyId) {
      const token = await installationToken(installationId);
      await request("PUT", `/repos/${fullName}/actions/secrets/${encodeURIComponent(name)}`, token, { encrypted_value: encryptedValue, key_id: keyId });
    },

    async deleteSecret(installationId, fullName, name) {
      const token = await installationToken(installationId);
      try {
        await request("DELETE", `/repos/${fullName}/actions/secrets/${encodeURIComponent(name)}`, token);
      } catch (err) {
        if (!(err instanceof GitHubError && err.status === 404)) throw err;
      }
    },

    async exchangeOAuthCode(code) {
      let res: Response;
      try {
        res = await fetch(`${webBase}/login/oauth/access_token`, {
          method: "POST",
          headers: { accept: "application/json", "content-type": "application/json", "user-agent": "fixloop-api" },
          body: JSON.stringify({ client_id: opts.clientId, client_secret: opts.clientSecret, code }),
          signal: AbortSignal.timeout(15000),
        });
      } catch {
        throw new GitHubError("GitHub OAuth exchange failed (network)", 502);
      }
      const data = (await res.json().catch(() => ({}))) as { access_token?: string; error?: string };
      if (!res.ok || !data.access_token) throw new GitHubError(`GitHub OAuth exchange failed: ${data.error ?? res.status}`, 400);
      return data.access_token;
    },

    async listUserInstallationIds(userToken) {
      const ids: number[] = [];
      for (let page = 1; page <= 10; page++) {
        const { data } = await request<{ installations: Array<{ id: number }> }>(
          "GET",
          `/user/installations?per_page=100&page=${page}`,
          userToken,
        );
        ids.push(...data.installations.map((i) => i.id));
        if (data.installations.length < 100) break;
      }
      return ids;
    },
  };
}

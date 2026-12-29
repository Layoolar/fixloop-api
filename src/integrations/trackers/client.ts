import type { TrackerKind } from "@prisma/client";

// Issue trackers (Brainstorm §8, step 8): "Create ticket" sends an issue to Linear or Jira with the
// summary, findings and a link back. GitHub Issues goes through the installed GitHub App instead
// (see GitHubApi.createIssue), so it has no credentials here.

export interface TrackerCreds {
  /** linear: personal API key; jira: API token. */
  apiKey?: string;
  /** jira: the Atlassian account email the token belongs to. */
  email?: string;
}

export interface TrackerSettings {
  /** linear */
  teamId?: string;
  /** jira: acme.atlassian.net */
  site?: string;
  projectKey?: string;
  issueType?: string;
  /** github */
  repositoryId?: string;
}

export interface TrackerApi {
  /** Checks the credentials and settings; returns a short description of the target ("Acme / ENG"). */
  verify(kind: "linear" | "jira", creds: TrackerCreds, settings: TrackerSettings): Promise<{ target: string }>;
  createTicket(kind: "linear" | "jira", creds: TrackerCreds, settings: TrackerSettings, ticket: { title: string; body: string }): Promise<{ ref: string; url: string }>;
  comment(kind: "linear" | "jira", creds: TrackerCreds, settings: TrackerSettings, ref: string, body: string): Promise<void>;
}

export class TrackerError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
  }
}

export const TRACKER_LABEL: Record<TrackerKind, string> = { linear: "Linear", jira: "Jira", github: "GitHub Issues" };

/** Plain text as Atlassian Document Format: one paragraph per blank-line block. */
export function adf(text: string) {
  return {
    type: "doc",
    version: 1,
    content: text
      .split(/\n{2,}/)
      .filter((p) => p.trim())
      .map((p) => ({ type: "paragraph", content: [{ type: "text", text: p.slice(0, 30_000) }] })),
  };
}

export function createTrackerClient(): TrackerApi {
  async function http<T>(label: string, url: string, init: { method: string; headers: Record<string, string>; body?: unknown }): Promise<T> {
    let res: Response;
    try {
      res = await fetch(url, {
        method: init.method,
        headers: { accept: "application/json", "content-type": "application/json", ...init.headers },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw new TrackerError(`Could not reach ${label}`);
    }
    if (res.status === 401 || res.status === 403) throw new TrackerError(`${label} refused the credentials`, res.status);
    if (!res.ok) throw new TrackerError(`${label} answered ${res.status}`, res.status);
    return (await res.json().catch(() => ({}))) as T;
  }

  async function linear<T>(creds: TrackerCreds, query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const r = await http<{ data?: T; errors?: Array<{ message: string }> }>("Linear", "https://api.linear.app/graphql", {
      method: "POST",
      headers: { authorization: creds.apiKey ?? "" },
      body: { query, variables },
    });
    if (r.errors?.length || !r.data) throw new TrackerError(`Linear: ${(r.errors?.[0]?.message ?? "no data").slice(0, 120)}`);
    return r.data;
  }

  const jira = <T>(creds: TrackerCreds, settings: TrackerSettings, method: string, path: string, body?: unknown) =>
    http<T>("Jira", `https://${settings.site}${path}`, {
      method,
      headers: { authorization: `Basic ${Buffer.from(`${creds.email}:${creds.apiKey}`).toString("base64")}` },
      body,
    });

  return {
    async verify(kind, creds, settings) {
      if (kind === "linear") {
        const d = await linear<{ team: { name: string; key: string } | null }>(creds, "query($id: String!) { team(id: $id) { name key } }", { id: settings.teamId });
        if (!d.team) throw new TrackerError("Linear team not found");
        return { target: `${d.team.name} (${d.team.key})` };
      }
      const p = await jira<{ key: string; name: string }>(creds, settings, "GET", `/rest/api/3/project/${encodeURIComponent(settings.projectKey ?? "")}`);
      return { target: `${p.name} (${p.key})` };
    },

    async createTicket(kind, creds, settings, ticket) {
      if (kind === "linear") {
        const d = await linear<{ issueCreate: { success: boolean; issue: { identifier: string; url: string } | null } }>(
          creds,
          "mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { identifier url } } }",
          { input: { teamId: settings.teamId, title: ticket.title, description: ticket.body } },
        );
        if (!d.issueCreate.success || !d.issueCreate.issue) throw new TrackerError("Linear did not create the issue");
        return { ref: d.issueCreate.issue.identifier, url: d.issueCreate.issue.url };
      }
      const r = await jira<{ key: string }>(creds, settings, "POST", "/rest/api/3/issue", {
        fields: { project: { key: settings.projectKey }, summary: ticket.title.slice(0, 250), issuetype: { name: settings.issueType || "Bug" }, description: adf(ticket.body) },
      });
      return { ref: r.key, url: `https://${settings.site}/browse/${r.key}` };
    },

    async comment(kind, creds, settings, ref, body) {
      if (kind === "linear") {
        const d = await linear<{ issue: { id: string } | null }>(creds, "query($id: String!) { issue(id: $id) { id } }", { id: ref });
        if (!d.issue) throw new TrackerError("Linear issue not found");
        await linear(creds, "mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }", { input: { issueId: d.issue.id, body } });
        return;
      }
      await jira(creds, settings, "POST", `/rest/api/3/issue/${encodeURIComponent(ref)}/comment`, { body: adf(body) });
    },
  };
}

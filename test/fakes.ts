import { WhatsAppError, type WhatsAppApi } from "../src/integrations/whatsapp/client.js";
import { SlackError, type SlackApi, type SlackChannel } from "../src/integrations/slack/client.js";
import { HelpdeskError, type HelpdeskApi, type HelpdeskConn, type Ticket } from "../src/integrations/helpdesk/client.js";
import { TrackerError, type TrackerApi } from "../src/integrations/trackers/client.js";
import type { DispatchResult, GitHubApi, GitHubInstallationInfo, GitHubRepo } from "../src/integrations/github/client.js";
import { GitHubError } from "../src/integrations/github/client.js";
import type { InlineButton, SendOptions, TelegramApi } from "../src/integrations/telegram/client.js";

export class FakeGitHub implements GitHubApi {
  installations = new Map<number, { info: GitHubInstallationInfo; repos: GitHubRepo[] }>();
  /** OAuth code -> installation ids that user can access */
  oauthCodes = new Map<string, number[]>();
  workflows = new Set<string>(); // fullName with workflow present
  dispatches: Array<{ installationId: number; fullName: string; file: string; ref: string; inputs: Record<string, string> }> = [];
  deleted: number[] = [];
  failDispatch: number | null = null;
  private nextRunId = 9000;

  addInstallation(id: number, login: string, repos: Array<Partial<GitHubRepo> & { id: number; fullName: string }>) {
    this.installations.set(id, {
      info: { id, account: { id: id * 10, login, type: "Organization" } },
      repos: repos.map((r) => ({ defaultBranch: "main", private: true, ...r })),
    });
  }
  async getInstallation(id: number) {
    const i = this.installations.get(id);
    if (!i) throw new GitHubError("Not Found", 404);
    return i.info;
  }
  async listInstallationRepos(id: number) {
    return this.installations.get(id)?.repos ?? [];
  }
  async deleteInstallation(id: number) {
    this.deleted.push(id);
    this.installations.delete(id);
  }
  async getWorkflowStatus(_id: number, fullName: string) {
    return this.workflows.has(fullName) ? ("present" as const) : ("missing" as const);
  }
  async dispatchWorkflow(installationId: number, fullName: string, file: string, ref: string, inputs: Record<string, string>): Promise<DispatchResult> {
    if (this.failDispatch) throw new GitHubError("dispatch failed", this.failDispatch);
    if (!this.workflows.has(fullName)) throw new GitHubError("Not Found", 404);
    this.dispatches.push({ installationId, fullName, file, ref, inputs });
    const runId = this.nextRunId++;
    return { runId, runUrl: `https://github.com/${fullName}/actions/runs/${runId}` };
  }
  async exchangeOAuthCode(code: string) {
    if (!this.oauthCodes.has(code)) throw new GitHubError("bad_verification_code", 400);
    return `user-token-${code}`;
  }
  async listUserInstallationIds(token: string) {
    return this.oauthCodes.get(token.replace("user-token-", "")) ?? [];
  }
  /** "repo base...head" -> status; anything not listed is "diverged". */
  compares = new Map<string, "ahead" | "behind" | "identical" | "diverged">();
  /** Repos where compare fails, as it does without the Contents permission. */
  noCompare = new Set<string>();
  issues: Array<{ fullName: string; number: number; title: string; body: string; comments: string[] }> = [];
  async createIssue(_id: number, fullName: string, issue: { title: string; body: string }) {
    const number = this.issues.length + 1;
    this.issues.push({ fullName, number, ...issue, comments: [] });
    return { number, url: `https://github.com/${fullName}/issues/${number}` };
  }
  /** Repos where the App has the Secrets permission. */
  secretsAllowed = new Set<string>();
  secrets = new Map<string, Map<string, { encryptedValue: string; keyId: string }>>();
  /** The repo's sealing key (base64); tests that open sealed values set a real one. */
  publicKey = Buffer.alloc(32, 3).toString("base64");
  async getSecretsPublicKey(_id: number, fullName: string) {
    if (!this.secretsAllowed.has(fullName)) throw new GitHubError("Resource not accessible by integration", 403);
    return { keyId: "key-1", key: this.publicKey };
  }
  async listSecretNames(_id: number, fullName: string) {
    if (!this.secretsAllowed.has(fullName)) throw new GitHubError("Resource not accessible by integration", 403);
    return [...(this.secrets.get(fullName)?.keys() ?? [])];
  }
  /** Organization secrets shared with a repo. */
  orgSecrets = new Map<string, string[]>();
  async listOrgSecretNames(_id: number, fullName: string) {
    if (!this.secretsAllowed.has(fullName)) throw new GitHubError("Resource not accessible by integration", 403);
    return this.orgSecrets.get(fullName) ?? [];
  }
  async putSecret(_id: number, fullName: string, name: string, encryptedValue: string, keyId: string) {
    if (!this.secretsAllowed.has(fullName)) throw new GitHubError("Resource not accessible by integration", 403);
    if (!this.secrets.has(fullName)) this.secrets.set(fullName, new Map());
    this.secrets.get(fullName)!.set(name, { encryptedValue, keyId });
  }
  async deleteSecret(_id: number, fullName: string, name: string) {
    this.secrets.get(fullName)?.delete(name);
  }
  async commentOnIssue(_id: number, fullName: string, number: number, body: string) {
    this.issues.find((i) => i.fullName === fullName && i.number === number)?.comments.push(body);
  }
  async compareCommits(_id: number, fullName: string, base: string, head: string) {
    if (this.noCompare.has(fullName)) throw new GitHubError("Resource not accessible by integration", 403);
    return this.compares.get(`${fullName} ${base}...${head}`) ?? "diverged";
  }
}
import { TelegramError } from "../src/integrations/telegram/client.js";

export const VALID_BOT_TOKEN = "1234567890:AAH_test_token_abcdefghijklmnopqrstuv";

export class FakeTelegram implements TelegramApi {
  webhooks = new Map<string, { url: string; secretToken: string }>();
  sent: Array<{ token: string; chatId: string; text: string; replyToMessageId?: number; buttons?: InlineButton[][]; forceReply?: boolean; messageId?: number }> = [];
  edits: Array<{ token: string; chatId: string; messageId: number; text: string; buttons?: InlineButton[][] }> = [];
  answers: Array<{ callbackQueryId: string; text?: string; showAlert?: boolean }> = [];
  webhookUpdates = new Map<string, string[]>();
  failSend = false;
  failSetWebhook = false;
  private nextMessageId = 1000;

  /** Extra bots by token, e.g. a shared bot with its own id. */
  bots = new Map<string, { id: number; username: string }>();

  async getMe(token: string) {
    const extra = this.bots.get(token);
    if (extra) return extra;
    if (token !== VALID_BOT_TOKEN && !token.startsWith("1234567890:")) throw new TelegramError("Unauthorized", 401);
    return { id: 1234567890, username: "fixloop_test_bot" };
  }
  async setWebhook(token: string, opts: { url: string; secretToken: string; allowedUpdates?: string[] }) {
    if (this.failSetWebhook) throw new TelegramError("bad webhook");
    this.webhooks.set(token, { url: opts.url, secretToken: opts.secretToken });
    this.webhookUpdates.set(token, opts.allowedUpdates ?? []);
  }
  async deleteWebhook(token: string) {
    this.webhooks.delete(token);
  }
  async sendMessage(token: string, opts: SendOptions) {
    if (this.failSend) throw new TelegramError("Forbidden: bot was blocked by the user", 403);
    const messageId = this.nextMessageId++;
    // Only the fields a test set, so toEqual on plain sends keeps working.
    const entry: (typeof this.sent)[number] = { token, chatId: opts.chatId, text: opts.text };
    if (opts.replyToMessageId !== undefined) entry.replyToMessageId = opts.replyToMessageId;
    if (opts.buttons) entry.buttons = opts.buttons;
    if (opts.forceReply) entry.forceReply = true;
    Object.defineProperty(entry, "messageId", { value: messageId, enumerable: false });
    this.sent.push(entry);
    return { messageId };
  }
  async editMessageText(token: string, opts: { chatId: string; messageId: number; text: string; buttons?: InlineButton[][] }) {
    this.edits.push({ token, ...opts });
  }
  async answerCallbackQuery(_token: string, opts: { callbackQueryId: string; text?: string; showAlert?: boolean }) {
    this.answers.push(opts);
  }
  /** Messages sent to one chat. */
  to(chatId: string | number) {
    return this.sent.filter((m) => m.chatId === String(chatId));
  }
}

let updateId = 5000;
export function tgUpdate(opts: { chatId?: number; text?: string; messageId?: number; updateId?: number; fromId?: number; isBot?: boolean }) {
  updateId += 1;
  return {
    update_id: opts.updateId ?? updateId,
    message: {
      message_id: opts.messageId ?? updateId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: opts.chatId ?? 777, type: "private" },
      from: { id: opts.fromId ?? 42, is_bot: opts.isBot ?? false, first_name: "Ada", last_name: "User" },
      text: opts.text ?? "My payment failed",
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Slack, helpdesks, trackers (step 8)

export const VALID_SLACK_TOKEN = "xoxb-test-valid-token";
export const SLACK_SIGNING_SECRET = "slack-signing-secret-test-0123456789";

export class FakeSlack implements SlackApi {
  posts: Array<{ channel: string; text: string; threadTs?: string; buttons?: InlineButton[][]; ts: string }> = [];
  updates: Array<{ channel: string; ts: string; text: string; buttons?: InlineButton[][] }> = [];
  views: Array<{ triggerId: string; view: Record<string, unknown> }> = [];
  ephemeral: Array<{ channel: string; user: string; text: string }> = [];
  channels: SlackChannel[] = [
    { id: "C0TEAM", name: "support-team", isPrivate: true, isShared: false },
    { id: "C0ACME", name: "acme-shared", isPrivate: false, isShared: true },
  ];
  users = new Map<string, { name: string | null; email: string | null; isBot: boolean }>();
  private seq = 1000;
  oauthCalls: Array<{ code: string; redirectUri: string }> = [];
  async oauthAccess(opts: { clientId: string; clientSecret: string; code: string; redirectUri: string }) {
    this.oauthCalls.push({ code: opts.code, redirectUri: opts.redirectUri });
    if (opts.code !== "good-code") throw new SlackError("Slack refused the request (invalid_code)", "invalid_code");
    return { botToken: VALID_SLACK_TOKEN, botUserId: "U_BOT", teamId: "T_ONECLICK", teamName: "One Click Shop" };
  }
  async authTest(token: string) {
    if (token !== VALID_SLACK_TOKEN) throw new SlackError("Slack refused the request (invalid_auth)", "invalid_auth");
    return { teamId: "T_DEMO", teamName: "Demo Shop", botUserId: "U_BOT" };
  }
  async postMessage(_token: string, opts: { channel: string; text: string; threadTs?: string; buttons?: InlineButton[][] }) {
    const ts = `1700000000.${String(++this.seq).padStart(6, "0")}`;
    this.posts.push({ ...opts, ts });
    return { ts };
  }
  async updateMessage(_token: string, opts: { channel: string; ts: string; text: string; buttons?: InlineButton[][] }) {
    this.updates.push(opts);
  }
  async listChannels() {
    return this.channels;
  }
  async userInfo(_token: string, userId: string) {
    return this.users.get(userId) ?? { name: `User ${userId}`, email: null, isBot: false };
  }
  async openView(_token: string, triggerId: string, view: Record<string, unknown>) {
    this.views.push({ triggerId, view });
  }
  async postEphemeral(_token: string, opts: { channel: string; user: string; text: string }) {
    this.ephemeral.push(opts);
  }
  to(channel: string) {
    return this.posts.filter((p) => p.channel === channel);
  }
}

export class FakeHelpdesk implements HelpdeskApi {
  tickets = new Map<string, Ticket>();
  notes: Array<{ kind: string; ticketId: string; body: string }> = [];
  failVerify = false;
  async verify(conn: HelpdeskConn) {
    if (this.failVerify) throw new HelpdeskError("Zendesk refused the credentials", 401);
    return { name: "Agent Sam", ...(conn.kind === "intercom" ? { adminId: "991" } : {}) };
  }
  async fetchTicket(conn: HelpdeskConn, ticketId: string) {
    const t = this.tickets.get(`${conn.kind}:${ticketId}`);
    if (!t) throw new HelpdeskError("not found", 404);
    return t;
  }
  async postNote(conn: HelpdeskConn, ticketId: string, body: string) {
    this.notes.push({ kind: conn.kind, ticketId, body });
    return { noteId: `n${this.notes.length}` };
  }
}

export class FakeTrackers implements TrackerApi {
  tickets: Array<{ kind: string; title: string; body: string; ref: string; comments: string[] }> = [];
  async verify(kind: "linear" | "jira", creds: { apiKey?: string }) {
    if (creds.apiKey?.startsWith("bad")) throw new TrackerError(`${kind} refused the credentials`, 401);
    return { target: kind === "linear" ? "Engineering (ENG)" : "Support (SUP)" };
  }
  async createTicket(kind: "linear" | "jira", _c: unknown, _s: unknown, ticket: { title: string; body: string }) {
    const ref = kind === "linear" ? `ENG-${this.tickets.length + 1}` : `SUP-${this.tickets.length + 1}`;
    this.tickets.push({ kind, ...ticket, ref, comments: [] });
    return { ref, url: kind === "linear" ? `https://linear.app/demo/issue/${ref}` : `https://demo.atlassian.net/browse/${ref}` };
  }
  async comment(_kind: "linear" | "jira", _c: unknown, _s: unknown, ref: string, body: string) {
    this.tickets.find((t) => t.ref === ref)?.comments.push(body);
  }
}

export const WHATSAPP_ENV = {
  WHATSAPP_ACCESS_TOKEN: "wa-test-token-0123456789",
  WHATSAPP_APP_SECRET: "wa-app-secret-0123456789",
  WHATSAPP_PHONE_NUMBER_ID: "100200300400",
  WHATSAPP_VERIFY_TOKEN: "wa-verify-token-0123456789",
};

export class FakeWhatsApp implements WhatsAppApi {
  sent: Array<{ to: string; text: string; replyTo?: string; messageId: string }> = [];
  /** Set to make the next send fail. */
  failNext: WhatsAppError | null = null;
  private seq = 0;
  async sendText(token: string, phoneNumberId: string, opts: { to: string; text: string; replyTo?: string }) {
    if (token !== WHATSAPP_ENV.WHATSAPP_ACCESS_TOKEN || phoneNumberId !== WHATSAPP_ENV.WHATSAPP_PHONE_NUMBER_ID) throw new WhatsAppError("The WhatsApp access token is invalid or expired", 190);
    if (this.failNext) {
      const e = this.failNext;
      this.failNext = null;
      throw e;
    }
    const messageId = `wamid.OUT${++this.seq}`;
    this.sent.push({ ...opts, messageId });
    return { messageId };
  }
  async phoneInfo() {
    return { displayPhoneNumber: "+1 555-641-3894", verifiedName: "Fixloop" };
  }
  to(waId: string) {
    return this.sent.filter((s) => s.to === waId);
  }
}

// ---------------------------------------------------------------------------------------------
// A WooCommerce shop with our plugin (WooCommerce-Plan §4)

import { pingProof, signatureValid } from "../src/shops/signing.js";
import { ShopCallError, type ShopTransport } from "../src/shops/transport.js";

/** Answers like the plugin does: checks the signature, refuses a repeated call, then runs the endpoint. */
export class FakeShop implements ShopTransport {
  secret = "";
  calls: Array<{ url: string; endpoint: string; body: Record<string, unknown> }> = [];
  down = false;
  /** Answers pings without knowing the secret (someone else's site). */
  impostor = false;
  handlers: Record<string, (body: Record<string, unknown>) => { status?: number; body: unknown }> = {};
  private seen = new Set<string>();

  async post(url: string, headers: Record<string, string>, body: string) {
    if (this.down) throw new ShopCallError("We couldn't reach the shop", "unreachable");
    const endpoint = url.split("chattaloop/v1/")[1] ?? "";
    const nonce = headers["x-chattaloop-nonce"] ?? "";
    const parts = { direction: "api-to-shop" as const, timestamp: headers["x-chattaloop-timestamp"] ?? "", nonce, method: "POST", path: `/chattaloop/v1/${endpoint}`, body };
    if (!this.impostor && (!signatureValid(this.secret, parts, headers["x-chattaloop-signature"] ?? "") || this.seen.has(nonce))) return { status: 401, body: "{}" };
    this.seen.add(nonce);
    const parsed = JSON.parse(body) as Record<string, unknown>;
    this.calls.push({ url, endpoint, body: parsed });
    if (endpoint === "ping") return { status: 200, body: JSON.stringify({ proof: pingProof(this.impostor ? "guess" : this.secret, nonce), name: "Ada's Shop", plugin_version: "1.0.0" }) };
    if (endpoint === "disconnect") return { status: 200, body: JSON.stringify({ ok: true }) };
    const out = this.handlers[endpoint]?.(parsed) ?? { status: 404, body: {} };
    return { status: out.status ?? 200, body: JSON.stringify(out.body) };
  }
}

import Anthropic from "@anthropic-ai/sdk";
import { PRODUCT } from "../product.js";
import type { SetupStep } from "./status.js";

// Setup helper chat (Checklist phase 27). Answers setup questions from the guide below and the
// workspace's step states. It never receives secrets: only step keys, states and plain details.

export interface HelperInput {
  steps: Array<Pick<SetupStep, "key" | "level" | "state" | "detail" | "why">>;
  question: string;
  history: Array<{ role: "user" | "assistant"; text: string }>;
}

export type HelperAnswer = { ok: true; text: string } | { ok: false; reason: "refusal" | "api_error" | "empty" };

export interface SetupHelperClient {
  answer(input: HelperInput): Promise<HelperAnswer>;
}

const N = PRODUCT.name;

export const SETUP_GUIDE = `${N} is a support agent. Customer messages arrive from Telegram, WhatsApp, Slack, a helpdesk or the chat box on a WooCommerce shop; ${N} suggests an answer and a person approves it before it is sent.

Setup has two levels.
Level 1, start answering (no code, a few minutes):
- Channel: pick where customers message you. Telegram: use ${N}'s shared bot (one click) or your own bot from @BotFather. WhatsApp: ${N}'s shared number (connecting your own WhatsApp number isn't available yet). Slack: "Add to Slack". Helpdesk: paste its API key.
- Teach: paste your website address (${N} reads the public pages), upload PDF/Word/text files, or type questions and answers. This is "Knowledge".
- Try it: send a test message; a suggested answer from Knowledge appears in the inbox. Then you are live and get a support link and QR code.
WooCommerce shops (no code, no GitHub, no Claude key; Level 2 isn't needed):
- On Setup, Channel, "I use WooCommerce" shows the steps: install the plugin in WordPress (Plugins, Add Plugin), activate it, open ${N} in the WordPress menu, click Connect and approve. The shop needs an https:// address.
- Products and pages such as shipping and returns are then read into Knowledge by themselves, and a chat box appears on the shop. Its look and on/off switch are on Integrations.
- Order questions: ${N} looks an order up only when the customer gives its number and the matching email or phone.
- Products not arriving: WordPress background jobs (WP-Cron) may be off; the web host can turn them on.
Level 2, connect your app (for answers about orders and accounts, and bug fixes). Often done by a developer: "Send to my developer" makes an invite link.
- GitHub: install the ${N} GitHub App on the repositories of your app.
- App code: ${N} picks the main app (the one that talks to the database) by itself; if two look alike, you choose.
- Helper: add the helper file (.github/workflows/fixloop.yml) to the main app's default branch; the Setup page opens GitHub with the file filled in. Then give Claude a key: your own Anthropic API key (recommended), a Claude subscription token, or ${N}'s trial Claude. Keys are locked in your browser with GitHub's lock before saving; ${N} can't read them.
- Check: a connection test runs in your GitHub Actions (1-2 minutes) and reports each part.
Go deeper (after Level 2): connect the database (Connect Supabase, or paste the owner address once: a job in your GitHub makes a read-only login and the address is deleted, or the SQL way), let fixes open pull requests (tick "Allow GitHub Actions to create and approve pull requests" in the repo's Actions settings), add read-only log keys (Sentry, Datadog, Loki), connect an issue tracker, invite teammates.

Common problems:
- "The helper never started": GitHub Actions may be off for the repo, or the file isn't on the default branch.
- "The helper stopped early": usually no Claude key saved in the repo's GitHub secrets.
- "GitHub didn't allow saving secrets": the account owner must accept the new Secrets permission for the GitHub App (GitHub emails them).
- Database check failed: GitHub's runners must reach the database over the internet with SSL; Supabase needs the pooler address.
- Telegram bot doesn't see group messages: in @BotFather, /setprivacy, choose Disable.`;

const SYSTEM = `You are ${N}'s setup helper inside the Setup page. Answer the person's setup question in plain words, in at most 5 short sentences or bullets. No jargon; if a technical word is needed, explain it.
Use only the guide and the workspace's setup status below. If the answer isn't there, say you're not sure and suggest "Send to my developer" or booking a setup call.
Never ask for passwords, keys, tokens or database addresses, and never tell people to paste them into this chat; keys go in the Setup page's paste boxes.

<guide>
${SETUP_GUIDE}
</guide>`;

export function renderStatus(steps: HelperInput["steps"]): string {
  return steps.map((s) => `- ${s.key} (level ${s.level}): ${s.state}. ${s.detail}${s.why ? ` Why: ${s.why}` : ""}`).join("\n");
}

export function createAnthropicSetupHelper(opts: { apiKey: string; model: string }): SetupHelperClient {
  const client = new Anthropic({ apiKey: opts.apiKey, timeout: 60_000 });
  return {
    async answer(input) {
      try {
        const messages: Anthropic.MessageParam[] = [
          ...input.history.map((h) => ({ role: h.role, content: h.text })),
          { role: "user", content: `<setup_status>\n${renderStatus(input.steps)}\n</setup_status>\n\n<question>\n${input.question}\n</question>` },
        ];
        const response = await client.messages.create({
          model: opts.model,
          max_tokens: 1500,
          system: SYSTEM,
          messages,
          output_config: { effort: "low" },
        });
        if (response.stop_reason === "refusal") return { ok: false, reason: "refusal" };
        const text = response.content
          .filter((b): b is Anthropic.TextBlock => b.type === "text")
          .map((b) => b.text)
          .join("\n")
          .trim();
        return text ? { ok: true, text: text.slice(0, 3000) } : { ok: false, reason: "empty" };
      } catch {
        return { ok: false, reason: "api_error" };
      }
    },
  };
}

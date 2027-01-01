# Chattaloop's Slack app (one-click "Add to Slack")

One-time setup by the founder. Until it's done, customers connect their own Slack app from the manifest on the Integrations page.

1. Go to https://api.slack.com/apps → **Create New App** → **From a manifest** → pick your own Slack workspace.
2. Paste this manifest (change `API_URL` to the live API address, e.g. `https://api.chattaloop.com`):

   ```json
   {
     "display_information": { "name": "Chattaloop", "description": "Support issues, findings and draft replies" },
     "features": { "bot_user": { "display_name": "Chattaloop", "always_online": true } },
     "oauth_config": {
       "redirect_urls": ["API_URL/api/connections/slack/callback"],
       "scopes": { "bot": ["channels:history", "groups:history", "im:history", "mpim:history", "channels:read", "groups:read", "chat:write", "users:read", "users:read.email"] }
     },
     "settings": {
       "event_subscriptions": { "request_url": "API_URL/api/webhooks/slack", "bot_events": ["message.channels", "message.groups", "message.im", "message.mpim"] },
       "interactivity": { "is_enabled": true, "request_url": "API_URL/api/webhooks/slack" },
       "org_deploy_enabled": false,
       "socket_mode_enabled": false,
       "token_rotation_enabled": false
     }
   }
   ```

3. **Basic Information** → copy **Client ID**, **Client Secret** and **Signing Secret** into the API's `.env` as `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_SIGNING_SECRET`. Restart the API.
4. **Basic Information** → add the app icon (the Chattaloop logo).
5. **Manage Distribution** → tick the checklist → **Activate Public Distribution**. Other companies can now install it with "Add to Slack" on the Setup page.
6. Optional, later: **Submit to the Slack Marketplace** (needs a privacy policy URL, support URL and a short review by Slack).

Check: on the Setup page, the Slack tile shows **Add to Slack**. Installing it into a test workspace brings you back to Setup with "Slack is connected".

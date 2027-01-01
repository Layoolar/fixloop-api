# WooCommerce shops: plan

> Written 2027-01-01. Status: **plan, not built**. Checklist: Phases 29–33 in [Checklist.md](Checklist.md). Roadmap §4 in [Roadmap.md](Roadmap.md).
> Why this comes first: the AWS path for non-technical founders is deferred ([Non-Tech-AWS-Setup.md](Non-Tech-AWS-Setup.md)).

## 1. Goal

A WooCommerce shop owner with no developer installs one plugin, clicks "Connect", and within 5 minutes Chattaloop answers customers:

- "Where is my order?" with the real order status and tracking, after checking the customer owns the order;
- product, stock, shipping and returns questions from the shop's own products and pages;
- on the shop's website (chat box), WhatsApp, Telegram or Slack.

A person approves every reply at first, as today.

## 2. Why the current product doesn't fit

- Level 2 runs jobs in the customer's GitHub (the Action) and reads a Postgres database. WooCommerce shops have no GitHub repo for their shop, and their database is MySQL at a web host.
- So for these shops the **plugin is the data source**. Jobs run **on our side**: fixloop-api calls Claude, and Claude calls a few narrow, read-only tools that the plugin serves.

## 3. What lives where

- **New repo `fixloop-wordpress`:** the plugin (PHP, GPL licence as WordPress.org requires). Released to WordPress.org on its own schedule. Listed as "Chattaloop for WooCommerce" (WordPress.org doesn't allow someone else's brand at the start of the name).
- **fixloop-api (existing):** the shop connection, signed calls to the plugin, order tools added to quick answers, and the website chat channel.
- **fixloop-frontend (existing):** the "I use WooCommerce" setup path, the shop settings and the chat-box look.
- **Servers:** none new. Shops talk to the existing fixloop-api over HTTPS. A separate worker process can come later if tool calls get slow; it isn't needed to start.

## 4. How it works

1. **Connect.** The shop owner installs and activates the plugin and clicks "Connect to Chattaloop". The browser goes to chattaloop.com (sign up or sign in), they approve "Connect shop.example.com", and it comes back. The API and the plugin now share a per-shop secret. The API stores it encrypted.
2. **Signed calls both ways.** Every call carries an HMAC signature (a fingerprint made with the shared secret), a timestamp and a one-time number, so a copied call can't be replayed. HTTPS only.
3. **Content sync.** The plugin sends products (name, price, stock status, short description, link) and chosen pages (shipping, returns, FAQ) to Knowledge. It resends on every save or publish. Old articles are removed when a product is deleted.
4. **Order tools.** The plugin serves read-only endpoints under `/wp-json/chattaloop/v1/`:
   - `find_order(order_number, email_or_phone)` returns data only when the email or phone matches the order's billing details;
   - `my_orders()` is only for customers signed in to the shop, whose identity the plugin vouches for in the chat box (signed);
   - `product_availability(query)` returns live stock for a product search.
   Orders return: status, dates, item names and quantities, shipping method, tracking number and link, total. Never the full address, payment details or other customers.
5. **Answers.** Quick answers (`fixloop-api/src/replies/quick.ts`) gain these tools through Claude tool use. Tool results are untrusted data, like the conversation. If the customer hasn't given an order number and matching email or phone, the draft asks for them. The draft goes to the team for approval.
6. **Website chat box.** The plugin adds our small chat script to the shop's pages. It becomes a new channel (`source = "web"`), next to WhatsApp and Telegram. Approved replies appear in the box; if the visitor has left, they see the reply when they come back (same browser). The plugin can also show WhatsApp and Telegram buttons that use the shop's existing support links.

## 5. Security rules

- Plugin endpoints check the signature first, have a rate limit, and return the smallest useful data.
- Ownership check on every order lookup: order number + matching billing email or phone, or a verified signed-in shop customer. A WhatsApp sender's phone that matches the billing phone counts as a match.
- The plugin keeps a log the shop owner can see: "Chattaloop looked up order #123".
- Calls from our server to shops are checked against SSRF (being tricked into calling internal addresses): HTTPS only, the shop's address is fixed at connect time, private IP addresses are blocked after DNS lookup, a fixed path prefix, short timeouts and size limits.
- Each workspace only ever calls its own shop.
- Order details in drafts and messages follow the workspace's retention settings.
- WordPress.org rules: readable (not obfuscated) code; no data sent before the owner clicks Connect; the readme names Chattaloop as an external service with links to our terms and privacy policy.
- The plugin uses WooCommerce's order functions (`wc_get_orders`, `WC_Order`), never raw SQL, so it works with WooCommerce's newer order storage (HPOS). It declares HPOS compatibility.

## 6. Setup for the shop owner

1. Chattaloop sign-up → "I use WooCommerce" tile → "Install the plugin" (WordPress.org link, or a zip until the listing is approved).
2. In WordPress: Plugins → Add new → search "Chattaloop" → Install → Activate.
3. Chattaloop menu in WordPress → "Connect" → approve on chattaloop.com.
4. Done screen: products and pages synced (count shown), chat box on, a "Try it" link that opens the shop with the chat box.

No GitHub, no database link, no Claude key (our model, as quick answers already use it).

## 7. Tests

- Plugin: PHPUnit with WordPress and WooCommerce functions mocked (Brain Monkey), because this machine has no Docker for `wp-env`. Signature check, ownership check, fields returned, rate limit.
- API: signed calls, replay refused, SSRF guard, tool results treated as data, tenant isolation, drafts still need approval, web channel delivery.
- One live test on a real WooCommerce site (founder provides a staging shop).

## 8. Decisions (1–3 accepted 2027-01-01, as recommended)

1. **Approval:** every reply is approved at first. Later, an opt-in per shop to auto-send answers that are only an order status. *(Recommend: approve first.)*
2. **Chat box in the first release?** Yes: most shops get support questions on the site itself. WhatsApp and Telegram buttons come for free.
3. **Signed-in customers (`my_orders`)** in the first release, or order number + email only? *(Recommend: order number + email first; signed-in later.)*
4. **Price:** open (founder).

## 9. Later

- Actions with team approval: resend the order email, add an order note, cancel an unpaid order. Refunds stay with the team.
- Shop health: PHP errors, failed payments spike, WooCommerce status report → team alert.
- Other shop platforms (Shopify) using the same tool shape.

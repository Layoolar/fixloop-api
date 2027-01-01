/*! Chattaloop website chat. Added to a shop's pages by the Chattaloop for WooCommerce plugin. */
(function () {
  "use strict";
  var script = document.currentScript;
  if (!script || window.chattaloopChat) return;
  window.chattaloopChat = true;
  var src = new URL(script.src);
  var key = src.searchParams.get("k") || "";
  if (!/^[A-Za-z0-9-]{10,64}$/.test(key)) return;
  var base = src.origin + "/api/chat/" + key;
  var STORE = "chattaloop_chat";
  var MAX = 2000;

  // ---- What this browser remembers: who it is (a random value), and what was read. Saved with the first message. ----
  var memory = null;
  function load() {
    if (memory) return memory;
    try {
      var saved = JSON.parse(localStorage.getItem(STORE) || "null");
      if (saved && /^[A-Za-z0-9_-]{43}$/.test(saved.visitor)) memory = saved;
    } catch {
      /* storage is off: the chat lasts until the page is closed */
    }
    return memory;
  }
  function save() {
    try {
      localStorage.setItem(STORE, JSON.stringify(memory));
    } catch {
      /* see above */
    }
  }
  function random(bytes) {
    var a = crypto.getRandomValues(new Uint8Array(bytes));
    return btoa(String.fromCharCode.apply(null, a)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function call(path, options) {
    var headers = memory ? { "X-Chattaloop-Visitor": memory.visitor } : {};
    if (options && options.body) headers["Content-Type"] = "application/json";
    return fetch(base + path, { method: (options && options.method) || "GET", headers: headers, body: options && options.body, credentials: "omit" }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (!res.ok) throw { status: res.status };
        return body;
      });
    });
  }

  // ---- Small helpers. Text from people is only ever set as text, never as HTML. ----
  function el(tag, attrs, children) {
    var n = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === "text") n.textContent = attrs[k];
      else n.setAttribute(k, attrs[k]);
    });
    (children || []).forEach(function (c) { n.appendChild(c); });
    return n;
  }
  function link(url, text, cls) {
    return el("a", { href: url, target: "_blank", rel: "noopener noreferrer nofollow", "class": cls || "", text: text });
  }
  /** Text with its web addresses made clickable. */
  function rich(text) {
    var p = el("div", { "class": "text", dir: "auto" });
    String(text).split(/(https?:\/\/[^\s<>"]+)/).forEach(function (part, i) {
      if (i % 2 === 0) return void p.appendChild(document.createTextNode(part));
      var tail = (/[.,;:!?)\]]+$/.exec(part) || [""])[0];
      var url = part.slice(0, part.length - tail.length);
      p.appendChild(link(url, url));
      p.appendChild(document.createTextNode(tail));
    });
    return p;
  }
  /** Black or white, whichever is easier to read on the shop's colour. */
  function inkOn(hex) {
    var c = [1, 3, 5].map(function (i) {
      var v = parseInt(hex.substr(i, 2), 16) / 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    });
    var l = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    return 1.05 / (l + 0.05) >= (l + 0.05) / 0.05 ? "#fff" : "#111";
  }

  var CSS =
    ":host{all:initial}*{box-sizing:border-box;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif}" +
    ".root{position:fixed;right:16px;bottom:16px;z-index:2147483000;font-size:15px;line-height:1.45;color:#1c1f1e}" +
    "button{font:inherit;cursor:pointer;border:0}button:focus-visible,textarea:focus-visible,a:focus-visible{outline:2px solid #1c1f1e;outline-offset:2px}" +
    ".open{display:flex;align-items:center;gap:8px;padding:12px 18px;border-radius:999px;background:var(--c);color:var(--i);font-weight:600;box-shadow:0 2px 10px rgba(0,0,0,.22);position:relative}" +
    ".open svg{width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:2;stroke-linejoin:round}" +
    ".dot{position:absolute;top:-4px;right:-2px;min-width:20px;height:20px;padding:0 5px;border-radius:10px;background:#b3261e;color:#fff;font-size:12px;line-height:20px;text-align:center}" +
    ".panel{display:flex;flex-direction:column;width:360px;height:min(540px,calc(100vh - 32px));height:min(540px,calc(100dvh - 32px));background:#fff;border:1px solid #d5dad8;border-radius:12px;overflow:hidden;box-shadow:0 8px 30px rgba(0,0,0,.2)}" +
    ".head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:12px 8px 12px 16px;background:var(--c);color:var(--i)}" +
    ".head strong{font-size:16px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.close{width:40px;height:40px;border-radius:8px;background:transparent;color:inherit;font-size:24px;line-height:1}.head button:focus-visible{outline-color:var(--i)}" +
    ".log{flex:1;overflow-y:auto;padding:16px;display:flex;flex-direction:column;gap:10px;overscroll-behavior:contain}" +
    ".m{max-width:85%;padding:9px 12px;border-radius:10px;background:#eef1f0;align-self:flex-start;white-space:pre-wrap;overflow-wrap:anywhere}.m.you{align-self:flex-end;background:var(--c);color:var(--i)}.m a{color:inherit}.m.wait{opacity:.6}" +
    ".m.bad{opacity:1;background:#fdecea;color:#7a1a14}.m button{display:block;margin-top:4px;padding:0;background:none;color:inherit;text-decoration:underline}" +
    ".note{font-size:13px;color:#56605c}.else{display:flex;flex-wrap:wrap;gap:8px;padding:0 16px 10px}.else a{padding:6px 12px;border:1px solid #c3cac7;border-radius:999px;color:#1c1f1e;text-decoration:none;font-size:14px}" +
    "form{display:flex;gap:8px;align-items:flex-end;padding:10px 12px;border-top:1px solid #d5dad8}textarea{flex:1;min-height:42px;max-height:120px;resize:none;padding:9px 11px;border:1px solid #8b9692;border-radius:8px;font:inherit;font-size:16px;color:inherit;background:#fff}" +
    ".send{padding:10px 16px;border-radius:8px;background:var(--c);color:var(--i);font-weight:600}.send:disabled{opacity:.5;cursor:default}[hidden]{display:none!important}" +
    "@media(max-width:480px){.root.on{inset:0}.panel{width:100%;height:100vh;height:100dvh;border:0;border-radius:0}}";

  var ready = new Promise(function (done) {
    if (document.body) done();
    else document.addEventListener("DOMContentLoaded", function () { done(); });
  });
  Promise.all([call("/config"), ready]).then(function (got) {
    var config = got[0];
    if (!config.on) return;
    var host = el("div", { id: "chattaloop-chat" });
    var shadow = host.attachShadow({ mode: "open" });
    var color = /^#[0-9a-f]{6}$/i.test(config.color) ? config.color : "#14532d";

    var dot = el("span", { "class": "dot", hidden: "" });
    var opener = el("button", { type: "button", "class": "open", "aria-expanded": "false" }, []);
    opener.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v11H9l-5 4z"/></svg>';
    var openText = el("span", { text: "Chat with us" });
    opener.appendChild(openText);
    opener.appendChild(dot);
    var close = el("button", { type: "button", "class": "close", "aria-label": "Close chat", text: "\u00d7" });
    var log = el("div", { "class": "log", role: "log", "aria-live": "polite", tabindex: "0", "aria-label": "Messages" });
    var others = el("div", { "class": "else" }, (config.links || []).map(function (l) { return link(l.url, l.channel === "WhatsApp" ? "Chat on WhatsApp" : "Chat on Telegram"); }));
    var box = el("textarea", { rows: "1", maxlength: String(MAX), placeholder: "Write a message", "aria-label": "Write a message", dir: "auto" });
    var send = el("button", { type: "submit", "class": "send", text: "Send" });
    var form = el("form", {}, [box, send]);
    var panel = el("div", { "class": "panel", role: "dialog", "aria-label": "Chat with " + config.name, hidden: "" }, [el("div", { "class": "head" }, [el("strong", { text: config.name }), close]), log, others, form]);
    var root = el("div", { "class": "root" }, [opener, panel]);
    root.style.setProperty("--c", color);
    root.style.setProperty("--i", inkOn(color));
    others.hidden = !others.childNodes.length;
    shadow.appendChild(el("style", { text: CSS }));
    shadow.appendChild(root);
    document.body.appendChild(host);

    var messages = [];
    var waiting = []; // sent from here, not confirmed yet
    var isOpen = false;
    var timer = 0;

    function draw() {
      var atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
      log.textContent = "";
      log.appendChild(el("div", { "class": "m" }, [rich(config.greeting)]));
      messages.forEach(function (m) { log.appendChild(el("div", { "class": m.from === "you" ? "m you" : "m" }, [rich(m.text)])); });
      waiting.forEach(function (w) {
        var n = el("div", { "class": w.error ? "m you bad" : "m you wait" }, [rich(w.text)]);
        if (w.error) {
          n.appendChild(el("span", { "class": "note", text: w.error }));
          var again = el("button", { type: "button", text: "Try again" });
          again.onclick = function () { deliver(w); };
          n.appendChild(again);
        }
        log.appendChild(n);
      });
      if (messages.length && messages[messages.length - 1].from === "you") log.appendChild(el("div", { "class": "note", text: "Replies appear here. You can leave this page and come back later in this browser." }));
      if (atEnd) log.scrollTop = log.scrollHeight;
    }

    function unread() {
      var read = memory ? memory.read : null;
      var from = -1;
      messages.forEach(function (m, i) { if (m.id === read || m.from === "you") from = i; });
      return messages.length - 1 - from;
    }
    function show(list) {
      messages = list;
      if (isOpen && memory && messages.length) {
        memory.read = messages[messages.length - 1].id;
        save();
      }
      var n = isOpen ? 0 : unread();
      dot.hidden = !n;
      dot.textContent = String(n);
      openText.textContent = n ? "New reply" : "Chat with us";
      draw();
    }

    function refresh() {
      if (!load()) return Promise.resolve();
      var last = messages.length ? "?last=" + encodeURIComponent(messages[messages.length - 1].id) : "";
      return call("/messages" + last).then(function (out) { if (out.messages) show(out.messages); }, function () { /* next time */ });
    }
    function tick() {
      clearTimeout(timer);
      // Nothing to ask for before the first message, and hidden tabs stay quiet.
      if (!load() || document.hidden) return;
      refresh().then(function () {
        clearTimeout(timer);
        timer = setTimeout(tick, isOpen ? 5000 : 45000);
      });
    }

    function deliver(w) {
      w.error = "";
      draw();
      if (!load()) memory = { visitor: random(32), read: null };
      save();
      call("/messages", { method: "POST", body: JSON.stringify({ id: w.id, text: w.text }) }).then(
        function (out) {
          waiting = waiting.filter(function (x) { return x !== w; });
          show(out.messages);
          // The first automatic answer follows a moment later.
          clearTimeout(timer);
          timer = setTimeout(tick, 1500);
        },
        function (err) {
          w.error = err && err.status === 429 ? "Too many messages. Wait a minute. " : "Not sent. ";
          draw();
        },
      );
    }

    function toggle(on) {
      isOpen = on;
      panel.hidden = !on;
      opener.hidden = on;
      opener.setAttribute("aria-expanded", String(on));
      root.className = on ? "root on" : "root";
      if (on) {
        show(messages);
        log.scrollTop = log.scrollHeight;
        box.focus();
      } else opener.focus();
      tick();
    }
    opener.onclick = function () { toggle(true); };
    close.onclick = function () { toggle(false); };
    panel.addEventListener("keydown", function (e) {
      // The shop's own keyboard shortcuts must not fire while someone types.
      e.stopPropagation();
      if (e.key === "Escape") toggle(false);
    });
    box.addEventListener("keydown", function (e) {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        form.requestSubmit();
      }
    });
    box.addEventListener("input", function () {
      box.style.height = "auto";
      box.style.height = Math.min(box.scrollHeight + 2, 120) + "px";
    });
    form.onsubmit = function (e) {
      e.preventDefault();
      var text = box.value.trim();
      if (!text) return;
      var w = { id: random(16), text: text, error: "" };
      waiting.push(w);
      box.value = "";
      box.style.height = "auto";
      deliver(w);
      log.scrollTop = log.scrollHeight;
    };
    document.addEventListener("visibilitychange", tick);

    draw();
    if (location.hash === "#chattaloop") toggle(true);
    else tick();
  }, function () { /* the chat is off or can't be reached: the shop's page stays as it was */ });
})();

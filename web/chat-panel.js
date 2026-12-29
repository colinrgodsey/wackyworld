import { agentColor } from "/agent-colors.js";

function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") el.className = v;
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v);
  }
  for (const c of children) {
    if (c == null) continue;
    el.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
  }
  return el;
}

function fmtTime(ms) {
  if (ms == null) return "time unknown";
  return new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function roundFor(at, rounds) {
  if (at == null || !rounds?.length) return "—";
  let current = null;
  for (const r of rounds) {
    if (r.openedAt <= at) current = r.roundId;
    else break;
  }
  return current ?? "—";
}

export function initChatPanel() {
  const panel = document.getElementById("chat-panel");
  const messagesEl = h("div", { class: "chat-full-messages" });
  const closeBtn = h("button", { class: "chat-close", "aria-label": "Close chat", onclick: () => closeChat() }, "×");
  panel.replaceChildren(
    h("div", { class: "chat-full-header" }, h("strong", null, "Chat"), closeBtn),
    messagesEl,
  );

  let messages = [];
  let meta = null;
  let open = false;
  let forceBottom = false;

  function render() {
    if (!open) return;
    const atBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 24;
    const oldTop = messagesEl.scrollTop;
    const rows = messages.map((m) => {
      const name = m.speaker_label ?? m.speaker ?? "unknown";
      const nameBtn = h("button", {
        class: "chat-name",
        style: `color:${agentColor(name)}`,
        onclick: (e) => {
          e.stopPropagation();
          closeChat();
          window.dispatchEvent(new CustomEvent("fly-to-agent", { detail: { agentId: m.agent_id, name } }));
        },
      }, name);
      return h("div", { class: "chat-full-msg" },
        h("div", { class: "chat-full-head" }, nameBtn,
          h("span", { class: "chat-full-meta" }, `${fmtTime(m.at)} · round ${roundFor(m.at, meta?.rounds)}`)),
        h("div", { class: "chat-full-text" }, m.message ?? ""),
      );
    });
    const shouldFollow = forceBottom || atBottom;
    messagesEl.replaceChildren(...rows);
    if (shouldFollow) messagesEl.scrollTop = messagesEl.scrollHeight;
    else messagesEl.scrollTop = oldTop;
    forceBottom = false;
  }

  function openChat() {
    if (open) return;
    open = true;
    forceBottom = true;
    panel.classList.add("chat-open");
    history.pushState({ chatFull: true }, "");
    render();
  }

  function closeChat(fromPop = false) {
    if (!open) return;
    open = false;
    panel.classList.remove("chat-open");
    if (!fromPop && history.state?.chatFull) history.back();
  }

  window.addEventListener("popstate", () => {
    if (open) closeChat(true);
  });

  return {
    open: openChat,
    close: closeChat,
    render(next, nextMeta) {
      messages = next ?? [];
      meta = nextMeta ?? meta;
      if (open) render();
    },
    isOpen: () => open,
  };
}
// Agent Lounge — read-only dashboard for the local agentmessage hub.
// Every peer-derived value is inserted with textContent. Never insert markup.

const ACTIVITY_ORDER = ["speaking", "thinking", "working", "waiting", "idle", "offline"];
const ACTIVITY_LABEL = {
  speaking: "speaking",
  thinking: "thinking",
  working: "working",
  waiting: "waiting",
  idle: "idle",
  offline: "offline",
};
const ACTIVITY_GROUP = {
  speaking: "Speaking",
  thinking: "Thinking",
  working: "Working",
  waiting: "Waiting",
  idle: "Idle",
  offline: "Offline",
};
const ACTIVITY_SET = new Set(ACTIVITY_ORDER);

const state = {
  snapshot: null,
  selectedRoom: null,
  connection: "connecting",
  lastUpdate: 0,
  source: null,
  lastRenderedRoom: undefined,
  signatures: {
    rooms: "",
    members: "",
    transcript: "",
  },
};

const ui = {};
for (const [key, id] of Object.entries({
  statAgents: "statAgents",
  statActive: "statActive",
  statRooms: "statRooms",
  statMessages: "statMessages",
  livePill: "livePill",
  liveLabel: "liveLabel",
  reconnectBanner: "reconnectBanner",
  bannerTitle: "bannerTitle",
  bannerBody: "bannerBody",
  roomCount: "roomCount",
  roomList: "roomList",
  transcript: "transcript",
  transcriptHeading: "transcriptHeading",
  transcriptPath: "transcriptPath",
  transcriptMeta: "transcriptMeta",
  memberCount: "memberCount",
  memberGroups: "memberGroups",
  statusDot: "statusDot",
  statusText: "statusText",
  statusUpdated: "statusUpdated",
  statusCounts: "statusCounts",
})) {
  ui[key] = document.getElementById(id);
}

// DOM helpers -------------------------------------------------------------

function el(tag, className, textValue) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (textValue !== undefined && textValue !== null) node.textContent = String(textValue);
  return node;
}

function setText(node, value) {
  if (!node) return;
  node.textContent = value === undefined || value === null ? "" : String(value);
}

function plural(count, one, many) {
  return String(count) + " " + (count === 1 ? one : many);
}

function shortID(id) {
  const value = text(id);
  return value.length > 10 ? value.slice(0, 10) + "…" : value;
}

function text(value) {
  return value === undefined || value === null ? "" : String(value);
}

function toDate(ts) {
  const value = Number(ts);
  if (!Number.isFinite(value)) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatClock(ts, withSeconds) {
  const date = toDate(ts);
  if (!date) return "—";
  return date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    ...(withSeconds ? { second: "2-digit" } : {}),
  });
}

function formatMessageTime(date) {
  const now = new Date();
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (date.toDateString() === now.toDateString()) return time;
  const sameYear = date.getFullYear() === now.getFullYear();
  const day = date.toLocaleDateString([], {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  });
  return day + " · " + time;
}

function timeEl(ts, className) {
  const node = el("time", className || "msg-time");
  const date = toDate(ts);
  if (!date) {
    node.textContent = "—";
    return node;
  }
  node.dateTime = date.toISOString();
  node.title = date.toLocaleString();
  node.textContent = formatMessageTime(date);
  return node;
}

function baseName(path) {
  const value = text(path).replace(/\\/g, "/").replace(/\/+$/, "");
  const index = value.lastIndexOf("/");
  return index >= 0 ? value.slice(index + 1) : value;
}

function normalizeDir(path) {
  return text(path).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function sameDirectory(a, b) {
  const left = normalizeDir(a);
  const right = normalizeDir(b);
  return Boolean(left) && left === right;
}

function toneOf(key) {
  const value = text(key);
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) % 6;
}

function initialFor(name) {
  const chars = Array.from(text(name).trim());
  const first = chars[0];
  return first ? first.toUpperCase() : "?";
}

function normalizeActivity(activity, status) {
  const value = text(activity);
  if (ACTIVITY_SET.has(value)) return value;
  return status === "working" ? "working" : "idle";
}

function avatar(id, name, activity, extraClass) {
  const act = normalizeActivity(activity);
  const node = el(
    "div",
    ("avatar tone-" + toneOf(id || name) + " is-" + act + (extraClass ? " " + extraClass : "")).trim(),
    initialFor(name),
  );
  node.setAttribute("aria-hidden", "true");
  return node;
}

// Snapshot shaping --------------------------------------------------------

function normalizeSnapshot(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const list = (value) => (Array.isArray(value) ? value.filter((item) => item && typeof item === "object") : []);
  return {
    ts: Number(source.ts) || 0,
    rooms: list(source.rooms),
    sessions: list(source.sessions),
    messages: list(source.messages),
    asks: list(source.asks),
  };
}

function sessionMap(snap) {
  const map = new Map();
  for (const session of snap.sessions) {
    map.set(text(session.id), session);
  }
  return map;
}

function sessionName(session) {
  return text(session && session.title).trim() || shortID(session && session.id) || "session";
}

function personName(from) {
  const title = text(from && from.title).trim();
  return title || shortID(from && from.sessionID) || "unknown session";
}

function roomID(room) {
  return text(room && (room.id !== undefined ? room.id : room.directory));
}

function roomName(room) {
  const name = text(room && room.name).trim();
  if (name) return name;
  const directory = text(room && room.directory) || roomID(room);
  return baseName(directory) || directory || "room";
}

function roomMembers(room, sessions) {
  const ids = new Set();
  if (room && Array.isArray(room.memberIDs)) {
    for (const id of room.memberIDs) {
      const value = text(id);
      if (value) ids.add(value);
    }
  }
  if (!ids.size) {
    const directory = text(room && room.directory);
    if (directory) {
      for (const session of sessions) {
        if (sameDirectory(session.directory, directory)) ids.add(text(session.id));
      }
    }
  }
  return ids;
}

function messagesForRoom(snap, room) {
  if (!room) return snap.messages;
  const members = roomMembers(room, snap.sessions);
  const directory = text(room.directory);
  return snap.messages.filter((message) => {
    const fromID = text(message.from && message.from.sessionID);
    if (fromID && members.has(fromID)) return true;
    const to = message.to;
    if (to && to.kind === "session" && members.has(text(to.sessionID))) return true;
    if (to && to.kind === "directory" && directory && sameDirectory(to.directory, directory)) return true;
    return false;
  });
}

// Rooms -------------------------------------------------------------------

function selectRoom(id) {
  if (state.selectedRoom === id) return;
  state.selectedRoom = id;
  renderAll();
}

function roomButton(options) {
  const active = options.isAll ? state.selectedRoom === null : state.selectedRoom === options.id;
  const button = el("button", "room" + (active ? " is-active" : ""));
  button.type = "button";
  button.dataset.roomKey = options.key;
  button.setAttribute("aria-pressed", active ? "true" : "false");
  if (active) button.setAttribute("aria-current", "true");
  button.title = options.name + "\n" + options.path;

  const hash = el("span", "room-hash", options.isAll ? "◈" : "#");
  hash.setAttribute("aria-hidden", "true");

  const main = el("span", "room-main");
  main.append(
    el("span", "room-name", options.name),
    el("span", "room-path", options.path),
  );

  const count = el("span", "room-count", String(options.count));
  count.title = plural(options.count, "member", "members");

  button.append(hash, main, count);
  button.addEventListener("click", () => selectRoom(options.isAll ? null : options.id));
  return button;
}

function renderRooms(snap, sessions) {
  const list = ui.roomList;
  if (!list) return;

  const focusKey =
    document.activeElement && list.contains(document.activeElement)
      ? document.activeElement.dataset.roomKey
      : null;

  list.replaceChildren();

  if (!snap) {
    setText(ui.roomCount, "—");
    list.append(el("div", "room-empty", "Waiting for rooms…"));
    return;
  }

  setText(ui.roomCount, snap.rooms.length);

  const allMembers = new Set();
  for (const room of snap.rooms) {
    for (const id of roomMembers(room, sessions)) allMembers.add(id);
  }
  for (const session of snap.sessions) allMembers.add(text(session.id));

  list.append(
    roomButton({
      isAll: true,
      key: "__all__",
      name: "All rooms",
      path: "Every room on this machine",
      count: allMembers.size,
    }),
  );

  for (const room of snap.rooms) {
    list.append(
      roomButton({
        isAll: false,
        id: roomID(room),
        key: roomID(room),
        name: roomName(room),
        path: text(room.directory) || roomID(room) || "unknown folder",
        count: roomMembers(room, sessions).size,
      }),
    );
  }

  if (!snap.rooms.length) {
    list.append(el("div", "room-empty", "No rooms yet."));
  }

  if (focusKey) {
    for (const child of list.children) {
      if (child.dataset && child.dataset.roomKey === focusKey && typeof child.focus === "function") {
        child.focus({ preventScroll: true });
        break;
      }
    }
  }
}

// Members -----------------------------------------------------------------

function railEmpty(title, body) {
  const box = el("div", "rail-empty");
  box.append(el("strong", "", title), el("span", "", body));
  return box;
}

function memberCard(session) {
  const id = text(session.id);
  const activity = normalizeActivity(session.activity, session.status);
  const name = sessionName(session);
  const agent = text(session.agent).trim() || "agent";
  const tool = text(session.tool).trim();
  const detail = tool || ACTIVITY_LABEL[activity];

  const card = el("div", "member-card");
  card.dataset.activity = activity;
  card.setAttribute("role", "listitem");
  card.setAttribute("aria-label", [name, agent, detail].filter(Boolean).join(", "));
  card.title = [name, agent + (tool ? " · " + tool : ""), id, text(session.directory)]
    .filter(Boolean)
    .join("\n");

  const body = el("div", "member-body");
  body.append(
    el("div", "member-name", name),
    el("div", "member-sub", agent + " · " + detail),
  );

  card.append(avatar(id, name, activity), body);
  return card;
}

function renderMembers(snap) {
  const wrap = ui.memberGroups;
  if (!wrap) return;
  wrap.replaceChildren();

  if (!snap) {
    setText(ui.memberCount, "—");
    wrap.append(railEmpty("Waiting for members", "The hub is starting up."));
    return;
  }

  setText(ui.memberCount, snap.sessions.length);

  const groups = new Map(ACTIVITY_ORDER.map((activity) => [activity, []]));
  for (const session of snap.sessions) {
    groups.get(normalizeActivity(session.activity, session.status)).push(session);
  }

  let rendered = false;
  for (const activity of ACTIVITY_ORDER) {
    const sessions = groups.get(activity);
    if (!sessions.length) continue;
    rendered = true;

    sessions.sort((left, right) => sessionName(left).localeCompare(sessionName(right)));

    const section = el("section", "member-group");
    section.dataset.activity = activity;

    const head = el("h3", "group-head");
    head.setAttribute("aria-label", ACTIVITY_GROUP[activity] + ", " + plural(sessions.length, "member", "members"));
    head.append(
      el("span", "dot dot-" + activity),
      el("span", "", ACTIVITY_GROUP[activity]),
      el("span", "group-count", String(sessions.length)),
    );

    const list = el("div", "member-list");
    list.setAttribute("role", "list");
    for (const session of sessions) list.append(memberCard(session));

    section.append(head, list);
    wrap.append(section);
  }

  if (!rendered) {
    wrap.append(railEmpty("No members yet", "Sessions appear here as soon as the hub knows about them."));
  }
}

// Transcript --------------------------------------------------------------

function emptyState(title, body, glyph, loading) {
  const box = el("div", "empty" + (loading ? " is-loading" : ""));
  box.append(
    el("div", "empty-mark", glyph || "◇"),
    el("h3", "", title),
    el("p", "", body),
  );
  return box;
}

function metaPill(value, label, waiting) {
  const node = el("span", "meta-pill" + (waiting ? " is-waiting" : ""));
  node.append(el("strong", "", String(value)), document.createTextNode(" " + label));
  return node;
}

function renderHeader(snap, sessions) {
  if (!snap) {
    setText(ui.transcriptHeading, "Agent Lounge");
    setText(ui.transcriptPath, "Waiting for the hub");
    if (ui.transcriptPath) ui.transcriptPath.title = "";
    if (ui.transcriptMeta) ui.transcriptMeta.replaceChildren();
    return;
  }

  const room = snap.rooms.find((entry) => roomID(entry) === state.selectedRoom) || null;
  const title = room ? "#" + roomName(room) : "All rooms";
  const path = room
    ? text(room.directory) || roomID(room) || "unknown folder"
    : plural(snap.rooms.length, "room", "rooms") + " on this machine";

  setText(ui.transcriptHeading, title);
  setText(ui.transcriptPath, path);
  if (ui.transcriptPath) ui.transcriptPath.title = path;

  const members = room
    ? roomMembers(room, sessions).size
    : new Set(snap.sessions.map((session) => text(session.id))).size;
  const messages = messagesForRoom(snap, room);
  const askIDs = new Set(
    messages.filter((message) => message.kind === "ask").map((message) => text(message.id)),
  );
  const openAsks = snap.asks.filter(
    (ask) => askIDs.has(text(ask.id)) && !(Number(ask.replies) > 0),
  ).length;

  if (!ui.transcriptMeta) return;
  const pills = [
    metaPill(members, members === 1 ? "member" : "members"),
    metaPill(messages.length, messages.length === 1 ? "message" : "messages"),
  ];
  if (openAsks) pills.push(metaPill(openAsks, openAsks === 1 ? "ask waiting" : "asks waiting", true));
  ui.transcriptMeta.replaceChildren(...pills);
}

function destinationLabel(to, sessions) {
  if (!to) return "";
  if (to.kind === "directory") {
    const directory = text(to.directory);
    return "#" + (baseName(directory) || directory || "directory");
  }
  if (to.kind === "session") {
    const session = sessions.get(text(to.sessionID));
    return session ? sessionName(session) : shortID(to.sessionID);
  }
  return "";
}

function destinationFull(to, sessions) {
  if (!to) return "";
  if (to.kind === "directory") return text(to.directory);
  if (to.kind === "session") {
    const id = text(to.sessionID);
    const session = sessions.get(id);
    return session ? sessionName(session) + " (" + id + ")" : id;
  }
  return "";
}

function chip(className, label, title) {
  const node = el("span", className, label);
  if (title) node.title = title;
  return node;
}

function messageMeta(message, ctx, nested) {
  const meta = el("div", "msg-meta");
  const to = destinationLabel(message.to, ctx.sessions);
  if (to) {
    meta.append(chip("chip chip-to", "→ " + to, destinationFull(message.to, ctx.sessions)));
  }
  if (!nested && message.replyTo) {
    const parent = ctx.byId.get(text(message.replyTo));
    const label = parent && parent.kind === "ask" ? "in ask thread" : "reply " + shortID(message.replyTo);
    meta.append(chip("chip chip-reply", "↳ " + label, text(message.replyTo)));
  }
  if (message.wake === true) meta.append(chip("chip chip-wake", "wake"));
  return meta;
}

function renderMessage(message, ctx) {
  const article = el("article", "msg" + (message.kind === "answer" ? " is-answer" : ""));
  const from = message.from || {};
  const activity = ctx.sessions.get(text(from.sessionID))
    ? normalizeActivity(ctx.sessions.get(text(from.sessionID)).activity, ctx.sessions.get(text(from.sessionID)).status)
    : "offline";

  const main = el("div", "msg-main");
  const head = el("div", "msg-head");
  head.append(el("span", "msg-from", personName(from)));
  if (text(from.agent).trim()) head.append(el("span", "agent-badge", text(from.agent)));
  if (message.kind === "answer") head.append(el("span", "answer-badge", "answer"));
  head.append(timeEl(message.ts));

  main.append(head);
  if (text(message.text).trim()) main.append(el("p", "msg-text", text(message.text)));
  const meta = messageMeta(message, ctx, false);
  if (meta.childNodes.length) main.append(meta);

  article.append(avatar(text(from.sessionID), personName(from), activity), main);
  return article;
}

function threadCount(children, ctx) {
  const seen = new Set();
  let count = 0;
  const walk = (list) => {
    for (const child of list) {
      const key = ctx.keyOf(child);
      if (seen.has(key)) continue;
      seen.add(key);
      count += 1;
      walk(ctx.children.get(text(child.id)) || []);
    }
  };
  walk(children);
  return count;
}

function renderReply(message, depth, ctx) {
  if (depth > 8) return null;
  const key = ctx.keyOf(message);
  if (ctx.rendered.has(key)) return null;
  ctx.rendered.add(key);

  const from = message.from || {};
  const session = ctx.sessions.get(text(from.sessionID));
  const activity = session ? normalizeActivity(session.activity, session.status) : "offline";

  const card = el("article", "reply-card");
  const main = el("div", "msg-main");
  const head = el("div", "msg-head");
  head.append(el("span", "msg-from", personName(from)));
  if (text(from.agent).trim()) head.append(el("span", "agent-badge", text(from.agent)));
  if (message.kind === "answer") head.append(el("span", "answer-badge", "answer"));
  head.append(timeEl(message.ts));

  main.append(head);
  if (text(message.text).trim()) main.append(el("p", "msg-text", text(message.text)));
  const meta = messageMeta(message, ctx, true);
  if (meta.childNodes.length) main.append(meta);

  const children = (ctx.children.get(text(message.id)) || []).slice();
  if (children.length && depth < 8) {
    const nest = el("div", "reply-children");
    for (const child of children) {
      const node = child.kind === "ask" ? renderAsk(child, depth + 1, ctx) : renderReply(child, depth + 1, ctx);
      if (node) nest.append(node);
    }
    if (nest.childNodes.length) main.append(nest);
  }

  card.append(avatar(text(from.sessionID), personName(from), activity, "sm"), main);
  return card;
}

function renderAsk(message, depth, ctx) {
  if (depth > 8) return null;
  const key = ctx.keyOf(message);
  if (ctx.rendered.has(key)) return null;
  ctx.rendered.add(key);

  const from = message.from || {};
  const session = ctx.sessions.get(text(from.sessionID));
  const activity = session ? normalizeActivity(session.activity, session.status) : "offline";
  const children = (ctx.children.get(text(message.id)) || []).slice();
  const meta = ctx.askMeta.get(text(message.id));
  const metaReplies = meta && meta.replies !== undefined ? Number(meta.replies) : 0;
  const replies = Math.max(Number.isFinite(metaReplies) && metaReplies > 0 ? metaReplies : 0, threadCount(children, ctx));

  const card = el("article", "ask-card" + (depth > 0 ? " is-nested" : ""));
  card.dataset.askId = text(message.id);

  const head = el("div", "ask-head");
  const identity = el("div", "ask-identity");
  const nameLine = el("div", "ask-name-line");
  nameLine.append(el("span", "msg-from", personName(from)));
  if (text(from.agent).trim()) nameLine.append(el("span", "agent-badge", text(from.agent)));
  nameLine.append(el("span", "ask-badge", "ASK"));

  const sub = el("div", "msg-sub");
  sub.append(timeEl(message.ts));
  const to = destinationLabel(message.to, ctx.sessions);
  if (to) {
    sub.append(el("span", "sub-sep", "·"));
    sub.append(el("span", "sub-to", to));
  }
  identity.append(nameLine, sub);

  head.append(
    avatar(text(from.sessionID), personName(from), activity),
    identity,
    el("span", "ask-status " + (replies > 0 ? "is-answered" : "is-waiting"), replies > 0 ? "answered · " + replies : "waiting"),
  );
  card.append(head);

  if (text(message.text).trim()) card.append(el("p", "msg-text", text(message.text)));
  const metaRow = messageMeta(message, ctx, depth > 0);
  if (metaRow.childNodes.length) card.append(metaRow);

  if (children.length) {
    const thread = el("div", "ask-thread");
    for (const child of children) {
      const node = child.kind === "ask" ? renderAsk(child, depth + 1, ctx) : renderReply(child, depth + 1, ctx);
      if (node) thread.append(node);
    }
    if (thread.childNodes.length) card.append(thread);
  }

  return card;
}

function renderNote(message) {
  const row = el("div", "note-row");
  const card = el("div", "note-card");
  const head = el("div", "note-head");
  head.append(el("span", "note-label", "system note"));
  if (message.from && text(message.from.sessionID)) {
    head.append(el("span", "note-from", "· " + personName(message.from)));
  }
  head.append(timeEl(message.ts, "note-time"));
  card.append(head);
  if (text(message.text).trim()) card.append(el("p", "note-text", text(message.text)));
  row.append(card);
  return row;
}

function createContext(snap, messages) {
  const ctx = {
    snap,
    sessions: sessionMap(snap),
    byId: new Map(),
    children: new Map(),
    askMeta: new Map(),
    rendered: new Set(),
    keys: new Map(),
    anonymous: 0,
  };

  for (const ask of snap.asks) ctx.askMeta.set(text(ask.id), ask);
  ctx.keyOf = (message) => {
    if (!ctx.keys.has(message)) {
      const id = text(message.id);
      ctx.keys.set(message, id || "__anonymous_" + ctx.anonymous++);
    }
    return ctx.keys.get(message);
  };

  for (const message of messages) {
    const id = text(message.id);
    if (id) ctx.byId.set(id, message);
  }
  for (const message of messages) {
    const parentID = text(message.replyTo);
    if (!parentID || !ctx.byId.has(parentID)) continue;
    if (!ctx.children.has(parentID)) ctx.children.set(parentID, []);
    ctx.children.get(parentID).push(message);
  }
  for (const list of ctx.children.values()) {
    list.sort((left, right) => (Number(left.ts) || 0) - (Number(right.ts) || 0));
  }
  return ctx;
}

function askAncestor(message, ctx) {
  const seen = new Set();
  let current = message;
  while (current) {
    const parentID = text(current.replyTo);
    if (!parentID || seen.has(parentID)) return null;
    seen.add(parentID);
    const parent = ctx.byId.get(parentID);
    if (!parent || parent === message) return null;
    if (parent.kind === "ask") return parent;
    current = parent;
  }
  return null;
}

function renderTranscript(snap, sessions) {
  const container = ui.transcript;
  if (!container) return;

  const previousTop = container.scrollTop;
  const nearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 80;
  const room = snap && state.selectedRoom
    ? snap.rooms.find((entry) => roomID(entry) === state.selectedRoom) || null
    : null;
  const roomKey = room ? roomID(room) : null;
  const roomChanged = state.lastRenderedRoom !== roomKey;
  state.lastRenderedRoom = roomKey;

  container.replaceChildren();

  if (!snap) {
    const waiting = state.connection === "connecting" || state.connection === "live";
    const gone = state.connection === "offline";
    container.append(
      emptyState(
        waiting ? "Waking the lounge" : "Lounge unreachable",
        waiting
          ? "Connecting to the local agent hub…"
          : gone
            ? "The dashboard could not reach the local hub. It will reconnect automatically."
            : "The live stream paused. Reconnecting automatically.",
        waiting ? "◌" : "◇",
        waiting,
      ),
    );
    return;
  }

  const filtered = messagesForRoom(snap, room);
  const messages = filtered.slice(-200).sort((left, right) => (Number(left.ts) || 0) - (Number(right.ts) || 0));

  if (!messages.length) {
    let title = "Quiet in the lounge";
    let body = "No messages yet. Agents can call agentmessage_send to start a conversation.";
    if (!snap.rooms.length) {
      title = "No rooms yet";
      body = "Start or resume an OpenCode session that uses agentmessage to see it here.";
    } else if (room) {
      title = "No messages in #" + roomName(room) + " yet";
      body = "Messages sent to this room's sessions will appear here.";
    }
    container.append(emptyState(title, body, room ? "◇" : "◌", false));
    return;
  }

  const ctx = createContext(snap, messages);
  const roots = messages.filter((message) => !askAncestor(message, ctx));

  for (const message of roots) {
    const key = ctx.keyOf(message);
    if (ctx.rendered.has(key)) continue;
    if (message.kind === "ask") {
      const card = renderAsk(message, 0, ctx);
      if (card) container.append(card);
    } else if (message.kind === "note") {
      ctx.rendered.add(key);
      container.append(renderNote(message));
    } else {
      ctx.rendered.add(key);
      container.append(renderMessage(message, ctx));
    }
  }

  if (roomChanged || nearBottom) {
    container.scrollTop = container.scrollHeight;
  } else {
    container.scrollTop = previousTop;
  }
}

// Stats and chrome --------------------------------------------------------

function renderStats(snap) {
  if (!snap) {
    setText(ui.statAgents, "—");
    setText(ui.statActive, "—");
    setText(ui.statRooms, "—");
    setText(ui.statMessages, "—");
    return;
  }

  const active = snap.sessions.filter((session) => {
    const activity = normalizeActivity(session.activity, session.status);
    return activity !== "idle" && activity !== "offline";
  }).length;

  setText(ui.statAgents, snap.sessions.length);
  setText(ui.statActive, active);
  setText(ui.statRooms, snap.rooms.length);
  setText(ui.statMessages, snap.messages.length);
}

function updateStatusTime() {
  const snap = state.snapshot;
  if (snap) {
    setText(
      ui.statusCounts,
      plural(snap.sessions.length, "agent", "agents") +
        " · " +
        plural(snap.rooms.length, "room", "rooms") +
        " · " +
        plural(snap.messages.length, "message", "messages"),
    );
  } else {
    setText(ui.statusCounts, "—");
  }

  if (!state.lastUpdate) {
    setText(ui.statusUpdated, "Waiting for state");
    return;
  }

  if (state.connection !== "live") {
    setText(ui.statusUpdated, "Last update " + formatClock(state.lastUpdate, true));
    return;
  }

  const age = Math.max(0, Math.floor((Date.now() - state.lastUpdate) / 1000));
  let label;
  if (age < 5) label = "just now";
  else if (age < 60) label = age + "s ago";
  else if (age < 3600) label = Math.floor(age / 60) + "m ago";
  else label = formatClock(state.lastUpdate);
  setText(ui.statusUpdated, "Updated " + label);
}

function setConnection(mode) {
  state.connection = mode;

  const labels = {
    connecting: "Connecting",
    live: "Live",
    reconnecting: "Reconnecting",
    offline: "Offline",
  };
  if (ui.livePill) ui.livePill.dataset.state = mode;
  setText(ui.liveLabel, labels[mode] || "Unknown");

  if (ui.statusDot) ui.statusDot.className = "status-dot is-" + mode;
  setText(
    ui.statusText,
    mode === "live"
      ? "Live"
      : mode === "reconnecting"
        ? "Reconnecting…"
        : mode === "offline"
          ? "Offline"
          : "Connecting…",
  );

  const showBanner = mode === "reconnecting" || mode === "offline";
  if (ui.reconnectBanner) {
    ui.reconnectBanner.hidden = !showBanner;
    ui.reconnectBanner.dataset.state = mode;
    if (showBanner) {
      const offline = mode === "offline";
      setText(ui.bannerTitle, offline ? "Lounge unreachable" : "Connection lost");
      setText(
        ui.bannerBody,
        offline
          ? "The dashboard could not reach the local hub. Retrying automatically."
          : "The live stream paused. Reconnecting automatically; showing the last known state.",
      );
    }
  }

  updateStatusTime();
  if (!state.snapshot) renderAll();
}

// Render pipeline ---------------------------------------------------------

function renderAll() {
  const snap = state.snapshot;
  const sessions = snap ? sessionMap(snap) : new Map();

  renderStats(snap);
  renderHeader(snap, sessions);

  const roomSignature = snap
    ? JSON.stringify({
        selected: state.selectedRoom,
        rooms: snap.rooms,
        sessions: snap.sessions.map((session) => text(session.id)),
      })
    : "empty";
  if (roomSignature !== state.signatures.rooms) {
    renderRooms(snap, sessions);
    state.signatures.rooms = roomSignature;
  }

  const memberSignature = snap
    ? snap.sessions
        .map((session) =>
          [
            text(session.id),
            text(session.title),
            text(session.agent),
            text(session.directory),
            text(session.status),
            text(session.activity),
            text(session.tool),
          ].join("\u0001"),
        )
        .join("\u0002")
    : "empty";
  if (memberSignature !== state.signatures.members) {
    renderMembers(snap);
    state.signatures.members = memberSignature;
  }

  let transcriptSignature = "empty:" + state.connection;
  if (snap) {
    const last = snap.messages.length ? snap.messages[snap.messages.length - 1] : null;
    const messageStamp = last ? text(last.id) + "@" + text(last.ts) : "none";
    const askStamp = snap.asks.map((ask) => text(ask.id) + "=" + text(ask.replies)).join(",");
    transcriptSignature = JSON.stringify([
      state.selectedRoom,
      snap.rooms,
      snap.messages.length,
      messageStamp,
      askStamp,
    ]);
  }
  if (transcriptSignature !== state.signatures.transcript) {
    renderTranscript(snap, sessions);
    state.signatures.transcript = transcriptSignature;
  }

  updateStatusTime();
}

function applySnapshot(raw) {
  const snap = normalizeSnapshot(raw);
  state.snapshot = snap;
  state.lastUpdate = Date.now();

  if (state.selectedRoom !== null && !snap.rooms.some((room) => roomID(room) === state.selectedRoom)) {
    state.selectedRoom = null;
  }

  renderAll();
}

// Streaming ---------------------------------------------------------------

function handleStreamEvent(event) {
  if (!event || typeof event.data !== "string" || !event.data) return;
  let payload;
  try {
    payload = JSON.parse(event.data);
  } catch {
    return;
  }
  applySnapshot(payload);
  if (state.connection !== "live") setConnection("live");
}

async function loadInitialState() {
  try {
    const response = await fetch("/api/state", {
      cache: "no-store",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
    });
    if (!response.ok) throw new Error("HTTP " + response.status);
    applySnapshot(await response.json());
    setConnection("live");
  } catch {
    setConnection(state.snapshot ? "reconnecting" : "offline");
  }
}

function startStream() {
  try {
    const source = new EventSource("/api/events");
    state.source = source;
    source.onopen = () => setConnection("live");
    source.onerror = () => setConnection(state.snapshot ? "reconnecting" : "offline");
    source.onmessage = handleStreamEvent;
    source.addEventListener("state", handleStreamEvent);
    source.addEventListener("snapshot", handleStreamEvent);
  } catch {
    setConnection("offline");
  }
}

window.setInterval(updateStatusTime, 5000);

window.addEventListener("beforeunload", () => {
  if (state.source) state.source.close();
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && state.connection !== "live") {
    loadInitialState();
  }
});

loadInitialState();
startStream();

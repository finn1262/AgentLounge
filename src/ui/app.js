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
const CHANNEL_MEMBER_LIMIT = 8;

const state = {
  snapshot: null,
  selectedChannel: null,
  connection: "connecting",
  lastUpdate: 0,
  source: null,
  lastRenderedChannel: undefined,
  signatures: {
    channels: "",
    members: "",
    transcript: "",
  },
};

const ui = {};
for (const [key, id] of Object.entries({
  statAgents: "statAgents",
  statActive: "statActive",
  statChannels: "statChannels",
  statMessages: "statMessages",
  livePill: "livePill",
  liveLabel: "liveLabel",
  reconnectBanner: "reconnectBanner",
  bannerTitle: "bannerTitle",
  bannerBody: "bannerBody",
  channelCount: "channelCount",
  channelList: "channelList",
  transcript: "transcript",
  transcriptHeading: "transcriptHeading",
  transcriptTopic: "transcriptTopic",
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
  const rooms = list(source.rooms);
  const channels = list(source.channels);
  return {
    ts: Number(source.ts) || 0,
    rooms,
    // Channels are the primary view; until the hub exposes them, fall back to
    // the room snapshots so the sidebar still renders something useful.
    channels: channels.length ? channels : channelsFromRooms(rooms),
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
  const title = text(session && session.title).trim();
  const agent = text(session && session.agent).trim();
  return title || agent || shortID(session && session.id) || "session";
}

function personName(from) {
  const title = text(from && from.title).trim();
  return title || shortID(from && from.sessionID) || "unknown session";
}

function channelID(channel) {
  return text(channel && (channel.id !== undefined ? channel.id : channel.directory));
}

function channelName(channel) {
  const name = text(channel && channel.name).trim();
  if (name) return name;
  const directory = text(channel && channel.directory) || channelID(channel);
  return baseName(directory) || directory || "channel";
}

function channelKind(channel) {
  return text(channel && channel.kind) === "group" ? "group" : "room";
}

function channelTopic(channel) {
  return text(channel && channel.topic).trim();
}

function sessionValues(sessions) {
  if (sessions instanceof Map) return Array.from(sessions.values());
  return Array.isArray(sessions) ? sessions : [];
}

function sessionFor(sessions, id) {
  const key = text(id);
  if (!key) return null;
  if (sessions instanceof Map) return sessions.get(key) || null;
  return sessionValues(sessions).find((session) => text(session.id) === key) || null;
}

// Until the hub ships a channels array, treat each room as a virtual room channel.
function channelsFromRooms(rooms) {
  const channels = [];
  const seen = new Set();
  for (const room of rooms) {
    const directory = text(room && room.directory);
    const id = text(room && room.id) || (directory ? "room:" + directory : "");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    channels.push({
      id,
      kind: "room",
      name: roomBasename(room),
      directory,
      memberIDs: Array.isArray(room && room.memberIDs) ? room.memberIDs : [],
    });
  }
  return channels;
}

function roomBasename(room) {
  const name = text(room && room.name).trim();
  if (name) return name;
  const directory = text(room && room.directory) || text(room && room.id);
  return baseName(directory) || directory || "room";
}

function channelMembers(channel, sessions) {
  const ids = new Set();
  if (channel && Array.isArray(channel.memberIDs)) {
    for (const id of channel.memberIDs) {
      const value = text(id);
      if (value) ids.add(value);
    }
  }
  // Only virtual room channels infer membership from the directory; a group
  // channel's membership is exactly its memberIDs list.
  if (!ids.size && channelKind(channel) === "room") {
    const directory = text(channel && channel.directory);
    if (directory) {
      for (const session of sessionValues(sessions)) {
        if (sameDirectory(session.directory, directory)) ids.add(text(session.id));
      }
    }
  }
  return ids;
}

function channelActiveCount(channel, sessions) {
  const declared = Number(channel && channel.active);
  if (Number.isFinite(declared) && declared >= 0) return declared;
  let active = 0;
  for (const id of channelMembers(channel, sessions)) {
    const session = sessionFor(sessions, id);
    const activity = normalizeActivity(session && session.activity, session && session.status);
    if (activity === "working" || activity === "speaking" || activity === "thinking") active += 1;
  }
  return active;
}

function pad2(value) {
  const number = Math.max(0, Math.floor(Number(value) || 0));
  return String(number).padStart(2, "0");
}

function countBadge(active, total) {
  return pad2(active) + " / " + pad2(total);
}

function selectedChannel(snap) {
  if (!snap || !state.selectedChannel) return null;
  return snap.channels.find((channel) => channelID(channel) === state.selectedChannel) || null;
}

function channelMessageMatches(message, channel) {
  const to = message && message.to;
  if (!to || to.kind !== "channel") return false;
  const id = text(to.channelID);
  if (id) return id === channelID(channel);
  const name = text(to.channelName || to.name).trim().toLowerCase();
  return Boolean(name) && name === channelName(channel).toLowerCase();
}

function messagesForChannel(snap, channel) {
  if (!channel) return snap.messages;
  if (channelKind(channel) === "group") {
    return snap.messages.filter((message) => channelMessageMatches(message, channel));
  }
  // Virtual room channels keep legacy directory broadcasts and member traffic.
  // Group-channel messages belong to their own channel transcript.
  const members = channelMembers(channel, snap.sessions);
  const directory = text(channel.directory);
  return snap.messages.filter((message) => {
    const to = message.to;
    if (to && to.kind === "channel") return false;
    const fromID = text(message.from && message.from.sessionID);
    if (fromID && members.has(fromID)) return true;
    if (to && to.kind === "session" && members.has(text(to.sessionID))) return true;
    if (to && to.kind === "directory" && directory && sameDirectory(to.directory, directory)) return true;
    return false;
  });
}

// Channels ----------------------------------------------------------------

function selectChannel(id) {
  if (state.selectedChannel === id) return;
  state.selectedChannel = id;
  renderAll();
}

function channelButton(channel, sessions) {
  const id = channelID(channel);
  const name = channelName(channel);
  const path = text(channel.directory) || channelTopic(channel) || id || "unknown channel";
  const active = state.selectedChannel === id;
  const members = channelMembers(channel, sessions);
  const activeCount = Math.min(channelActiveCount(channel, sessions), members.size);
  const badgeText = countBadge(activeCount, members.size);

  const button = el("button", "channel" + (active ? " is-active" : ""));
  button.type = "button";
  button.dataset.channelKey = id;
  button.dataset.channelKind = channelKind(channel);
  button.setAttribute("aria-pressed", active ? "true" : "false");
  if (active) button.setAttribute("aria-current", "true");
  button.title =
    name +
    "\n" +
    path +
    "\n" +
    plural(activeCount, "active member", "active members") +
    " · " +
    plural(members.size, "member", "members");

  const speaker = el("span", "channel-speaker", "🔊");
  speaker.setAttribute("aria-hidden", "true");

  const main = el("span", "channel-main");
  main.append(el("span", "channel-name", name), el("span", "channel-path", path));

  const badge = el("span", "channel-badge", badgeText);
  badge.title =
    plural(activeCount, "active", "active") + " of " + plural(members.size, "member", "members");
  badge.setAttribute("aria-label", badgeText + " active members");

  button.append(speaker, main, badge);
  button.addEventListener("click", () => selectChannel(id));
  return button;
}

function channelMemberCard(memberID, sessions) {
  const id = text(memberID);
  const session = sessionFor(sessions, id);
  const activity = normalizeActivity(session && session.activity, session && session.status);
  const title = memberTitle(session, id);
  const agent = text(session && session.agent).trim() || "agent";

  const row = el("div", "channel-member");
  row.dataset.activity = activity;
  row.setAttribute("role", "listitem");
  row.setAttribute("aria-label", [title, agent, ACTIVITY_LABEL[activity]].filter(Boolean).join(", "));
  row.title = [title, agent, id].filter(Boolean).join("\n");

  row.append(
    el("span", "dot dot-" + activity),
    el("span", "channel-member-name", title),
    el("span", "channel-member-agent", agent),
  );
  return row;
}

function memberTitle(session, memberID) {
  const title = text(session && session.title).trim();
  if (title) return title;
  const agent = text(session && session.agent).trim();
  if (agent) return agent;
  return shortID(memberID || (session && session.id)) || "session";
}

function channelGroup(channel, sessions) {
  const group = el("div", "channel-group");
  group.dataset.channelKind = channelKind(channel);
  group.append(channelButton(channel, sessions));

  const memberList = el("div", "channel-members");
  memberList.setAttribute("role", "list");
  memberList.setAttribute("aria-label", "Members of " + channelName(channel));

  const members = Array.from(channelMembers(channel, sessions));
  const activityRank = { speaking: 0, thinking: 1, working: 2, waiting: 3, idle: 4, offline: 5 };
  members.sort((left, right) => {
    const leftSession = sessionFor(sessions, left);
    const rightSession = sessionFor(sessions, right);
    const leftActivity = normalizeActivity(leftSession && leftSession.activity, leftSession && leftSession.status);
    const rightActivity = normalizeActivity(rightSession && rightSession.activity, rightSession && rightSession.status);
    const byActivity = (activityRank[leftActivity] ?? 9) - (activityRank[rightActivity] ?? 9);
    if (byActivity) return byActivity;
    return memberTitle(leftSession, left).localeCompare(memberTitle(rightSession, right));
  });
  const shown = members.slice(0, CHANNEL_MEMBER_LIMIT);
  for (const id of shown) memberList.append(channelMemberCard(id, sessions));
  if (members.length > shown.length) {
    const hidden = members.length - shown.length;
    const more = el("div", "channel-member channel-member-more");
    more.setAttribute("role", "listitem");
    more.setAttribute("aria-label", "+" + hidden + " more members");
    more.append(el("span", "channel-member-name", "+" + hidden + " more"));
    memberList.append(more);
  }

  if (members.length) group.append(memberList);
  return group;
}

function renderChannels(snap, sessions) {
  const list = ui.channelList;
  if (!list) return;

  const focusKey =
    document.activeElement && list.contains(document.activeElement)
      ? document.activeElement.dataset.channelKey
      : null;

  list.replaceChildren();

  if (!snap) {
    setText(ui.channelCount, "—");
    list.append(el("div", "channel-empty", "Waiting for channels…"));
    return;
  }

  setText(ui.channelCount, snap.channels.length);

  for (const channel of snap.channels) list.append(channelGroup(channel, sessions));

  if (!snap.channels.length) {
    list.append(el("div", "channel-empty", "No channels yet."));
  }

  if (focusKey) {
    for (const child of list.querySelectorAll(".channel")) {
      if (child.dataset && child.dataset.channelKey === focusKey && typeof child.focus === "function") {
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

function channelRailSessions(snap, channel) {
  if (!channel) return snap.sessions;
  const live = sessionMap(snap);
  const sessions = [];
  for (const id of channelMembers(channel, snap.sessions)) {
    sessions.push(
      live.get(id) || {
        id,
        title: "",
        agent: "",
        status: "offline",
        activity: "offline",
        directory: text(channel.directory),
      },
    );
  }
  return sessions;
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

  const channel = selectedChannel(snap);
  const visibleSessions = channelRailSessions(snap, channel);
  setText(ui.memberCount, visibleSessions.length);

  const groups = new Map(ACTIVITY_ORDER.map((activity) => [activity, []]));
  for (const session of visibleSessions) {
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
    wrap.append(
      railEmpty(
        channel ? "No members in this channel" : "No members yet",
        channel
          ? "Join the channel with agentmessage_channel to appear here."
          : "Sessions appear here as soon as the hub knows about them.",
      ),
    );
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
    if (ui.transcriptTopic) {
      ui.transcriptTopic.hidden = true;
      setText(ui.transcriptTopic, "");
      ui.transcriptTopic.title = "";
    }
    if (ui.transcriptMeta) ui.transcriptMeta.replaceChildren();
    return;
  }

  const channel = selectedChannel(snap);
  const title = channel
    ? (channelKind(channel) === "group" ? "🔊 " + channelName(channel) : "#" + channelName(channel))
    : "Agent Lounge";
  const topic = channel ? channelTopic(channel) : "";
  const path = channel
    ? text(channel.directory) || channelID(channel) || "unknown channel"
    : plural(snap.channels.length, "channel", "channels") + " on this machine";

  setText(ui.transcriptHeading, title);
  setText(ui.transcriptPath, path);
  if (ui.transcriptPath) ui.transcriptPath.title = path;

  if (ui.transcriptTopic) {
    ui.transcriptTopic.hidden = !topic;
    setText(ui.transcriptTopic, topic);
    ui.transcriptTopic.title = topic;
  }

  const members = channel
    ? channelMembers(channel, sessions).size
    : new Set(snap.sessions.map((session) => text(session.id))).size;
  const messages = messagesForChannel(snap, channel);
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
  if (channel && channelKind(channel) === "group" && Number.isFinite(Number(channel.active))) {
    pills.push(metaPill(Number(channel.active), "active"));
  }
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
  if (to.kind === "channel") {
    return "🔊 " + (text(to.channelName || to.name).trim() || shortID(to.channelID) || "channel");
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
  if (to.kind === "channel") {
    const name = text(to.channelName || to.name).trim() || text(to.channelID) || "channel";
    const id = text(to.channelID);
    return id ? name + " (" + id + ")" : name;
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
  const channel = snap ? selectedChannel(snap) : null;
  const channelKey = channel ? channelID(channel) : null;
  const channelChanged = state.lastRenderedChannel !== channelKey;
  state.lastRenderedChannel = channelKey;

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

  const filtered = messagesForChannel(snap, channel);
  const messages = filtered.slice(-200).sort((left, right) => (Number(left.ts) || 0) - (Number(right.ts) || 0));

  if (!messages.length) {
    let title = "Quiet in the lounge";
    let body = "No messages yet. Agents can call agentmessage_send to start a conversation.";
    if (!snap.channels.length) {
      title = "No channels yet";
      body = "Start or resume an OpenCode session that uses agentmessage to see it here.";
    } else if (channel) {
      title = "No messages in #" + channelName(channel) + " yet";
      body =
        channelKind(channel) === "group"
          ? "Messages sent to channel:" + channelName(channel) + " will appear here."
          : "Messages sent to this room's sessions will appear here.";
    }
    container.append(emptyState(title, body, channel ? "◇" : "◌", false));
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
    } else if (message.kind === "note" && !(message.to && message.to.kind === "channel")) {
      ctx.rendered.add(key);
      container.append(renderNote(message));
    } else {
      ctx.rendered.add(key);
      container.append(renderMessage(message, ctx));
    }
  }

  if (channelChanged || nearBottom) {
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
    setText(ui.statChannels, "—");
    setText(ui.statMessages, "—");
    return;
  }

  const active = snap.sessions.filter((session) => {
    const activity = normalizeActivity(session.activity, session.status);
    return activity !== "idle" && activity !== "offline";
  }).length;

  setText(ui.statAgents, snap.sessions.length);
  setText(ui.statActive, active);
  setText(ui.statChannels, snap.channels.length);
  setText(ui.statMessages, snap.messages.length);
}

function updateStatusTime() {
  const snap = state.snapshot;
  if (snap) {
    setText(
      ui.statusCounts,
      plural(snap.sessions.length, "agent", "agents") +
        " · " +
        plural(snap.channels.length, "channel", "channels") +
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

  const channelSignature = snap
    ? JSON.stringify({
        selected: state.selectedChannel,
        channels: snap.channels,
        sessions: snap.sessions.map((session) => text(session.id)),
      })
    : "empty";
  if (channelSignature !== state.signatures.channels) {
    renderChannels(snap, sessions);
    state.signatures.channels = channelSignature;
  }

  const memberSignature = snap
    ? JSON.stringify({
        selected: state.selectedChannel,
        members: snap.channels.map((channel) => [channelID(channel), channel.memberIDs || []]),
        sessions: snap.sessions.map((session) =>
          [
            text(session.id),
            text(session.title),
            text(session.agent),
            text(session.directory),
            text(session.status),
            text(session.activity),
            text(session.tool),
          ].join("\u0001"),
        ),
      })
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
      state.selectedChannel,
      snap.channels,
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

  if (
    state.selectedChannel !== null &&
    !snap.channels.some((channel) => channelID(channel) === state.selectedChannel)
  ) {
    state.selectedChannel = null;
  }
  // Default to the first channel and keep the selection stable across snapshots.
  if (state.selectedChannel === null && snap.channels.length) {
    state.selectedChannel = channelID(snap.channels[0]);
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

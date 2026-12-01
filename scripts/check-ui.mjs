#!/usr/bin/env node
// Static checks for the Agent Lounge channel dashboard (src/ui/*).
// Reads the three UI files and asserts the channel list, member nesting,
// active/total badge, group-channel filtering and session-title fallbacks.
// Exits 0 when everything is present.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const uiDir = join(root, "src", "ui");

function read(name) {
  return readFileSync(join(uiDir, name), "utf8");
}

const html = read("index.html");
const css = read("app.css");
const js = read("app.js");

const failures = [];
const passes = [];

function check(file, label, test) {
  const ok = typeof test === "function" ? test() : test;
  if (ok) {
    passes.push(file + ": " + label);
  } else {
    failures.push(file + ": " + label);
  }
}

function has(source, needle) {
  return source.includes(needle);
}

function match(source, pattern) {
  return pattern.test(source);
}

// --- index.html ---------------------------------------------------------

check("index.html", "voice-channel heading", has(html, "Voice channels"));
check("index.html", "channel list container", has(html, 'id="channelList"'));
check("index.html", "channel count badge", has(html, 'id="channelCount"'));
check("index.html", "channel transcript topic", has(html, 'id="transcriptTopic"'));
check("index.html", "reconnect banner kept", has(html, 'id="reconnectBanner"'));
check("index.html", "live status pill kept", has(html, 'id="livePill"'));
check("index.html", "app script", has(html, 'src="/app.js"'));

// --- app.css ------------------------------------------------------------

check("app.css", "channel list layout", has(css, ".channel-list"));
check("app.css", "nested channel members", has(css, ".channel-members"));
check("app.css", "channel member row", has(css, ".channel-member-name"));
check("app.css", "active/total badge", has(css, ".channel-badge"));
check("app.css", "speaker icon slot", has(css, ".channel-speaker"));
check("app.css", "selected channel highlight", has(css, ".channel.is-active"));
check("app.css", "more-members style", has(css, ".channel-member-more"));
check("app.css", "transcript topic style", has(css, ".transcript-topic"));
check("app.css", "member rail hidden when narrow", match(css, /@media \(max-width: 1100px\)[\s\S]{0,600}?\.rail\s*\{\s*display:\s*none/));
check("app.css", "narrow layout keeps two columns", match(css, /@media \(max-width: 1100px\)[\s\S]{0,700}?grid-template-areas:\s*"channels center"/));

// --- app.js -------------------------------------------------------------

check("app.js", "normalizes channels", match(js, /channels:\s*channels\.length/));
check("app.js", "room fallback until hub lands", has(js, "channelsFromRooms"));
check("app.js", "session title resolver", has(js, "function sessionName"));
check("app.js", "member title fallback chain", (() => {
  const start = js.indexOf("function memberTitle");
  if (start < 0) return false;
  const body = js.slice(start, start + 500);
  const title = body.indexOf("session.title");
  const agent = body.indexOf("session.agent");
  const short = body.indexOf("shortID");
  return title >= 0 && agent > title && short > agent;
})());
check("app.js", "group-channel filter", has(js, 'to.kind !== "channel"'));
check("app.js", "channel id match", has(js, "channelMessageMatches"));
check("app.js", "channel transcript filter", has(js, "messagesForChannel"));
check("app.js", "room keeps directory broadcasts", has(js, 'to.kind === "directory"'));
check("app.js", "nested member rows", has(js, '"channel-members"'));
check("app.js", "member row class", has(js, '"channel-member"'));
check("app.js", "member nesting capped", has(js, "CHANNEL_MEMBER_LIMIT"));
check("app.js", "more-members row", has(js, "channel-member-more"));
check("app.js", "channel notes render as chat", has(js, 'message.kind === "note" && !(message.to && message.to.kind === "channel")'));
check("app.js", "active/total badge", has(js, "countBadge"));
check("app.js", "zero-padded counts", has(js, "pad2"));
check("app.js", "badge separator", has(js, '" / "'));
check("app.js", "channel selection state", has(js, "state.selectedChannel"));
check("app.js", "defaults to first channel", has(js, "snap.channels[0]"));
check("app.js", "selection preserved across snapshots", has(js, "some((channel) => channelID(channel) ==="));
check("app.js", "center header shows channel", has(js, "setText(ui.transcriptHeading, title)"));
check("app.js", "member rail scoped to channel", has(js, "channelRailSessions"));
check("app.js", "safe textContent helper", has(js, "node.textContent ="));
check("app.js", "no innerHTML with peer data", !has(js, "innerHTML"));
check("app.js", "live SSE kept", has(js, 'EventSource("/api/events")'));
check("app.js", "snapshot stream kept", has(js, "applySnapshot"));

// --- report -------------------------------------------------------------

for (const line of passes) console.log("ok   " + line);
if (failures.length) {
  for (const line of failures) console.error("FAIL " + line);
  console.error("check-ui: " + failures.length + " check(s) failed");
  process.exit(1);
}

console.log("check-ui: " + passes.length + " checks passed");
process.exit(0);

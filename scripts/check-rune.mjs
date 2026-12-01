#!/usr/bin/env node
// Assert the Agent Lounge Rune plugin: manifest, read-only RPC, required files,
// /lounge command, keybind, 3 second refresh, the redesigned Discord-style
// surface, responsive one-pane behavior, memoized rows/transcripts, states and
// the headless preview harness. No dependencies; exits 0 when everything is
// present.

import { existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const failures = []
const passes = []

function check(ok, label, detail) {
  if (ok) {
    passes.push(label)
    return
  }
  failures.push(detail ? label + " (" + detail + ")" : label)
}

function read(relative) {
  try {
    return readFileSync(join(repoRoot, relative), "utf8")
  } catch {
    return undefined
  }
}

for (const file of [
  "rune/plugin.toml",
  "rune/api.luau",
  "rune/init.luau",
  "rune/view.luau",
  "rune/plugin.toml",
  "scripts/install-rune.mjs",
  "scripts/preview-rune-panel.mjs",
  "scripts/rune-preview/init.luau",
  "scripts/rune-preview/data.luau",
  "docs/agentmessage/rune-ui.md",
]) {
  check(existsSync(join(repoRoot, file)), "required file " + file)
}

const manifest = read("rune/plugin.toml") ?? ""
check(/^\s*id\s*=\s*"agentmessage"\s*$/m.test(manifest), 'manifest id is "agentmessage"')
check(/^\s*name\s*=\s*"Agent Lounge"\s*$/m.test(manifest), 'manifest name is "Agent Lounge"')
check(/^\s*version\s*=\s*"0\.5\.0"\s*$/m.test(manifest), "manifest version is 0.5.0")
check(/^\s*contract\s*=\s*"1\.15"\s*$/m.test(manifest), 'manifest contract is "1.15"')

const api = read("rune/api.luau") ?? ""
check(api.includes('"agentmessage.lounge"'), "RPC id agentmessage.lounge")
check(api.includes("RpcAsync"), "uses Server:RpcAsync")
check(api.includes('"snapshot"'), "RPC method snapshot")
check(api.includes("input = payload"), "RPC envelope fallback ({ input = payload })")
check(api.includes("invalidInput") && api.includes("envelope"), "raw-input/envelope discovery fallback")
const methods = [...api.matchAll(/RpcAsync\(\s*"agentmessage\.lounge"\s*,\s*"([^"]+)"/g)].map((match) => match[1])
check(
  methods.length === 1 && methods[0] === "snapshot",
  "read-only RPC exposes only snapshot",
  methods.join(", ") || "none",
)

const init = read("rune/init.luau") ?? ""
check(init.includes("ctx:AddPanel"), "registers a panel")
check(/id\s*=\s*"main"/.test(init), 'panel id "main"')
check(/title\s*=\s*"Agent Lounge"/.test(init), 'panel title "Agent Lounge"')
check(/width\s*=\s*900/.test(init), "panel width 900")
check(/launcher\s*=\s*true/.test(init), "panel launcher enabled")
check(/fallback\s*=\s*true/.test(init), "panel fallback enabled")
check(init.includes("ctx:AddTitlebarItem"), "registers a titlebar item")
check(/label\s*=\s*"Lounge"/.test(init), "titlebar label Lounge")
check(init.includes('" active"'), "titlebar active count")
check(init.includes("ctx:AddCommand"), "registers a command")
check(/slash\s*=\s*\{\s*name\s*=\s*"lounge"\s*\}/.test(init), "/lounge command")
check(init.includes('"mod+shift+l"'), "mod+shift+l keybind")
check(init.includes('OpenPanel("main")'), "command opens the main panel")
check(init.includes("task.wait(3)"), "3 second refresh loop")
check(init.includes("Layout:PanelState"), "refreshes only while visible")
check(init.includes("RoutedChanged"), "refreshes on routed change")
check(init.includes("isTalking"), "active-only presence")
check(init.includes("activeMemberIDs"), "uses active channel member ids")
check(init.includes("memberIDs(channel)"), "room history keeps full membership")
check(init.includes("ctx:CreateEditor"), "search editor")
check(init.includes("search.Changed"), "search editor signal")
check(init.includes("lastUpdated"), "last updated timestamp")
check(init.includes("matchesSearch"), "channel/member search matcher")
check(init.includes("session.title"), "search covers member titles")
check(init.includes("allMembers"), "full channel membership for search")
check(init.includes("lastMessage"), "last message lookup for previews")
check(init.includes("narrowChat"), "narrow-pane navigation state")
check(init.includes("connection"), "live/reconnecting/offline state")
check(init.includes("jumpSeq") && init.includes("jumpToLatest"), "jump-to-latest state")

const view = read("rune/view.luau") ?? ""
check(view.includes('"Agent Lounge"'), "header brand title")
check(view.includes("Agent Lounge"), "brand mark label")
check(view.includes("connectionPill") && view.includes("status-danger"), "live/reconnecting/offline status dot")
check(view.includes("globalActive"), "active-agent count")
check(view.includes("relativeUpdated") && view.includes("Updated just now"), "relative last-updated label")
check(view.includes("ui.field") && view.includes("channel-search"), "channel search input")
check(view.includes("matchesSearch"), "search wired into the sidebar")
check(view.includes("Refresh"), "refresh action")
check(view.includes('"Talking now"'), "Talking now section")
check(view.includes('"Channels"'), "Channels section")
check(view.includes('"Project rooms"'), "Project rooms section")
check(view.includes("channelCard") && view.includes("channelIcon"), "rich channel cards with icons")
check(view.includes("channelVersion"), "per-channel row versions")
check(view.includes("ui.each("), "memoized channel rows")
check(view.includes("STACK_LIMIT") && view.includes("+") && view.includes("more active members"), "overlapping avatar stack with +N")
check(view.includes("avatar-text") && view.includes("avatarColor") && view.includes("initials"), "colored initials avatars")
check(view.includes("No channels match"), "empty search state")
check(view.includes("No channels yet"), "no-channel state")
check(view.includes('"All quiet"'), "intentional no-one-talking state")
check(view.includes('"Select a channel"'), "no channel selected state")
check(view.includes('"No messages yet"'), "no messages yet state")
check(view.includes("loading-skeleton") && view.includes("skeletonSidebar") && view.includes("skeletonTranscript"), "loading skeletons")
check(view.includes("errorCard") && view.includes("Try again") && view.includes("role = \"alert\""), "actionable error card")
check(view.includes("dateSeparator") && view.includes('"Today"') && view.includes('"Yesterday"'), "date separators")
check(view.includes("GROUP_WINDOW_SECONDS") && view.includes("grouped"), "5 minute message grouping")
check(view.includes('message.kind == "ask"') && view.includes('message.kind == "answer"'), "ask/answer badges")
check(view.includes("replyQuote") && view.includes("snippet"), "reply reference with quoted snippet")
check(view.includes("channelHeader") && view.includes("sticky channel header"), "sticky channel header")
check(view.includes("transcript-footer") && view.includes("read-only snapshot"), "read-only footer with message count")
check(view.includes("Jump to latest") && view.includes("jumpToLatest"), "jump to latest action")
check(view.includes("SPLIT_MIN_WIDTH") && view.includes("splitBody") && view.includes("narrowBody"), "responsive two-pane and one-pane layout")
check(view.includes("narrowChat") && view.includes("backToList"), "narrow transcript back action")
check(view.includes('v:Memo("lounge-sidebar"') && view.includes('v:Memo("lounge-transcript"'), "sidebar and transcript memoization")
check(view.includes('v:Memo("lounge-header-status"') && view.includes('v:Memo("lounge-header-search"'), "header memoization")
check(view.includes("scrollY = true"), "scrolling panes")
check(view.includes("MESSAGE_MAX_WIDTH"), "readable transcript measure")
check(view.includes("ui.icon("), "uses host icons instead of emoji")
check(view.includes("v:Handler"), "interactive handlers")
check(view.includes("env.members(channel)"), "active member stack source")
check(view.includes("env.allMessages"), "reply lookup across the snapshot")
check(view.length >= 25000, "substantial view", view.length + " chars")

const install = read("scripts/install-rune.mjs") ?? ""
check(install.includes('"rune-opencode"'), "installer targets rune-opencode")
check(install.includes('"plugins"'), "installer writes under plugins/")
check(install.includes('"agentmessage"'), "installer targets plugins/agentmessage")
check(install.includes("--uninstall"), "installer supports --uninstall")
check(install.includes("APPDATA"), "installer handles Windows APPDATA")
check(install.includes("Application Support"), "installer handles macOS data dir")
check(install.includes("XDG_DATA_HOME"), "installer handles Linux XDG_DATA_HOME")
check(install.includes("never edits the global OpenCode config"), "installer avoids global config")

const preview = read("scripts/preview-rune-panel.mjs") ?? ""
check(preview.includes("out/rune-panel-split.png"), "preview writes the split screenshot")
check(preview.includes("out/rune-panel-stacked.png"), "preview writes the stacked screenshot")
check(preview.includes('"rune-panel-" + name + ".json"'), "preview writes element trees")
check(preview.includes("width: 900") && preview.includes("width: 620"), "preview covers 900px and 620px panels")
check(preview.includes("Agent Lounge") && preview.includes("release-crew") && preview.includes("Jump to latest"), "preview asserts the new UI markers")
check(preview.includes("stacked-chat") && preview.includes("back-to-channels"), "preview covers the narrow transcript with back action")
check(preview.includes("OPENCODE_DESKTOP") && preview.includes("--plugin-dir") && preview.includes("--scene"), "preview uses the headless Rune desktop")

const fixture = read("scripts/rune-preview/data.luau") ?? ""
check(fixture.includes("sessions") && fixture.includes("channels") && fixture.includes("messages") && fixture.includes("asks"), "fixture has a lounge snapshot")
check(fixture.includes('kind = "room"') && fixture.includes('kind = "group"'), "fixture has group channels and a project room")
check(fixture.includes('kind = "ask"') && fixture.includes('kind = "answer"'), "fixture has asks and answers")
check(fixture.includes("release-crew") && fixture.includes("AgentMessage"), "fixture names the preview channels")

const gitignore = read(".gitignore") ?? ""
check(/(^|\n)out\/\s*(\n|$)/.test(gitignore), ".gitignore ignores out/")

const docs = read("docs/agentmessage/rune-ui.md") ?? ""
check(docs.includes("install-rune.mjs"), "docs show the installer")
check(docs.includes("/lounge"), "docs show the /lounge command")
check(/read-only/i.test(docs), "docs state read-only")

if (failures.length > 0) {
  console.error("check-rune failed: " + failures.length + " problem(s)")
  for (const failure of failures) console.error("  [fail] " + failure)
  process.exit(1)
}

console.log("check-rune passed: " + passes.length + " checks")
for (const pass of passes) console.log("  [ok] " + pass)
process.exit(0)

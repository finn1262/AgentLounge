#!/usr/bin/env node
// Assert the Agent Lounge Rune plugin: manifest, RPC id, required files,
// /lounge command, voice-channel labels, member nesting and a substantial view.
// No dependencies; exits 0 when everything is present.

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
  "scripts/install-rune.mjs",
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
check(init.includes("agentID = nil :: string?"), "state tracks the selected agent id")
check(/local function movements\(\)/.test(init), "movement feed helper")
check(init.includes("snapshot.movements"), "movement feed reads snapshot.movements")
check(/local function agentTree\(\)/.test(init), "agent tree helper")
check(init.includes("children[parentID]") && init.includes("visited"), "agent tree parents with a cycle guard")
check(init.includes("hasChildren") && init.includes("depth = depth"), "tree rows carry depth and child flags")
check(init.includes("state.agentID = nil"), "channel selection clears the selected agent")
check(init.includes("selectAgent = function"), "selectAgent helper")
check(init.includes("selectedAgent = selectedAgent"), "selectedAgent helper")
check(init.includes("directMessages = directMessages"), "directMessages helper")
check(init.includes("fromID == target") && init.includes("toID == target"), "direct view filters both directions")
check(init.includes("activeAgents = globalActive"), "active agent count")

const view = read("rune/view.luau") ?? ""
check(view.includes('"Voice channels"'), "Voice channels heading")
check(view.includes("🔊"), "speaker icon")
check(view.includes("%02d") && view.includes('" talking"'), "active talking badge")
check(!view.includes('" / "'), "no active/total fraction")
check(view.includes("No one is talking"), "quiet channel state")
check(view.includes("env.members(channel)"), "nested channel members")
check(view.includes("session.title") && view.includes("session.agent"), "member titles with agent fallback")
check(view.includes('message.kind == "ask" or message.kind == "answer"'), "kind badge only for asks and answers")
check((view.match(/scrollY = true/g) ?? []).length >= 2, "independent scroll areas", String((view.match(/scrollY = true/g) ?? []).length))
check(view.includes("v:Memo"), "view memoization")
check(/read-only/i.test(view), "read-only label")
check(view.length >= 9000, "substantial view", view.length + " chars")
check(view.includes("Live movement"), "Live movement heading")
check(view.includes("Agent tree"), "Agent tree heading")
check(view.includes("Direct · "), "Direct transcript heading")
check(view.includes("env.selectAgent"), "movement and tree rows select an agent")
check(view.includes("env.directMessages"), "direct transcript uses env.directMessages")
check(view.includes("No direct messages with this agent yet"), "direct empty state")
check(view.includes("Back to channel"), "back to channel action")
check(view.includes("MOVEMENT_DOT"), "movement dot colours")
check(view.includes("MOVEMENT_COLOR"), "movement action colours")
check(view.includes('kind == "joined"'), "movement kind joined")
check(view.includes('kind == "left"'), "movement kind left")
check(view.includes('kind == "moved"'), "movement kind moved")
check(view.includes('kind == "state"'), "movement kind state")
check(view.includes('kind == "tool"'), "movement kind tool")
check(view.includes("TREE_INDENT") && view.includes("depth * TREE_INDENT"), "tree indentation by depth")
check(view.includes("MOVEMENT_LIMIT") && view.includes("TREE_LIMIT"), "movement and tree caps")
check(view.includes("env.state.agentID"), "memo version includes the selected agent")
check(/props\.width >= SPLIT_MIN_WIDTH/.test(view), "wide split layout")
check(view.includes("stackedBody"), "narrow stacked layout")

const install = read("scripts/install-rune.mjs") ?? ""
check(install.includes('"rune-opencode"'), "installer targets rune-opencode")
check(install.includes('"plugins"'), "installer writes under plugins/")
check(install.includes('"agentmessage"'), "installer targets plugins/agentmessage")
check(install.includes("--uninstall"), "installer supports --uninstall")
check(install.includes("APPDATA"), "installer handles Windows APPDATA")
check(install.includes("Application Support"), "installer handles macOS data dir")
check(install.includes("XDG_DATA_HOME"), "installer handles Linux XDG_DATA_HOME")
check(install.includes("never edits the global OpenCode config"), "installer avoids global config")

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

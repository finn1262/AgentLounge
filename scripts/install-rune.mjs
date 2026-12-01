#!/usr/bin/env node
// Install the Agent Lounge Luau panel into the OpenCode (Rune) data directory.
// Copies rune/plugin.toml and rune/*.luau to <data>/plugins/agentmessage.
// No dependencies. Never edits the global OpenCode config.

import { copyFile, mkdir, readdir, readFile, rm, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(scriptDir, "..")
const runeSource = join(repoRoot, "rune")
// The Rune plugin id and install folder stay "agentmessage" for compatibility.
const pluginID = "agentmessage"
const pluginName = "Agent Lounge"

let uninstall = false
let help = false

for (const arg of process.argv.slice(2)) {
  if (arg === "--uninstall") {
    uninstall = true
  } else if (arg === "--help" || arg === "-h") {
    help = true
  } else {
    fail("unknown option: " + arg)
  }
}

function fail(message) {
  console.error("error: " + message)
  process.exit(1)
}

function usage() {
  console.log(
    [
      "Usage: node scripts/install-rune.mjs [--uninstall]",
      "",
      "Copies the Agent Lounge Rune plugin into the Rune data directory:",
      "  Windows  %APPDATA%\\rune-opencode\\plugins\\" + pluginID,
      "  macOS    ~/Library/Application Support/rune-opencode/plugins/" + pluginID,
      "  Linux    $XDG_DATA_HOME/rune-opencode/plugins/" + pluginID,
      "           (default ~/.local/share/rune-opencode/plugins/" + pluginID + ")",
      "",
      "Options:",
      "  --uninstall   remove the installed plugin folder",
      "  -h, --help    show this help",
      "",
      "This script never edits the global OpenCode config.",
    ].join("\n"),
  )
}

if (help) {
  usage()
  process.exit(0)
}

function expandHome(value) {
  if (value === "~") return homedir()
  if (value.startsWith("~/") || value.startsWith("~\\")) return join(homedir(), value.slice(2))
  return value
}

const runeDataDir =
  process.platform === "win32"
    ? join(process.env.APPDATA?.trim() || join(homedir(), "AppData", "Roaming"), "rune-opencode")
    : process.platform === "darwin"
      ? join(homedir(), "Library", "Application Support", "rune-opencode")
      : join(expandHome(process.env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share")), "rune-opencode")

const target = join(runeDataDir, "plugins", pluginID)

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

if (uninstall) {
  if (await exists(target)) {
    await rm(target, { recursive: true, force: true })
    console.log("Removed " + pluginName + " from " + target + ".")
  } else {
    console.log(pluginName + " is not installed at " + target + ".")
  }
  console.log("Restart Rune to unload the panel.")
  process.exit(0)
}

if (!(await exists(runeSource))) {
  fail("rune/ is missing at " + runeSource)
}

let manifest
try {
  manifest = await readFile(join(runeSource, "plugin.toml"), "utf8")
} catch {
  fail("rune/plugin.toml is missing")
}
if (!/^\s*id\s*=\s*"agentmessage"\s*$/m.test(manifest)) {
  fail('rune/plugin.toml must set id = "agentmessage"')
}
if (!/^\s*name\s*=\s*"Agent Lounge"\s*$/m.test(manifest)) {
  fail('rune/plugin.toml must set name = "Agent Lounge"')
}

const entries = await readdir(runeSource, { withFileTypes: true })
const files = entries
  .filter((entry) => entry.isFile() && (entry.name === "plugin.toml" || entry.name.endsWith(".luau")))
  .map((entry) => entry.name)
  .sort()

for (const required of ["plugin.toml", "api.luau", "init.luau", "view.luau"]) {
  if (!files.includes(required)) fail("rune/" + required + " is missing")
}

await mkdir(target, { recursive: true })
for (const file of files) {
  await copyFile(join(runeSource, file), join(target, file))
}

const keybind = process.platform === "darwin" ? "Cmd+Shift+L" : "Ctrl+Shift+L"

console.log("Installed " + pluginName + " for Rune")
console.log("  from:  " + runeSource)
console.log("  to:    " + target)
console.log("  files: " + files.join(", "))
console.log("")
console.log("Enable it:")
console.log("  1. Restart Rune (or reload the window).")
console.log("  2. Open Settings > Extensions > Plugins.")
console.log('  3. Enable "' + pluginName + '" and approve the plugin folder when Rune asks.')
console.log("  4. Open the panel from the session side panel, the Lounge titlebar item, /lounge, or " + keybind + ".")
console.log("")
console.log("The panel is read-only and needs the Agent Lounge OpenCode plugin running (agentmessage.lounge RPC).")
console.log("This script never edits the global OpenCode config.")

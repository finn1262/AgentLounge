#!/usr/bin/env node
/**
 * Headless preview harness for the Agent Lounge Rune panel.
 *
 * Copies rune/view.luau and the Agent Lounge snapshot fixture in
 * scripts/rune-preview into a temporary Rune plugin, opens the panel in the
 * session scene, and writes:
 *
 *   out/rune-panel-split.png        900px panel with sidebar + transcript
 *   out/rune-panel-split-direct.png 900px panel with sidebar + direct messages
 *   out/rune-panel-stacked.png      620px panel with the one-pane channel list
 *   out/rune-panel-stacked-chat.png 620px panel with the one-pane transcript
 *   out/rune-panel-*.json           the matching element trees
 *
 * No OpenCode server is needed. The preview plugin supplies its own env from
 * a fixture shaped like HubSnapshot (sessions, group channels, project room,
 * messages and asks).
 */
import { spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, "..")
const outDir = join(root, "out")
const previewDir = join(here, "rune-preview")
const viewFile = join(root, "rune", "view.luau")
const initFile = join(previewDir, "init.luau")
const dataFile = join(previewDir, "data.luau")

const WIDTH_PLACEHOLDER = "local previewWidth = 1000"

const fail = (message) => {
  console.error("preview-rune-panel: " + message)
  process.exit(1)
}

const findDesktop = () => {
  const local = process.env.LOCALAPPDATA
  const candidates = [
    process.env.OPENCODE_DESKTOP,
    local ? join(local, "Programs", "OpenCode Rune", "opencode-desktop.exe") : undefined,
    "C:/Users/daved/AppData/Local/Programs/OpenCode Rune/opencode-desktop.exe",
  ].filter((candidate) => typeof candidate === "string" && candidate.length > 0)
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

for (const file of [viewFile, initFile, dataFile]) {
  if (!existsSync(file)) fail("missing " + file)
}

const desktop = findDesktop()
if (!desktop) {
  fail(
    "opencode-desktop.exe not found; set OPENCODE_DESKTOP to the Rune desktop binary. " +
      "The panel screenshots were skipped because the host binary is unavailable.",
  )
}

mkdirSync(outDir, { recursive: true })
const pluginDir = mkdtempSync(join(tmpdir(), "agentlounge-preview-"))
const scriptPath = join(pluginDir, "open.json")
const appData = join(pluginDir, "appdata")
mkdirSync(appData, { recursive: true })
const childEnv = { ...process.env }
if (process.platform === "win32") {
  childEnv.APPDATA = appData
} else if (process.platform === "darwin") {
  childEnv.HOME = appData
} else {
  childEnv.XDG_DATA_HOME = join(appData, "data")
  childEnv.XDG_CONFIG_HOME = join(appData, "config")
  childEnv.XDG_STATE_HOME = join(appData, "state")
}

const dataTemplate = readFileSync(dataFile, "utf8")
if (!dataTemplate.includes(WIDTH_PLACEHOLDER)) {
  fail("data.luau is missing the placeholder " + JSON.stringify(WIDTH_PLACEHOLDER))
}

const cleanup = () => {
  if (process.env.KEEP === "1") {
    console.error("preview-rune-panel: kept " + pluginDir)
    return
  }
  rmSync(pluginDir, { recursive: true, force: true })
}

try {
  copyFileSync(viewFile, join(pluginDir, "view.luau"))
  copyFileSync(initFile, join(pluginDir, "init.luau"))
  writeFileSync(
    join(pluginDir, "plugin.toml"),
    [
      'id = "agentlounge-preview"',
      'name = "Agent Lounge preview"',
      'version = "0.6.0"',
      'contract = "1.15"',
      'description = "Headless preview of the Agent Lounge Rune panel"',
      "",
    ].join("\n"),
    "utf8",
  )
  const writeScript = ({ openChannel = false, openAgent = false }) => {
    const events = [{ t: 0.5, type: "tap", key: "plugin-titlebar-agentlounge-preview.summary" }]
    if (openChannel) events.push({ t: 1.0, type: "tap", key: "chan_release" })
    if (openAgent) events.push({ t: 1.0, type: "tap", key: "movement-m_4" })
    events.push({ t: 2.5, type: "mark", name: "end" })
    writeFileSync(scriptPath, JSON.stringify({ events }), "utf8")
  }

  const expectInTree = (text, name, needle) => {
    if (!text.includes(needle)) fail(name + ": tree does not contain " + JSON.stringify(needle))
  }

  const run = ({ name, width, size, openChannel = false, openAgent = false }) => {
    writeScript({ openChannel, openAgent })
    const source = dataTemplate.replace(WIDTH_PLACEHOLDER, "local previewWidth = " + width)
    writeFileSync(join(pluginDir, "data.luau"), source, "utf8")

    const png = join(outDir, "rune-panel-" + name + ".png")
    const tree = join(outDir, "rune-panel-" + name + ".json")
    const result = spawnSync(
      desktop,
      [
        "--plugin-dir",
        pluginDir,
        "--scene",
        "session",
        "--script",
        scriptPath,
        "--tree",
        tree,
        "--snap",
        png,
        "--at",
        "mark:end",
        "--size",
        size,
      ],
      { encoding: "utf8", timeout: 120_000, env: childEnv },
    )
    if (result.error) fail(name + ": " + result.error.message)
    if (result.status !== 0) {
      console.error(result.stdout || "")
      console.error(result.stderr || "")
      fail(name + ": opencode-desktop exited " + result.status)
    }
    if (!existsSync(png)) fail(name + ": no screenshot at " + png)
    const bytes = statSync(png).size
    if (bytes < 40 * 1024) fail(name + ": screenshot is only " + bytes + " bytes")
    if (!existsSync(tree)) fail(name + ": no tree at " + tree)

    const text = readFileSync(tree, "utf8")
    if (name !== "stacked-chat" && name !== "split-direct") {
      for (const needle of [
        "Agent Lounge",
        "Live movement",
        "Agent tree",
        "movement-m_4",
        "Talking now",
        "Channels",
        "Project rooms",
        "release-crew",
        "design-crit",
        "bug-bash",
        "AgentLounge",
        "agentlounge-site",
        "release-crew",
        "Ship the 0.5 lounge redesign",
      ]) {
        expectInTree(text, name, needle)
      }
    }

    if (name === "stacked-chat") {
      for (const needle of [
        "back-to-channels",
        "channel-header",
        "lounge-transcript",
        "transcript-footer",
        "Jump to latest",
        "Today",
        "Yesterday",
        "release-crew",
      ]) {
        expectInTree(text, name, needle)
      }
      if (text.includes('"key": "lounge-sidebar"')) fail(name + ": sidebar rendered beside the transcript at the narrow width")
      if (text.includes('"key": "split-body"')) fail(name + ": split body rendered at the narrow width")
    } else if (name === "split-direct") {
      for (const needle of [
        "split-body",
        "sidebar-pane",
        "lounge-sidebar",
        "direct-ses_mira",
        "direct-header",
        "Direct · Mira · release lead",
        "direct-footer",
        "Back to channel",
        "Can you review the direct transcript spacing",
        "Yes, the header and back action are in",
      ]) {
        expectInTree(text, name, needle)
      }
      if (text.includes('"key": "lounge-transcript"')) fail(name + ": channel transcript rendered instead of the direct view")
    } else if (name === "split") {
      for (const needle of [
        "split-body",
        "sidebar-pane",
        "lounge-sidebar",
        "sidebar-scroll",
        "chan_release",
        "lounge-transcript",
        "channel-header",
        "transcript-footer",
        "jump-latest",
        "Jump to latest",
        "Today",
        "Yesterday",
        "ask",
        "answer",
        "Kicking off the 0.5 panel pass",
        "Sender plus a short quote",
        "Mira · release lead",
        "Rex · docs scout",
      ]) {
        expectInTree(text, name, needle)
      }
    } else {
      for (const needle of [
        "lounge-sidebar",
        "sidebar-scroll",
        "Live movement",
        "Agent tree",
        "chan_release",
        "chan_design",
        "room:agentlounge",
      ]) {
        expectInTree(text, name, needle)
      }
      if (text.includes('"key": "split-body"')) fail(name + ": split body rendered at the narrow width")
      if (text.includes('"key": "lounge-transcript"')) fail(name + ": transcript rendered beside the list at the narrow width")
    }

    const widthMatch = text.match(/"path": "[^"]*side-column"[\s\S]{0,200}?"rect": \[\s*[\d.]+,\s*[\d.]+,\s*([\d.]+)/)
    const actualWidth = widthMatch ? Number(widthMatch[1]) : undefined
    if (actualWidth === undefined) fail(name + ": could not read the side-panel width from the tree")
    if ((name === "split" || name === "split-direct") && (actualWidth < 840 || actualWidth > 1020)) {
      fail(name + ": side panel is " + actualWidth + "px, expected about 900px")
    }
    if ((name === "stacked" || name === "stacked-chat") && (actualWidth < 600 || actualWidth > 660)) {
      fail(name + ": side panel is " + actualWidth + "px, expected about 620px")
    }
    console.log(name + ": " + actualWidth + "px panel, " + png + " (" + Math.round(bytes / 1024) + " KB)")
    console.log(name + ": " + tree)
  }

  run({ name: "split", width: 900, size: "1424x900" })
  run({ name: "split-direct", width: 900, size: "1424x900", openAgent: true })
  run({ name: "stacked", width: 620, size: "1200x900" })
  run({ name: "stacked-chat", width: 620, size: "1200x900", openChannel: true })
} finally {
  cleanup()
}

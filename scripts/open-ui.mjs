#!/usr/bin/env node
// Open the agentmessage Agent Lounge dashboard in the default browser.
// Reads <home>/ui.json, written by src/ui/server.ts while the plugin runs.
// No dependencies. AGENTMESSAGE_HOME overrides the default ~/.agentmessage home.

import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const home = process.env.AGENTMESSAGE_HOME?.trim() || join(homedir(), ".agentmessage")
const file = join(home, "ui.json")
// Tokens are hex, so a dashboard URL needs no spaces, quotes or cmd metacharacters.
const SAFE_URL = /^[A-Za-z0-9._~:/?#\[\]@!$'()*+,;=%-]+$/

let exitCode = 0

function problem(message) {
  console.error("[agentmessage] " + message)
  exitCode = 1
}

function describe(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

function readUi() {
  let raw
  try {
    raw = readFileSync(file, "utf8")
  } catch (error) {
    if (error && error.code === "ENOENT") return undefined
    problem("cannot read " + file + ": " + describe(error))
    return undefined
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    problem(file + " is not valid JSON; delete it and reload the plugin")
    return undefined
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    problem(file + " is not a dashboard file; delete it and reload the plugin")
    return undefined
  }
  return parsed
}

function isLoopback(hostname) {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]"
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return undefined
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error && error.code === "EPERM" ? true : false
  }
}

function launch(url) {
  const [command, args] =
    process.platform === "win32"
      ? ["cmd", ["/c", "start", "", url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]]

  const result = spawnSync(command, args, { stdio: "ignore", timeout: 5000, windowsHide: true })
  if (result.error) {
    if (result.error.code === "ETIMEDOUT") return true
    problem("could not run " + command + ": " + result.error.message)
    return false
  }
  if (result.status !== 0) {
    problem(command + " exited with code " + result.status)
    return false
  }
  return true
}

function main() {
  const ui = readUi()
  if (!ui) {
    if (exitCode === 0) {
      problem("no dashboard file at " + file)
      console.error("[agentmessage] start an OpenCode session with the agentmessage plugin, then call agentmessage_ui or run this script again.")
    }
    return exitCode
  }

  const url = typeof ui.url === "string" ? ui.url.trim() : ""
  if (!url) {
    problem(file + " has no url; call agentmessage_ui from a session")
    return exitCode
  }

  let parsed
  try {
    parsed = new URL(url)
  } catch {
    problem(file + " has an invalid url: " + url)
    return exitCode
  }

  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !isLoopback(parsed.hostname)) {
    problem("refusing to open a non-loopback dashboard url: " + url)
    return exitCode
  }

  if (!SAFE_URL.test(url)) {
    problem("refusing to open a url with unexpected characters: " + url)
    return exitCode
  }

  if (isAlive(ui.pid) === false) {
    console.error("[agentmessage] ui.json was written by pid " + ui.pid + ", which is not running; the url may be stale")
  }

  console.log(url)
  if (!launch(url)) {
    console.error("[agentmessage] open this url manually: " + url)
  }

  return exitCode
}

process.exitCode = main()

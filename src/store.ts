import { appendFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { existsSync, mkdirSync, readdirSync, renameSync } from "node:fs"
import { basename, isAbsolute, join, resolve } from "node:path"
import { homedir } from "node:os"
import { randomUUID } from "node:crypto"

export interface Participant {
  sessionID: string
  title?: string
  directory: string
  agent?: string
  parentID?: string
  projectID?: string
  lastSeen: number
}

export type Address =
  | { kind: "session"; sessionID: string }
  | { kind: "directory"; directory: string }

export interface Message {
  id: string
  ts: number
  from: Participant
  to: Address
  text: string
  replyTo?: string
  wake?: boolean
  kind?: "note" | "ask" | "answer"
}

interface Cursor {
  ids: string[]
  readBefore?: number
}

const HOME = process.env.AGENTMESSAGE_HOME?.trim() || join(homedir(), ".agentmessage")
const MESSAGES = join(HOME, "messages.jsonl")
const PARTICIPANTS = join(HOME, "participants.json")
const CURSORS = join(HOME, "cursors")

// v0.2.x kept mail in ~/.agentmsg. Bring it across once so the rename does not lose messages.
function adoptLegacyHome() {
  if (process.env.AGENTMESSAGE_HOME?.trim()) return
  const legacy = join(homedir(), ".agentmsg")
  if (!existsSync(legacy)) return
  try {
    if (!existsSync(HOME)) {
      renameSync(legacy, HOME)
      return
    }
    for (const file of ["messages.jsonl", "participants.json"]) {
      const from = join(legacy, file)
      const to = join(HOME, file)
      if (existsSync(from) && !existsSync(to)) renameSync(from, to)
    }
    const fromCursors = join(legacy, "cursors")
    if (!existsSync(fromCursors)) return
    mkdirSync(CURSORS, { recursive: true })
    for (const file of readdirSync(fromCursors)) {
      const from = join(fromCursors, file)
      const to = join(CURSORS, file)
      if (existsSync(from) && !existsSync(to)) renameSync(from, to)
    }
  } catch {
    // Best effort. The old home still holds anything that was locked.
  }
}
adoptLegacyHome()

const MAX_CURSOR = 2000
const MAX_TEXT = 16_000

export function home(): string {
  return HOME
}

async function ensureHome() {
  await mkdir(CURSORS, { recursive: true })
}

async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T
  } catch {
    return fallback
  }
}

async function writeJson(file: string, value: unknown) {
  const tmp = file + "." + process.pid + "." + randomUUID() + ".tmp"
  try {
    await writeFile(tmp, JSON.stringify(value), "utf8")
    await rename(tmp, file)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw error
  }
}

export async function touchParticipant(participant: Participant) {
  await ensureHome()
  const all = await readJson<Record<string, Participant>>(PARTICIPANTS, {})
  const clean = Object.fromEntries(
    Object.entries(participant).filter(([, value]) => value !== undefined),
  ) as unknown as Participant
  all[participant.sessionID] = { ...all[participant.sessionID], ...clean, lastSeen: Date.now() }
  await writeJson(PARTICIPANTS, all)
}

export async function participants(): Promise<Participant[]> {
  const all = await readJson<Record<string, Participant>>(PARTICIPANTS, {})
  return Object.values(all).sort((a, b) => b.lastSeen - a.lastSeen)
}

export async function participant(sessionID: string): Promise<Participant | undefined> {
  return (await participants()).find((entry) => entry.sessionID === sessionID)
}

export async function messages(): Promise<Message[]> {
  try {
    const raw = await readFile(MESSAGES, "utf8")
    const out: Message[] = []
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        out.push(JSON.parse(line) as Message)
      } catch {
        // A torn line from a crash is skipped; the rest of the mailbox still reads.
      }
    }
    return out
  } catch {
    return []
  }
}

export async function append(message: Message) {
  await ensureHome()
  await appendFile(MESSAGES, JSON.stringify(message) + "\n", "utf8")
}

export function newID(): string {
  return "m_" + Date.now().toString(36) + "_" + randomUUID().slice(0, 8)
}

export function clampText(text: string): string {
  if (text.length > MAX_TEXT) return text.slice(0, MAX_TEXT)
  return text
}

function cursorFile(sessionID: string): string {
  const safe = sessionID.replace(/[^A-Za-z0-9_.-]/g, "_")
  return join(CURSORS, safe + ".json")
}

export async function cursor(sessionID: string): Promise<Cursor> {
  const value = await readJson<Cursor>(cursorFile(sessionID), { ids: [] })
  return { ids: Array.isArray(value.ids) ? value.ids : [], readBefore: value.readBefore }
}

function addressed(message: Message, sessionID: string, directory: string): boolean {
  if (message.to.kind === "session") return message.to.sessionID === sessionID
  return normalize(message.to.directory) === normalize(directory)
}

function normalize(path: string): string {
  const value = isAbsolute(path) ? path : resolve(path)
  return value.replace(/[\\/]+$/, "").toLowerCase()
}

export async function unread(sessionID: string, directory: string): Promise<Message[]> {
  const seen = await cursor(sessionID)
  const ids = new Set(seen.ids)
  const all = await messages()
  return all.filter(
    (message) =>
      addressed(message, sessionID, directory) &&
      !ids.has(message.id) &&
      !(message.to.kind === "directory" && message.from.sessionID === sessionID) &&
      (seen.readBefore === undefined || message.ts > seen.readBefore),
  )
}

export async function unreadCount(sessionID: string, directory: string): Promise<number> {
  return (await unread(sessionID, directory)).length
}

export async function received(sessionID: string, directory: string): Promise<Message[]> {
  const all = await messages()
  return all.filter(
    (message) =>
      addressed(message, sessionID, directory) &&
      !(message.to.kind === "directory" && message.from.sessionID === sessionID),
  )
}

export async function readSet(sessionID: string): Promise<Set<string>> {
  return new Set((await cursor(sessionID)).ids)
}

export async function markRead(sessionID: string, ids: readonly string[]) {
  if (!ids.length) return
  await ensureHome()
  const seen = await cursor(sessionID)
  const merged = [...new Set([...seen.ids, ...ids])]
  let readBefore = seen.readBefore
  const trimmed = merged.length > MAX_CURSOR ? merged.slice(merged.length - MAX_CURSOR) : merged
  if (trimmed.length < merged.length) {
    const dropped = new Set(merged.slice(0, merged.length - MAX_CURSOR))
    const all = await messages()
    for (const message of all) {
      if (dropped.has(message.id)) readBefore = Math.max(readBefore ?? 0, message.ts)
    }
  }
  await writeJson(cursorFile(sessionID), { ids: trimmed, readBefore })
}

export async function resolveDirectory(name: string, current: string): Promise<string> {
  if (name === "." || name === "" || name.toLowerCase() === "self") return current
  const all = await participants()
  const wanted = name.toLowerCase()
  const matches = [
    ...new Set(
      all
        .map((participant) => participant.directory)
        .filter((directory) => basename(directory).toLowerCase() === wanted || normalize(directory) === normalize(name)),
    ),
  ]
  if (matches.length === 1) return matches[0]
  if (matches.length > 1) throw new Error("Directory #" + name + " is ambiguous: " + matches.join(", ").slice(0, 600) + ". Send to a session id instead.")
  if (isAbsolute(name)) return name
  return resolve(current, name)
}

export async function wakesInLastHour(from: string, to: string): Promise<number> {
  const cutoff = Date.now() - 3_600_000
  const all = await messages()
  return all.filter(
    (message) =>
      message.wake === true &&
      message.from.sessionID === from &&
      message.to.kind === "session" &&
      message.to.sessionID === to &&
      message.ts > cutoff,
  ).length
}

export function display(participant: Participant): string {
  const title = participant.title?.trim()
  return title ? title + " (" + participant.sessionID + ")" : participant.sessionID
}

export function frame(message: Message): string {
  const from = display(message.from)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
  const text = message.text.replace(/<(\/?)(agentmessage-)/gi, "&lt;$1$2")
  const reply = message.replyTo ? ' reply-to="' + message.replyTo.replace(/"/g, "&quot;") + '"' : ""
  return (
    '<agentmessage-message id="' + message.id + '" from="' + from + '" at="' + new Date(message.ts).toISOString() + '"' + reply + ">\n" +
    text +
    "\n</agentmessage-message>"
  )
}

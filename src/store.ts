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
  | { kind: "channel"; channelID: string; name: string }

export interface Message {
  id: string
  ts: number
  from: Participant
  to: Address
  text: string
  replyTo?: string
  wake?: boolean
  /** Session IDs actually prompted by a channel wake. */
  wakeTo?: string[]
  kind?: "note" | "ask" | "answer"
}

export interface Channel {
  id: string
  name: string
  directory: string
  topic?: string
  members: string[]
  createdBy?: string
  createdAt: number
  updatedAt: number
}

interface Cursor {
  ids: string[]
  readBefore?: number
}

const HOME = process.env.AGENTMESSAGE_HOME?.trim() || join(homedir(), ".agentmessage")
const MESSAGES = join(HOME, "messages.jsonl")
const PARTICIPANTS = join(HOME, "participants.json")
const CURSORS = join(HOME, "cursors")
const CHANNELS = join(HOME, "channels.json")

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

const MAX_CHANNEL_MEMBERS = 20
const MAX_CHANNEL_NAME = 40
const MAX_CHANNEL_TOPIC = 200

function normalizeChannelName(raw: unknown): string {
  const value = String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_CHANNEL_NAME)
    .trim()
  return value || "channel"
}

function cleanChannelTopic(raw: unknown): string | undefined {
  const value = String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_CHANNEL_TOPIC)
    .trim()
  return value || undefined
}

function uniqueChannelName(
  base: string,
  all: Record<string, Channel>,
  directory: string,
  ignoreID?: string,
): string {
  const existing = new Set(
    Object.values(all)
      .filter(
        (channel) =>
          channel.id !== ignoreID && normalize(channel.directory) === normalize(directory),
      )
      .map((channel) => channel.name.toLowerCase()),
  )
  if (!existing.has(base.toLowerCase())) return base
  for (let index = 2; ; index += 1) {
    const suffix = " " + index
    const candidate = base.slice(0, MAX_CHANNEL_NAME - suffix.length).trimEnd() + suffix
    if (!existing.has(candidate.toLowerCase())) return candidate
  }
}

function dedupeMembers(values: readonly string[] | undefined): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of values ?? []) {
    const id = String(value ?? "").trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

async function readChannels(): Promise<Record<string, Channel>> {
  const value = await readJson<Record<string, Channel>>(CHANNELS, {})
  if (!value || typeof value !== "object" || Array.isArray(value)) return {}
  return value
}

// Channel read-modify-write calls run one at a time so concurrent tool calls cannot clobber each other.
let channelWrites: Promise<unknown> = Promise.resolve()

function serializeChannels<T>(work: () => Promise<T>): Promise<T> {
  const result = channelWrites.then(work, work)
  channelWrites = result.then(
    () => undefined,
    () => undefined,
  )
  return result
}

export function newChannelID(): string {
  return "c_" + Date.now().toString(36) + "_" + randomUUID().replace(/-/g, "").slice(0, 8)
}

export async function channels(): Promise<Channel[]> {
  return Object.values(await readChannels()).sort(
    (a, b) =>
      a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.name.localeCompare(b.name) ||
      a.id.localeCompare(b.id),
  )
}

export async function channel(id: string): Promise<Channel | undefined> {
  return (await readChannels())[String(id ?? "")]
}

export async function channelByName(name: string, directory: string): Promise<Channel | undefined> {
  const wanted = String(name ?? "").trim().toLowerCase()
  if (!wanted) return undefined
  return (await channels()).find(
    (entry) =>
      entry.name.toLowerCase() === wanted && normalize(entry.directory) === normalize(directory),
  )
}

export interface CreateChannelInput {
  name: string
  directory: string
  members?: readonly string[]
  createdBy?: string
  topic?: string
}

export async function createChannel(input: CreateChannelInput): Promise<Channel> {
  return serializeChannels(async () => {
    await ensureHome()
    const all = await readChannels()
    const now = Date.now()
    const name = uniqueChannelName(normalizeChannelName(input.name), all, input.directory)
    const members = dedupeMembers(input.members)
    if (input.createdBy && !members.includes(input.createdBy)) members.unshift(input.createdBy)
    const topic = cleanChannelTopic(input.topic)
    const entry: Channel = {
      id: newChannelID(),
      name,
      directory: input.directory,
      ...(topic ? { topic } : {}),
      members: members.slice(0, MAX_CHANNEL_MEMBERS),
      ...(input.createdBy ? { createdBy: input.createdBy } : {}),
      createdAt: now,
      updatedAt: now,
    }
    all[entry.id] = entry
    await writeJson(CHANNELS, all)
    return entry
  })
}

export async function updateChannel(
  id: string,
  patch: { name?: string; topic?: string },
): Promise<Channel> {
  return serializeChannels(async () => {
    const all = await readChannels()
    const entry = all[String(id ?? "")]
    if (!entry) throw new Error("No channel " + String(id) + ".")
    if (patch.name !== undefined) {
      entry.name = uniqueChannelName(normalizeChannelName(patch.name), all, entry.directory, entry.id)
    }
    if (patch.topic !== undefined) {
      const topic = cleanChannelTopic(patch.topic)
      if (topic) entry.topic = topic
      else delete entry.topic
    }
    entry.updatedAt = Date.now()
    await writeJson(CHANNELS, all)
    return entry
  })
}

export async function deleteChannel(id: string): Promise<void> {
  await serializeChannels(async () => {
    const all = await readChannels()
    if (!all[String(id ?? "")]) return
    delete all[String(id ?? "")]
    await writeJson(CHANNELS, all)
  })
}

export async function joinChannel(id: string, sessionID: string): Promise<Channel> {
  return serializeChannels(async () => {
    const all = await readChannels()
    const entry = all[String(id ?? "")]
    if (!entry) throw new Error("No channel " + String(id) + ".")
    if (entry.members.includes(sessionID)) return entry
    if (entry.members.length >= MAX_CHANNEL_MEMBERS) {
      throw new Error('Channel "' + entry.name + '" is full (' + MAX_CHANNEL_MEMBERS + " members).")
    }
    entry.members.push(sessionID)
    entry.updatedAt = Date.now()
    await writeJson(CHANNELS, all)
    return entry
  })
}

export async function leaveChannel(id: string, sessionID: string): Promise<void> {
  await serializeChannels(async () => {
    const all = await readChannels()
    const entry = all[String(id ?? "")]
    if (!entry) return
    const members = entry.members.filter((member) => member !== sessionID)
    if (members.length === entry.members.length) return
    if (!members.length) {
      delete all[entry.id]
    } else {
      entry.members = members
      entry.updatedAt = Date.now()
    }
    await writeJson(CHANNELS, all)
  })
}

export async function addChannelMembers(id: string, sessionIDs: readonly string[]): Promise<Channel> {
  return serializeChannels(async () => {
    const all = await readChannels()
    const entry = all[String(id ?? "")]
    if (!entry) throw new Error("No channel " + String(id) + ".")
    const next = [...entry.members]
    // Like createChannel, extra invitees beyond the 20-member cap are ignored rather than failing the call.
    for (const sessionID of dedupeMembers(sessionIDs)) {
      if (next.length >= MAX_CHANNEL_MEMBERS) break
      if (!next.includes(sessionID)) next.push(sessionID)
    }
    if (next.length !== entry.members.length) {
      entry.members = next
      entry.updatedAt = Date.now()
      await writeJson(CHANNELS, all)
    }
    return entry
  })
}

export async function findChannel(
  nameOrID: string,
  selfID: string,
  directory: string,
): Promise<Channel | undefined> {
  const value = String(nameOrID ?? "").trim()
  if (!value) return undefined
  const cleaned = value.replace(/^channel:/i, "").replace(/^@/, "").trim()
  const all = await channels()
  const byID = all.find((entry) => entry.id === value) ?? all.find((entry) => entry.id === cleaned)
  if (byID) return byID

  const wanted = cleaned.toLowerCase()
  if (!wanted) return undefined
  const named = all.filter((entry) => entry.name.toLowerCase() === wanted)
  if (!named.length) return undefined

  const mine = named.filter((entry) => entry.members.includes(selfID))
  if (mine.length === 1) return mine[0]
  if (mine.length > 1) throw ambiguousChannel(cleaned, mine)

  const local = named.filter((entry) => normalize(entry.directory) === normalize(directory))
  if (local.length === 1) return local[0]
  if (local.length > 1) throw ambiguousChannel(cleaned, local)

  if (named.length === 1) return named[0]
  throw ambiguousChannel(cleaned, named)
}

function ambiguousChannel(name: string, entries: Channel[]): Error {
  return new Error(
    'Channel name "' +
      name +
      '" is ambiguous: ' +
      entries
        .slice(0, 6)
        .map((entry) => entry.id + " (" + entry.directory + ")")
        .join(", ") +
      ". Use the channel id.",
  )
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

async function channelIDsFor(sessionID: string): Promise<Set<string>> {
  const all = await channels()
  return new Set(
    all.filter((entry) => entry.members.includes(sessionID)).map((entry) => entry.id),
  )
}

function addressed(
  message: Message,
  sessionID: string,
  directory: string,
  channelIDs: Set<string>,
): boolean {
  if (message.to.kind === "session") return message.to.sessionID === sessionID
  if (message.to.kind === "channel") {
    return channelIDs.has(message.to.channelID) || message.from.sessionID === sessionID
  }
  return normalize(message.to.directory) === normalize(directory)
}

function normalize(path: string): string {
  const value = isAbsolute(path) ? path : resolve(path)
  return value.replace(/[\\/]+$/, "").toLowerCase()
}

export function sameDirectory(left: string, right: string): boolean {
  return normalize(left) === normalize(right)
}

export async function unread(sessionID: string, directory: string): Promise<Message[]> {
  const [seen, all, channelIDs] = await Promise.all([
    cursor(sessionID),
    messages(),
    channelIDsFor(sessionID),
  ])
  const ids = new Set(seen.ids)
  return all.filter(
    (message) =>
      addressed(message, sessionID, directory, channelIDs) &&
      !ids.has(message.id) &&
      !(message.to.kind === "directory" && message.from.sessionID === sessionID) &&
      !(message.to.kind === "channel" && message.from.sessionID === sessionID) &&
      (seen.readBefore === undefined || message.ts > seen.readBefore),
  )
}

export async function unreadCount(sessionID: string, directory: string): Promise<number> {
  return (await unread(sessionID, directory)).length
}

export async function received(sessionID: string, directory: string): Promise<Message[]> {
  const [all, channelIDs] = await Promise.all([messages(), channelIDsFor(sessionID)])
  return all.filter(
    (message) =>
      addressed(message, sessionID, directory, channelIDs) &&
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
      ((message.to.kind === "session" && message.to.sessionID === to) ||
        (message.to.kind === "channel" &&
          Array.isArray(message.wakeTo) &&
          message.wakeTo.includes(to))) &&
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

import {
  appendFile,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
} from "node:fs"
import { basename, dirname, isAbsolute, join, parse, resolve } from "node:path"
import { homedir } from "node:os"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"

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

const EXPLICIT_HOME =
  process.env.AGENTLOUNGE_HOME?.trim() || process.env.AGENTMESSAGE_HOME?.trim()
const HOME = EXPLICIT_HOME || join(homedir(), ".agentlounge")
const MESSAGES = join(HOME, "messages.jsonl")
const PARTICIPANTS = join(HOME, "participants.json")
const CURSORS = join(HOME, "cursors")
const CHANNELS = join(HOME, "channels.json")

/**
 * Move/copy everything missing from a legacy home into the new one. Existing
 * target files always win, so running this on every load cannot clobber state.
 */
function adoptInto(source: string, target: string) {
  if (!existsSync(source) || normalizePath(source) === normalizePath(target)) return
  if (!existsSync(target)) {
    try {
      renameSync(source, target)
      return
    } catch {
      // Fall through to a per-entry merge when the rename is not possible.
    }
  }
  mkdirSync(target, { recursive: true })
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name)
    const to = join(target, entry.name)
    if (entry.isDirectory()) {
      if (!existsSync(to)) {
        try {
          renameSync(from, to)
          continue
        } catch {
          // Merge into the existing target directory below.
        }
      }
      adoptInto(from, to)
    } else if (entry.isFile() && !existsSync(to)) {
      try {
        renameSync(from, to)
      } catch {
        try {
          copyFileSync(from, to)
        } catch {
          // Best effort: leave the legacy file where it is.
        }
      }
    }
  }
}

function adoptLegacyHomes() {
  if (EXPLICIT_HOME) return
  // v0.2.x used ~/.agentmsg; the previous default was ~/.agentmessage.
  for (const legacy of [join(homedir(), ".agentmessage"), join(homedir(), ".agentmsg")]) {
    try {
      adoptInto(legacy, HOME)
    } catch {
      // Best effort. The old home still holds anything that was locked.
    }
  }
}
adoptLegacyHomes()

const MAX_CURSOR = 2000
const MAX_TEXT = 16_000
const MAX_CHANNEL_MEMBERS = 20
const MAX_CHANNEL_NAME = 40
const MAX_CHANNEL_TOPIC = 200
const PARTICIPANT_CACHE_WINDOW_MS = 30_000
const MAX_TAIL_BYTES = 512 * 1024

const RENAME_ATTEMPTS = 8
const RENAME_RETRY_MS = 10
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"])

export function home(): string {
  return HOME
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === "string" ? code : undefined
}

/** Windows sometimes reports a rename as busy while another process closes the file. */
export async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; attempt < RENAME_ATTEMPTS; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      const code = errorCode(error)
      if (!code || !RETRYABLE_RENAME_CODES.has(code) || attempt === RENAME_ATTEMPTS - 1) {
        throw error
      }
      await delay(RENAME_RETRY_MS * (attempt + 1))
    }
  }
}

async function writeTextAtomic(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const tmp = file + "." + process.pid + "." + randomUUID() + ".tmp"
  try {
    await writeFile(tmp, text, "utf8")
    await renameWithRetry(tmp, file)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw error
  }
}

async function ensureHome() {
  await mkdir(CURSORS, { recursive: true })
}

// A single promise queue per file serializes read-modify-write operations without
// serializing unrelated files (participants, channels, and each cursor are separate).
const fileQueues = new Map<string, Promise<unknown>>()

function serializeFile<T>(file: string, work: () => Promise<T>): Promise<T> {
  const previous = fileQueues.get(file) ?? Promise.resolve()
  const result = previous.then(
    () => work(),
    () => work(),
  )
  const settled = result.then(
    () => undefined,
    () => undefined,
  )
  fileQueues.set(file, settled)
  void settled.then(() => {
    if (fileQueues.get(file) === settled) fileQueues.delete(file)
  })
  return result
}

function serializeChannels<T>(work: () => Promise<T>): Promise<T> {
  return serializeFile(CHANNELS, work)
}

interface JsonCacheEntry {
  mtimeMs: number
  size: number
  value: unknown
}

const jsonCache = new Map<string, JsonCacheEntry>()

function invalidateJsonCache(file: string) {
  jsonCache.delete(file)
}

async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T
  } catch {
    return fallback
  }
}

async function readJsonCached<T>(file: string, fallback: T): Promise<T> {
  let info
  try {
    info = await stat(file)
  } catch {
    invalidateJsonCache(file)
    return fallback
  }
  const cached = jsonCache.get(file)
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
    return cached.value as T
  }
  try {
    const value = JSON.parse(await readFile(file, "utf8")) as T
    jsonCache.set(file, { mtimeMs: info.mtimeMs, size: info.size, value })
    return value
  } catch {
    invalidateJsonCache(file)
    return fallback
  }
}

async function writeJson(file: string, value: unknown) {
  await writeTextAtomic(file, JSON.stringify(value))
  invalidateJsonCache(file)
}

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

function cloneChannel(channel: Channel): Channel {
  return { ...channel, members: [...channel.members] }
}

async function readChannels(): Promise<Record<string, Channel>> {
  const value = await readJsonCached<Record<string, Channel>>(CHANNELS, {})
  if (!value || typeof value !== "object" || Array.isArray(value)) return {}
  const out: Record<string, Channel> = {}
  for (const [id, channel] of Object.entries(value)) {
    if (!channel || typeof channel !== "object") continue
    const members = Array.isArray(channel.members) ? channel.members.map(String) : []
    out[id] = cloneChannel({ ...channel, members })
  }
  return out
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
    return cloneChannel(entry)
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
    return cloneChannel(entry)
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

export async function joinChannel(
  id: string,
  sessionID: string,
  directory?: string,
): Promise<Channel> {
  return serializeChannels(async () => {
    const all = await readChannels()
    const entry = all[String(id ?? "")]
    if (!entry) throw new Error("No channel " + String(id) + ".")
    // Existing members can always re-join, even when called from another checkout.
    if (entry.members.includes(sessionID)) return cloneChannel(entry)
    if (!directory || normalize(directory) !== normalize(entry.directory)) {
      throw new Error(
        'Channel "' +
          entry.name +
          '" belongs to ' +
          entry.directory +
          "; join it from that directory.",
      )
    }
    if (entry.members.length >= MAX_CHANNEL_MEMBERS) {
      throw new Error('Channel "' + entry.name + '" is full (' + MAX_CHANNEL_MEMBERS + " members).")
    }
    entry.members = dedupeMembers([...entry.members, sessionID])
    entry.updatedAt = Date.now()
    await writeJson(CHANNELS, all)
    return cloneChannel(entry)
  })
}

export async function leaveChannel(id: string, sessionID: string): Promise<Channel | undefined> {
  return serializeChannels(async () => {
    const all = await readChannels()
    const entry = all[String(id ?? "")]
    if (!entry) return undefined
    const members = entry.members.filter((member) => member !== sessionID)
    if (members.length === entry.members.length) return cloneChannel(entry)
    entry.members = members
    // Only the creator (or an explicit ownership transfer) may delete. Leaving
    // the last seat keeps an empty channel for the creator or TTL prune.
    if (entry.createdBy === sessionID && members.length) entry.createdBy = members[0]
    entry.updatedAt = Date.now()
    await writeJson(CHANNELS, all)
    return cloneChannel(entry)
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
    return cloneChannel(entry)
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
  const all = (await channels()).filter(
    (entry) =>
      entry.members.includes(selfID) ||
      normalize(entry.directory) === normalize(directory),
  )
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

async function readParticipants(): Promise<Record<string, Participant>> {
  const value = await readJsonCached<Record<string, Participant>>(PARTICIPANTS, {})
  if (!value || typeof value !== "object" || Array.isArray(value)) return {}
  const out: Record<string, Participant> = {}
  for (const [id, entry] of Object.entries(value)) {
    if (!entry || typeof entry !== "object") continue
    out[id] = { ...entry }
  }
  return out
}

function participantFields(participant: Participant): Record<string, unknown> {
  const clean: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(participant)) {
    if (key === "lastSeen" || value === undefined) continue
    clean[key] = value
  }
  return clean
}

function participantChanged(
  existing: Participant | undefined,
  clean: Record<string, unknown>,
): boolean {
  return (
    !existing ||
    Object.entries(clean).some(
      ([key, value]) => (existing as unknown as Record<string, unknown>)[key] !== value,
    )
  )
}

export async function touchParticipant(participant: Participant): Promise<void> {
  await ensureHome()
  return serializeFile(PARTICIPANTS, async () => {
    const all = await readParticipants()
    const existing = all[participant.sessionID]
    const now = Date.now()
    const clean = participantFields(participant)
    const changed = participantChanged(existing, clean)
    // Presence traffic inside the window is free; only stale records or real
    // profile changes touch the file.
    if (existing && !changed && now - existing.lastSeen < PARTICIPANT_CACHE_WINDOW_MS) {
      return
    }
    const merged = { ...(existing ?? {}), ...clean, lastSeen: now } as unknown as Participant
    all[participant.sessionID] = merged
    await writeJson(PARTICIPANTS, all)
  })
}

/**
 * Batch form of touchParticipant: one read-modify-write for a burst of sessions.
 * Duplicate ids keep the last supplied profile; fresh unchanged records are skipped.
 */
export async function touchParticipants(participants: readonly Participant[]): Promise<void> {
  if (!participants.length) return
  await ensureHome()
  return serializeFile(PARTICIPANTS, async () => {
    const all = await readParticipants()
    const now = Date.now()
    let dirty = false
    for (const participant of participants) {
      const id = String(participant?.sessionID ?? "")
      if (!id) continue
      const existing = all[id]
      const clean = participantFields(participant)
      const changed = participantChanged(existing, clean)
      if (existing && !changed && now - existing.lastSeen < PARTICIPANT_CACHE_WINDOW_MS) {
        continue
      }
      all[id] = { ...(existing ?? {}), ...clean, lastSeen: now } as unknown as Participant
      dirty = true
    }
    if (dirty) await writeJson(PARTICIPANTS, all)
  })
}

/**
 * Cheap change key for the three data files the hub reads. Missing files are
 * part of the key, so creating a file also invalidates a cached snapshot.
 */
export async function dataStamp(): Promise<string> {
  const parts = await Promise.all(
    [MESSAGES, PARTICIPANTS, CHANNELS].map(async (file) => {
      try {
        const info = await stat(file)
        return info.mtimeMs + ":" + info.size
      } catch {
        return "missing"
      }
    }),
  )
  return parts.join("|")
}

export async function participants(): Promise<Participant[]> {
  return Object.values(await readParticipants()).sort((a, b) => b.lastSeen - a.lastSeen)
}

export async function participant(sessionID: string): Promise<Participant | undefined> {
  return (await readParticipants())[sessionID]
}

/**
 * Remove a session everywhere: participant record, channel membership, cursor.
 * Channels that lose their last member are deleted.
 */
export async function removeParticipant(sessionID: string): Promise<boolean> {
  const id = String(sessionID ?? "").trim()
  if (!id) return false
  const existed = await serializeFile(PARTICIPANTS, async () => {
    const all = await readParticipants()
    if (!all[id]) return false
    delete all[id]
    await writeJson(PARTICIPANTS, all)
    return true
  })
  // An unknown id is not proof of deletion. Do not destroy channel or read state.
  if (!existed) return false
  await serializeChannels(async () => {
    const all = await readChannels()
    let changed = false
    for (const [channelID, entry] of Object.entries(all)) {
      let touched = false
      if (entry.members.includes(id)) {
        entry.members = entry.members.filter((member) => member !== id)
        touched = true
      }
      if (entry.createdBy === id) {
        if (entry.members.length) entry.createdBy = entry.members[0]
        else {
          // The creator is gone and nobody is left: this channel can never be used.
          delete all[channelID]
          changed = true
          continue
        }
        touched = true
      }
      if (!entry.members.length && touched && !entry.createdBy) {
        // No creator to hand this empty channel to; it can never be used.
        delete all[channelID]
        changed = true
        continue
      }
      if (touched) {
        entry.updatedAt = Date.now()
        changed = true
      }
    }
    if (changed) await writeJson(CHANNELS, all)
  })
  const file = cursorFile(id)
  await serializeFile(file, async () => {
    await rm(file, { force: true })
  })
  return true
}

interface MessageIndex {
  bySession: Map<string, Message[]>
  byDirectory: Map<string, Message[]>
  byChannel: Map<string, Message[]>
  byReply: Map<string, Message[]>
  bySender: Map<string, Message[]>
}

interface MessageCacheState extends MessageIndex {
  initialized: boolean
  offset: number
  ino: number
  messages: Message[]
}

function newMessageIndex(): MessageIndex {
  return {
    bySession: new Map(),
    byDirectory: new Map(),
    byChannel: new Map(),
    byReply: new Map(),
    bySender: new Map(),
  }
}

function newMessageCache(): MessageCacheState {
  return {
    initialized: false,
    offset: 0,
    ino: 0,
    messages: [],
    ...newMessageIndex(),
  }
}

let messageCache = newMessageCache()

function resetMessageCache() {
  messageCache = newMessageCache()
}

function pushIndex(index: Map<string, Message[]>, key: string, message: Message) {
  const list = index.get(key)
  if (list) list.push(message)
  else index.set(key, [message])
}

function indexMessage(message: Message) {
  if (typeof message.from?.sessionID === "string") {
    pushIndex(messageCache.bySender, message.from.sessionID, message)
  }
  const to = message.to
  if (to && to.kind === "session" && typeof to.sessionID === "string") {
    pushIndex(messageCache.bySession, to.sessionID, message)
  } else if (to && to.kind === "directory" && typeof to.directory === "string") {
    pushIndex(messageCache.byDirectory, normalizePath(to.directory), message)
  } else if (to && to.kind === "channel" && typeof to.channelID === "string") {
    pushIndex(messageCache.byChannel, to.channelID, message)
  }
  if (typeof message.replyTo === "string") {
    pushIndex(messageCache.byReply, message.replyTo, message)
  }
}

function parseMessageLine(line: string): Message | undefined {
  try {
    const parsed = JSON.parse(line) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
    return parsed as Message
  } catch {
    // A torn/corrupt line from a crash is skipped; the rest of the mailbox still reads.
    return undefined
  }
}

async function readBytes(file: string, start: number, length: number): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0)
  const handle = await open(file, "r")
  try {
    const buffer = Buffer.allocUnsafe(length)
    let offset = 0
    while (offset < length) {
      const { bytesRead } = await handle.read(buffer, offset, length - offset, start + offset)
      if (bytesRead <= 0) break
      offset += bytesRead
    }
    return buffer.subarray(0, offset)
  } finally {
    await handle.close().catch(() => undefined)
  }
}

/**
 * Ingest only bytes appended since the last call. The byte offset always sits
 * after the last complete newline, so a torn trailing line is simply re-read
 * (and completed) on the next pass.
 */
async function syncMessagesUnlocked(): Promise<Message[]> {
  let info
  try {
    info = await stat(MESSAGES)
  } catch {
    resetMessageCache()
    return []
  }
  const rotated =
    messageCache.initialized &&
    messageCache.ino !== 0 &&
    info.ino !== 0 &&
    messageCache.ino !== info.ino
  if (!messageCache.initialized || rotated || info.size < messageCache.offset) {
    resetMessageCache()
    messageCache.initialized = true
  }
  messageCache.ino = info.ino
  if (info.size > messageCache.offset) {
    const buffer = await readBytes(MESSAGES, messageCache.offset, info.size - messageCache.offset)
    const text = buffer.toString("utf8")
    let lineStart = 0
    let consumed = 0
    while (true) {
      const newline = text.indexOf("\n", lineStart)
      if (newline === -1) break
      const rawLine = text.slice(lineStart, newline)
      consumed += Buffer.byteLength(text.slice(lineStart, newline + 1), "utf8")
      lineStart = newline + 1
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine
      if (!line.trim()) continue
      const message = parseMessageLine(line)
      if (!message) continue
      messageCache.messages.push(message)
      indexMessage(message)
    }
    messageCache.offset += consumed
  }
  return messageCache.messages
}

export async function messages(): Promise<Message[]> {
  return serializeFile(MESSAGES, async () => {
    await syncMessagesUnlocked()
    return [...messageCache.messages]
  })
}

/**
 * Last N messages. A cold cache reads only the tail of the log (max 512KB)
 * instead of the whole file; the main cache stays cold so messages() still
 * starts from byte zero.
 */
export async function messagesTail(limit: number): Promise<Message[]> {
  const count = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 0
  if (!count) return []
  return serializeFile(MESSAGES, async () => {
    if (messageCache.initialized) {
      await syncMessagesUnlocked()
      return messageCache.messages.slice(-count)
    }
    let info
    try {
      info = await stat(MESSAGES)
    } catch {
      return []
    }
    if (info.size === 0) return []
    const start = Math.max(0, info.size - MAX_TAIL_BYTES)
    const buffer = await readBytes(MESSAGES, start, info.size - start)
    let text = buffer.toString("utf8")
    if (start > 0) {
      const before = await readBytes(MESSAGES, start - 1, 1)
      const atLineStart = before.length === 1 && before[0] === 0x0a
      const newline = text.indexOf("\n")
      if (newline === -1) return []
      text = atLineStart ? text : text.slice(newline + 1)
    }
    if (!text.endsWith("\n")) {
      const newline = text.lastIndexOf("\n")
      if (newline === -1) return []
      text = text.slice(0, newline)
    }
    const out: Message[] = []
    for (const rawLine of text.split("\n")) {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine
      if (!line.trim()) continue
      const message = parseMessageLine(line)
      if (message) out.push(message)
    }
    return out.slice(-count)
  })
}

export async function append(message: Message) {
  await ensureHome()
  await serializeFile(MESSAGES, async () => {
    // Keep the indexes complete even when the first operation in a process is append().
    if (!messageCache.initialized) await syncMessagesUnlocked()
    await appendFile(MESSAGES, JSON.stringify(message) + "\n", "utf8")
    await syncMessagesUnlocked()
  })
}

export async function findReply(
  sessionID: string,
  askID: string,
  fromSessionID?: string,
): Promise<Message | undefined> {
  const recipient = String(sessionID ?? "")
  const ask = String(askID ?? "")
  if (!recipient || !ask) return undefined
  return serializeFile(MESSAGES, async () => {
    await syncMessagesUnlocked()
    const candidates = messageCache.bySession.get(recipient) ?? []
    return candidates.find(
      (message) =>
        message.replyTo === ask &&
        (!fromSessionID || message.from?.sessionID === fromSessionID),
    )
  })
}

export function newID(): string {
  return "m_" + Date.now().toString(36) + "_" + randomUUID().slice(0, 8)
}

export function clampText(text: string): string {
  if (text.length > MAX_TEXT) return text.slice(0, MAX_TEXT)
  return text
}

function cursorName(sessionID: string): string {
  return String(sessionID).replace(/[^A-Za-z0-9_.-]/g, "_")
}

function cursorFile(sessionID: string): string {
  return join(CURSORS, cursorName(sessionID) + ".json")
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

/** Case-fold only where the platform filesystem does; Linux paths stay exact. */
export function normalizePath(path: string): string {
  const value = resolve(path)
  const root = parse(value).root
  const trimmed = value === root ? value : value.replace(/[\\/]+$/, "")
  return process.platform === "win32" || process.platform === "darwin"
    ? trimmed.toLowerCase()
    : trimmed
}

function normalize(path: string): string {
  return normalizePath(path)
}

export function sameDirectory(left: string, right: string): boolean {
  return normalize(left) === normalize(right)
}

/**
 * Messages that could be addressed to this session, gathered from the recipient
 * indexes instead of scanning the whole cached log. The final addressed() filter
 * still decides; this only narrows the candidate set.
 */
async function candidateMessages(
  sessionID: string,
  directory: string,
  channelIDs: ReadonlySet<string>,
): Promise<Message[]> {
  return serializeFile(MESSAGES, async () => {
    await syncMessagesUnlocked()
    const seen = new Map<string, Message>()
    const add = (list: readonly Message[] | undefined) => {
      for (const message of list ?? []) seen.set(message.id, message)
    }
    add(messageCache.bySession.get(sessionID))
    add(messageCache.byDirectory.get(normalizePath(directory)))
    for (const channelID of channelIDs) add(messageCache.byChannel.get(channelID))
    // A sender keeps seeing its own channel messages even after leaving, matching addressed().
    for (const message of messageCache.bySender.get(sessionID) ?? []) {
      if (message.to.kind === "channel") seen.set(message.id, message)
    }
    return [...seen.values()].sort(
      (a, b) => a.ts - b.ts || String(a.id).localeCompare(String(b.id)),
    )
  })
}

export async function unread(sessionID: string, directory: string): Promise<Message[]> {
  const channelIDs = await channelIDsFor(sessionID)
  const [seen, all] = await Promise.all([
    cursor(sessionID),
    candidateMessages(sessionID, directory, channelIDs),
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
  const channelIDs = await channelIDsFor(sessionID)
  const all = await candidateMessages(sessionID, directory, channelIDs)
  return all.filter(
    (message) =>
      addressed(message, sessionID, directory, channelIDs) &&
      !(message.to.kind === "directory" && message.from.sessionID === sessionID),
  )
}

/** An ask from fromSessionID to toSessionID that toSessionID has not answered yet. */
export async function unansweredAsk(
  fromSessionID: string,
  toSessionID: string,
): Promise<Message | undefined> {
  const from = String(fromSessionID ?? "")
  const to = String(toSessionID ?? "")
  if (!from || !to) return undefined
  return serializeFile(MESSAGES, async () => {
    await syncMessagesUnlocked()
    for (const message of messageCache.bySession.get(to) ?? []) {
      if (message.kind !== "ask") continue
      if (message.from?.sessionID !== from) continue
      if (message.to?.kind !== "session" || message.to.sessionID !== to) continue
      const replies = messageCache.byReply.get(message.id) ?? []
      if (!replies.some((reply) => reply.from?.sessionID === to)) return message
    }
    return undefined
  })
}

export async function readSet(sessionID: string): Promise<Set<string>> {
  return new Set((await cursor(sessionID)).ids)
}

export async function markRead(sessionID: string, ids: readonly string[]) {
  const wanted = (ids ?? []).map((id) => String(id)).filter(Boolean)
  if (!wanted.length) return
  await ensureHome()
  const file = cursorFile(sessionID)
  await serializeFile(file, async () => {
    const seen = await cursor(sessionID)
    const merged = [...new Set([...seen.ids, ...wanted])]
    let readBefore = seen.readBefore
    const trimmed = merged.length > MAX_CURSOR ? merged.slice(merged.length - MAX_CURSOR) : merged
    if (trimmed.length < merged.length) {
      const dropped = new Set(merged.slice(0, merged.length - MAX_CURSOR))
      for (const message of await messages()) {
        if (dropped.has(message.id)) readBefore = Math.max(readBefore ?? 0, message.ts)
      }
    }
    await writeJson(file, { ids: trimmed, readBefore })
  })
}

export async function resolveDirectory(name: string, current: string): Promise<string> {
  if (name === "." || name === "" || name.toLowerCase() === "self") return current
  const fold = (value: string) =>
    process.platform === "win32" || process.platform === "darwin" ? value.toLowerCase() : value
  const all = await participants()
  const wanted = fold(name)
  const matches = [
    ...new Set(
      all
        .map((participant) => participant.directory)
        .filter(
          (directory) =>
            fold(basename(directory)) === wanted || normalize(directory) === normalize(name),
        ),
    ),
  ]
  if (matches.length === 1) return matches[0]
  if (matches.length > 1) throw new Error("Directory #" + name + " is ambiguous: " + matches.join(", ").slice(0, 600) + ". Send to a session id instead.")
  if (isAbsolute(name)) return name
  return resolve(current, name)
}

export async function wakeCounts(
  from: string,
  targets: string[],
  sinceMs = 3_600_000,
): Promise<Map<string, number>> {
  const counts = new Map<string, number>()
  const wanted = new Set<string>()
  for (const target of targets ?? []) {
    const id = String(target ?? "")
    if (!id) continue
    wanted.add(id)
    counts.set(id, 0)
  }
  const window = Number.isFinite(sinceMs) ? Math.max(0, sinceMs) : 3_600_000
  const cutoff = Date.now() - window
  return serializeFile(MESSAGES, async () => {
    await syncMessagesUnlocked()
    for (const message of messageCache.bySender.get(from) ?? []) {
      if (
        message.wake !== true ||
        message.from?.sessionID !== from ||
        typeof message.ts !== "number" ||
        !(message.ts > cutoff)
      ) {
        continue
      }
      if (message.to?.kind === "session") {
        const id = message.to.sessionID
        if (wanted.has(id)) counts.set(id, (counts.get(id) ?? 0) + 1)
      } else if (message.to?.kind === "channel" && Array.isArray(message.wakeTo)) {
        const seen = new Set<string>()
        for (const raw of message.wakeTo) {
          const id = String(raw ?? "")
          if (!wanted.has(id) || seen.has(id)) continue
          seen.add(id)
          counts.set(id, (counts.get(id) ?? 0) + 1)
        }
      }
    }
    return counts
  })
}

export async function wakesInLastHour(from: string, to: string): Promise<number> {
  return (await wakeCounts(from, [to])).get(to) ?? 0
}

export interface PruneOptions {
  maxAgeDays?: number
  maxMessages?: number
  maxBytes?: number
  maxParticipantAgeDays?: number
  dryRun?: boolean
}

export interface PruneResult {
  removedMessages: number
  keptMessages: number
  removedParticipants: number
  prunedCursors: number
  prunedChannels: number
  bytesBefore: number
  bytesAfter: number
  dryRun: boolean
}

function positive(value: number | undefined): number | undefined {
  // A retention bound of 0 would delete everything; treat it as "not set".
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined
  return value
}

function messageLine(message: Message): string {
  return JSON.stringify(message) + "\n"
}

async function pruneMessagesInternal(options: PruneOptions): Promise<{
  removedMessages: number
  keptMessages: number
  bytesBefore: number
  bytesAfter: number
}> {
  return serializeFile(MESSAGES, async () => {
    await syncMessagesUnlocked()
    const all = messageCache.messages
    let bytesBefore = 0
    try {
      bytesBefore = (await stat(MESSAGES)).size
    } catch {
      bytesBefore = 0
    }
    let kept = all
    const maxAgeDays = positive(options.maxAgeDays)
    if (maxAgeDays !== undefined) {
      const cutoff = Date.now() - maxAgeDays * 86_400_000
      kept = kept.filter((message) => typeof message.ts === "number" && message.ts >= cutoff)
    }
    const maxMessages = positive(options.maxMessages)
    const maxBytes = positive(options.maxBytes)
    if (maxMessages !== undefined || maxBytes !== undefined) {
      const limitMessages =
        maxMessages === undefined ? Infinity : Math.max(1, Math.floor(maxMessages))
      const limitBytes = maxBytes === undefined ? Infinity : Math.max(1, Math.floor(maxBytes))
      const selected: Message[] = []
      let bytes = 0
      for (let index = kept.length - 1; index >= 0; index -= 1) {
        if (selected.length >= limitMessages) break
        const message = kept[index]
        const size = Buffer.byteLength(messageLine(message), "utf8")
        if (bytes + size > limitBytes) break
        selected.push(message)
        bytes += size
      }
      kept = selected.reverse()
    }
    const removedMessages = all.length - kept.length
    const content = kept.map(messageLine).join("")
    const bytesAfter =
      removedMessages > 0 ? Buffer.byteLength(content, "utf8") : bytesBefore
    if (!options.dryRun && removedMessages > 0) {
      await writeTextAtomic(MESSAGES, content)
      resetMessageCache()
    }
    return {
      removedMessages,
      keptMessages: kept.length,
      bytesBefore,
      bytesAfter,
    }
  })
}

async function pruneParticipantsInternal(
  maxAgeDays: number | undefined,
  dryRun: boolean,
): Promise<{ removed: string[]; remaining: Set<string> }> {
  return serializeFile(PARTICIPANTS, async () => {
    const all = await readParticipants()
    const remaining = new Set(Object.keys(all))
    const removed: string[] = []
    if (maxAgeDays !== undefined) {
      const cutoff = Date.now() - maxAgeDays * 86_400_000
      for (const [id, entry] of Object.entries(all)) {
        if (typeof entry.lastSeen === "number" && entry.lastSeen < cutoff) {
          removed.push(id)
          delete all[id]
          remaining.delete(id)
        }
      }
    }
    if (!dryRun && removed.length) await writeJson(PARTICIPANTS, all)
    return { removed, remaining }
  })
}

async function pruneChannelsInternal(
  removedParticipants: readonly string[],
  remainingParticipants: ReadonlySet<string>,
  emptyCutoff: number | undefined,
  dryRun: boolean,
): Promise<number> {
  let pruned = 0
  await serializeChannels(async () => {
    const all = await readChannels()
    const removed = new Set(removedParticipants)
    let changed = false
    for (const [channelID, entry] of Object.entries(all)) {
      let touched = false
      if (entry.members.some((member) => removed.has(member))) {
        entry.members = entry.members.filter((member) => !removed.has(member))
        touched = true
      }
      const stale = emptyCutoff !== undefined && entry.updatedAt < emptyCutoff
      // Only old channels are checked for legacy members without participant
      // records. A fresh channel may legitimately contain a live session whose
      // batched participant write has not landed yet.
      if (stale && remainingParticipants.size > 0) {
        const liveMembers = entry.members.filter((member) => remainingParticipants.has(member))
        if (liveMembers.length !== entry.members.length) {
          entry.members = liveMembers
          touched = true
        }
      }
      const creatorGone =
        entry.createdBy !== undefined &&
        (removed.has(entry.createdBy) ||
          (stale && remainingParticipants.size > 0 && !remainingParticipants.has(entry.createdBy)))
      if (creatorGone && entry.createdBy) {
        if (entry.members.length) {
          entry.createdBy = entry.members[0]
          touched = true
        } else {
          // The recorded creator was removed and nobody is left: delete now.
          delete all[channelID]
          pruned += 1
          changed = true
          continue
        }
      }
      if (stale && entry.members.length === 0) {
        delete all[channelID]
        pruned += 1
        changed = true
        continue
      }
      if (touched) {
        entry.updatedAt = Date.now()
        changed = true
      }
    }
    if (!dryRun && changed) await writeJson(CHANNELS, all)
  })
  return pruned
}

async function pruneCursorsInternal(
  removedParticipants: readonly string[],
  remaining: ReadonlySet<string>,
  cutoff: number | undefined,
  dryRun: boolean,
): Promise<number> {
  let files: string[]
  try {
    files = await readdir(CURSORS)
  } catch {
    return 0
  }
  const removedNames = new Set([...removedParticipants].map(cursorName))
  const keep = new Set([...remaining].map(cursorName))
  let pruned = 0
  for (const file of files) {
    if (!file.endsWith(".json")) continue
    const name = file.slice(0, -5)
    // A live session can legitimately have a cursor before its batched
    // participant record lands. Only remove cursors for a participant we
    // explicitly removed, or an unclaimed cursor older than the cutoff.
    if (keep.has(name)) continue
    let old = false
    if (cutoff !== undefined) {
      try {
        old = (await stat(join(CURSORS, file))).mtimeMs < cutoff
      } catch {
        old = false
      }
    }
    if (!removedNames.has(name) && !old) continue
    pruned += 1
    if (dryRun) continue
    const path = join(CURSORS, file)
    await serializeFile(path, async () => {
      await rm(path, { force: true })
    })
  }
  return pruned
}

/**
 * Retention for messages, participants, cursors and stale empty channels.
 * dryRun computes the same report without writing anything.
 */
export async function prune(options: PruneOptions = {}): Promise<PruneResult> {
  const dryRun = options.dryRun === true
  if (!dryRun) await ensureHome()
  const messagesResult = await pruneMessagesInternal(options)
  const maxParticipantAgeDays = positive(options.maxParticipantAgeDays)
  const participantCutoff =
    maxParticipantAgeDays === undefined
      ? undefined
      : Date.now() - maxParticipantAgeDays * 86_400_000
  const participantsResult = await pruneParticipantsInternal(maxParticipantAgeDays, dryRun)
  const prunedChannels = await pruneChannelsInternal(
    participantsResult.removed,
    participantsResult.remaining,
    participantCutoff,
    dryRun,
  )
  const prunedCursors = await pruneCursorsInternal(
    participantsResult.removed,
    participantsResult.remaining,
    participantCutoff,
    dryRun,
  )
  return {
    removedMessages: messagesResult.removedMessages,
    keptMessages: messagesResult.keptMessages,
    removedParticipants: participantsResult.removed.length,
    prunedCursors,
    prunedChannels,
    bytesBefore: messagesResult.bytesBefore,
    bytesAfter: messagesResult.bytesAfter,
    dryRun,
  }
}

/** Remove participants whose lastSeen is older than maxAgeMs (plus their memberships/cursors). */
export async function pruneParticipants(
  maxAgeMs: number,
  options: { dryRun?: boolean } = {},
): Promise<string[]> {
  const dryRun = options.dryRun === true
  if (!dryRun) await ensureHome()
  const age = positive(maxAgeMs)
  if (age === undefined) return []
  const result = await pruneParticipantsInternal(age / 86_400_000, dryRun)
  const cutoff = Date.now() - age
  await pruneChannelsInternal(result.removed, result.remaining, cutoff, dryRun)
  await pruneCursorsInternal(result.removed, result.remaining, cutoff, dryRun)
  return result.removed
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

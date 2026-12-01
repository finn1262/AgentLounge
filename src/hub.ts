import type { Plugin } from "@opencode/plugin"
import { basename } from "node:path"
import * as store from "./store"
import { listSessions, statusOf, type SessionInfo } from "./peers"

export type Activity = "speaking" | "thinking" | "working" | "waiting" | "idle" | "offline"

export type MovementKind = "joined" | "left" | "moved" | "state" | "tool"

export interface HubMovement {
  id: string
  ts: number
  sessionID: string
  kind: MovementKind
  title?: string
  agent?: string
  directory?: string
  from?: string
  to?: string
  tool?: string
  detail?: string
}

export type HubMessageTo =
  | { kind: "session"; sessionID: string }
  | { kind: "directory"; directory: string }
  | { kind: "channel"; channelID: string; channelName: string }

export interface HubChannel {
  id: string
  name: string
  directory: string
  kind: "group" | "room"
  topic?: string
  createdBy?: string
  createdAt?: number
  /** Everyone who belongs to the channel, including idle and offline sessions. */
  memberIDs: string[]
  /** Members that are talking right now: speaking, thinking, working or waiting. */
  activeMemberIDs: string[]
  active: number
}

export interface HubSnapshot {
  ts: number
  rooms: { id: string; name: string; directory: string; memberIDs: string[] }[]
  channels: HubChannel[]
  // Present on every live hub snapshot; the startup fallback in index.ts may omit it.
  movements?: HubMovement[]
  sessions: {
    id: string
    parentID?: string
    title?: string
    agent?: string
    directory: string
    status: "working" | "idle"
    activity: Activity
    tool?: string
    lastSeen?: number
  }[]
  messages: {
    id: string
    ts: number
    from: { sessionID: string; title?: string; agent?: string }
    to: HubMessageTo
    text: string
    preview: string
    replyTo?: string
    wake?: boolean
    kind?: "note" | "ask" | "answer"
  }[]
  asks: { id: string; from: string; to?: string; text: string; ts: number; replies: number }[]
}

export interface Hub {
  snapshot(): Promise<HubSnapshot & { movements: HubMovement[] }>
  stop(): Promise<void>
}

type SessionStatus = "working" | "idle"

type Tracked = {
  id: string
  info?: SessionInfo
  parentID?: string
  projectID?: string
  title?: string
  agent?: string
  directory: string
  createdAt: number
}

type ActivityRecord = {
  state: Activity
  at: number
}

type Patch = Partial<Omit<Tracked, "id" | "createdAt">>

const SESSION_LIMIT = 200
const MESSAGE_LIMIT = 300
const MESSAGE_PREVIEW = 240
const REFRESH_MS = 15_000
const SPEAKING_MS = 1_500
const THINKING_MS = 4_000
const NEW_SESSION_GRACE_MS = 30_000
const PARTICIPANT_FLUSH_MS = 5_000
const SNAPSHOT_CACHE_MS = 1_000
const MOVEMENT_LIMIT = 100

export async function createHub(ctx: Plugin.Context): Promise<Hub> {
  const sessions = new Map<string, Tracked>()
  const activities = new Map<string, ActivityRecord>()
  const statuses = new Map<string, SessionStatus>()
  const tools = new Map<string, string>()
  // Participant presence is coalesced per session and flushed in batches.
  const dirty = new Map<string, store.Participant>()
  // Sessions that disappeared must never be written back by a queued flush.
  const removed = new Set<string>()
  let flushing: Promise<void> = Promise.resolve()
  let stateVersion = 0
  let snapshotCache:
    | { key: string; at: number; value: HubSnapshot & { movements: HubMovement[] } }
    | undefined
  let stopped = false
  const movements: HubMovement[] = []
  let movementSeq = 0

  function apply(id: string, patch: Patch): Tracked {
    const existing = sessions.get(id)
    const next: Tracked = existing
      ? { ...existing }
      : { id, directory: ctx.location.directory, createdAt: Date.now() }
    for (const key of Object.keys(patch) as (keyof Patch)[]) {
      const value = patch[key]
      if (value === undefined || value === null) continue
      ;(next as unknown as Record<string, unknown>)[key as string] = value
    }
    sessions.set(id, next)
    stateVersion += 1
    return next
  }

  function upsertInfo(info: SessionInfo): Tracked {
    const id = String(info.id)
    removed.delete(id)
    const tracked = apply(id, {
      info,
      parentID: info.parentID ? String(info.parentID) : undefined,
      projectID: info.projectID ? String(info.projectID) : undefined,
      title: info.title?.trim() || undefined,
      agent: info.agent ? String(info.agent) : undefined,
      directory: info.location?.directory || undefined,
    })
    setStatus(id, statusOf(info) === "working" ? "working" : "idle")
    return tracked
  }

  function setStatus(id: string, status: SessionStatus) {
    if (statuses.get(id) === status) return
    statuses.set(id, status)
    stateVersion += 1
  }

  function setTool(id: string, tool?: string) {
    if (tools.get(id) === tool) return
    if (tool) tools.set(id, tool)
    else tools.delete(id)
    stateVersion += 1
  }

  function remember(tracked: Tracked) {
    if (stopped || removed.has(tracked.id)) return
    dirty.set(tracked.id, {
      sessionID: tracked.id,
      directory: tracked.directory || ctx.location.directory,
      lastSeen: Date.now(),
      ...(tracked.title ? { title: tracked.title } : {}),
      ...(tracked.agent ? { agent: tracked.agent } : {}),
      ...(tracked.parentID ? { parentID: tracked.parentID } : {}),
      ...(tracked.projectID ? { projectID: tracked.projectID } : {}),
    })
  }

  function flushDirty(): Promise<void> {
    if (!dirty.size) return flushing
    const batch = [...dirty.values()]
    dirty.clear()
    flushing = flushing
      .then(async () => {
        const live = batch.filter((participant) => !removed.has(participant.sessionID))
        if (live.length) await store.touchParticipants(live)
      })
      .catch(() => {})
    return flushing
  }

  function hasStaleDirty(now: number): boolean {
    for (const participant of dirty.values()) {
      if (now - participant.lastSeen >= SNAPSHOT_CACHE_MS) return true
    }
    return false
  }

  function movementFields(id: string): Pick<HubMovement, "title" | "agent" | "directory"> {
    const tracked = sessions.get(id)
    const fields: Pick<HubMovement, "title" | "agent" | "directory"> = {}
    if (tracked?.title) fields.title = tracked.title
    if (tracked?.agent) fields.agent = tracked.agent
    if (tracked?.directory) fields.directory = tracked.directory
    return fields
  }

  // Telemetry is best-effort: a malformed field or a full buffer must never break event handling.
  function record(
    kind: MovementKind,
    sessionID: string,
    fields: Partial<
      Pick<HubMovement, "title" | "agent" | "directory" | "from" | "to" | "tool" | "detail">
    > = {},
  ) {
    try {
      movementSeq += 1
      const movement: HubMovement = {
        id: "m_" + movementSeq,
        ts: Date.now(),
        sessionID,
        kind,
      }
      if (fields.title) movement.title = fields.title
      if (fields.agent) movement.agent = fields.agent
      if (fields.directory) movement.directory = fields.directory
      if (fields.from) movement.from = fields.from
      if (fields.to) movement.to = fields.to
      if (fields.tool) movement.tool = fields.tool
      if (fields.detail) movement.detail = fields.detail
      movements.push(movement)
      if (movements.length > MOVEMENT_LIMIT) {
        movements.splice(0, movements.length - MOVEMENT_LIMIT)
      }
    } catch {
      // Movement telemetry must never take down the hub.
    }
  }

  function mark(id: string, state: Activity) {
    const previous = activities.get(id)
    if (previous && previous.state !== state) {
      record("state", id, { ...movementFields(id), from: previous.state, to: state })
    }
    activities.set(id, { state, at: Date.now() })
    stateVersion += 1
  }

  function forget(id: string) {
    sessions.delete(id)
    activities.delete(id)
    statuses.delete(id)
    setTool(id)
    dirty.delete(id)
    removed.add(id)
    stateVersion += 1
  }

  // Chain destructive removal after any in-flight participant flush. A batch
  // captured before session.deleted must not resurrect the session after the
  // delete has run.
  function removeParticipantLater(id: string): Promise<void> {
    flushing = flushing
      .then(async () => {
        if (removed.has(id)) await store.removeParticipant(id)
      })
      .catch(() => {})
    return flushing
  }

  function resolve(id: string, status: SessionStatus): { activity: Activity; tool?: string } {
    const record = activities.get(id)
    if (!record) return { activity: status === "working" ? "working" : "idle" }
    const age = Date.now() - record.at
    let state = record.state
    if (state === "speaking" && age > SPEAKING_MS) state = "thinking"
    if (state === "thinking" && age > THINKING_MS) state = status === "working" ? "working" : "idle"
    if (status === "idle") state = "idle"
    const tool = state === "working" ? tools.get(id) : undefined
    return tool ? { activity: state, tool } : { activity: state }
  }

  async function seed() {
    let infos: SessionInfo[] = []
    let ok = false
    try {
      infos = await listSessions(ctx, { limit: SESSION_LIMIT })
      ok = true
    } catch {
      // A missing session listing should not take the plugin down.
    }
    if (!ok) {
      try {
        for (const participant of await store.participants()) {
          apply(participant.sessionID, {
            directory: participant.directory,
            parentID: participant.parentID,
            projectID: participant.projectID,
            title: participant.title,
            agent: participant.agent,
          })
          setStatus(participant.sessionID, "idle")
        }
      } catch {
        // No stored participants either: the hub simply starts empty.
      }
      return
    }
    for (const info of infos) remember(upsertInfo(info))
  }

  async function refresh() {
    let infos: SessionInfo[]
    try {
      infos = await listSessions(ctx, { limit: SESSION_LIMIT })
    } catch {
      return
    }
    const live = new Set<string>()
    for (const info of infos) {
      const tracked = upsertInfo(info)
      live.add(tracked.id)
      remember(tracked)
    }
    const now = Date.now()
    for (const [id, tracked] of [...sessions]) {
      if (live.has(id)) continue
      if (now - tracked.createdAt < NEW_SESSION_GRACE_MS) continue
      // Absence from a best-effort poll is not proof of deletion. Keep the
      // participant, channel membership and read cursor; explicit deleted
      // events and the TTL prune handle destructive cleanup.
      forget(id)
    }
  }

  function handleEvent(payload: unknown) {
    const event = payload as any
    if (!event || typeof event.type !== "string") return
    const data = event.data ?? {}
    const id = data.sessionID === undefined || data.sessionID === null ? "" : String(data.sessionID)
    if (!id) return
    const directory = data.location?.directory ?? event.location?.directory

    switch (event.type) {
      case "session.created": {
        const tracked = apply(id, {
          parentID: data.parentID ? String(data.parentID) : undefined,
          projectID: data.projectID ? String(data.projectID) : undefined,
          title: typeof data.title === "string" && data.title.trim() ? data.title.trim() : undefined,
          agent: data.agent ? String(data.agent) : undefined,
          directory: typeof directory === "string" && directory ? directory : undefined,
        })
        setStatus(id, "idle")
        mark(id, "idle")
        record("joined", id, { ...movementFields(id), to: "idle" })
        remember(tracked)
        break
      }
      case "session.renamed": {
        const tracked = apply(id, {
          title: typeof data.title === "string" ? data.title.trim() || undefined : undefined,
        })
        remember(tracked)
        break
      }
      case "session.moved": {
        const previousDirectory = sessions.get(id)?.directory
        const nextDirectory = typeof directory === "string" && directory ? directory : undefined
        const tracked = apply(id, {
          projectID: data.projectID ? String(data.projectID) : undefined,
          directory: nextDirectory,
        })
        if (nextDirectory && tracked.directory !== previousDirectory) {
          record("moved", id, {
            ...movementFields(id),
            detail: (previousDirectory ?? "unknown") + " -> " + tracked.directory,
          })
        }
        remember(tracked)
        break
      }
      case "session.archived": {
        // Archiving is reversible. Drop it from the live view but keep the
        // participant record, channel memberships and read cursor.
        const tracked = sessions.get(id)
        const last: Activity = activities.get(id)?.state ?? statuses.get(id) ?? "idle"
        record("left", id, {
          ...(tracked ? movementFields(id) : {}),
          from: last,
          detail: "archived",
        })
        forget(id)
        break
      }
      case "session.deleted": {
        const tracked = sessions.get(id)
        const last: Activity = activities.get(id)?.state ?? statuses.get(id) ?? "idle"
        record("left", id, {
          ...(tracked ? movementFields(id) : {}),
          from: last,
        })
        forget(id)
        void removeParticipantLater(id)
        break
      }
      case "session.status": {
        const type = data.status?.type
        const working = type === "busy" || type === "retry"
        setStatus(id, working ? "working" : "idle")
        mark(id, working ? "working" : "idle")
        if (!working) setTool(id)
        break
      }
      case "session.execution.started": {
        setStatus(id, "working")
        mark(id, "working")
        break
      }
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.execution.interrupted": {
        setStatus(id, "idle")
        mark(id, "idle")
        setTool(id)
        break
      }
      case "session.text.delta": {
        setStatus(id, "working")
        mark(id, "speaking")
        break
      }
      case "session.reasoning.delta": {
        setStatus(id, "working")
        mark(id, "thinking")
        break
      }
      case "session.tool.input.started": {
        setStatus(id, "working")
        mark(id, "working")
        if (typeof data.name === "string" && data.name) {
          const previousTool = tools.get(id)
          setTool(id, data.name)
          if (previousTool !== data.name) {
            record("tool", id, {
              ...movementFields(id),
              tool: data.name,
              detail: "tool " + data.name,
            })
          }
        }
        break
      }
      case "session.tool.called":
      case "session.tool.progress":
      case "session.tool.success":
      case "session.tool.failed": {
        setStatus(id, "working")
        mark(id, "working")
        break
      }
      case "session.step.started": {
        setStatus(id, "working")
        mark(id, "thinking")
        break
      }
      case "permission.asked": {
        setStatus(id, "working")
        mark(id, "waiting")
        break
      }
      case "permission.replied": {
        setStatus(id, "working")
        mark(id, "working")
        break
      }
      case "session.idle": {
        setStatus(id, "idle")
        mark(id, "idle")
        setTool(id)
        break
      }
      default:
        break
    }
  }

  async function snapshot(): Promise<HubSnapshot & { movements: HubMovement[] }> {
    const started = Date.now()
    if (hasStaleDirty(started)) await flushDirty()
    const stamp = await store.dataStamp().catch(() => "")
    const key = stamp + "|" + stateVersion
    if (snapshotCache && snapshotCache.key === key && started - snapshotCache.at < SNAPSHOT_CACHE_MS) {
      return snapshotCache.value
    }
    const [messages, participants, groupChannels] = await Promise.all([
      store.messagesTail(MESSAGE_LIMIT + 100).catch(() => [] as store.Message[]),
      store.participants().catch(() => [] as store.Participant[]),
      store.channels().catch(() => [] as store.Channel[]),
    ])
    const seen = new Map(participants.map((participant) => [participant.sessionID, participant]))

    const rows: HubSnapshot["sessions"] = []
    for (const tracked of sessions.values()) {
      const participant = seen.get(tracked.id)
      const status: SessionStatus =
        statuses.get(tracked.id) ??
        (tracked.info && statusOf(tracked.info) === "working" ? "working" : "idle")
      const view = resolve(tracked.id, status)
      const parentID = tracked.parentID ?? participant?.parentID
      const title = tracked.title ?? participant?.title
      const agent = tracked.agent ?? participant?.agent
      rows.push({
        id: tracked.id,
        directory: tracked.directory || ctx.location.directory,
        status,
        activity: view.activity,
        ...(parentID ? { parentID } : {}),
        ...(title ? { title } : {}),
        ...(agent ? { agent } : {}),
        ...(view.tool ? { tool: view.tool } : {}),
        ...(participant?.lastSeen !== undefined ? { lastSeen: participant.lastSeen } : {}),
      })
    }
    rows.sort(
      (a, b) =>
        (a.status === b.status ? 0 : a.status === "working" ? -1 : 1) ||
        (a.title ?? a.id).localeCompare(b.title ?? b.id),
    )

    // Group rooms by normalized path so trailing separators or casing do not
    // split one project into duplicate rooms. Keep a representative raw path
    // for display and for directory-message matching.
    const grouped = new Map<string, { directory: string; memberIDs: string[] }>()
    for (const row of rows) {
      const key = store.normalizePath(row.directory)
      const entry = grouped.get(key)
      if (entry) entry.memberIDs.push(row.id)
      else grouped.set(key, { directory: row.directory, memberIDs: [row.id] })
    }
    const rooms: HubSnapshot["rooms"] = [...grouped.values()]
      .map(({ directory, memberIDs }) => ({
        id: directory,
        name: basename(directory) || directory,
        directory,
        memberIDs,
      }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))

    // Discord-style presence: only sessions in a live turn stay connected to a channel.
    // Idle sessions keep their membership so they can read history, but they are not shown.
    const talking = new Set(
      rows
        .filter((row) => row.activity !== "idle" && row.activity !== "offline")
        .map((row) => row.id),
    )
    const channels: HubSnapshot["channels"] = [
      ...groupChannels.map((channel) => {
        const activeMemberIDs = channel.members.filter((id) => talking.has(id))
        return {
          id: channel.id,
          name: channel.name,
          directory: channel.directory,
          kind: "group" as const,
          ...(channel.topic ? { topic: channel.topic } : {}),
          ...(channel.createdBy ? { createdBy: channel.createdBy } : {}),
          ...(channel.createdAt !== undefined ? { createdAt: channel.createdAt } : {}),
          memberIDs: [...channel.members],
          activeMemberIDs,
          active: activeMemberIDs.length,
        }
      }),
      ...[...grouped.values()].map(({ directory, memberIDs }) => {
        const activeMemberIDs = memberIDs.filter((id) => talking.has(id))
        return {
          id: "room:" + directory,
          name: basename(directory) || directory,
          directory,
          kind: "room" as const,
          memberIDs,
          activeMemberIDs,
          active: activeMemberIDs.length,
        }
      }),
    ]
    channels.sort(
      (a, b) =>
        (a.kind === b.kind ? 0 : a.kind === "group" ? -1 : 1) ||
        a.name.localeCompare(b.name) ||
        a.id.localeCompare(b.id),
    )

    const mapped: HubSnapshot["messages"] = messages.slice(-MESSAGE_LIMIT).map((message) => {
      const from: HubSnapshot["messages"][number]["from"] = { sessionID: message.from.sessionID }
      if (message.from.title) from.title = message.from.title
      if (message.from.agent) from.agent = message.from.agent
      const to: HubMessageTo =
        message.to.kind === "session"
          ? { kind: "session", sessionID: message.to.sessionID }
          : message.to.kind === "channel"
            ? {
                kind: "channel",
                channelID: message.to.channelID,
                channelName: message.to.name,
              }
            : { kind: "directory", directory: message.to.directory }
      const entry: HubSnapshot["messages"][number] = {
        id: message.id,
        ts: message.ts,
        from,
        to,
        text: message.text,
        preview: message.text.slice(0, MESSAGE_PREVIEW),
      }
      if (message.replyTo) entry.replyTo = message.replyTo
      if (message.wake !== undefined) entry.wake = message.wake
      if (message.kind) entry.kind = message.kind
      return entry
    })

    const replies = new Map<string, number>()
    for (const message of messages) {
      if (!message.replyTo) continue
      replies.set(message.replyTo, (replies.get(message.replyTo) ?? 0) + 1)
    }
    const asks: HubSnapshot["asks"] = []
    for (const message of messages) {
      if (message.kind !== "ask") continue
      const ask: HubSnapshot["asks"][number] = {
        id: message.id,
        from: message.from.sessionID,
        text: message.text,
        ts: message.ts,
        replies: replies.get(message.id) ?? 0,
      }
      if (message.to.kind === "session") ask.to = message.to.sessionID
      asks.push(ask)
    }

    const movementRows: HubMovement[] = movements
      .slice(-MOVEMENT_LIMIT)
      .map((movement) => {
        const tracked = sessions.get(movement.sessionID)
        const participant = seen.get(movement.sessionID)
        const title = tracked?.title ?? participant?.title ?? movement.title
        const agent = tracked?.agent ?? participant?.agent ?? movement.agent
        const directory = tracked?.directory ?? participant?.directory ?? movement.directory
        const row: HubMovement = {
          id: movement.id,
          ts: movement.ts,
          sessionID: movement.sessionID,
          kind: movement.kind,
        }
        if (title) row.title = title
        if (agent) row.agent = agent
        if (directory) row.directory = directory
        if (movement.from) row.from = movement.from
        if (movement.to) row.to = movement.to
        if (movement.tool) row.tool = movement.tool
        if (movement.detail) row.detail = movement.detail
        return row
      })
      .reverse()

    const value: HubSnapshot & { movements: HubMovement[] } = {
      ts: Date.now(),
      rooms,
      channels,
      movements: movementRows,
      sessions: rows,
      messages: mapped,
      asks,
    }
    snapshotCache = { key, at: Date.now(), value }
    return value
  }

  await seed()

  const controller = new AbortController()
  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
        try {
          handleEvent(event)
        } catch {
          // A single malformed event must not stop the feed.
        }
      }
    } catch {
      // Aborted, or the event transport closed. The Rune panel keeps its last snapshot.
    }
  })()

  const timer = setInterval(() => {
    void refresh()
  }, REFRESH_MS)
  timer.unref()

  const flushTimer = setInterval(() => {
    void flushDirty()
  }, PARTICIPANT_FLUSH_MS)
  flushTimer.unref()

  return {
    snapshot,
    async stop() {
      if (stopped) return
      stopped = true
      controller.abort()
      clearInterval(timer)
      clearInterval(flushTimer)
      await flushDirty()
      snapshotCache = undefined
      sessions.clear()
      activities.clear()
      statuses.clear()
      tools.clear()
      dirty.clear()
      movements.length = 0
    },
  }
}

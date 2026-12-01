import type { Plugin } from "@opencode/plugin"
import { basename } from "node:path"
import * as store from "./store"

export type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>
export type PeerStatus = "working" | "idle" | "unknown"
export type Relation = "self" | "parent" | "sibling" | "child" | "peer"

export interface Peer {
  sessionID: string
  title?: string
  agent?: string
  directory: string
  parentID?: string
  projectID?: string
  status: PeerStatus
  lastSeen?: number
  relation: Relation
  address: string
}

export interface ChannelSummary {
  id: string
  name: string
  address: string
  kind: "group" | "room"
  joined: boolean
  member_count: number
}

export interface PeerView {
  me: Peer
  parent?: Peer
  siblings: Peer[]
  children: Peer[]
  projectPeers: Peer[]
  roles: { agent: string; count: number; address: string }[]
  channels: ChannelSummary[]
}

export type Target =
  | { kind: "session"; info: SessionInfo; label: string }
  | { kind: "directory"; directory: string; label: string }
  | { kind: "channel"; channel: store.Channel; label: string }
  | { kind: "many"; infos: SessionInfo[]; label: string; selector: string }

const LIST_LIMIT = 100
const MAX_PAGES = 5
const MAX_TARGETS = 50

type ListFilter = {
  parentID?: string | null
  directory?: string
  limit?: number
  archived?: boolean
}

type ListInput = NonNullable<Parameters<Plugin.Context["session"]["list"]>[0]>

interface Family {
  self: SessionInfo
  parent?: SessionInfo
  siblings: SessionInfo[]
  children: SessionInfo[]
  sameDirectory: SessionInfo[]
}

export async function listSessions(
  ctx: Plugin.Context,
  filter: ListFilter = {},
): Promise<SessionInfo[]> {
  let input: ListInput = { limit: LIST_LIMIT, ...filter }
  const out: SessionInfo[] = []
  const seen = new Set<string>()
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const response = await ctx.session.list(input)
    for (const info of response.data) {
      const id = idOf(info)
      if (seen.has(id)) continue
      seen.add(id)
      if (filter.archived !== true && info.time.archived !== undefined) continue
      out.push(info)
    }
    const next = response.cursor?.next
    if (!next) break
    input = { ...input, cursor: next }
  }
  return out
}

export function statusOf(info: SessionInfo): PeerStatus {
  if (info.time.archived !== undefined) return "unknown"
  const busy = info.time.busy
  if (busy === undefined) return "idle"
  const idle = info.time.idle
  if (idle === undefined || busy > idle) return "working"
  return "idle"
}

export async function peers(ctx: Plugin.Context, selfID: string): Promise<PeerView> {
  const self = await requireSession(ctx, selfID)
  const family = await loadFamily(ctx, self)
  const seen = new Map<string, number>()
  for (const participant of await store.participants()) {
    seen.set(participant.sessionID, participant.lastSeen)
  }

  const familyIDs = new Set<string>([idOf(self)])
  if (family.parent) familyIDs.add(idOf(family.parent))
  for (const info of family.siblings) familyIDs.add(idOf(info))
  for (const info of family.children) familyIDs.add(idOf(info))

  const projectPeers = family.sameDirectory.filter((info) => !familyIDs.has(idOf(info)))

  const me = toPeer(self, "self", "self", seen)
  const parent = family.parent ? toPeer(family.parent, "parent", "parent", seen) : undefined
  const siblings = family.siblings.map((info) => toPeer(info, "sibling", idOf(info), seen))
  const children = family.children.map((info) => toPeer(info, "child", idOf(info), seen))
  const project = projectPeers.map((info) => toPeer(info, "peer", idOf(info), seen))

  const counts = new Map<string, number>()
  const everyone: (SessionInfo | undefined)[] = [
    self,
    family.parent,
    ...family.siblings,
    ...family.children,
    ...projectPeers,
  ]
  for (const info of everyone) {
    if (!info) continue
    const agent = String(info.agent ?? "").trim()
    if (!agent) continue
    counts.set(agent, (counts.get(agent) ?? 0) + 1)
  }
  const roles = [...counts.entries()]
    .map(([agent, count]) => ({ agent, count, address: "role:" + agent }))
    .sort((a, b) => b.count - a.count || a.agent.localeCompare(b.agent))

  return {
    me,
    parent,
    siblings,
    children,
    projectPeers: project,
    roles,
    channels: await channelSummaries(ctx, self),
  }
}

export async function channelSummaries(
  ctx: Plugin.Context,
  self: SessionInfo,
): Promise<ChannelSummary[]> {
  const selfID = idOf(self)
  const directory = directoryOf(self)
  const groups = (await store.channels())
    .filter((channel) => channel.members.includes(selfID) || store.sameDirectory(channel.directory, directory))
    .map((channel) => ({
      id: channel.id,
      name: channel.name,
      address: "channel:" + channel.name,
      kind: "group" as const,
      joined: channel.members.includes(selfID),
      member_count: channel.members.length,
    }))
  const roomName = basename(directory) || directory || "room"
  let roomMembers = 0
  try {
    roomMembers = (await listSessions(ctx, { directory })).length
  } catch {
    // A missing session listing still leaves the virtual room in place.
  }
  return [
    ...groups,
    {
      id: "room:" + directory,
      name: roomName,
      address: "#" + roomName,
      kind: "room",
      joined: true,
      member_count: roomMembers,
    },
  ]
}

export async function resolveAddress(
  ctx: Plugin.Context,
  selfID: string,
  raw: string,
): Promise<Target> {
  const self = await requireSession(ctx, selfID)
  const value = String(raw ?? "").trim()
  if (!value) {
    throw new Error(
      "Address is required: self, parent, children, siblings, role:<agent>, title:<text>, #<folder>, channel:<name>, @<name>, or a session id.",
    )
  }
  if (value.toLowerCase() === "self" || value === selfID) {
    return { kind: "session", info: self, label: "self" }
  }

  const needle = value.toLowerCase()
  if (needle.startsWith("channel:") || value.startsWith("@")) {
    const name = value.startsWith("@")
      ? value.slice(1).trim()
      : value.slice(value.indexOf(":") + 1).trim()
    if (!name) throw new Error("channel: needs a channel name. Call agentmessage_channels.")
    const channel = await store.findChannel(name, selfID, directoryOf(self))
    if (!channel) throw new Error('No channel "' + name + '". Call agentmessage_channels.')
    return { kind: "channel", channel, label: "channel:" + channel.name }
  }

  const family = await loadFamily(ctx, self)

  if (needle === "parent") {
    if (!family.parent) throw new Error("No parent session; this is a top-level session.")
    return { kind: "session", info: family.parent, label: labelOf(family.parent) }
  }
  if (needle === "children" || needle === "child") {
    if (!family.children.length) {
      throw new Error("No child sessions. Call agentmessage_peers to see the current topology.")
    }
    return manyTarget(family.children, "children")
  }
  if (needle === "siblings" || needle === "sibling") {
    if (!family.siblings.length) {
      throw new Error("No sibling sessions. Call agentmessage_peers to see the current topology.")
    }
    return manyTarget(family.siblings, "siblings")
  }
  if (needle.startsWith("role:") || needle.startsWith("agent:")) {
    const role = value.slice(value.indexOf(":") + 1).trim()
    if (!role) throw new Error("role: needs an agent name. Call agentmessage_peers.")
    const wanted = role.toLowerCase()
    const matches = pool(family).filter((info) => String(info.agent ?? "").toLowerCase() === wanted)
    if (!matches.length) throw new Error("No peer with role " + role + ". Call agentmessage_peers.")
    return manyTarget(matches, "role:" + role)
  }
  if (needle.startsWith("title:")) {
    const text = value.slice("title:".length).trim()
    if (!text) throw new Error("title: needs text to match. Call agentmessage_peers.")
    const wanted = text.toLowerCase()
    const matches = pool(family).filter((info) =>
      String(info.title ?? "").toLowerCase().includes(wanted),
    )
    if (!matches.length) {
      throw new Error('No peer whose title contains "' + text + '". Call agentmessage_peers.')
    }
    return manyTarget(matches, "title:" + text)
  }
  if (value.startsWith("#")) {
    const directory = await store.resolveDirectory(value.slice(1), directoryOf(self))
    const name = basename(directory) || directory
    return { kind: "directory", directory, label: "#" + name }
  }

  const info = await ctx.session.get({ sessionID: value }).catch(() => undefined)
  if (!info) throw new Error("No session " + value + ". Call agentmessage_peers.")
  return { kind: "session", info, label: labelOf(info) }
}

async function loadFamily(ctx: Plugin.Context, self: SessionInfo): Promise<Family> {
  const selfID = idOf(self)
  const directory = directoryOf(self)
  const parentID = self.parentID ? String(self.parentID) : undefined
  const [parent, siblings, children, sameDirectory] = await Promise.all([
    parentID
      ? ctx.session.get({ sessionID: parentID }).catch(() => undefined)
      : Promise.resolve<SessionInfo | undefined>(undefined),
    parentID
      ? listSessions(ctx, { parentID })
      : listSessions(ctx, { parentID: null, directory }),
    listSessions(ctx, { parentID: selfID }),
    listSessions(ctx, { directory }),
  ])
  return {
    self,
    parent: parent ?? undefined,
    siblings: siblings.filter((info) => idOf(info) !== selfID),
    children: children.filter((info) => idOf(info) !== selfID),
    sameDirectory: sameDirectory.filter((info) => idOf(info) !== selfID),
  }
}

function pool(family: Family): SessionInfo[] {
  const selfID = idOf(family.self)
  const seen = new Set<string>()
  const out: SessionInfo[] = []
  for (const info of [
    family.parent,
    ...family.siblings,
    ...family.children,
    ...family.sameDirectory,
  ]) {
    if (!info) continue
    const id = idOf(info)
    if (id === selfID || seen.has(id)) continue
    seen.add(id)
    out.push(info)
  }
  return out
}

function manyTarget(infos: SessionInfo[], selector: string): Target {
  const chosen = infos.slice(0, MAX_TARGETS)
  if (!chosen.length) throw new Error("No sessions matched " + selector + ". Call agentmessage_peers.")
  if (chosen.length === 1) {
    return { kind: "session", info: chosen[0], label: labelOf(chosen[0]) }
  }
  return { kind: "many", infos: chosen, selector, label: selector + " (" + chosen.length + ")" }
}

async function requireSession(ctx: Plugin.Context, sessionID: string): Promise<SessionInfo> {
  const info = await ctx.session.get({ sessionID }).catch(() => undefined)
  if (!info) throw new Error("No session " + sessionID + ". Call agentmessage_peers.")
  return info
}

function toPeer(
  info: SessionInfo,
  relation: Relation,
  address: string,
  seen: Map<string, number>,
): Peer {
  const lastSeen = seen.get(idOf(info))
  return {
    sessionID: idOf(info),
    ...(info.title ? { title: info.title } : {}),
    ...(info.agent ? { agent: String(info.agent) } : {}),
    directory: directoryOf(info),
    ...(info.parentID ? { parentID: String(info.parentID) } : {}),
    ...(info.projectID ? { projectID: String(info.projectID) } : {}),
    status: statusOf(info),
    ...(lastSeen !== undefined ? { lastSeen } : {}),
    relation,
    address,
  }
}

function idOf(info: SessionInfo): string {
  return String(info.id)
}

function directoryOf(info: SessionInfo): string {
  return info.location?.directory ?? ""
}

function titleOf(info: SessionInfo): string | undefined {
  const title = info.title?.trim()
  return title ? title : undefined
}

function labelOf(info: SessionInfo): string {
  const title = titleOf(info)
  return title ? title + " (" + idOf(info) + ")" : idOf(info)
}

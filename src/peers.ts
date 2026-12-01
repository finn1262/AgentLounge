import type { Plugin } from "@opencode/plugin"
import { basename } from "node:path"
import * as store from "./store"

export type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>
export type PeerStatus = "working" | "idle" | "unknown"
export type Relation =
  | "self"
  | "parent"
  | "sibling"
  | "child"
  | "peer"
  | "ancestor"
  | "descendant"
  | "uncle"
  | "cousin"
  | "machine"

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

export interface RoleCount {
  agent: string
  count: number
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
  root?: Peer
  ancestors: Peer[]
  descendants: Peer[]
  uncles: Peer[]
  cousins: Peer[]
  machinePeers?: Peer[]
  machineRoles?: RoleCount[]
  roles: RoleCount[]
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
const WORLD_LIMIT = 200
const MAX_DESCENDANTS = 100
const MAX_ANCESTOR_DEPTH = 20
const MIN_ID_PREFIX = 4
const MAX_ID_CANDIDATES = 8

type ListFilter = {
  parentID?: string | null
  directory?: string
  limit?: number
  archived?: boolean
}

type ListInput = NonNullable<Parameters<Plugin.Context["session"]["list"]>[0]>

interface World {
  self: SessionInfo
  byID: Map<string, SessionInfo>
  childrenOf: Map<string, SessionInfo[]>
  parentOf: Map<string, string | undefined>
}

interface Family {
  self: SessionInfo
  parent?: SessionInfo
  siblings: SessionInfo[]
  children: SessionInfo[]
  sameDirectory: SessionInfo[]
  root?: SessionInfo
  ancestors: SessionInfo[]
  descendants: SessionInfo[]
  uncles: SessionInfo[]
  cousins: SessionInfo[]
}

export interface PeersOptions {
  machine?: boolean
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

export async function peers(
  ctx: Plugin.Context,
  selfID: string,
  options: PeersOptions = {},
): Promise<PeerView> {
  const world = await loadWorld(ctx, selfID)
  const self = world.self
  const family = deriveFamily(world)
  const seen = new Map<string, number>()
  for (const participant of await store.participants()) {
    seen.set(participant.sessionID, participant.lastSeen)
  }

  const local = new Map<string, SessionInfo>()
  const remember = (info: SessionInfo | undefined) => {
    if (info) local.set(idOf(info), info)
  }
  remember(self)
  remember(family.parent)
  remember(family.root)
  for (const info of family.ancestors) remember(info)
  for (const info of family.siblings) remember(info)
  for (const info of family.children) remember(info)
  for (const info of family.descendants) remember(info)
  for (const info of family.uncles) remember(info)
  for (const info of family.cousins) remember(info)

  const familyIDs = new Set(local.keys())
  const projectPeers = family.sameDirectory.filter((info) => !familyIDs.has(idOf(info)))
  for (const info of projectPeers) remember(info)

  const me = toPeer(self, "self", "self", seen)
  const parent = family.parent ? toPeer(family.parent, "parent", "parent", seen) : undefined
  const siblings = family.siblings.map((info) => toPeer(info, "sibling", idOf(info), seen))
  const children = family.children.map((info) => toPeer(info, "child", idOf(info), seen))
  const root = family.root ? toPeer(family.root, "ancestor", idOf(family.root), seen) : undefined
  const ancestors = family.ancestors.map((info) => toPeer(info, "ancestor", idOf(info), seen))
  const descendants = family.descendants.map((info) =>
    toPeer(info, "descendant", idOf(info), seen),
  )
  const uncles = family.uncles.map((info) => toPeer(info, "uncle", idOf(info), seen))
  const cousins = family.cousins.map((info) => toPeer(info, "cousin", idOf(info), seen))
  const project = projectPeers.map((info) => toPeer(info, "peer", idOf(info), seen))

  const roles = roleCounts([...local.values()], "role:")
  const machineRoles = options.machine
    ? roleCounts([...world.byID.values()].filter(isLive), "any:role:")
    : undefined

  let machinePeers: Peer[] | undefined
  if (options.machine) {
    machinePeers = []
    for (const info of world.byID.values()) {
      if (!isLive(info)) continue
      if (local.has(idOf(info))) continue
      machinePeers.push(toPeer(info, "machine", idOf(info), seen))
    }
  }

  return {
    me,
    ...(parent ? { parent } : {}),
    siblings,
    children,
    projectPeers: project,
    ...(root ? { root } : {}),
    ancestors,
    descendants,
    uncles,
    cousins,
    ...(machinePeers ? { machinePeers } : {}),
    ...(machineRoles ? { machineRoles } : {}),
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
  const value = String(raw ?? "").trim()
  const needle = value.toLowerCase()
  if (!value) {
    throw new Error(
      "Address is required: self, root, ancestors, descendants, uncles, cousins, parent, children, siblings, role:<agent>, any:role:<agent>, title:<text>, any:title:<text>, id:<prefix>, #<folder>, channel:<name>, @<name>, or a session id.",
    )
  }
  if (needle === "self" || value === selfID) {
    const self = await requireSession(ctx, selfID)
    return { kind: "session", info: self, label: "self" }
  }

  if (needle.startsWith("channel:") || value.startsWith("@")) {
    const name = value.startsWith("@")
      ? value.slice(1).trim()
      : value.slice(value.indexOf(":") + 1).trim()
    if (!name) throw new Error("channel: needs a channel name. Call agentmessage_channels.")
    const self = await requireSession(ctx, selfID)
    const channel = await store.findChannel(name, selfID, directoryOf(self))
    if (!channel) throw new Error('No channel "' + name + '". Call agentmessage_channels.')
    return { kind: "channel", channel, label: "channel:" + channel.name }
  }

  const world = await loadWorld(ctx, selfID)
  const family = deriveFamily(world)

  if (needle === "root") {
    if (!family.root) {
      throw new Error(
        "No root session; this is a top-level session. Call agentmessage_peers to see the current topology.",
      )
    }
    return { kind: "session", info: family.root, label: labelOf(family.root) }
  }
  if (needle === "ancestors" || needle === "ancestor") {
    if (!family.ancestors.length) {
      throw new Error("No ancestor sessions. Call agentmessage_peers to see the current topology.")
    }
    return manyTarget(family.ancestors, "ancestors")
  }
  if (needle === "descendants" || needle === "descendant") {
    if (!family.descendants.length) {
      throw new Error("No descendant sessions. Call agentmessage_peers to see the current topology.")
    }
    return manyTarget(family.descendants, "descendants")
  }
  if (needle === "uncles" || needle === "uncle") {
    if (!family.uncles.length) {
      throw new Error("No uncle sessions. Call agentmessage_peers to see the current topology.")
    }
    return manyTarget(family.uncles, "uncles")
  }
  if (needle === "cousins" || needle === "cousin") {
    if (!family.cousins.length) {
      throw new Error("No cousin sessions. Call agentmessage_peers to see the current topology.")
    }
    return manyTarget(family.cousins, "cousins")
  }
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
  if (needle.startsWith("any:role:") || needle.startsWith("any:agent:")) {
    const role = value.slice(value.indexOf(":", 4) + 1).trim()
    if (!role) throw new Error("any:role: needs an agent name. Call agentmessage_peers.")
    const wanted = role.toLowerCase()
    const matches = liveSessions(world).filter(
      (info) => String(info.agent ?? "").toLowerCase() === wanted,
    )
    if (!matches.length) {
      throw new Error('No live session has role "' + role + '". Call agentmessage_peers.')
    }
    return manyTarget(matches, "any:role:" + role)
  }
  if (needle.startsWith("any:title:")) {
    const text = value.slice("any:title:".length).trim()
    if (!text) throw new Error("any:title: needs text to match. Call agentmessage_peers.")
    const wanted = text.toLowerCase()
    const matches = liveSessions(world).filter((info) =>
      String(info.title ?? "").toLowerCase().includes(wanted),
    )
    if (!matches.length) {
      throw new Error('No live session title contains "' + text + '". Call agentmessage_peers.')
    }
    return manyTarget(matches, "any:title:" + text)
  }
  if (needle.startsWith("id:")) {
    const prefix = value.slice("id:".length).trim()
    if (prefix.length < MIN_ID_PREFIX) {
      throw new Error("id: needs at least " + MIN_ID_PREFIX + " characters of a session id.")
    }
    // Session ids are case-sensitive; a lowercased match could select the wrong peer.
    const matches = liveSessions(world).filter((info) => idOf(info).startsWith(prefix))
    if (!matches.length) {
      throw new Error('No live session id starts with "' + prefix + '". Call agentmessage_peers.')
    }
    if (matches.length > 1) {
      throw new Error(
        'Session id prefix "' +
          prefix +
          '" is ambiguous; use more characters. Candidates: ' +
          matches
            .slice(0, MAX_ID_CANDIDATES)
            .map((info) => idCandidate(info))
            .join("; "),
      )
    }
    return { kind: "session", info: matches[0], label: labelOf(matches[0]) }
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
    const directory = await store.resolveDirectory(value.slice(1), directoryOf(world.self))
    const name = basename(directory) || directory
    return { kind: "directory", directory, label: "#" + name }
  }

  const info = await ctx.session.get({ sessionID: value }).catch(() => undefined)
  if (!info) throw new Error("No session " + value + ". Call agentmessage_peers.")
  return { kind: "session", info, label: labelOf(info) }
}

async function loadWorld(ctx: Plugin.Context, selfID: string): Promise<World> {
  const self = await requireSession(ctx, selfID)
  const byID = new Map<string, SessionInfo>()
  for (const info of await listSessions(ctx, { limit: WORLD_LIMIT })) {
    byID.set(idOf(info), info)
  }
  // Self is authoritative even when the listing is capped, filtered, or stale.
  byID.set(idOf(self), self)
  // A capped listing can omit a direct parent; fetch it so the root chain survives.
  const selfParentID = self.parentID ? String(self.parentID) : undefined
  if (selfParentID && !byID.has(selfParentID)) {
    const info = await ctx.session.get({ sessionID: selfParentID }).catch(() => undefined)
    if (info && isLive(info)) byID.set(idOf(info), info)
  }
  // Participants are only a lead to a live session; never invent one from stale data.
  for (const participant of await store.participants()) {
    if (byID.has(participant.sessionID)) continue
    const info = await ctx.session.get({ sessionID: participant.sessionID }).catch(() => undefined)
    if (!info || !isLive(info)) continue
    byID.set(idOf(info), info)
  }

  const childrenOf = new Map<string, SessionInfo[]>()
  const parentOf = new Map<string, string | undefined>()
  for (const info of byID.values()) {
    if (!isLive(info)) continue
    const parentID = info.parentID ? String(info.parentID) : undefined
    parentOf.set(idOf(info), parentID)
    if (!parentID) continue
    const list = childrenOf.get(parentID)
    if (list) list.push(info)
    else childrenOf.set(parentID, [info])
  }
  return { self, byID, childrenOf, parentOf }
}

function deriveFamily(world: World): Family {
  const self = world.self
  const selfID = idOf(self)
  const selfParentID = world.parentOf.get(selfID)
  const parentInfo = selfParentID ? world.byID.get(selfParentID) : undefined
  const parent = parentInfo && idOf(parentInfo) !== selfID ? parentInfo : undefined
  const children = (world.childrenOf.get(selfID) ?? []).filter(
    (info) => idOf(info) !== selfID && isLive(info),
  )
  const siblings = parent
    ? (world.childrenOf.get(idOf(parent)) ?? []).filter(
        (info) => idOf(info) !== selfID && isLive(info),
      )
    : [...world.byID.values()].filter(
        (info) =>
          idOf(info) !== selfID &&
          isLive(info) &&
          !info.parentID &&
          store.sameDirectory(directoryOf(info), directoryOf(self)),
      )
  const descendants = collectDescendants(selfID, world.childrenOf)

  const parentChain: SessionInfo[] = []
  const seen = new Set<string>([selfID])
  let current = parent
  while (current && parentChain.length < MAX_ANCESTOR_DEPTH) {
    const currentID = idOf(current)
    if (seen.has(currentID)) break
    seen.add(currentID)
    parentChain.push(current)
    const nextID = world.parentOf.get(currentID)
    current = nextID ? world.byID.get(nextID) : undefined
  }
  const root = parentChain.length ? parentChain[parentChain.length - 1] : undefined
  const ancestors = [...parentChain].reverse()

  const parentParentID = parent ? world.parentOf.get(idOf(parent)) : undefined
  const grandparent = parentParentID ? world.byID.get(parentParentID) : undefined
  const uncles = grandparent && parent
    ? (world.childrenOf.get(idOf(grandparent)) ?? []).filter(
        (info) => idOf(info) !== idOf(parent) && isLive(info),
      )
    : []
  const excluded = new Set<string>([
    selfID,
    ...siblings.map((info) => idOf(info)),
    ...descendants.map((info) => idOf(info)),
  ])
  const cousins: SessionInfo[] = []
  const cousinSeen = new Set<string>()
  for (const uncle of uncles) {
    for (const info of world.childrenOf.get(idOf(uncle)) ?? []) {
      const id = idOf(info)
      if (!isLive(info) || excluded.has(id) || cousinSeen.has(id)) continue
      cousinSeen.add(id)
      cousins.push(info)
    }
  }

  const sameDirectory = [...world.byID.values()].filter(
    (info) =>
      idOf(info) !== selfID &&
      isLive(info) &&
      store.sameDirectory(directoryOf(info), directoryOf(self)),
  )

  return {
    self,
    ...(parent ? { parent } : {}),
    siblings,
    children,
    sameDirectory,
    ...(root ? { root } : {}),
    ancestors,
    descendants,
    uncles,
    cousins,
  }
}

function collectDescendants(
  selfID: string,
  childrenOf: Map<string, SessionInfo[]>,
): SessionInfo[] {
  const out: SessionInfo[] = []
  const seen = new Set<string>([selfID])
  const walk = (id: string) => {
    for (const child of childrenOf.get(id) ?? []) {
      if (out.length >= MAX_DESCENDANTS) return
      const childID = idOf(child)
      if (seen.has(childID) || !isLive(child)) continue
      seen.add(childID)
      out.push(child)
      walk(childID)
    }
  }
  walk(selfID)
  return out
}

function pool(family: Family): SessionInfo[] {
  const selfID = idOf(family.self)
  const seen = new Set<string>()
  const out: SessionInfo[] = []
  for (const info of [
    family.root,
    ...family.ancestors,
    family.parent,
    ...family.siblings,
    ...family.children,
    ...family.descendants,
    ...family.uncles,
    ...family.cousins,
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

function roleCounts(infos: readonly SessionInfo[], prefix: string): RoleCount[] {
  const counts = new Map<string, number>()
  for (const info of infos) {
    const agent = String(info.agent ?? "").trim()
    if (!agent) continue
    counts.set(agent, (counts.get(agent) ?? 0) + 1)
  }
  return [...counts.entries()]
    .map(([agent, count]) => ({ agent, count, address: prefix + agent }))
    .sort((a, b) => b.count - a.count || a.agent.localeCompare(b.agent))
}

function liveSessions(world: World): SessionInfo[] {
  return [...world.byID.values()].filter(isLive)
}

function isLive(info: SessionInfo): boolean {
  return info.time.archived === undefined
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

function idCandidate(info: SessionInfo): string {
  const agent = String(info.agent ?? "").trim() || "unknown"
  return idOf(info) + " (" + (titleOf(info) ?? "untitled") + ", " + agent + ")"
}

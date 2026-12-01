#!/usr/bin/env node
// Live hub movement telemetry smoke test.
// Runs against a throwaway AGENTMESSAGE_HOME so it never touches real mail.
// Node 23.6+ strips the TypeScript import natively.

import { registerHooks } from "node:module"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

// hub.ts imports "./store" and "./peers" without extensions for the bundler.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && !/\.[A-Za-z0-9]+$/.test(specifier)) {
      try {
        return nextResolve(specifier + ".ts", context)
      } catch {
        // Fall through to the normal resolver for a clearer error.
      }
    }
    return nextResolve(specifier, context)
  },
})

const home = await mkdtemp(join(tmpdir(), "agentmessage-hub-"))
process.env.AGENTMESSAGE_HOME = home

const repo = join(home, "repo")
const other = join(home, "other-project")

const A = {
  id: "ses_a_root",
  title: "Alpha",
  agent: "build",
  projectID: "p_local",
  location: { directory: repo },
  time: {},
}
const B = {
  id: "ses_b_child",
  title: "Bravo",
  agent: "explore",
  projectID: "p_local",
  parentID: A.id,
  location: { directory: repo },
  time: {},
}
const C = {
  id: "ses_c_child",
  title: "Charlie",
  agent: "build",
  projectID: "p_local",
  parentID: A.id,
  location: { directory: repo },
  time: {},
}
const D = {
  id: "ses_d_filler",
  title: "Delta",
  agent: "build",
  projectID: "p_local",
  location: { directory: repo },
  time: {},
}
const E = {
  id: "ses_e_mover",
  title: "Echo",
  agent: "build",
  projectID: "p_local",
  location: { directory: repo },
  time: {},
}
const byID = new Map([A, B, C, D, E].map((info) => [info.id, info]))

// A controllable async iterable standing in for ctx.event.subscribe.
const queue = []
const waiters = []
let closed = false

function finish() {
  if (closed) return
  closed = true
  for (const waiter of waiters.splice(0)) waiter({ value: undefined, done: true })
}

const events = {
  push(event) {
    if (closed) return
    const waiter = waiters.shift()
    if (waiter) waiter({ value: event, done: false })
    else queue.push(event)
  },
  subscribe({ signal } = {}) {
    if (signal) {
      if (signal.aborted) finish()
      else signal.addEventListener("abort", finish, { once: true })
    }
    return {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            if (queue.length) return { value: queue.shift(), done: false }
            if (closed) return { value: undefined, done: true }
            return new Promise((resolve) => waiters.push(resolve))
          },
          async return() {
            finish()
            return { value: undefined, done: true }
          },
        }
      },
    }
  },
}

const ctx = {
  location: { directory: repo },
  session: {
    list: async () => ({ data: [A, B], cursor: undefined }),
    get: async ({ sessionID }) => {
      const info = byID.get(sessionID)
      if (!info) throw new Error("no session " + sessionID)
      return info
    },
  },
  event: events,
}

let checks = 0
let hub

function check(name, condition) {
  checks += 1
  if (!condition) throw new Error("check failed: " + name)
  console.log("PASS " + name)
}

function tick() {
  return new Promise((resolve) => setImmediate(resolve))
}

async function push(event) {
  events.push(event)
  await tick()
}

function hasUndefined(value, seen = new Set()) {
  if (value === undefined) return true
  if (!value || typeof value !== "object") return false
  if (seen.has(value)) return false
  seen.add(value)
  for (const key of Object.keys(value)) {
    if (value[key] === undefined) return true
    if (hasUndefined(value[key], seen)) return true
  }
  return false
}

function newestFirst(items) {
  for (let i = 1; i < items.length; i += 1) {
    if (items[i - 1].ts < items[i].ts) return false
  }
  return true
}

const { createHub } = await import("../src/hub.ts")

try {
  hub = await createHub(ctx)

  await push({
    type: "session.created",
    data: { sessionID: C.id, title: "Charlie", agent: "build", location: { directory: repo } },
  })
  const created = await hub.snapshot()
  check(
    "session.created logs one joined movement to idle",
    created.movements.length === 1 &&
      created.movements[0].kind === "joined" &&
      created.movements[0].sessionID === C.id &&
      created.movements[0].to === "idle",
  )
  check(
    "joined movement captures title, agent and directory",
    created.movements[0].title === "Charlie" &&
      created.movements[0].agent === "build" &&
      created.movements[0].directory === repo,
  )

  await push({ type: "session.text.delta", data: { sessionID: C.id } })
  const speaking = await hub.snapshot()
  check(
    "activity change logs state idle -> speaking",
    speaking.movements[0].kind === "state" &&
      speaking.movements[0].from === "idle" &&
      speaking.movements[0].to === "speaking",
  )

  await push({ type: "session.tool.input.started", data: { sessionID: C.id, name: "bash" } })
  const tooling = await hub.snapshot()
  check(
    "activity change logs state speaking -> working",
    tooling.movements[1].kind === "state" &&
      tooling.movements[1].from === "speaking" &&
      tooling.movements[1].to === "working",
  )
  check(
    "tool change logs tool bash",
    tooling.movements[0].kind === "tool" &&
      tooling.movements[0].tool === "bash" &&
      tooling.movements[0].detail === "tool bash",
  )
  const afterFirstTool = tooling.movements.length
  await push({ type: "session.tool.input.started", data: { sessionID: C.id, name: "bash" } })
  const repeatedTool = await hub.snapshot()
  check("repeated same-tool call is not a movement", repeatedTool.movements.length === afterFirstTool)

  await push({ type: "session.status", data: { sessionID: C.id, status: { type: "idle" } } })
  const idle = await hub.snapshot()
  check(
    "status idle logs state working -> idle",
    idle.movements[0].kind === "state" &&
      idle.movements[0].from === "working" &&
      idle.movements[0].to === "idle",
  )
  const afterIdle = idle.movements.length
  await push({ type: "session.status", data: { sessionID: C.id, status: { type: "idle" } } })
  const repeatedIdle = await hub.snapshot()
  check("repeated idle status is not a movement", repeatedIdle.movements.length === afterIdle)

  await push({ type: "session.archived", data: { sessionID: C.id } })
  const left = await hub.snapshot()
  check(
    "session.archived logs left from the last activity",
    left.movements[0].kind === "left" &&
      left.movements[0].sessionID === C.id &&
      left.movements[0].from === "idle",
  )
  check("left movement keeps the captured title", left.movements[0].title === "Charlie")

  const forC = left.movements.filter((movement) => movement.sessionID === C.id)
  check(
    "movements for C are newest first",
    JSON.stringify(forC.map((movement) => movement.kind)) ===
      JSON.stringify(["left", "state", "tool", "state", "state", "joined"]),
  )
  check("feed is newest first", newestFirst(left.movements))
  check(
    "every C movement is decorated with Charlie",
    forC.every(
      (movement) =>
        movement.title === "Charlie" && movement.agent === "build" && movement.directory === repo,
    ),
  )
  check(
    "movement ids are stable and unique",
    left.movements.every((movement) => /^m_\d+$/.test(movement.id)) &&
      new Set(left.movements.map((movement) => movement.id)).size === left.movements.length,
  )
  check("movement rows have no undefined values", !hasUndefined(left.movements))

  await push({
    type: "session.created",
    data: { sessionID: E.id, title: "Echo", agent: "build", location: { directory: repo } },
  })
  await push({ type: "session.moved", data: { sessionID: E.id, location: { directory: other } } })
  const moved = await hub.snapshot()
  check(
    "session.moved logs the old -> new directory",
    moved.movements[0].kind === "moved" &&
      moved.movements[0].sessionID === E.id &&
      moved.movements[0].detail === repo + " -> " + other &&
      moved.movements[0].directory === other,
  )

  for (let i = 0; i < 120; i += 1) {
    await push({ type: "session.text.delta", data: { sessionID: D.id } })
    await push({ type: "session.status", data: { sessionID: D.id, status: { type: "idle" } } })
  }
  const capped = await hub.snapshot()
  check("movement feed is capped at 100", capped.movements.length === 100)
  check("capped feed stays newest first", newestFirst(capped.movements))
  check("capped feed has no undefined values", !hasUndefined(capped.movements))
  check(
    "existing snapshot fields are unchanged",
    Array.isArray(capped.sessions) &&
      Array.isArray(capped.messages) &&
      Array.isArray(capped.asks) &&
      cachedSessionIDs(capped).includes(A.id) &&
      cachedSessionIDs(capped).includes(B.id),
  )

  console.log("hub smoke test passed (" + checks + " checks, home " + home + ")")
} catch (error) {
  console.error("[agentlounge] hub smoke test failed:")
  console.error(error instanceof Error ? error.stack ?? error.message : String(error))
  process.exitCode = 1
} finally {
  if (hub) await hub.stop().catch(() => undefined)
  await tick()
  await rm(home, { recursive: true, force: true }).catch(() => undefined)
}

function cachedSessionIDs(snapshot) {
  return snapshot.sessions.map((session) => session.id)
}

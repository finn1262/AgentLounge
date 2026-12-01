#!/usr/bin/env node
// Cross-tree topology and addressing smoke test.
// Runs against a throwaway AGENTMESSAGE_HOME so it never touches real mail.
// Node 23.6+ strips the TypeScript import natively.

import { registerHooks } from "node:module"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

// peers.ts imports "./store" without an extension for the bundler; native Node ESM needs one.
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

const home = await mkdtemp(join(tmpdir(), "agentmessage-topology-"))
process.env.AGENTMESSAGE_HOME = home

const repo = join(home, "repo")
const other = join(home, "other-project")

const store = await import("../src/store.ts")
const { peers, resolveAddress } = await import("../src/peers.ts")

let checks = 0
function check(name, condition) {
  checks += 1
  if (!condition) throw new Error("check failed: " + name)
  console.log("PASS " + name)
}

async function rejects(name, work, includes) {
  try {
    await work()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    check(name, message.includes(includes))
    return
  }
  check(name, false)
}

function session(id, title, agent, options = {}) {
  return {
    id,
    title,
    agent,
    ...(options.parentID ? { parentID: options.parentID } : {}),
    projectID: options.projectID ?? "p_local",
    location: { directory: options.directory ?? repo },
    time: options.archived === undefined ? {} : { archived: options.archived },
  }
}

const G = session("ses_g_root", "G root", "build")
const R = session("ses_r_parent", "R parent", "build", { parentID: G.id })
const A = session("ses_a_self", "A self", "build", { parentID: R.id })
const B = session("ses_b_sibling", "B sibling", "plan", { parentID: R.id })
const U = session("ses_u_uncle", "U uncle", "build", { parentID: G.id })
const Co = session("ses_c_cousin", "Co cousin", "build", { parentID: U.id })
const C = session("ses_c_project", "C project", "build", {
  directory: other,
  projectID: "p_other",
})
const C1 = session("ses_c1_nested", "C1 nested", "explore", {
  parentID: C.id,
  directory: other,
  projectID: "p_other",
})
const a1 = session("ses_a1_child", "a1 child", "build", { parentID: A.id })
const a2 = session("ses_a2_child", "a2 child", "build", { parentID: A.id })
const archived = session("ses_a3_archived", "a3 archived", "build", {
  parentID: A.id,
  archived: Date.now(),
})
const amb1 = session("ses_amb_one", "Amb one", "build", {
  directory: other,
  projectID: "p_other",
})
const amb2 = session("ses_amb_two", "Amb two", "build", {
  directory: other,
  projectID: "p_other",
})
// Present only in participants and session.get, never in the world listing.
const orphan = session("ses_a_orphan", "Orphan child", "build", { parentID: A.id })
const stale = "ses_stale_missing"

const listed = [G, R, U, Co, C, C1, A, B, a1, a2, archived, amb1, amb2]
const byID = new Map([...listed, orphan].map((info) => [info.id, info]))

// The listing IGNORES filters: family derivation must build its own maps.
const ctx = {
  location: { directory: repo },
  session: {
    list: async () => ({ data: listed, cursor: undefined }),
    get: async ({ sessionID }) => {
      const info = byID.get(sessionID)
      if (!info) throw new Error("no session " + sessionID)
      return info
    },
  },
}

function sortedIDs(items) {
  return items.map((item) => item.sessionID).sort()
}

function sameIDs(items, expected) {
  return JSON.stringify(sortedIDs(items)) === JSON.stringify([...expected].sort())
}

function contained(items, id) {
  return items.some((item) => item.sessionID === id)
}

async function resolved(raw, selfID = A.id) {
  const target = await resolveAddress(ctx, selfID, raw)
  if (target.kind === "session") return [String(target.info.id)]
  if (target.kind === "many") return target.infos.map((info) => String(info.id))
  throw new Error("address resolved to " + target.kind + " instead of a session")
}

async function main() {
  await store.touchParticipant({
    sessionID: orphan.id,
    title: orphan.title,
    directory: repo,
    agent: orphan.agent,
    parentID: A.id,
    projectID: "p_local",
    lastSeen: Date.now(),
  })
  await store.touchParticipant({
    sessionID: stale,
    title: "Stale ghost",
    directory: repo,
    agent: "build",
    parentID: A.id,
    lastSeen: Date.now(),
  })

  const local = await peers(ctx, A.id)
  check("self is the requested session", local.me.sessionID === A.id && local.me.relation === "self")
  check("parent is R", local.parent?.sessionID === R.id && local.parent?.relation === "parent")
  check("siblings are exactly [B]", sameIDs(local.siblings, [B.id]))
  check(
    "children are [a1, a2, participant-only orphan]",
    sameIDs(local.children, [a1.id, a2.id, orphan.id]),
  )
  check("archived children are skipped", !contained(local.children, archived.id))
  check("root is G", local.root?.sessionID === G.id && local.root?.relation === "ancestor")
  check(
    "ancestors are root-first [G, R]",
    JSON.stringify(local.ancestors.map((peer) => peer.sessionID)) === JSON.stringify([G.id, R.id]),
  )
  check(
    "descendants include a1, a2 and the orphan",
    sameIDs(local.descendants, [a1.id, a2.id, orphan.id]),
  )
  check("descendants skip archived sessions", !contained(local.descendants, archived.id))
  check("uncles are exactly [U]", sameIDs(local.uncles, [U.id]))
  check("cousins are exactly [Co]", sameIDs(local.cousins, [Co.id]))
  check(
    "stale participant data never invents a session",
    !contained(local.children, stale) && !contained(local.descendants, stale),
  )
  check(
    "local scope has no machine sections",
    local.machinePeers === undefined && local.machineRoles === undefined,
  )
  check(
    "local roles count the local build agents",
    local.roles.find((role) => role.agent === "build")?.count === 8,
  )
  check(
    "local roles exclude another project's agents",
    !local.roles.some((role) => role.agent === "explore"),
  )

  const machine = await peers(ctx, A.id, { machine: true })
  check(
    "machine peers list another project's C and C1",
    contained(machine.machinePeers ?? [], C.id) && contained(machine.machinePeers ?? [], C1.id),
  )
  check(
    "machine peers do not duplicate local family",
    ![A.id, R.id, U.id, Co.id, B.id, a1.id].some((id) => contained(machine.machinePeers ?? [], id)),
  )
  check(
    "machine peers skip archived sessions",
    !contained(machine.machinePeers ?? [], archived.id),
  )
  check(
    "machine roles count build across every live session",
    machine.machineRoles?.find((role) => role.agent === "build")?.count === 11,
  )
  check(
    "machine roles include another project's explore agent",
    machine.machineRoles?.find((role) => role.agent === "explore")?.count === 1 &&
      machine.machineRoles?.find((role) => role.agent === "explore")?.address === "any:role:explore",
  )

  check("resolveAddress root finds G", JSON.stringify(await resolved("root")) === JSON.stringify([G.id]))
  check(
    "resolveAddress ancestors is root-first [G, R]",
    JSON.stringify(await resolved("ancestors")) === JSON.stringify([G.id, R.id]),
  )
  check(
    "resolveAddress descendants includes the orphan",
    sameIDs(
      (await resolved("descendants")).map((id) => ({ sessionID: id })),
      [a1.id, a2.id, orphan.id],
    ),
  )
  check("resolveAddress uncles finds U", JSON.stringify(await resolved("uncles")) === JSON.stringify([U.id]))
  check(
    "resolveAddress cousins finds Co",
    JSON.stringify(await resolved("cousins")) === JSON.stringify([Co.id]),
  )
  check(
    "resolveAddress any:title: searches another project",
    JSON.stringify(await resolved("any:title:nested")) === JSON.stringify([C1.id]),
  )
  check(
    "resolveAddress any:role: searches another project",
    JSON.stringify(await resolved("any:role:explore")) === JSON.stringify([C1.id]),
  )
  check(
    "resolveAddress any:agent: is an alias for any:role:",
    JSON.stringify(await resolved("any:agent:explore")) === JSON.stringify([C1.id]),
  )
  check(
    "resolveAddress id: matches a live id prefix",
    JSON.stringify(await resolved("id:ses_a1")) === JSON.stringify([a1.id]),
  )
  check(
    "resolveAddress id: reaches a participant-only session",
    JSON.stringify(await resolved("id:ses_a_orphan")) === JSON.stringify([orphan.id]),
  )
  await rejects("resolveAddress rejects a short id prefix", () => resolved("id:ses"), "at least 4")
  await rejects(
    "resolveAddress rejects an ambiguous id prefix and lists candidates",
    () => resolved("id:ses_amb"),
    "ses_amb_one",
  )
  await rejects(
    "plain role: keeps local pool semantics",
    () => resolved("role:explore"),
    "No peer with role explore",
  )
  await rejects(
    "plain title: keeps local pool semantics",
    () => resolved("title:nested"),
    "No peer whose title contains",
  )
  check(
    "plain role: still finds local build peers",
    (await resolved("role:build")).length > 1,
  )
  await rejects(
    "root on a top-level session errors clearly",
    () => resolved("root", C.id),
    "top-level session",
  )
}

try {
  await main()
  console.log("topology smoke test passed (" + checks + " checks, home " + home + ")")
} catch (error) {
  console.error("[agentmessage] topology smoke test failed:")
  console.error(error instanceof Error ? error.stack ?? error.message : String(error))
  process.exitCode = 1
} finally {
  await rm(home, { recursive: true, force: true }).catch(() => undefined)
}

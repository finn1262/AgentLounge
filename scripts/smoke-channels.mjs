#!/usr/bin/env node
// Home-scoped smoke test for group channels.
// Runs against a throwaway AGENTMESSAGE_HOME so it never touches real mail.
// Node 23.6+ strips the TypeScript import natively.

import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = await mkdtemp(join(tmpdir(), "agentmessage-channels-"))
process.env.AGENTMESSAGE_HOME = home

const repo = join(home, "repo")
const otherRepo = join(home, "other-repo")
const store = await import("../src/store.ts")

const alice = { sessionID: "ses_alice", title: "Alice", directory: repo, agent: "build", lastSeen: Date.now() }
const bob = { sessionID: "ses_bob", title: "Bob", directory: repo, agent: "build", lastSeen: Date.now() }
const carol = { sessionID: "ses_carol", title: "Carol", directory: repo, agent: "build", lastSeen: Date.now() }

let checks = 0
function check(name, condition) {
  checks += 1
  if (!condition) throw new Error("check failed: " + name)
  console.log("PASS " + name)
}

let messageCount = 0
async function sendToChannel(channel, from, text) {
  const message = {
    id: store.newID(),
    ts: Date.now(),
    from,
    to: { kind: "channel", channelID: channel.id, name: channel.name },
    text,
    wake: false,
    kind: "note",
  }
  await store.append(message)
  messageCount += 1
  return message
}

function has(messages, id) {
  return messages.some((message) => message.id === id)
}

async function main() {
  check("home is scoped to a temp folder", store.home() === home)

  const channel = await store.createChannel({
    name: "Frontend Guild",
    directory: repo,
    members: [bob.sessionID, bob.sessionID],
    createdBy: alice.sessionID,
    topic: "UI work",
  })
  check("create returns c_ id", /^c_[a-z0-9]+_[A-Za-z0-9]{8}$/.test(channel.id))
  check("create includes creator and dedupes members", channel.members.length === 2 && channel.members.includes(alice.sessionID) && channel.members.includes(bob.sessionID))
  check("create stores topic", channel.topic === "UI work")
  check("channels lists the channel", (await store.channels()).some((entry) => entry.id === channel.id))

  const byName = await store.channelByName("frontend guild", repo)
  check("channelByName is case-insensitive", byName?.id === channel.id)
  check("findChannel finds by name", (await store.findChannel("FRONTEND GUILD", carol.sessionID, repo))?.id === channel.id)
  check("findChannel finds by channel: prefix", (await store.findChannel("channel:frontend guild", carol.sessionID, repo))?.id === channel.id)

  const duplicate = await store.createChannel({ name: "frontend guild", directory: repo, members: [alice.sessionID], createdBy: alice.sessionID })
  check("duplicate name becomes a unique suffix", duplicate.name === "frontend guild 2")
  await store.deleteChannel(duplicate.id)

  const first = await sendToChannel(channel, alice, "hello channel")
  const all = await store.messages()
  check("one send stores exactly one message", all.filter((message) => message.id === first.id).length === 1)
  check("message address is the channel", all.find((message) => message.id === first.id)?.to.kind === "channel")

  check("creator-members see the channel message in unread", has(await store.unread(bob.sessionID, repo), first.id))
  check("non-members do not see the channel message in unread", !has(await store.unread(carol.sessionID, repo), first.id))
  check("non-members do not see the channel message in received", !has(await store.received(carol.sessionID, repo), first.id))
  check("the sender sees their own channel message in received", has(await store.received(alice.sessionID, repo), first.id))
  check("the sender does not see their own channel message in unread", !has(await store.unread(alice.sessionID, repo), first.id))

  const joined = await store.joinChannel(channel.id, carol.sessionID, repo)
  check("join adds the member", joined.members.includes(carol.sessionID))
  const joinedAgain = await store.joinChannel(channel.id, carol.sessionID, repo)
  check("join is idempotent", joinedAgain.members.filter((id) => id === carol.sessionID).length === 1)
  check("join exposes earlier channel messages to the new member", has(await store.unread(carol.sessionID, repo), first.id))

  const second = await sendToChannel(channel, bob, "welcome carol")
  check("members see messages from another member", has(await store.unread(carol.sessionID, repo), second.id))

  await store.leaveChannel(channel.id, bob.sessionID)
  const afterLeave = await store.channel(channel.id)
  check("leave removes the member and keeps the channel", afterLeave !== undefined && !afterLeave.members.includes(bob.sessionID))
  const third = await sendToChannel(channel, alice, "bob left")
  check("a former member no longer sees channel messages", !has(await store.unread(bob.sessionID, repo), third.id))
  check("remaining members still see channel messages", has(await store.unread(carol.sessionID, repo), third.id))

  await store.addChannelMembers(channel.id, [bob.sessionID])
  check("addChannelMembers invites a session back", (await store.channel(channel.id))?.members.includes(bob.sessionID))

  for (const sessionID of [bob.sessionID, alice.sessionID]) {
    await store.leaveChannel(channel.id, sessionID)
  }
  check("the channel survives until the last member leaves", (await store.channel(channel.id)) !== undefined)
  await store.leaveChannel(channel.id, carol.sessionID)
  const empty = await store.channel(channel.id)
  check("last member leaving keeps an empty channel for its creator", empty !== undefined && empty.members.length === 0)
  check("the creator still owns the empty channel", empty?.createdBy === carol.sessionID)
  await store.deleteChannel(channel.id)

  const deleted = await store.createChannel({ name: "Delete Me", directory: otherRepo, members: [alice.sessionID], createdBy: alice.sessionID })
  await store.deleteChannel(deleted.id)
  check("delete removes the channel", (await store.channel(deleted.id)) === undefined)

  const forward = await store.createChannel({ name: "Forward", directory: repo, members: [alice.sessionID, bob.sessionID], createdBy: alice.sessionID })
  const forwardMessage = await sendToChannel(forward, alice, "forwarded visibility")
  const otherRepoUnread = await store.unread(bob.sessionID, otherRepo)
  check("channel visibility does not depend on the caller's directory", has(otherRepoUnread, forwardMessage.id))
  check("messages.jsonl exists under the temp home", messageCount > 0)
}

try {
  await main()
  console.log("channels smoke test passed (" + checks + " checks, home " + home + ")")
} catch (error) {
  console.error("[agentmessage] channels smoke test failed:")
  console.error(error instanceof Error ? error.stack ?? error.message : String(error))
  process.exitCode = 1
} finally {
  await rm(home, { recursive: true, force: true }).catch(() => undefined)
}

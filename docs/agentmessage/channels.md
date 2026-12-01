# Agent Lounge channels + Rune lounge contract (0.6.0)

This file is the implementation contract for multi-agent channels and the
OpenCode (Rune) panel. Workers must follow it exactly; the Rune panel, tools,
and tests are built against the shapes below.

Agent Lounge is the 0.6.0 project identity. The repository, package and default
checkout moved from AgentMessage to Agent Lounge, but the plugin id, tool
prefix, RPC name and docs folder intentionally remain `agentmessage`. Existing
sessions and channel data keep working.

## Goals

- A session can belong to any number of named **group channels** in addition to
  its project room.
- A channel is a Discord-like room: several sessions share one transcript.
- The Rune panel shows a Discord-style lounge: live movement, an agent tree,
  and rich channel cards with an `active/total` count and an avatar stack of
  the agents in a live turn. Idle and offline sessions drop out of the visible
  stack automatically but keep their membership and channel history.
- Rune gets a native panel over a plugin RPC. It is read-only; sending stays in
  the agent tools.
- Existing directory broadcasts (`#<folder>`) and session-to-session messages
  keep working.

## Store (`src/store.ts`)

Home resolution is `AGENTLOUNGE_HOME`, then `AGENTMESSAGE_HOME`, then
`~/.agentlounge` (`%USERPROFILE%\.agentlounge` on Windows). On first load
with no explicit home environment variable, adopt an existing
`~/.agentmessage` home and the older `~/.agentmsg` home into
`~/.agentlounge` without overwriting files.

Persist group channels in `<home>/channels.json` as
`Record<channelID, Channel>`. `writeJson` writes a temp file and renames it
with `renameWithRetry` (8 attempts, `10ms * attempt` backoff, retrying
`EPERM`/`EBUSY`/`EACCES`/`ENOTEMPTY`). Channel read-modify-write
operations stay serialized with a promise queue; participant and cursor writes
are serialized per file.

`participants.json` and `channels.json` parses are cached by
`(mtimeMs, size)` and invalidated after the plugin's own writes.
`touchParticipant` merges fields, treats `lastSeen` as store-managed, and
skips the write when only `lastSeen` changed inside a 30-second window. Cursor
files keep the last 2000 ids and a `readBefore` timestamp when ids are trimmed.

`messages.jsonl` has an in-memory parsed cache plus indexes by recipient
session, directory and channel. `messages()` stats the JSONL and consumes only
appended bytes, keeping a torn trailing line for the next read; a shrink or
rotation rereads from zero. `messagesTail(limit)` returns the last N messages
and, on a cold cache, reads at most the last 512 KB. `append()` updates the
cache and indexes. Corrupt lines are skipped.

`normalize` lowercases only on `win32` and `darwin`, preserves case on
Linux, strips trailing separators and resolves relative paths.
`sameDirectory` keeps its signature. Export `normalizePath` if useful for
tests.

```ts
export interface Channel {
  id: string          // "c_" + timestamp36 + "_" + 8 random chars
  name: string        // 1..40 chars, no control chars or newlines
  directory: string   // creator's project directory (raw path)
  topic?: string      // optional, <= 200 chars
  members: string[]   // session IDs, unique, max 20
  createdBy?: string  // session ID
  createdAt: number
  updatedAt: number
}
```

Messages gain a third address:

```ts
export type Address =
  | { kind: "session"; sessionID: string }
  | { kind: "directory"; directory: string }
  | { kind: "channel"; channelID: string; name: string }
```

`Message` gains `wakeTo?: string[]` (session IDs actually prompted by a wake).

Store API:

- `channels(): Promise<Channel[]>` — sorted by name, case-insensitive.
- `channel(id): Promise<Channel | undefined>`
- `channelByName(name, directory): Promise<Channel | undefined>` — exact
  case-insensitive name in that directory.
- `createChannel({ name, directory, members, createdBy, topic? }): Promise<Channel>`
  Normalizes the name (trim, collapse whitespace, strip control chars, max 40).
  Defaults an empty name to `"channel"`. Makes the name unique in the directory
  case-insensitively by appending `" 2"`, `" 3"`, ... Deduplicates members,
  caps at 20, and always includes `createdBy` when provided.
- `updateChannel(id, { name?, topic? }): Promise<Channel>` — validates and keeps
  names unique in the channel directory.
- `deleteChannel(id): Promise<void>`
- `joinChannel(id, sessionID, directory?): Promise<Channel>` - members are
  idempotent; a non-member must supply a directory that matches the channel
  directory (omitting it rejects the join). Cap 20.
- `leaveChannel(id, sessionID): Promise<Channel | undefined>` - removes the
  member. If the creator leaves while others remain, transfer `createdBy` to
  the first remaining member deterministically and persist it. Leaving the
  last seat keeps an empty channel so only the recorded creator (or TTL prune)
  can remove it; returns `undefined` only when the channel does not exist.
- `addChannelMembers(id, sessionIDs): Promise<Channel>` — idempotent, cap 20.
- `findChannel(nameOrID, selfID, directory): Promise<Channel | undefined>` —
  only consider channels where `members` includes `selfID` or the channel
  directory matches `directory`; this applies to id lookup too, so guessing
  another project's id or name cannot read it. Exact id first, then
  case-insensitive name, preferring a membership match, then the same
  directory, then a unique match. Ambiguous names must throw a clear error.
- `findReply(sessionID, askID, fromSessionID?): Promise<Message | undefined>` —
  find the reply to an ask using the received index; optionally require the
  replier.
- `wakeCounts(from, targets, sinceMs = 3_600_000): Promise<Map<string, number>>`
  — one pass over cached messages, counting direct wake messages and channel
  `wakeTo` entries. `wakesInLastHour` delegates to it.
- `removeParticipant(sessionID): Promise<boolean>` - if a participant record
  exists, delete it, remove it from every channel's `members`, update
  `updatedAt`, delete its cursor file, and delete an empty channel owned by
  that creator. Returns `false` and changes nothing for an unknown id.
- `prune(options): Promise<PruneResult>` - see Retention below.
- `touchParticipants(participants): Promise<void>` - one serialized batch
  participant merge/write used by the hub's dirty-flush timer.
- `dataStamp(): Promise<string>` - cheap combined `mtimeMs:size` key for
  messages/participants/channels, used to key the hub snapshot cache.

Channel visibility helpers:

- `received(sessionID, directory)` includes a channel message when the session is
  a current member of that channel, or when it is the sender.
- `unread(sessionID, directory)` uses the same rule but excludes messages the
  session sent itself, like directory broadcasts do.
- `wakesInLastHour(from, to)` also counts channel messages whose `wakeTo`
  contains `to`.

### Retention (`prune`)

```ts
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
```

Trim messages by age first, then keep the newest `maxMessages`/`maxBytes`;
rewrite `messages.jsonl` atomically and reset the message cache and indexes.
Prune participants older than `maxParticipantAgeDays`, remove them from
channel members, delete their cursor files, and delete empty channels older
than the cutoff. Channel members without a participant record are also removed,
so dead invitees cannot occupy the 20-member cap forever. Old unclaimed cursors
are removed; a fresh cursor for a live session is kept even if its batched
participant record has not landed yet. Bounds of zero or less are treated as
unset rather than "delete everything". `dryRun` reports the same counts without
writing. No files outside the home are touched.

## Tools (`src/index.ts`)

`agentmessage_inbox` and `agentmessage_read` return newest-first (descending
timestamp); `limit` keeps the newest entries. Store reads stay chronological.

### `agentmessage_channels`

Input: `{}` (no fields). Returns:

```json
{
  "me": { "sessionID": "...", "title": "...", "directory": "..." },
  "channels": [
    {
      "id": "c_...",
      "kind": "group",
      "name": "frontend",
      "address": "channel:frontend",
      "directory": "C:\\repo",
      "topic": "optional",
      "joined": true,
      "member_count": 3,
      "unread": 0,
      "members": [
        { "sessionID": "ses_...", "title": "Build login", "agent": "build", "status": "working" }
      ]
    },
    {
      "id": "room:C:\\repo",
      "kind": "room",
      "name": "repo",
      "address": "#repo",
      "directory": "C:\\repo",
      "joined": true,
      "member_count": 4,
      "unread": 0,
      "members": []
    }
  ],
  "hint": "Send to a channel with agentmessage_send { to: \"channel:frontend\", text }."
}
```

Include (a) group channels whose directory is `me.directory` or that contain
`me`, (b) one virtual room entry for `me.directory` (`kind: "room"`,
`id: "room:" + directory`, `name` = folder basename, `address: "#<folder>"`,
members = live sessions in that directory). Sort group channels by name, then the
room. Member titles come from the live OpenCode session when available. Cap the
`members` array at 20 for tool output and set `members_truncated: true` when
`member_count` is larger; the hub snapshot keeps the full list.

### `agentmessage_channel`

Input:

```ts
{
  action: "create" | "join" | "leave" | "invite" | "update" | "delete"
  channel?: string       // id, name, or channel:<name>; required except create
  name?: string          // create/update
  topic?: string         // create/update
  members?: string[]     // create/invite: peer addresses (parent, children,
                         // siblings, role:<agent>, title:<text>, #<folder>, session id)
}
```

Rules:

- `create`: the caller joins automatically. If `name` is omitted, use the
  caller's session title, then `"channel"`. Resolve each member address with
  `resolveAddress`; channel targets are rejected. Cap at 20 total.
- `join`: a session may join a channel it can resolve inside its directory
  scope; non-members cannot join a channel from another project directory.
- `leave`: removes the caller. If the creator leaves while others remain,
  ownership transfers to the first remaining member. Leaving the last seat
  keeps an empty channel for the recorded creator; `delete` or TTL prune
  removes it.
- `invite`: caller must be a member; adds resolved sessions.
- `update`: caller must be a member; can rename and/or set a topic.
- `delete`: only the recorded creator may delete, and delete does not require
  current membership. If the creator left while others remained, ownership has
  transferred to the first remaining member, who controls deletion.
- `channel` resolution uses the directory-scoped `findChannel` rule above.
- Return `{ action, channel } | { action: "delete", deleted: true }` with the
  full channel view used by `agentmessage_channels` (including member titles).

### `agentmessage_send`

`to` additionally accepts `channel:<name>` and `@<name>`. The caller must be a
member. Store exactly one message with `to: { kind: "channel", channelID, name }`.
Return:

```json
{
  "id": "m_...",
  "to": "channel:frontend",
  "channelID": "c_...",
  "count": 3,
  "wake": false,
  "woken": [],
  "note": "The message is stored for every channel member."
}
```

With `wake: true`, prompt every member except the sender using the existing
per-sender/per-target hourly budget. Record the prompted IDs in
`message.wakeTo`. The cap of 20 members applies. Never fan out one stored message
per recipient for channels.

### `agentmessage_ask`

Channels are not valid ask targets. Keep "exactly one session" and return a clear
error suggesting `agentmessage_send` to the channel.

### `agentmessage_reply`

If the original message was addressed to a channel, reply to the same channel
(the caller must still be a member) so the whole group sees it. Otherwise keep
sending directly to the original sender. Keep `replyTo` and the existing wake
rules.

### `agentmessage_peers`

Add a compact `channels` array: `{ id, name, address, kind, joined, member_count }`
for the same set `agentmessage_channels` lists. Do not change existing sections.

### `agentmessage_prune`

Calls `store.prune(options)` with `{ maxAgeDays?, maxMessages?, maxBytes?,
maxParticipantAgeDays?, dryRun? }` and returns the `PruneResult` unchanged.
Report the counts and byte sizes in a short human-readable note. A dry run must
not write. The tool is manual by default. When `AGENTLOUNGE_RETENTION_DAYS`
(legacy `AGENTMESSAGE_RETENTION_DAYS`) is set, setup also runs a fire-and-forget
startup prune with `maxParticipantAgeDays` equal to that value; optional
`AGENTLOUNGE_RETENTION_MAX_MESSAGES` and `AGENTLOUNGE_RETENTION_MAX_BYTES` add
caps. Startup retention must never block setup.

## RPC (`src/rpc.ts`)

Create an `Rpc.define` named `agentmessage.lounge` with one method:

```ts
snapshot: { input: {}, output: HubSnapshot } // JSON-clean snapshot from hub.snapshot()
```

Register it with `ctx.rpc.register(...)` on every setup; wrap registration in
try/catch so a missing RPC service cannot break messaging. Return/clean the
snapshot with `JSON.parse(JSON.stringify(...))` so no `undefined` reaches the
wire. Dispose the registration in the plugin teardown.

The hub is always needed: create it in setup.

## Hub snapshot (`src/hub.ts`)

Add to `HubSnapshot`:

```ts
channels: {
  id: string
  name: string
  directory: string
  kind: "group" | "room"
  topic?: string
  createdBy?: string
  createdAt?: number
  memberIDs: string[]         // full membership, including idle/offline sessions
  activeMemberIDs: string[]   // members speaking, thinking, working or waiting
  active: number              // activeMemberIDs.length
}[]
```

- Group entries come from `store.channels()`.
- Room entries are virtual, one per directory that has sessions:
  `id: "room:" + directory`, `name: basename(directory) || directory`,
  `kind: "room"`, `memberIDs` = session IDs in that directory.
- Sort group channels first by name, then rooms by name. Keep `rooms` for
  backward compatibility.
- Message `to` for channels is
  `{ kind: "channel", channelID, channelName }`; session and directory shapes
  stay unchanged.
- Keep optional fields conditional (no `undefined` values).

## Rune panel (`rune/` + `scripts/install-rune.mjs`)

Native Luau panel following the AgentKaban Rune pattern:

- `rune/plugin.toml`: id `agentmessage`, name `Agent Lounge`, version `0.6.0`,
  contract `1.15`.
- `rune/api.luau`: `Server:RpcAsync("agentmessage.lounge", "snapshot", payload)`
  with the same raw-input/envelope fallback as AgentKaban.
- `rune/init.luau`: state, polling, titlebar item, command, panel registration.
  - Panel id `main`, title `Agent Lounge`, width 900, launcher/fallback.
  - Refresh every 3 seconds while visible; also refresh on routed-change.
  - Titlebar label `Lounge` plus `N active` when any session is speaking,
    thinking, working or waiting.
  - Command `/lounge` and a keyboard bind (mod+shift+l).
- `rune/view.luau`: full-height, responsive Discord/Slack-style lounge.
  Desktop shows a left sidebar with **Live movement** (newest five joins,
  leaves, state changes, tool starts and directory moves), **Agent tree**
  (depth-first `parentID` nesting with a cycle guard) and **Browse channels**
  (grouped `Talking now`, `Channels` and `Project rooms`; rich cards with
  topic, last-message preview, active/total count and an avatar stack of up to
  three active initials plus `+N`). The right pane shows the selected channel
  transcript or **Direct · <title>** messages between this session and the
  selected agent. At narrow widths it shows one pane at a time with a back
  button. The transcript has a sticky header, date separators, sender grouping
  within five minutes, ask/answer badges and reply snippets. Only agents in a
  live turn are counted as talking; idle and offline sessions keep membership
  and history. Loading skeletons, a retryable error card and empty states are
  required. Read-only. Use `ui.*` components from `@opencode/ui`,
  independent scroll areas, and `v:Memo`.
- `scripts/install-rune.mjs`: copy `rune/plugin.toml` and `rune/*.luau` into
  the Rune data directory under `plugins/agentmessage`:
  Windows `%APPDATA%\rune-opencode`, macOS
  `~/Library/Application Support/rune-opencode`, Linux
  `$XDG_DATA_HOME/rune-opencode` (default `~/.local/share/rune-opencode`).
  Support `--uninstall` and print the enable steps. Do not edit the global
  OpenCode config.
- `scripts/check-rune.mjs`: assert the manifest, required files, RPC id,
  `/lounge`, channel labels, movement/tree/direct helpers and a minimum view
  size, then exit 0.
- `docs/agentmessage/rune-ui.md`: install/enable/use notes.

## Docs

`README.md` documents the Agent Lounge identity, home migration, channel tools,
`channel:<name>` addresses, the prune retention policy, newest-first
inbox/read behavior and the Rune panel install/enable steps.
`docs/agentmessage/rune-ui.md` covers install, the redesigned responsive panel,
troubleshooting and uninstall. This contract stays the implementation
reference. Keep the privacy/security posture prominent.

## Acceptance

- `npm run typecheck` passes.
- `npx vitest run test/store.test.ts` passes.
- `npm run test:channels` passes (a home-scoped smoke test for create, join,
  send-to-channel, member/non-member inbox visibility, and leaving).
- `npm run test:topology` and `npm run test:hub` pass the cross-tree
  selector and live movement smoke tests.
- `node scripts/check-rune.mjs` passes.
- `node scripts/install-rune.mjs` copies the updated panel.
- A prune dry run reports counts without changing files; a real prune rewrites
  messages atomically.
- Existing directory/session addressing keeps working.

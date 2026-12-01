# AgentMessage channels + Rune lounge contract (0.4.0)

This file is the implementation contract for multi-agent channels and the
OpenCode (Rune) panel. Workers must follow it exactly; the dashboard, Rune panel,
tools, and tests are built against the shapes below.

## Goals

- A session can belong to any number of named **group channels** in addition to
  its project room.
- A channel is a Discord-like room: several sessions share one transcript.
- The dashboard and Rune panel show a Discord voice-channel style list: speaker
  icon, channel name, active/total member badge, and the session titles of the
  members nested under the channel.
- Rune gets a native panel over a plugin RPC. It is read-only; sending stays in
  the agent tools.
- Existing directory broadcasts (`#<folder>`) and session-to-session messages
  keep working.

## Store (`src/store.ts`)

Persist group channels in `<home>/channels.json` as
`Record<channelID, Channel>`. Reuse `writeJson` (atomic rename) and serialize
channel read-modify-write operations with a small promise queue so concurrent
tool calls cannot clobber each other.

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
- `joinChannel(id, sessionID): Promise<Channel>` — idempotent, cap 20.
- `leaveChannel(id, sessionID): Promise<void>` — removes the member; deletes the
  channel when the last member leaves.
- `addChannelMembers(id, sessionIDs): Promise<Channel>` — idempotent, cap 20.
- `findChannel(nameOrID, selfID, directory): Promise<Channel | undefined>` —
  exact id first; then case-insensitive name among channels the session belongs
  to; then the same directory; then a globally unique name. Ambiguous names must
  throw a clear error rather than pick one.

Channel visibility helpers:

- `received(sessionID, directory)` includes a channel message when the session is
  a current member of that channel, or when it is the sender.
- `unread(sessionID, directory)` uses the same rule but excludes messages the
  session sent itself, like directory broadcasts do.
- `addressed(...)` may become async. Keep `markRead` and cursor behavior.
- `wakesInLastHour(from, to)` also counts channel messages whose `wakeTo`
  contains `to`.

## Tools (`src/index.ts`)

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
- `join`: any session may join a channel it can resolve.
- `leave`: removes the caller; last member leaving deletes the channel.
- `invite`: caller must be a member; adds resolved sessions.
- `update`: caller must be a member; can rename and/or set a topic.
- `delete`: only the creator may delete; members can leave instead.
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

## RPC (`src/rpc.ts`)

Create an `Rpc.define` named `agentmessage.lounge` with one method:

```ts
snapshot: { input: {}, output: HubSnapshot } // JSON-clean snapshot from hub.snapshot()
```

Register it with `ctx.rpc.register(...)` on every setup, even when
`AGENTMESSAGE_UI=0`; wrap registration in try/catch so a missing RPC service
cannot break messaging. Return/clean the snapshot with
`JSON.parse(JSON.stringify(...))` so no `undefined` reaches the wire. Dispose the
registration in the plugin teardown.

The hub is now always needed: create it in setup regardless of the dashboard
flag. Start the HTTP dashboard only when `AGENTMESSAGE_UI !== "0"`, and keep the
`agentmessage_ui` tool erroring when no dashboard is running.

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
  memberIDs: string[]
  active: number              // members with status "working"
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

## Web dashboard (`src/ui/*`)

Redesign the left sidebar as a Discord-style voice-channel list:

- Heading `Voice channels`.
- One row per channel: speaker icon (text is fine), channel name, and an
  `active / total` badge (for example `01 / 03`). Selected row is highlighted.
- Under each channel, render its members as small rows: status dot, **session
  title** (fall back to agent name, then short session id), and agent name.
  Members are visible without expanding a second panel. Show at most eight
  members, then a `+ N more` row; the right rail shows the full selected-channel
  membership.
- Keep the transcript and member rail, but filter/group by channels. A group
  channel transcript shows messages whose `to.kind === "channel"` and matching
  `channelID`. A room channel also shows directory broadcasts and legacy
  messages between its members.
- The center header shows the selected channel name, its directory/topic, and
  member/message counts. The right rail shows the selected channel's members,
  grouped by activity.
- Default to the first channel; preserve the selection across snapshots.
- Keep the existing safe DOM style (textContent only, no innerHTML with peer
  data), keyboard focus, and live SSE behavior.
- Update stats/labels: rooms become channels. Add a `statChannels` id if useful.

`scripts/check-ui.mjs` must read the three UI files and assert the key channel
markup/behavior strings, then exit 0.

## Rune panel (`rune/` + `scripts/install-rune.mjs`)

Native Luau panel following the AgentKaban Rune pattern:

- `rune/plugin.toml`: id `agentmessage`, name `Agent Lounge`, version `0.4.0`,
  contract `1.15`.
- `rune/api.luau`: `Server:RpcAsync("agentmessage.lounge", "snapshot", payload)`
  with the same raw-input/envelope fallback as AgentKaban.
- `rune/init.luau`: state, polling, titlebar item, command, panel registration.
  - Panel id `main`, title `Agent Lounge`, width 900, launcher/fallback.
  - Refresh every 3 seconds while visible; also refresh on routed-change.
  - Titlebar label `Lounge` plus `N active` when any session is working.
  - Command `/lounge` and a keyboard bind (mod+shift+l).
- `rune/view.luau`: full-height panel with a left voice-channel list (speaker
  icon, name, active/total count, the first eight member session titles plus
  `+ N more`) and a right transcript for the selected channel. Read-only. Use
  `ui.*` components from `@opencode/ui`, independent scroll areas, and
  `v:Memo`.
- `scripts/install-rune.mjs`: copy `rune/plugin.toml` and `rune/*.luau` into
  the Rune data directory under `plugins/agentmessage`:
  Windows `%APPDATA%\rune-opencode`, macOS
  `~/Library/Application Support/rune-opencode`, Linux
  `$XDG_DATA_HOME/rune-opencode` (default `~/.local/share/rune-opencode`).
  Support `--uninstall` and print the enable steps. Do not edit the global
  OpenCode config.
- `scripts/check-rune.mjs`: assert the manifest, required files, RPC id,
  `/lounge`, channel labels, and a minimum view size, then exit 0.
- `docs/agentmessage/rune-ui.md`: install/enable/use notes.

## Docs

Update `README.md` with the channel tools, `channel:<name>` addresses, the
Discord-style dashboard, and the Rune panel install/enable steps. Do not edit
this contract file. Keep the existing privacy/security posture prominent.

## Acceptance

- `npm run typecheck` passes.
- `npm run test:channels` passes (a home-scoped smoke test for create, join,
  send-to-channel, member/non-member inbox visibility, and leaving).
- `node scripts/check-ui.mjs` passes.
- `node scripts/check-rune.mjs` passes.
- Existing directory/session addressing keeps working.

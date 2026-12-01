--!strict
-- The Agent Lounge panel: a read-only, Discord/Slack-style view over the
-- agentmessage.lounge snapshot RPC.
--
-- Layout contract:
--   * a compact two-row header with the brand, connection state, active agents,
--     relative update time, search and refresh;
--   * a scrolling sidebar grouped into Talking now / Channels / Project rooms
--     with rich channel cards, member stacks and search; and
--   * a transcript with a sticky channel header, date separators, grouped
--     consecutive messages, reply quotes and empty/error states.
--
-- Wide placements draw both panes; narrow and mobile placements draw one pane
-- at a time (channel list, then transcript with a back action).
--
-- Everything here reads the snapshot. Sending stays in agentmessage_send.

local ui = require("@opencode/ui")

local view = {}

local SPLIT_MIN_WIDTH = 760
local SIDEBAR_WIDTH = 320
local GROUP_WINDOW_SECONDS = 5 * 60
local STACK_LIMIT = 3

local AVATAR_COLORS = {
    "avatar-orange",
    "avatar-yellow",
    "avatar-cyan",
    "avatar-green",
    "avatar-red",
    "avatar-pink",
    "avatar-blue",
    "avatar-purple",
}

local function asString(value: any): string
    if value == nil then return "" end
    if type(value) == "string" then return value end
    if type(value) == "number" or type(value) == "boolean" then return tostring(value) end
    return ""
end

local function shortText(value: any, maxLen: number): string
    local s = asString(value)
    s = string.gsub(s, "%s+", " ")
    if #s > maxLen then return string.sub(s, 1, maxLen - 1) .. "…" end
    return s
end

local function oneLine(value: any): string
    local s = asString(value)
    return (string.gsub(s, "%s+", " "))
end

local function shortID(id: any): string
    local value = asString(id)
    if #value <= 10 then return value end
    return string.sub(value, 1, 8)
end

local function plural(count: number, singular: string, pluralForm: string?): string
    if count == 1 then return tostring(count) .. " " .. singular end
    return tostring(count) .. " " .. (pluralForm or (singular .. "s"))
end

local function text(value: any, props: any?): UiNode
    return ui.text(tostring(value or ""), props)
end

local function seconds(value: any): number?
    local n = tonumber(value)
    if n == nil or n ~= n then return nil end
    if math.abs(n) > 100000000000 then n = n / 1000 end
    return n
end

local function dateKey(value: any): string
    local n = seconds(value)
    if n == nil then return "" end
    local ok, out = pcall(function()
        return os.date("%Y-%m-%d", math.floor(n))
    end)
    if ok and type(out) == "string" then return out end
    return ""
end

local function dateLabel(value: any): string
    local n = seconds(value)
    if n == nil then return "Unknown date" end
    local key = dateKey(n)
    if key ~= "" and key == dateKey(os.time()) then return "Today" end
    if key ~= "" and key == dateKey(os.time() - 86400) then return "Yesterday" end
    local ok, out = pcall(function()
        local thisYear = tonumber(os.date("%Y", os.time()))
        local thatYear = tonumber(os.date("%Y", math.floor(n)))
        if thisYear ~= nil and thatYear == thisYear then
            return os.date("%a, %b %d", math.floor(n))
        end
        return os.date("%b %d, %Y", math.floor(n))
    end)
    if ok and type(out) == "string" and out ~= "" then return out end
    return key
end

local function clock(value: any): string
    local n = seconds(value)
    if n == nil then return "" end
    local ok, out = pcall(function()
        return os.date("%H:%M", math.floor(n))
    end)
    if ok and type(out) == "string" then return out end
    return ""
end

local function relativeUpdated(value: any): string
    local n = tonumber(value)
    if n == nil then return "Not synced yet" end
    local age = math.max(0, os.time() - n)
    if age < 5 then return "Updated just now" end
    if age < 60 then return "Updated " .. tostring(age) .. "s ago" end
    local minutes = math.floor(age / 60)
    if minutes < 60 then return "Updated " .. tostring(minutes) .. "m ago" end
    local hours = math.floor(minutes / 60)
    if hours < 24 then return "Updated " .. tostring(hours) .. "h ago" end
    local ok, out = pcall(function()
        return os.date("%b %d", math.floor(n))
    end)
    if ok and type(out) == "string" and out ~= "" then return "Updated " .. out end
    return "Updated earlier"
end

local function shortRelative(value: any): string
    local n = seconds(value)
    if n == nil then return "" end
    local age = os.time() - n
    if age < 60 then return "now" end
    if age < 3600 then return tostring(math.floor(age / 60)) .. "m" end
    if age < 86400 then return tostring(math.floor(age / 3600)) .. "h" end
    if age < 172800 then return "1d" end
    local ok, out = pcall(function()
        return os.date("%b %d", math.floor(n))
    end)
    if ok and type(out) == "string" then return out end
    return ""
end

local function sessionName(session: any): string
    if type(session) ~= "table" then return "Unknown session" end
    if type(session.title) == "string" and session.title ~= "" then return session.title end
    if type(session.agent) == "string" and session.agent ~= "" then return session.agent end
    local id = asString(session.id)
    if id ~= "" then return shortID(id) end
    return "Unknown session"
end

local function fromLabel(from: any): string
    if type(from) ~= "table" then return "Unknown session" end
    if type(from.title) == "string" and from.title ~= "" then return from.title end
    if type(from.agent) == "string" and from.agent ~= "" then return from.agent end
    local id = asString(from.sessionID)
    if id ~= "" then return shortID(id) end
    return "Unknown session"
end

local function hash(value: string): number
    local h = 0
    for index = 1, #value do
        h = (h * 31 + string.byte(value, index)) % 1000003
    end
    return h
end

local function avatarColor(name: string): string
    return AVATAR_COLORS[(hash(name) % #AVATAR_COLORS) + 1]
end

local function initials(name: string): string
    local value = string.gsub(name, "^[@#%s]+", "")
    value = string.gsub(value, "%s+", " ")
    local first, second = string.match(value, "^(%S+)%s+(%S+)")
    if first ~= nil and second ~= nil then
        return string.upper(string.sub(first, 1, 1) .. string.sub(second, 1, 1))
    end
    local one = string.sub(value, 1, 1)
    if one == "" then return "?" end
    return string.upper(one)
end

local function statusDot(color: string, size: number?): UiNode
    local thickness = size or 7
    return ui.box({
        w = thickness,
        h = thickness,
        minW = thickness,
        minH = thickness,
        radius = math.floor(thickness / 2),
        fill = color,
    })
end

local function avatar(name: string, size: number, key: string, extra: any?): UiNode
    local props: any = {
        key = key,
        w = size,
        h = size,
        minW = size,
        minH = size,
        radius = math.floor(size / 2),
        fill = avatarColor(name),
        center = true,
        clip = true,
        label = name,
        help = name,
    }
    if type(extra) == "table" then
        for nameKey, value in pairs(extra) do props[nameKey] = value end
    end
    return ui.box(props, {
        text(initials(name), {
            size = math.max(9, math.floor(size * 0.36)),
            weight = "semibold",
            color = "avatar-text",
            noWrap = true,
        }),
    })
end

local function avatarStack(activeMembers: { any }, activeTotal: number): UiNode
    if #activeMembers == 0 then
        return text("quiet", { size = 10, color = "text-weaker", noWrap = true })
    end
    local shown = math.min(#activeMembers, STACK_LIMIT)
    local children: { UiNode } = {}
    local names: { string } = {}
    for index = 1, shown do
        local session = activeMembers[index]
        local name = sessionName(session)
        table.insert(names, name)
        table.insert(children, avatar(name, 20, "stack-" .. asString(session.id or index), {
            ml = if index > 1 then -6 else nil,
            border = "bg-base",
            borderWidth = 2,
        }))
    end
    local extra = math.max(0, math.max(activeTotal, #activeMembers) - shown)
    if extra > 0 then
        table.insert(children, ui.box({
            key = "stack-more",
            w = 20,
            h = 20,
            minW = 20,
            minH = 20,
            radius = 10,
            fill = "surface-3",
            border = "bg-base",
            borderWidth = 2,
            center = true,
            ml = -6,
            label = "+" .. tostring(extra) .. " more active members",
        }, {
            text("+" .. tostring(extra), {
                size = 9,
                weight = "semibold",
                color = "text-weak",
                noWrap = true,
            }),
        }))
    end
    local help = table.concat(names, ", ")
    if extra > 0 then help = help .. " and " .. tostring(extra) .. " more" end
    return ui.row({ align = "center", gap = 0, help = help }, children)
end

local function channelGlyph(kind: string, selected: boolean, size: number): UiNode
    local room = kind == "room"
    return ui.box({
        w = size,
        h = size,
        minW = size,
        minH = size,
        radius = math.floor(size * 0.28),
        center = true,
        fill = if selected then "accent-subtle" else "surface-2",
    }, {
        text(if room then "⌂" else "#", {
            size = if size >= 30 then 16 else 13,
            weight = "semibold",
            color = if selected then "accent" else "text-weak",
            noWrap = true,
        }),
    })
end

local function sectionLabel(titleText: string, count: number, live: boolean): UiNode
    local children: { UiNode } = {}
    if live then table.insert(children, statusDot("status-success", 6)) end
    table.insert(children, text(titleText, {
        size = 10,
        weight = "semibold",
        color = "text-weaker",
        noWrap = true,
    }))
    table.insert(children, ui.badge({ text = tostring(count) }))
    table.insert(children, ui.box({ grow = 1, h = 1, minW = 8, fill = "border-weak" }))
    return ui.row({ w = "full", align = "center", gap = 6, pt = 10, pb = 3, px = 4 }, children)
end

local function memberKindPill(message: any): UiNode?
    if type(message) ~= "table" then return nil end
    if message.kind == "ask" then
        return ui.pill({ text = "ask", tone = "warning" })
    end
    if message.kind == "answer" then
        return ui.pill({ text = "answer", tone = "success" })
    end
    return nil
end

local function replyQuote(replyTo: any, byID: { [string]: any }): UiNode?
    local id = asString(replyTo)
    if id == "" then return nil end
    local original = byID[id]
    local who = if original ~= nil then fromLabel(original.from) else ("message " .. shortID(id))
    local full = if original ~= nil then asString(original.text or original.preview) else ""
    local snippet = if original ~= nil then shortText(full, 96) else "original not in this snapshot"
    local children: { UiNode } = {
        ui.box({
            w = 2,
            minW = 2,
            h = 16,
            fill = if original ~= nil then "accent" else "status-warning",
            radius = 1,
        }),
        ui.text("↳ " .. who .. ": \"" .. snippet .. "\"", {
            size = 10,
            color = "text-weak",
            grow = 1,
            shrink = true,
            minW = 0,
            truncate = true,
            help = if full ~= "" then full else "The replied-to message is not in this snapshot.",
        }),
    }
    return ui.row({
        w = "full",
        align = "center",
        gap = 6,
        pl = 6,
        pr = 6,
        py = 2,
        radius = 4,
        fill = "surface-1",
        clip = true,
    }, children)
end

local function dateSeparator(label: string): UiNode
    return ui.row({ w = "full", align = "center", gap = 8, py = 10, px = 8 }, {
        ui.box({ grow = 1, h = 1, fill = "border-weak" }),
        text(label, {
            size = 10,
            weight = "semibold",
            color = "text-weaker",
            noWrap = true,
        }),
        ui.box({ grow = 1, h = 1, fill = "border-weak" }),
    })
end

local function messageBlock(env: any, v: View, message: any, grouped: boolean, byID: { [string]: any }, index: number): UiNode
    local name = fromLabel(message.from)
    local agent = ""
    if type(message.from) == "table" then agent = asString(message.from.agent) end
    local key = "message-" .. asString(message.id or index)
    local kindPill = memberKindPill(message)
    local quote = replyQuote(message.replyTo, byID)
    local body = asString(message.text or message.preview)

    if grouped then
        local content: { UiNode } = {}
        if kindPill ~= nil then
            table.insert(content, ui.row({ align = "center", gap = 4, pl = 2 }, { kindPill }))
        end
        if quote ~= nil then table.insert(content, quote) end
        table.insert(content, ui.text(body, {
            size = 13,
            color = "text-base",
            wrap = true,
            selectable = true,
            lineHeight = 19,
        }))
        return ui.col({
            key = key,
            w = "full",
            gap = 3,
            pl = 50,
            pr = 8,
            py = 2,
            radius = 6,
            hover = "surface-hover",
        }, content)
    end

    local headerChildren: { UiNode } = {
        text(name, {
            size = 13,
            weight = "semibold",
            color = "text-strong",
            truncate = true,
            shrink = true,
            minW = 0,
        }),
    }
    if agent ~= "" then
        table.insert(headerChildren, text("@" .. agent, {
            size = 10,
            color = "text-weaker",
            noWrap = true,
        }))
    end
    if kindPill ~= nil then table.insert(headerChildren, kindPill) end
    table.insert(headerChildren, ui.spacer({ grow = 1, minW = 6 }))
    local shownTime = clock(message.ts)
    if shownTime ~= "" then
        table.insert(headerChildren, text(shownTime, {
            size = 9,
            color = "text-weaker",
            mono = true,
            tabular = true,
            noWrap = true,
        }))
    end

    local content: { UiNode } = {
        ui.row({ w = "full", align = "center", gap = 6 }, headerChildren),
    }
    if quote ~= nil then table.insert(content, quote) end
    table.insert(content, ui.text(body, {
        size = 13,
        color = "text-base",
        wrap = true,
        selectable = true,
        lineHeight = 19,
    }))

    return ui.row({
        key = key,
        w = "full",
        align = "start",
        gap = 10,
        px = 8,
        py = 6,
        radius = 6,
        hover = "surface-hover",
    }, {
        avatar(name, 32, "avatar-" .. asString(message.id or index)),
        ui.col({ grow = 1, shrink = true, minW = 0, gap = 3 }, content),
    })
end

local function channelHeader(env: any, v: View, channel: any, narrow: boolean): UiNode
    local active = env.activeCount(channel)
    local total = env.totalCount(channel)
    local kind = env.channelKind(channel)
    local top: { UiNode } = {}
    if narrow then
        table.insert(top, ui.button({
            text = "‹ Channels",
            size = "small",
            variant = "ghost",
            help = "Back to the channel list",
            onPress = v:Handler(function() env.backToList() end),
        }))
    end
    table.insert(top, channelGlyph(kind, true, 34))
    table.insert(top, ui.text(asString(channel.name or "channel"), {
        size = 15,
        weight = "semibold",
        color = "text-strong",
        grow = 1,
        shrink = true,
        minW = 0,
        truncate = true,
    }))
    table.insert(top, ui.badge({ text = if kind == "room" then "project room" else "group" }))
    table.insert(top, ui.row({ align = "center", gap = 5 }, {
        statusDot(if active > 0 then "status-success" else "text-weaker", 7),
        text(tostring(active) .. " active", {
            size = 10,
            weight = "medium",
            color = if active > 0 then "status-success" else "text-weaker",
            noWrap = true,
        }),
    }))
    table.insert(top, text(plural(total, "member"), {
        size = 10,
        color = "text-weaker",
        noWrap = true,
    }))

    local children: { UiNode } = {
        ui.row({ w = "full", align = "center", gap = 8, wrap = true }, top),
    }
    if type(channel.topic) == "string" and channel.topic ~= "" then
        table.insert(children, ui.text(shortText(channel.topic, 260), {
            size = 11,
            color = "text-weak",
            wrap = true,
            selectable = true,
            help = channel.topic,
        }))
    end
    return ui.col({
        w = "full",
        gap = 6,
        px = 14,
        pt = 10,
        pb = 0,
        fill = "bg-weak",
    }, {
        ui.col({ w = "full", gap = 5 }, children),
        ui.divider({ w = "full", mt = 4 }),
    })
end

local function emptyTranscript(env: any, channel: any): UiNode
    local active = env.members(channel)
    local children: { UiNode } = {
        ui.box({
            w = 46,
            h = 46,
            minW = 46,
            minH = 46,
            radius = 12,
            fill = "surface-2",
            center = true,
        }, {
            text(if env.channelKind(channel) == "room" then "⌂" else "#", {
                size = 20,
                weight = "semibold",
                color = "text-weak",
                noWrap = true,
            }),
        }),
        text("No messages yet", { size = 14, weight = "semibold", color = "text-strong" }),
        ui.text(
            "Messages appear here when members talk in this " ..
                (if env.channelKind(channel) == "room" then "project room." else "channel."),
            { size = 12, color = "text-weak", wrap = true, textAlign = "center" }
        ),
        ui.text("Read-only: send with agentmessage_send from a session.", {
            size = 11,
            color = "text-weaker",
            wrap = true,
            textAlign = "center",
        }),
    }
    if #active > 0 then
        table.insert(children, avatarStack(active, #active))
    end
    return ui.col({
        w = "full",
        maxW = 460,
        grow = 1,
        minH = 0,
        center = true,
        gap = 10,
        pad = 24,
    }, children)
end

local function emptySelection(): UiNode
    return ui.col({
        w = "full",
        maxW = 460,
        grow = 1,
        minH = 0,
        center = true,
        gap = 8,
        pad = 24,
    }, {
        ui.box({
            w = 46,
            h = 46,
            minW = 46,
            minH = 46,
            radius = 12,
            fill = "accent-subtle",
            center = true,
        }, {
            text("AL", { size = 13, weight = "semibold", color = "accent", noWrap = true }),
        }),
        text("Select a channel", { size = 14, weight = "semibold", color = "text-strong" }),
        ui.text(
            "Choose a channel in the sidebar to read its transcript. The lounge only reads the snapshot.",
            { size = 12, color = "text-weak", wrap = true, textAlign = "center" }
        ),
    })
end

local function transcriptPane(env: any, v: View, channel: any?, narrow: boolean): UiNode
    if channel == nil then
        return ui.col({
            key = "transcript-empty",
            grow = 1,
            shrink = true,
            minW = 0,
            h = "full",
            minH = 0,
            fill = "bg-base",
        }, { emptySelection() })
    end

    local messages = env.messages(channel)
    local byID: { [string]: any } = {}
    for _, message in ipairs(env.allMessages()) do
        if type(message) == "table" and message.id ~= nil then
            byID[asString(message.id)] = message
        end
    end

    local items: { UiNode } = {}
    local previous: any = nil
    local lastDate = ""
    for index, message in ipairs(messages) do
        local key = dateKey(message.ts)
        if key ~= lastDate then
            table.insert(items, dateSeparator(dateLabel(message.ts)))
            lastDate = key
            previous = nil
        end
        local grouped = false
        if previous ~= nil and type(previous.from) == "table" and type(message.from) == "table" then
            local sameSender = asString(previous.from.sessionID) == asString(message.from.sessionID)
            local previousSeconds = seconds(previous.ts)
            local messageSeconds = seconds(message.ts)
            local gap = 0
            if previousSeconds ~= nil and messageSeconds ~= nil then gap = messageSeconds - previousSeconds end
            grouped = sameSender and gap >= 0 and gap <= GROUP_WINDOW_SECONDS
        end
        table.insert(items, messageBlock(env, v, message, grouped, byID, index))
        previous = message
    end

    local body: UiNode
    if #messages == 0 then
        body = emptyTranscript(env, channel)
    else
        body = ui.col({
            key = "transcript-scroll",
            w = "full",
            grow = 1,
            minH = 0,
            gap = 3,
            px = 4,
            pb = 14,
            scrollY = true,
            stickBottom = true,
        }, items)
    end

    return ui.col({
        key = "transcript-" .. asString(channel.id or channel.name),
        grow = 1,
        shrink = true,
        minW = 0,
        h = "full",
        minH = 0,
        gap = 0,
        fill = "bg-base",
        clip = true,
    }, {
        channelHeader(env, v, channel, narrow),
        body,
    })
end

local function channelCard(env: any, v: View, entry: any): UiNode
    local channel = entry.channel
    local selected = env.selectedChannelID() == entry.key
    local kind = env.channelKind(channel)
    local topic = shortText(channel.topic, 84)
    local last = entry.last
    local preview = "No messages yet"
    if last ~= nil then
        preview = shortText(fromLabel(last.from) .. ": " .. asString(last.text or last.preview), 78)
    end
    local activeMembers = env.members(channel)
    local label = (if kind == "room" then "Project room " else "Channel #") .. asString(channel.name)
        .. ", " .. tostring(entry.active) .. " active of " .. tostring(entry.total) .. " members"
    local help = asString(channel.topic)
    if last ~= nil then
        help = (if help ~= "" then help .. " — " else "") .. oneLine(last.text or last.preview)
    end
    if help == "" then help = label end

    local topRow: { UiNode } = {
        channelGlyph(kind, selected, 26),
        text(asString(channel.name or "channel"), {
            size = 12,
            weight = "medium",
            color = if selected then "text-strong" else "text-base",
            grow = 1,
            shrink = true,
            minW = 0,
            truncate = true,
        }),
    }
    if last ~= nil then
        table.insert(topRow, text(shortRelative(last.ts), {
            size = 9,
            color = "text-weaker",
            tabular = true,
            noWrap = true,
        }))
    end

    local cardContent: { UiNode } = {
        ui.row({ w = "full", align = "center", gap = 7 }, topRow),
    }
    if topic ~= "" then
        table.insert(cardContent, ui.text(topic, {
            size = 10,
            color = "text-weak",
            wrap = false,
            noWrap = true,
            truncate = true,
            help = channel.topic,
        }))
    end
    table.insert(cardContent, ui.text(preview, {
        size = 10,
        color = "text-weaker",
        noWrap = true,
        truncate = true,
    }))
    table.insert(cardContent, ui.row({ w = "full", align = "center", gap = 6, pt = 1 }, {
        text(tostring(entry.active) .. "/" .. tostring(entry.total), {
            size = 10,
            weight = "medium",
            color = if entry.active > 0 then "status-success" else "text-weaker",
            tabular = true,
            noWrap = true,
            help = tostring(entry.active) .. " active of " .. tostring(entry.total) .. " members",
        }),
        ui.spacer({ grow = 1, minW = 4 }),
        avatarStack(activeMembers, entry.active),
    }))

    local children: { UiNode } = {
        ui.box({
            w = 3,
            minW = 3,
            h = "full",
            fill = if selected then "accent" else nil,
        }),
        ui.col({ grow = 1, shrink = true, minW = 0, gap = 3, py = 7, pr = 9, pl = 8 }, cardContent),
    }

    return ui.row({
        key = "channel-" .. entry.key,
        w = "full",
        align = "stretch",
        gap = 0,
        radius = 8,
        fill = if selected then "surface-selected" else nil,
        hover = if selected then nil else "surface-hover",
        border = if selected then "border-strong" else nil,
        borderWidth = if selected then 1 else nil,
        clip = true,
        role = "button",
        label = label,
        help = help,
        selected = selected,
        onPress = v:Handler(function()
            env.selectChannel(entry.key)
        end),
    }, children)
end

local function cardsFor(env: any, v: View, entries: { any }): { UiNode }
    local out: { UiNode } = {}
    for _, entry in ipairs(entries) do
        table.insert(out, channelCard(env, v, entry))
    end
    return out
end

local function noChannels(): UiNode
    return ui.col({
        w = "full",
        gap = 6,
        pad = 14,
        mt = 6,
        radius = 8,
        fill = "surface-1",
        border = "border-weak",
        borderWidth = 1,
    }, {
        text("No channels yet", { size = 12, weight = "semibold", color = "text-strong" }),
        ui.text(
            "Create or join one with the agentmessage tools. It will appear here; the lounge only reads channels.",
            { size = 11, color = "text-weak", wrap = true }
        ),
    })
end

local function noSearchResults(env: any, v: View): UiNode
    local query = env.query()
    return ui.col({
        w = "full",
        gap = 7,
        pad = 14,
        mt = 6,
        radius = 8,
        fill = "surface-1",
        border = "border-weak",
        borderWidth = 1,
    }, {
        text("No channels match", { size = 12, weight = "semibold", color = "text-strong" }),
        ui.text(
            "Nothing matches \"" .. shortText(query, 42) .. "\". Search channel names, topics and member titles.",
            { size = 11, color = "text-weak", wrap = true }
        ),
        ui.button({
            text = "Clear search",
            size = "small",
            variant = "neutral",
            onPress = v:Handler(function() env.clearSearch() end),
        }),
    })
end

local function sidebarPane(env: any, v: View): UiNode
    local query = env.query()
    local all = env.channels()
    local entries: { any } = {}
    for _, channel in ipairs(all) do
        if env.matchesSearch(channel) then
            table.insert(entries, {
                channel = channel,
                key = env.channelKey(channel),
                active = env.activeCount(channel),
                total = env.totalCount(channel),
                last = env.lastMessage(channel),
            })
        end
    end
    table.sort(entries, function(a: any, b: any): boolean
        local at = if a.last ~= nil then tonumber(a.last.ts) or 0 else 0
        local bt = if b.last ~= nil then tonumber(b.last.ts) or 0 else 0
        if at ~= bt then return at > bt end
        if a.active ~= b.active then return a.active > b.active end
        return string.lower(asString(a.channel.name)) < string.lower(asString(b.channel.name))
    end)

    local talking: { any } = {}
    local groups: { any } = {}
    local rooms: { any } = {}
    for _, entry in ipairs(entries) do
        local kind = env.channelKind(entry.channel)
        if entry.active > 0 then
            table.insert(talking, entry)
        elseif kind == "group" then
            table.insert(groups, entry)
        else
            table.insert(rooms, entry)
        end
    end

    local children: { UiNode } = {
        ui.row({ w = "full", align = "center", gap = 6, px = 4, pt = 4, pb = 2 }, {
            text("Browse", { size = 10, weight = "semibold", color = "text-weaker", noWrap = true }),
            ui.spacer({ grow = 1 }),
            text(if query ~= "" then plural(#entries, "match") else plural(#all, "channel"), {
                size = 10,
                color = "text-weaker",
                noWrap = true,
            }),
        }),
    }

    if #all == 0 then
        table.insert(children, noChannels())
    elseif #entries == 0 then
        table.insert(children, noSearchResults(env, v))
    else
        if #talking > 0 or query == "" then
            table.insert(children, sectionLabel("Talking now", #talking, true))
            if #talking == 0 then
                table.insert(children, ui.row({ w = "full", align = "center", gap = 6, px = 8, py = 6 }, {
                    statusDot("text-weaker", 6),
                    text("No one is talking right now", { size = 11, color = "text-weaker", noWrap = true }),
                }))
            else
                for _, node in ipairs(cardsFor(env, v, talking)) do table.insert(children, node) end
            end
        end
        if #groups > 0 then
            table.insert(children, sectionLabel("Channels", #groups, false))
            for _, node in ipairs(cardsFor(env, v, groups)) do table.insert(children, node) end
        end
        if #rooms > 0 then
            table.insert(children, sectionLabel("Project rooms", #rooms, false))
            for _, node in ipairs(cardsFor(env, v, rooms)) do table.insert(children, node) end
        end
        table.insert(children, ui.col({ w = "full", gap = 3, pt = 12, px = 4 }, {
            ui.divider({ w = "full" }),
            text("Read-only lounge", { size = 10, weight = "medium", color = "text-weaker" }),
            ui.text("Send with agentmessage_send from a session.", {
                size = 10,
                color = "text-weaker",
                wrap = true,
            }),
        }))
    end

    return ui.col({
        key = "channel-sidebar",
        w = "full",
        h = "full",
        minH = 0,
        gap = 3,
        px = 8,
        pb = 16,
        scrollY = true,
    }, children)
end

local CONNECTION_LABEL: { [string]: string } = {
    live = "Live",
    reconnecting = "Reconnecting",
    offline = "Offline",
}

local CONNECTION_COLOR: { [string]: string } = {
    live = "status-success",
    reconnecting = "status-warning",
    offline = "status-danger",
}

local function connectionPill(env: any): UiNode
    local connection = env.connection()
    local state = asString(connection.state)
    local label = CONNECTION_LABEL[state] or "Reconnecting"
    local color = CONNECTION_COLOR[state] or "status-warning"
    local detail = asString(connection.detail)
    if detail == "" then detail = "Reading the agentmessage.lounge snapshot RPC." end
    return ui.row({
        align = "center",
        gap = 5,
        px = 7,
        py = 3,
        radius = 10,
        fill = "surface-1",
        border = "border-weak",
        borderWidth = 1,
        help = detail,
        label = "Connection: " .. label,
    }, {
        statusDot(color, 6),
        text(label, {
            size = 10,
            weight = "medium",
            color = color,
            noWrap = true,
        }),
    })
end

local function activePill(active: number): UiNode
    return ui.row({
        align = "center",
        gap = 4,
        px = 7,
        py = 3,
        radius = 10,
        fill = "surface-1",
        border = "border-weak",
        borderWidth = 1,
        help = plural(active, "agent") .. " talking right now",
    }, {
        statusDot(if active > 0 then "status-success" else "text-weaker", 6),
        text(tostring(active) .. " active", {
            size = 10,
            weight = "medium",
            color = if active > 0 then "status-success" else "text-weaker",
            noWrap = true,
        }),
    })
end

local function header(env: any, v: View): UiNode
    local all = env.channels()
    local shown = 0
    for _, channel in ipairs(all) do
        if env.matchesSearch(channel) then shown += 1 end
    end
    local query = env.query()
    local active = env.globalActive()
    local countLabel = if query ~= ""
        then tostring(shown) .. " of " .. tostring(#all) .. " channels"
        else plural(#all, "channel")

    local top: { UiNode } = {
        ui.box({
            w = 32,
            h = 32,
            minW = 32,
            minH = 32,
            radius = 8,
            fill = "accent",
            center = true,
        }, {
            text("AL", { size = 11, weight = "semibold", color = "text-on-accent", noWrap = true }),
        }),
        ui.col({ grow = 1, shrink = true, minW = 110, gap = 0 }, {
            text("Agent Lounge", { size = 15, weight = "semibold", color = "text-strong", noWrap = true }),
            text("Read-only channel mirror", {
                size = 10,
                color = "text-weaker",
                truncate = true,
            }),
        }),
        connectionPill(env),
        activePill(active),
        text(relativeUpdated(env.lastUpdated()), {
            size = 10,
            color = "text-weaker",
            noWrap = true,
            tabular = true,
        }),
        ui.button({
            text = "Refresh",
            size = "small",
            variant = "ghost",
            loading = env.state.loading,
            help = "Fetch a fresh snapshot now",
            onPress = v:Handler(function() env.refresh() end),
        }),
    }

    local bottom: { UiNode } = {
        ui.field({
            key = "channel-search",
            editor = env.searchEditor,
            placeholder = "Search channels, topics, members…",
            size = "small",
            icon = "search",
            clearable = query ~= "",
            label = "Search channels",
            help = "Filter by channel name, topic or member title",
            w = 300,
            grow = 1,
            shrink = true,
            minW = 140,
            maxW = 430,
        }),
        text(countLabel, { size = 10, color = "text-weaker", noWrap = true }),
        ui.spacer({ grow = 1, minW = 4 }),
        text("Read-only", { size = 10, color = "text-weaker", noWrap = true }),
    }

    return ui.col({
        w = "full",
        gap = 8,
        px = 16,
        pt = 11,
        pb = 8,
        fill = "bg-weak",
    }, {
        ui.row({ w = "full", align = "center", gap = 8, wrap = true }, top),
        ui.row({ w = "full", align = "center", gap = 8, wrap = true }, bottom),
        ui.divider({ w = "full" }),
    })
end

local function loadingState(): UiNode
    return ui.col({
        w = "full",
        grow = 1,
        minH = 0,
        center = true,
        gap = 10,
        pad = 24,
    }, {
        ui.loader(),
        text("Loading the lounge…", { size = 13, weight = "medium", color = "text-strong" }),
        text("Reading channels and recent messages.", { size = 11, color = "text-weak" }),
    })
end

local function errorState(env: any, v: View, message: string): UiNode
    return ui.col({
        w = "full",
        maxW = 520,
        gap = 9,
        pad = 18,
        radius = 8,
        fill = "status-danger-bg",
        border = "status-danger",
        borderWidth = 1,
        role = "alert",
        label = "Agent Lounge is unavailable",
    }, {
        ui.row({ align = "center", gap = 7 }, {
            statusDot("status-danger", 8),
            text("Agent Lounge is unavailable", { size = 13, weight = "semibold", color = "status-danger" }),
        }),
        ui.text(message, {
            size = 12,
            color = "status-danger",
            wrap = true,
            selectable = true,
        }),
        ui.button({
            text = "Try again",
            size = "small",
            variant = "neutral",
            w = 120,
            onPress = v:Handler(function() env.refresh() end),
        }),
    })
end

local function reconnectBanner(env: any, v: View, message: string): UiNode
    return ui.row({
        w = "full",
        align = "center",
        gap = 8,
        px = 10,
        py = 7,
        mb = 6,
        radius = 6,
        fill = "status-warning-bg",
        border = "status-warning",
        borderWidth = 1,
        help = message,
    }, {
        statusDot("status-warning", 7),
        text("Reconnecting — showing the last snapshot", {
            size = 11,
            weight = "medium",
            color = "status-warning",
            shrink = true,
            minW = 0,
            grow = 1,
            truncate = true,
        }),
        ui.button({
            text = "Retry",
            size = "small",
            variant = "ghost",
            onPress = v:Handler(function() env.refresh() end),
        }),
    })
end

local function splitBody(env: any, v: View, selected: any?): UiNode
    return ui.row({
        key = "split-body",
        w = "full",
        grow = 1,
        minH = 0,
        gap = 10,
        align = "stretch",
    }, {
        ui.col({
            key = "sidebar-pane",
            w = SIDEBAR_WIDTH,
            shrink = false,
            h = "full",
            minH = 0,
        }, { sidebarPane(env, v) }),
        ui.divider({ vertical = true, h = "full" }),
        transcriptPane(env, v, selected, false),
    })
end

local function narrowBody(env: any, v: View, selected: any?): UiNode
    if env.narrowChat() and selected ~= nil then
        return transcriptPane(env, v, selected, true)
    end
    return sidebarPane(env, v)
end

function view.render(env: any, v: View, props: PanelProps): UiNode?
    local version = table.concat({
        tostring(env.changed:Version()),
        tostring(env.searchEditor:Version()),
        tostring(props.placement),
        tostring(props.sessionId),
        tostring(props.width),
        tostring(props.height),
        tostring(env.query()),
        tostring(env.narrowChat()),
    }, ":")
    return v:Memo("agentlounge-panel", version, function()
        local wide = props.placement ~= "mobile" and props.width >= SPLIT_MIN_WIDTH
        local selected = env.selectedChannel()
        local body: UiNode

        if not env.state.loaded and not env.state.error then
            body = loadingState()
        elseif not env.state.loaded and env.state.error then
            body = ui.col({ w = "full", grow = 1, minH = 0, center = true, pad = 16 }, {
                errorState(env, v, env.state.error),
            })
        else
            local children: { UiNode } = {}
            if env.state.error then
                table.insert(children, reconnectBanner(env, v, env.state.error))
            end
            table.insert(children, if wide then splitBody(env, v, selected) else narrowBody(env, v, selected))
            body = ui.col({ w = "full", grow = 1, minH = 0, gap = 0 }, children)
        end

        return ui.col({
            w = "full",
            h = "full",
            minH = 0,
            fill = "bg-base",
            clip = true,
        }, {
            header(env, v),
            ui.col({
                w = "full",
                grow = 1,
                minH = 0,
                gap = 0,
                px = 12,
                pt = 6,
                pb = 12,
            }, { body }),
        })
    end)
end

return view

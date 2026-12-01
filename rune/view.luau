--!strict
-- The Agent Lounge panel: a read-only, Discord/Slack-style view over the
-- agentmessage.lounge snapshot RPC.
--
-- Layout contract:
--   * a compact two-row header with a brand mark, live/reconnecting/offline
--     status, active agents, the movement count, a relative last-updated label,
--     channel search and a refresh action;
--   * a scrolling sidebar with Live movement, the Agent tree and the
--     Talking now / Channels / Project rooms groups, with rich channel cards,
--     overlapping member stacks and empty states; and
--   * a sticky channel header or direct-message header over a transcript with date
--     separators, grouped consecutive messages, colored initials avatars,
--     ask/answer badges, reply quotes, a jump-to-latest action and a read-only
--     footer.
--
-- Wide placements draw both panes; narrow and mobile placements draw one pane
-- at a time (sidebar, then transcript or direct messages with a back action).
-- Every refresh keeps the signal/Memo architecture: the header, sidebar,
-- individual channel rows and each channel's filtered transcript are memoized
-- separately.
--
-- Everything here reads the snapshot. Sending stays in agentmessage_send.

local ui = require("@opencode/ui")

local view = {}

local SPLIT_MIN_WIDTH = 760
local SIDEBAR_WIDTH = 304
local GROUP_WINDOW_SECONDS = 5 * 60
local STACK_LIMIT = 3
local MESSAGE_MAX_WIDTH = 760
local HEADER_TAGLINE_MIN_WIDTH = 700
local MOVEMENT_LIMIT = 5
local TREE_LIMIT = 40
local TREE_INDENT = 12
local TREE_MAX_DEPTH = 6

local MOVEMENT_DOT: { [string]: string } = {
    joined = "status-success",
    left = "status-danger",
    state = "status-warning",
    tool = "status-info",
    moved = "accent",
}

local MOVEMENT_COLOR: { [string]: string } = {
    joined = "status-success",
    left = "status-danger",
    state = "status-warning",
    tool = "status-info",
    moved = "accent",
}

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

local function isTalking(session: any): boolean
    if type(session) ~= "table" then return false end
    local activity = asString(session.activity)
    if activity == "speaking" or activity == "thinking" or activity == "working" or activity == "waiting" then
        return true
    end
    return session.status == "working"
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

local function chip(label: string, tone: string?): UiNode
    local fill = "surface-2"
    local color = "text-weak"
    if tone == "warning" then
        fill = "status-warning-bg"
        color = "status-warning"
    elseif tone == "success" then
        fill = "status-success-bg"
        color = "status-success"
    elseif tone == "danger" then
        fill = "status-danger-bg"
        color = "status-danger"
    elseif tone == "accent" then
        fill = "accent-subtle"
        color = "accent"
    end
    return ui.row({
        align = "center",
        px = 6,
        py = 1,
        radius = 8,
        fill = fill,
    }, {
        text(label, {
            size = 11,
            weight = "medium",
            color = color,
            noWrap = true,
        }),
    })
end

local function countChip(count: number, color: string?): UiNode
    return ui.row({
        align = "center",
        px = 6,
        py = 1,
        radius = 8,
        fill = "surface-2",
    }, {
        text(tostring(count), {
            size = 11,
            weight = "semibold",
            color = color or "text-weak",
            tabular = true,
            noWrap = true,
        }),
    })
end

local function iconBox(name: string, size: number, selected: boolean?): UiNode
    local fill = if selected then "accent-subtle" else "surface-2"
    local color = if selected then "accent" else "text-weak"
    return ui.box({
        w = size,
        h = size,
        minW = size,
        minH = size,
        radius = math.floor(size * 0.28),
        center = true,
        fill = fill,
    }, {
        ui.icon(name, {
            size = math.max(12, math.floor(size * 0.52)),
            color = color,
        }),
    })
end

local function glyphBox(glyph: string, size: number, selected: boolean?): UiNode
    local fill = if selected then "accent-subtle" else "surface-2"
    local color = if selected then "accent" else "text-weak"
    return ui.box({
        w = size,
        h = size,
        minW = size,
        minH = size,
        radius = math.floor(size * 0.28),
        center = true,
        fill = fill,
    }, {
        text(glyph, {
            size = math.max(12, math.floor(size * 0.55)),
            weight = "semibold",
            color = color,
            noWrap = true,
        }),
    })
end

local function channelIcon(kind: string, selected: boolean, size: number): UiNode
    if kind == "room" then return iconBox("folder", size, selected) end
    return glyphBox("#", size, selected)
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
            size = math.max(11, math.floor(size * 0.38)),
            weight = "semibold",
            color = "avatar-text",
            noWrap = true,
        }),
    })
end

local function avatarStack(activeMembers: { any }, activeTotal: number, size: number?, borderColor: string?): UiNode
    local diameter = size or 20
    if #activeMembers == 0 then
        return text("idle", { size = 11, color = "text-weaker", noWrap = true })
    end
    local shown = math.min(#activeMembers, STACK_LIMIT)
    local children: { UiNode } = {}
    local names: { string } = {}
    for index = 1, shown do
        local session = activeMembers[index]
        local name = sessionName(session)
        table.insert(names, name)
        table.insert(children, avatar(name, diameter, "stack-" .. asString(session.id or index), {
            ml = if index > 1 then -6 else nil,
            border = borderColor or "bg-weak",
            borderWidth = 2,
        }))
    end
    local extra = math.max(0, math.max(activeTotal, #activeMembers) - shown)
    if extra > 0 then
        table.insert(children, ui.box({
            key = "stack-more",
            w = diameter,
            h = diameter,
            minW = diameter,
            minH = diameter,
            radius = math.floor(diameter / 2),
            fill = "surface-3",
            border = borderColor or "bg-weak",
            borderWidth = 2,
            center = true,
            ml = -6,
            label = "+" .. tostring(extra) .. " more active members",
        }, {
            text("+" .. tostring(extra), {
                size = 11,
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

local function sectionLabel(titleText: string, count: number, live: boolean): UiNode
    local children: { UiNode } = {}
    if live then table.insert(children, statusDot("status-success", 6)) end
    table.insert(children, text(titleText, {
        size = 11,
        weight = "semibold",
        color = "text-weaker",
        tracking = 0.2,
        noWrap = true,
    }))
    table.insert(children, countChip(count))
    table.insert(children, ui.box({ grow = 1, h = 1, minW = 8, fill = "border-weak" }))
    return ui.row({ w = "full", align = "center", gap = 6, pt = 10, pb = 4, px = 4 }, children)
end

local function memberDot(session: any): string
    if type(session) ~= "table" then return "text-weaker" end
    local activity = asString(session.activity)
    if activity == "speaking" or activity == "working" then return "status-success" end
    if activity == "thinking" or activity == "waiting" then return "status-warning" end
    if session.status == "working" then return "status-success" end
    return "text-weaker"
end

-- The short human sentence shown next to a movement dot.
local function movementAction(movement: any): string
    if type(movement) ~= "table" then return "moved" end
    local kind = asString(movement.kind)
    if kind == "joined" then return "joined" end
    if kind == "left" then return "left" end
    if kind == "state" then
        local from = asString(movement.from)
        local to = asString(movement.to)
        if from ~= "" and to ~= "" then return from .. " → " .. to end
        if to ~= "" then return to end
        local detail = asString(movement.detail)
        if detail ~= "" then return detail end
        return "state changed"
    end
    if kind == "tool" then
        local tool = asString(movement.tool)
        if tool ~= "" then return "tool " .. tool end
        local detail = asString(movement.detail)
        if detail ~= "" then return detail end
        return "tool"
    end
    if kind == "moved" then return "moved" end
    local detail = asString(movement.detail)
    if detail ~= "" then return detail end
    return if kind ~= "" then kind else "moved"
end

local function movementTitle(env: any, movement: any): string
    if type(movement) ~= "table" then return "Unknown session" end
    local session = env.sessionByID(asString(movement.sessionID))
    if session ~= nil then return sessionName(session) end
    if type(movement.title) == "string" and movement.title ~= "" then return movement.title end
    if type(movement.agent) == "string" and movement.agent ~= "" then return movement.agent end
    local id = asString(movement.sessionID)
    if id ~= "" then return shortID(id) end
    return "Unknown session"
end

local function movementRow(env: any, v: View, movement: any, index: number): UiNode
    if type(movement) ~= "table" then
        return ui.col({ w = "full", gap = 2 }, {})
    end
    local kind = asString(movement.kind)
    local session = env.sessionByID(asString(movement.sessionID))
    local selected = session ~= nil and asString(env.state.agentID) == asString(session.id)
    local title = movementTitle(env, movement)
    local onPress: any = nil
    if session ~= nil then
        local target = asString(session.id)
        onPress = v:Handler(function() env.selectAgent(target) end)
    end
    local children: { UiNode } = {
        statusDot(MOVEMENT_DOT[kind] or "text-weaker", 6),
        text(title, {
            size = 11,
            weight = if selected then "medium" else nil,
            color = if selected then "text-strong" else "text-weak",
            truncate = true,
            shrink = true,
            minW = 0,
            grow = 1,
            help = title,
        }),
        text(movementAction(movement), {
            size = 11,
            color = MOVEMENT_COLOR[kind] or "text-weaker",
            noWrap = true,
            maxW = 150,
            truncate = true,
        }),
    }
    local time = clock(movement.ts)
    if time ~= "" then
        table.insert(children, text(time, {
            size = 11,
            color = "text-weaker",
            mono = true,
            tabular = true,
            noWrap = true,
        }))
    end
    return ui.row({
        key = "movement-" .. asString(movement.id or index),
        w = "full",
        align = "center",
        gap = 6,
        py = 3,
        px = 4,
        radius = 5,
        fill = if selected then "accent-subtle" else nil,
        border = if selected then "border-strong" else nil,
        borderWidth = if selected then 1 else nil,
        hover = "surface-hover",
        role = if session ~= nil then "button" else nil,
        label = if session ~= nil then title else nil,
        help = if asString(movement.detail) ~= "" then asString(movement.detail) else title,
        focusable = session ~= nil,
        onPress = onPress,
    }, children)
end

local function movementSection(env: any, v: View): UiNode
    local list = env.movements()
    local shown = math.min(#list, MOVEMENT_LIMIT)
    local children: { UiNode } = { sectionLabel("Live movement", #list, true) }
    if shown == 0 then
        table.insert(children, ui.text("No movement yet", {
            size = 11,
            color = "text-weaker",
            px = 4,
            py = 2,
        }))
    else
        for index = 1, shown do
            table.insert(children, movementRow(env, v, list[index], index))
        end
    end
    return ui.col({ w = "full", gap = 1 }, children)
end

local function agentTreeRow(env: any, v: View, row: any, index: number): UiNode
    local session = if type(row) == "table" then row.session else nil
    if type(session) ~= "table" then
        return ui.col({ w = "full", gap = 2 }, {})
    end
    local depth = math.max(0, math.min(TREE_MAX_DEPTH, math.floor(tonumber(row.depth) or 0)))
    local id = asString(session.id)
    local selected = id ~= "" and asString(env.state.agentID) == id
    local title = sessionName(session)
    local children: { UiNode } = {}
    if depth > 0 then
        local indent = depth * TREE_INDENT
        table.insert(children, ui.box({ w = indent, minW = indent, h = 1 }))
    end
    table.insert(children, statusDot(memberDot(session), 6))
    table.insert(children, text(title, {
        size = 11,
        weight = if selected then "medium" else nil,
        color = if selected or isTalking(session) then "text-strong" else "text-weak",
        truncate = true,
        shrink = true,
        minW = 0,
        grow = 1,
        help = title,
    }))
    local agent = asString(session.agent)
    if agent ~= "" then
        table.insert(children, text(agent, {
            size = 11,
            color = "text-weaker",
            truncate = true,
            shrink = true,
            minW = 0,
            maxW = 96,
        }))
    end
    local tool = asString(session.tool)
    if tool ~= "" then
        table.insert(children, chip(tool))
    end
    return ui.row({
        key = "agent-" .. (if id ~= "" then id else tostring(index)),
        w = "full",
        align = "center",
        gap = 6,
        py = 3,
        px = 4,
        radius = 5,
        fill = if selected then "accent-subtle" else nil,
        border = if selected then "border-strong" else nil,
        borderWidth = if selected then 1 else nil,
        hover = "surface-hover",
        role = "button",
        label = title,
        help = title,
        focusable = true,
        onPress = v:Handler(function() env.selectAgent(id) end),
    }, children)
end

local function agentTreeSection(env: any, v: View): UiNode
    local rows = env.agentTree()
    local shown = math.min(#rows, TREE_LIMIT)
    local children: { UiNode } = { sectionLabel("Agent tree", #rows, false) }
    if shown == 0 then
        table.insert(children, ui.text("No agents yet", {
            size = 11,
            color = "text-weaker",
            px = 4,
            py = 2,
        }))
    else
        for index = 1, shown do
            table.insert(children, agentTreeRow(env, v, rows[index], index))
        end
        if #rows > shown then
            table.insert(children, ui.text("+ " .. tostring(#rows - shown) .. " more agents", {
                size = 11,
                color = "text-weaker",
                px = 4,
                py = 2,
            }))
        end
    end
    return ui.col({ w = "full", gap = 1 }, children)
end

local function kindChip(kind: string): UiNode
    return chip(if kind == "room" then "Project room" else "Group", if kind == "room" then "accent" else nil)
end

local function memberKindChip(message: any): UiNode?
    if type(message) ~= "table" then return nil end
    if message.kind == "ask" then return chip("ask", "warning") end
    if message.kind == "answer" then return chip("answer", "success") end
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
        ui.text(who .. ": \"" .. snippet .. "\"", {
            size = 11,
            color = if original ~= nil then "text-weak" else "status-warning",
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
        gap = 5,
        pl = 6,
        pr = 6,
        py = 3,
        radius = 5,
        fill = "surface-1",
        clip = true,
    }, children)
end

local function dateSeparator(label: string): UiNode
    return ui.row({ w = "full", align = "center", gap = 8, py = 10, px = 8 }, {
        ui.box({ grow = 1, h = 1, fill = "border-weak" }),
        text(label, {
            size = 11,
            weight = "semibold",
            color = "text-weaker",
            noWrap = true,
        }),
        ui.box({ grow = 1, h = 1, fill = "border-weak" }),
    })
end

local function messageBody(value: any): UiNode
    return ui.text(asString(value), {
        size = 13,
        color = "text-base",
        wrap = true,
        selectable = true,
        lineHeight = 20,
        maxW = MESSAGE_MAX_WIDTH,
    })
end

local function groupedMessage(message: any, kindChip: UiNode?, quote: UiNode?, key: string, timeText: string): UiNode
    local content: { UiNode } = {}
    if kindChip ~= nil or quote ~= nil then
        local meta: { UiNode } = {}
        if kindChip ~= nil then table.insert(meta, kindChip) end
        if #meta > 0 then
            table.insert(content, ui.row({ align = "center", gap = 5, pt = 2 }, meta))
        end
        if quote ~= nil then table.insert(content, quote) end
    end
    table.insert(content, messageBody(message.text or message.preview))
    return ui.row({
        key = key,
        w = "full",
        align = "start",
        gap = 10,
        px = 8,
        py = 3,
        radius = 6,
        hover = "surface-hover",
    }, {
        ui.col({ w = 34, minW = 34, align = "end", pt = 1 }, {
            text(timeText, {
                size = 11,
                color = "text-weaker",
                tabular = true,
                noWrap = true,
            }),
        }),
        ui.col({ grow = 1, shrink = true, minW = 0, gap = 3 }, content),
    })
end

local function messageBlock(env: any, v: View, message: any, grouped: boolean, byID: { [string]: any }, index: number): UiNode
    local name = fromLabel(message.from)
    local agent = ""
    if type(message.from) == "table" then agent = asString(message.from.agent) end
    local key = "message-" .. asString(message.id or index)
    local kindChip = memberKindChip(message)
    local quote = replyQuote(message.replyTo, byID)
    local timeText = clock(message.ts)

    if grouped then
        return groupedMessage(message, kindChip, quote, key, timeText)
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
            size = 11,
            color = "text-weaker",
            noWrap = true,
        }))
    end
    if kindChip ~= nil then table.insert(headerChildren, kindChip) end
    table.insert(headerChildren, ui.spacer({ grow = 1, minW = 6 }))
    if timeText ~= "" then
        table.insert(headerChildren, text(timeText, {
            size = 11,
            color = "text-weaker",
            mono = true,
            tabular = true,
            noWrap = true,
        }))
    end

    local content: { UiNode } = {
        ui.row({ w = "full", align = "center", gap = 6, wrap = true }, headerChildren),
    }
    if quote ~= nil then table.insert(content, quote) end
    table.insert(content, messageBody(message.text or message.preview))

    return ui.row({
        key = key,
        w = "full",
        align = "start",
        gap = 10,
        px = 8,
        py = 6,
        radius = 8,
        hover = "surface-hover",
    }, {
        avatar(name, 34, "avatar-" .. asString(message.id or index)),
        ui.col({ grow = 1, shrink = true, minW = 0, gap = 3 }, content),
    })
end

local function channelHeader(env: any, v: View, channel: any, narrow: boolean): UiNode
    local active = env.activeCount(channel)
    local total = env.totalCount(channel)
    local kind = env.channelKind(channel)
    local topic = asString(channel.topic)

    local top: { UiNode } = {}
    if narrow then
        table.insert(top, ui.button({
            key = "back-to-channels",
            text = "Channels",
            icon = "chevron-left",
            size = "small",
            variant = "ghost",
            help = "Back to the channel list",
            label = "Back to channels",
            onPress = v:Handler(function() env.backToList() end),
        }))
    end
    table.insert(top, channelIcon(kind, true, 30))
    table.insert(top, ui.col({ grow = 1, shrink = true, minW = 0, gap = 1 }, {
        ui.row({ w = "full", align = "center", gap = 6, wrap = true }, {
            ui.text(asString(channel.name or "channel"), {
                size = 16,
                weight = "semibold",
                color = "text-strong",
                truncate = true,
                shrink = true,
                minW = 0,
                maxW = 360,
                help = asString(channel.name),
            }),
            kindChip(kind),
        }),
        ui.text(shortText(topic, 160), {
            size = 11,
            color = "text-weak",
            truncate = true,
            shrink = true,
            minW = 0,
            help = if topic ~= "" then topic else "No topic set for this channel.",
        }),
    }))
    table.insert(top, ui.row({ align = "center", gap = 5 }, {
        statusDot(if active > 0 then "status-success" else "text-weaker", 7),
        text(tostring(active) .. " active", {
            size = 11,
            weight = "medium",
            color = if active > 0 then "status-success" else "text-weaker",
            noWrap = true,
        }),
    }))
    table.insert(top, text(plural(total, "member"), {
        size = 11,
        color = "text-weaker",
        noWrap = true,
    }))

    return ui.col({
        key = "channel-header",
        w = "full",
        gap = 6,
        px = 14,
        pt = 10,
        pb = 8,
        fill = "bg-weak",
    }, {
        ui.row({ w = "full", align = "center", gap = 8, wrap = true }, top),
        ui.divider({ w = "full", mt = 2 }),
    })
end

local function channelFooter(env: any, v: View, channel: any): UiNode
    local messages = env.messages(channel)
    return ui.row({
        key = "transcript-footer",
        w = "full",
        align = "center",
        gap = 8,
        px = 14,
        py = 7,
        fill = "bg-weak",
    }, {
        ui.row({ align = "center", gap = 5, shrink = true, minW = 0 }, {
            statusDot("text-weaker", 6),
            text(plural(#messages, "message") .. " · read-only snapshot", {
                size = 11,
                color = "text-weaker",
                noWrap = true,
                truncate = true,
                help = "The lounge mirrors agentmessage.lounge. Send with agentmessage_send from a session.",
            }),
        }),
        ui.spacer({ grow = 1, minW = 4 }),
        ui.button({
            key = "jump-latest",
            text = "Jump to latest",
            size = "small",
            variant = "ghost",
            disabled = #messages == 0,
            help = "Scroll the transcript to the newest message",
            onPress = v:Handler(function() env.jumpToLatest() end),
        }),
    })
end

local function emptyPanel(mark: UiNode, titleText: string, guidance: string, actions: { UiNode }?): UiNode
    local children: { UiNode } = {
        mark,
        text(titleText, { size = 14, weight = "semibold", color = "text-strong", textAlign = "center" }),
        ui.text(guidance, {
            size = 12,
            color = "text-weak",
            wrap = true,
            textAlign = "center",
        }),
    }
    if actions ~= nil and #actions > 0 then
        table.insert(children, ui.row({ align = "center", gap = 8, wrap = true, pt = 2 }, actions))
    end
    return ui.col({
        w = "full",
        maxW = 460,
        grow = 1,
        minH = 0,
        center = true,
        gap = 10,
        pad = 26,
    }, children)
end

local function channelMark(kind: string, selected: boolean?): UiNode
    local size = 48
    return ui.box({
        w = size,
        h = size,
        minW = size,
        minH = size,
        radius = 14,
        fill = if selected then "accent-subtle" else "surface-2",
        center = true,
    }, {
        (if kind == "room"
            then ui.icon("folder", {
                size = 22,
                color = if selected then "accent" else "text-weak",
            })
            else text("#", {
                size = 24,
                weight = "semibold",
                color = if selected then "accent" else "text-weak",
                noWrap = true,
            })),
    })
end

local function emptyTranscript(env: any, channel: any): UiNode
    local activeMembers = env.members(channel)
    local kind = env.channelKind(channel)
    local children: { UiNode } = {}
    if #activeMembers > 0 then
        table.insert(children, avatarStack(activeMembers, #activeMembers, 24, "bg-base"))
    end
    return emptyPanel(
        channelMark(kind, false),
        "No messages yet",
        "When members talk in this " .. (if kind == "room" then "project room." else "channel."),
        {
            chip("Read-only", "accent"),
            ui.text("Send with agentmessage_send.", {
                size = 11,
                color = "text-weaker",
                noWrap = true,
            }),
        }
    )
end

local function emptySelection(): UiNode
    return emptyPanel(
        ui.box({
            w = 48,
            h = 48,
            minW = 48,
            minH = 48,
            radius = 14,
            fill = "accent",
            center = true,
        }, {
            text("AL", { size = 13, weight = "semibold", color = "text-on-accent", noWrap = true }),
        }),
        "Select a channel",
        "Choose a channel in the lounge list to read its transcript. The panel only mirrors the snapshot.",
        {
            chip("Read-only", "accent"),
        }
    )
end

local function directHeader(env: any, v: View, agent: any, narrow: boolean): UiNode
    local title = sessionName(agent)
    local directory = asString(agent.directory)
    local activity = asString(agent.activity)
    local tool = asString(agent.tool)

    local top: { UiNode } = {}
    if narrow then
        table.insert(top, ui.button({
            key = "back-to-channels",
            text = "Channels",
            icon = "chevron-left",
            size = "small",
            variant = "ghost",
            help = "Back to the channel list",
            label = "Back to channels",
            onPress = v:Handler(function() env.backToList() end),
        }))
    end
    table.insert(top, avatar(title, 30, "direct-" .. asString(agent.id)))
    table.insert(top, ui.col({ grow = 1, shrink = true, minW = 0, gap = 1 }, {
        ui.text("Direct · " .. title, {
            size = 15,
            weight = "semibold",
            color = "text-strong",
            wrap = true,
            maxW = 520,
            help = title,
        }),
        ui.text(if directory ~= "" then directory else "unknown directory", {
            size = 11,
            color = "text-weak",
            mono = true,
            truncate = true,
            shrink = true,
            minW = 0,
            help = if directory ~= "" then directory else nil,
        }),
    }))
    table.insert(top, ui.spacer({ grow = 1, minW = 4 }))
    table.insert(top, ui.button({
        key = "back-to-channel",
        text = "Back to channel",
        size = "small",
        variant = "ghost",
        help = "Return to the selected channel transcript",
        onPress = v:Handler(function() env.selectChannel(env.selectedChannelID() or "") end),
    }))

    local meta: { UiNode } = {
        ui.row({ align = "center", gap = 5 }, {
            statusDot(memberDot(agent), 7),
            text(if activity ~= "" then activity else "offline", {
                size = 11,
                weight = "medium",
                color = if isTalking(agent) then "status-success" else "text-weaker",
                noWrap = true,
            }),
        }),
    }
    if tool ~= "" then table.insert(meta, chip("tool " .. tool)) end
    local seen = clock(agent.lastSeen)
    if seen ~= "" then
        table.insert(meta, text("seen " .. seen, { size = 11, color = "text-weaker", noWrap = true }))
    end

    return ui.col({
        key = "direct-header",
        w = "full",
        gap = 6,
        px = 14,
        pt = 10,
        pb = 8,
        fill = "bg-weak",
    }, {
        ui.row({ w = "full", align = "center", gap = 8, wrap = true }, top),
        ui.row({ w = "full", align = "center", gap = 6, wrap = true }, meta),
        ui.divider({ w = "full", mt = 2 }),
    })
end

local function emptyDirect(agent: any): UiNode
    local title = sessionName(agent)
    return emptyPanel(
        avatar(title, 48, "direct-empty-" .. asString(agent.id)),
        "No direct messages with this agent yet",
        "Direct messages between this session and " .. title .. " appear here. Read-only: send with agentmessage_send.",
        { chip("Read-only", "accent") }
    )
end

local function directBody(env: any, v: View, agent: any, narrow: boolean): UiNode
    local title = sessionName(agent)
    local messages = env.directMessages(asString(agent.id))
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
        body = emptyDirect(agent)
    else
        body = ui.col({
            key = "direct-scroll-" .. asString(agent.id),
            w = "full",
            grow = 1,
            minH = 0,
            gap = 2,
            px = 4,
            pb = 12,
            scrollY = true,
            stickBottom = true,
        }, items)
    end

    return ui.col({
        key = "direct-" .. asString(agent.id),
        w = "full",
        h = "full",
        grow = 1,
        shrink = true,
        minW = 0,
        minH = 0,
        gap = 0,
        fill = "bg-base",
        radius = 10,
        border = "border-weak",
        borderWidth = 1,
        clip = true,
        role = "region",
        label = "Direct messages with " .. title,
    }, {
        directHeader(env, v, agent, narrow),
        body,
        ui.row({
            key = "direct-footer",
            w = "full",
            align = "center",
            gap = 8,
            px = 14,
            py = 7,
            fill = "bg-weak",
        }, {
            ui.row({ align = "center", gap = 5, shrink = true, minW = 0 }, {
                statusDot("text-weaker", 6),
                text(plural(#messages, "message") .. " with " .. title .. " · read-only snapshot", {
                    size = 11,
                    color = "text-weaker",
                    noWrap = true,
                    truncate = true,
                    help = "The lounge mirrors agentmessage.lounge. Send with agentmessage_send from a session.",
                }),
            }),
        }),
    })
end

local function directPane(env: any, v: View, agent: any?, narrow: boolean): UiNode
    if agent == nil then return emptySelection() end
    return directBody(env, v, agent, narrow)
end

local function transcriptBody(env: any, v: View, channel: any, narrow: boolean): UiNode
    local channelKey = env.channelKey(channel)
    local messages = env.messages(channel)
    local jumpSeq = env.jumpSeq()
    local visibleSignature = tostring(#messages) .. ":" .. asString(messages[1] and messages[1].id) .. ":" .. asString(messages[#messages] and messages[#messages].id) .. ":" .. asString(messages[#messages] and messages[#messages].ts)
    local activeSignature = asString(channel.active) .. ":" .. table.concat(channel.activeMemberIDs or {}, ",")
    local memberSignature = table.concat(channel.memberIDs or {}, ",")
    local version = table.concat({
        channelKey,
        asString(channel.name),
        asString(channel.topic),
        tostring(env.activeCount(channel)),
        tostring(env.totalCount(channel)),
        activeSignature,
        memberSignature,
        visibleSignature,
        tostring(env.allMessages and #env.allMessages() or 0),
        tostring(jumpSeq),
        tostring(narrow),
        dateKey(os.time()),
    }, ":")

    return v:Memo("lounge-transcript", version, function()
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
                key = "transcript-scroll-" .. tostring(jumpSeq),
                w = "full",
                grow = 1,
                minH = 0,
                gap = 2,
                px = 4,
                pb = 12,
                scrollY = true,
                stickBottom = true,
            }, items)
        end

        return ui.col({
            key = "transcript-" .. channelKey,
            w = "full",
            h = "full",
            grow = 1,
            shrink = true,
            minW = 0,
            minH = 0,
            gap = 0,
            fill = "bg-base",
            radius = 10,
            border = "border-weak",
            borderWidth = 1,
            clip = true,
            role = "region",
            label = "Transcript for " .. asString(channel.name),
        }, {
            channelHeader(env, v, channel, narrow),
            body,
            channelFooter(env, v, channel),
        })
    end)
end

local function transcriptPane(env: any, v: View, channel: any?, narrow: boolean): UiNode
    if channel == nil then
        return ui.col({
            key = "transcript-empty",
            w = "full",
            h = "full",
            grow = 1,
            shrink = true,
            minW = 0,
            minH = 0,
            fill = "bg-base",
            radius = 10,
            border = "border-weak",
            borderWidth = 1,
            clip = true,
        }, { emptySelection() })
    end
    return transcriptBody(env, v, channel, narrow)
end

local function channelVersion(entry: any, selected: boolean): string
    local last = entry.last
    local memberNames: { string } = {}
    for _, session in ipairs(entry.members) do
        table.insert(memberNames, sessionName(session))
    end
    local searchNames: { string } = {}
    for _, session in ipairs(entry.searchMembers or {}) do
        table.insert(searchNames, sessionName(session))
    end
    return table.concat({
        entry.key,
        entry.kind,
        entry.name,
        entry.topic,
        tostring(entry.active),
        tostring(entry.total),
        tostring(selected),
        if last ~= nil then asString(last.id) else "",
        if last ~= nil then asString(last.ts) else "",
        if last ~= nil then shortText(last.text or last.preview, 96) else "",
        table.concat(memberNames, "/"),
        table.concat(searchNames, "/"),
    }, "|")
end

local function channelCard(env: any, v: View, entry: any, selected: boolean): any
    local channel = entry.channel
    local kind = entry.kind
    local topic = shortText(entry.topic, 88)
    if topic == "" then
        topic = if kind == "room" then shortText(channel.directory, 88) else "No topic yet"
    end
    local last = entry.last
    local preview = "No messages yet"
    if last ~= nil then
        preview = fromLabel(last.from) .. ": " .. shortText(last.text or last.preview, 74)
    end
    local label = (if kind == "room" then "Project room " else "Channel #") .. entry.name
        .. ", " .. tostring(entry.active) .. " active of " .. tostring(entry.total) .. " members"
    local help = entry.topic
    if last ~= nil then
        help = (if help ~= "" then help .. " — " else "") .. oneLine(last.text or last.preview)
    end
    if help == "" then help = label end

    local children: { UiNode } = {
        ui.box({
            w = 3,
            minW = 3,
            h = "full",
            fill = if selected then "accent" else nil,
        }),
        ui.col({ grow = 1, shrink = true, minW = 0, gap = 3, py = 7, pr = 9, pl = if selected then 7 else 8 }, {
            ui.row({ w = "full", align = "center", gap = 7 }, {
                channelIcon(kind, selected, 26),
                text(entry.name, {
                    size = 13,
                    weight = "semibold",
                    color = if selected then "text-strong" else "text-base",
                    grow = 1,
                    shrink = true,
                    minW = 0,
                    truncate = true,
                    help = entry.name,
                }),
                if last ~= nil then text(shortRelative(last.ts), {
                    size = 11,
                    color = "text-weaker",
                    tabular = true,
                    noWrap = true,
                }) else nil,
            }),
            ui.text(topic, {
                size = 11,
                color = "text-weak",
                noWrap = true,
                truncate = true,
                help = if entry.topic ~= "" then entry.topic else topic,
            }),
            ui.text(preview, {
                size = 11,
                color = "text-weaker",
                noWrap = true,
                truncate = true,
                help = if last ~= nil then oneLine(last.text or last.preview) else preview,
            }),
            ui.row({ w = "full", align = "center", gap = 5, pt = 1 }, {
                statusDot(if entry.active > 0 then "status-success" else "text-weaker", 6),
                text(tostring(entry.active) .. "/" .. tostring(entry.total), {
                    size = 11,
                    weight = "medium",
                    color = if entry.active > 0 then "status-success" else "text-weaker",
                    tabular = true,
                    noWrap = true,
                    help = tostring(entry.active) .. " active of " .. tostring(entry.total) .. " members",
                }),
                ui.spacer({ grow = 1, minW = 4 }),
                avatarStack(entry.members, entry.active, 20, if selected then "bg-base" else "bg-weak"),
            }),
        }),
    }

    return ui.row({
        key = "channel-" .. entry.key,
        w = "full",
        align = "stretch",
        gap = 0,
        radius = 8,
        fill = if selected then "accent-subtle" else "surface-1",
        border = if selected then "border-strong" else "border-weak",
        borderWidth = 1,
        hover = if selected then nil else "surface-hover",
        clip = true,
        focusable = true,
        role = "button",
        label = label,
        help = help,
        selected = selected,
        onPress = v:Handler(function()
            env.selectChannel(entry.key)
        end),
    }, children)
end

local function entriesFor(env: any): { any }
    local entries: { any } = {}
    for _, channel in ipairs(env.channels()) do
        if env.matchesSearch(channel) then
            table.insert(entries, {
                channel = channel,
                key = env.channelKey(channel),
                kind = env.channelKind(channel),
                name = asString(channel.name or "channel"),
                topic = asString(channel.topic),
                active = env.activeCount(channel),
                total = env.totalCount(channel),
                last = env.lastMessage(channel),
                members = env.members(channel),
                searchMembers = env.allMembers(channel),
            })
        end
    end
    table.sort(entries, function(a: any, b: any): boolean
        local at = if a.last ~= nil then tonumber(a.last.ts) or 0 else 0
        local bt = if b.last ~= nil then tonumber(b.last.ts) or 0 else 0
        if at ~= bt then return at > bt end
        if a.active ~= b.active then return a.active > b.active end
        return string.lower(a.name) < string.lower(b.name)
    end)
    return entries
end

local function cardsFor(env: any, v: View, entries: { any }): { UiNode }
    local selectedID = env.selectedChannelID()
    return ui.each(
        entries,
        function(entry: any): string return entry.key end,
        function(entry: any): string return channelVersion(entry, selectedID == entry.key) end,
        function(entry: any): UiNode return channelCard(env, v, entry, selectedID == entry.key) end
    )
end

local function quietCard(): UiNode
    return ui.col({
        w = "full",
        gap = 4,
        px = 10,
        py = 8,
        radius = 8,
        fill = "surface-1",
        border = "border-weak",
        borderWidth = 1,
    }, {
        ui.row({ align = "center", gap = 6 }, {
            statusDot("status-info", 6),
            text("All quiet", { size = 11, weight = "medium", color = "text-weak", noWrap = true }),
        }),
        ui.text("Active agents appear here while they are working.", {
            size = 11,
            color = "text-weaker",
            wrap = true,
        }),
    })
end

local function noChannels(env: any, v: View): UiNode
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
        ui.row({ align = "center", gap = 8 }, {
            channelIcon("group", false, 30),
            text("No channels yet", { size = 12, weight = "semibold", color = "text-strong", noWrap = true }),
        }),
        ui.text("Create or join one with the agentmessage tools; it will appear here. The lounge only reads channels.", {
            size = 11,
            color = "text-weak",
            wrap = true,
        }),
        ui.button({
            text = "Refresh",
            icon = "refresh",
            size = "small",
            variant = "outline",
            onPress = v:Handler(function() env.refresh() end),
        }),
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
        ui.row({ align = "center", gap = 8 }, {
            iconBox("magnifying-glass", 30, false),
            text("No channels match", { size = 12, weight = "semibold", color = "text-strong", noWrap = true }),
        }),
        ui.text("Nothing matches \"" .. shortText(query, 42) .. "\". Search channel names, topics and member titles.", {
            size = 11,
            color = "text-weak",
            wrap = true,
        }),
        ui.button({
            text = "Clear search",
            size = "small",
            variant = "outline",
            onPress = v:Handler(function() env.clearSearch() end),
        }),
    })
end

local function sidebarBody(env: any, v: View): UiNode
    local query = env.query()
    local all = env.channels()
    local entries = entriesFor(env)

    local talking: { any } = {}
    local groups: { any } = {}
    local rooms: { any } = {}
    for _, entry in ipairs(entries) do
        if entry.active > 0 then
            table.insert(talking, entry)
        elseif entry.kind == "group" then
            table.insert(groups, entry)
        else
            table.insert(rooms, entry)
        end
    end

    local children: { UiNode } = {
        movementSection(env, v),
        agentTreeSection(env, v),
        ui.divider({ w = "full", mt = 8 }),
        ui.row({ w = "full", align = "center", gap = 6, px = 4, pt = 4, pb = 1 }, {
            text("Browse channels", { size = 11, weight = "semibold", color = "text-weaker", noWrap = true }),
            ui.spacer({ grow = 1 }),
            text(if query ~= "" then plural(#entries, "match") else plural(#all, "channel"), {
                size = 11,
                color = "text-weaker",
                noWrap = true,
            }),
        }),
    }

    if #all == 0 then
        table.insert(children, noChannels(env, v))
    elseif #entries == 0 then
        table.insert(children, noSearchResults(env, v))
    else
        if #talking > 0 then
            table.insert(children, sectionLabel("Talking now", #talking, true))
            for _, node in ipairs(cardsFor(env, v, talking)) do table.insert(children, node) end
        elseif query == "" then
            table.insert(children, sectionLabel("Talking now", 0, true))
            table.insert(children, quietCard())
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
            text("Read-only snapshot", { size = 11, weight = "medium", color = "text-weaker" }),
            ui.text("Send with agentmessage_send from a session.", {
                size = 11,
                color = "text-weaker",
                wrap = true,
            }),
        }))
    end

    return ui.col({
        key = "sidebar-scroll",
        w = "full",
        h = "full",
        minH = 0,
        gap = 2,
        px = 8,
        pb = 12,
        scrollY = true,
    }, children)
end

local function sidebarVersion(env: any): string
    local parts: { string } = {
        env.query(),
        tostring(env.selectedChannelID()),
        tostring(#env.channels()),
        tostring(env.state.agentID),
        tostring(env.searchEditor:Version()),
    }
    for _, movement in ipairs(env.movements()) do
        table.insert(parts, table.concat({
            asString(movement.id),
            asString(movement.kind),
            asString(movement.ts),
            asString(movement.sessionID),
            asString(movement.from),
            asString(movement.to),
            asString(movement.tool),
            asString(movement.detail),
        }, ":"))
    end
    for _, row in ipairs(env.agentTree()) do
        local session = if type(row) == "table" then row.session else nil
        if type(session) == "table" then
            table.insert(parts, table.concat({
                asString(session.id),
                asString(session.parentID),
                asString(session.title),
                asString(session.agent),
                asString(session.activity),
                asString(session.status),
                asString(session.tool),
                tostring(row.depth),
            }, ":"))
        end
    end
    for _, entry in ipairs(entriesFor(env)) do
        table.insert(parts, channelVersion(entry, env.selectedChannelID() == entry.key))
    end
    return table.concat(parts, "\n")
end

local function sidebarPane(env: any, v: View): UiNode
    return v:Memo("lounge-sidebar", sidebarVersion(env), function()
        return ui.col({
            key = "channel-sidebar",
            w = "full",
            h = "full",
            minH = 0,
            fill = "bg-weak",
            radius = 10,
            border = "border-weak",
            borderWidth = 1,
            clip = true,
            role = "region",
            label = "Lounge channels",
        }, { sidebarBody(env, v) })
    end)
end

local function connectionPill(env: any): UiNode
    local connection = env.connection()
    return ui.row({
        align = "center",
        gap = 6,
        px = 8,
        py = 3,
        radius = 10,
        fill = "surface-1",
        border = "border-weak",
        borderWidth = 1,
        help = connection.detail,
        label = "Connection: " .. connection.label,
        role = "status",
    }, {
        statusDot(connection.color, 7),
        text(connection.label, {
            size = 11,
            weight = "medium",
            color = connection.color,
            noWrap = true,
        }),
    })
end

local function activeChip(active: number): UiNode
    return ui.row({
        align = "center",
        gap = 5,
        px = 8,
        py = 3,
        radius = 10,
        fill = if active > 0 then "status-success-bg" else "surface-1",
        border = "border-weak",
        borderWidth = 1,
        help = plural(active, "agent") .. " talking right now",
        label = tostring(active) .. " active agents",
    }, {
        statusDot(if active > 0 then "status-success" else "text-weaker", 6),
        text(tostring(active) .. " active", {
            size = 11,
            weight = "medium",
            color = if active > 0 then "status-success" else "text-weaker",
            noWrap = true,
        }),
    })
end

local function updatedLabel(env: any): UiNode
    return ui.row({
        align = "center",
        gap = 4,
        help = "The panel refreshes the snapshot every 3 seconds while visible.",
    }, {
        statusDot("text-weaker", 5),
        text(relativeUpdated(env.lastUpdated()), {
            size = 11,
            color = "text-weaker",
            noWrap = true,
            tabular = true,
        }),
    })
end

local function headerStatusVersion(env: any, props: PanelProps): string
    local connection = env.connection()
    return table.concat({
        tostring(props.width),
        tostring(props.placement),
        tostring(env.lastUpdated()),
        tostring(env.globalActive()),
        tostring(#env.movements()),
        connection.state,
        tostring(env.state.loading),
    }, ":")
end

local function headerSearchVersion(env: any, props: PanelProps): string
    local all = env.channels()
    local shown = 0
    for _, channel in ipairs(all) do
        if env.matchesSearch(channel) then shown += 1 end
    end
    return table.concat({
        tostring(props.width),
        tostring(props.placement),
        env.query(),
        tostring(#all),
        tostring(shown),
    }, ":")
end

local function header(env: any, v: View, props: PanelProps): UiNode
    local statusRow = v:Memo("lounge-header-status", headerStatusVersion(env, props), function()
        local tagline = if props.width >= HEADER_TAGLINE_MIN_WIDTH
            then "Read-only channel mirror"
            else "Read-only"
        return ui.row({ w = "full", align = "center", gap = 8, wrap = true }, {
            ui.box({
                w = 32,
                h = 32,
                minW = 32,
                minH = 32,
                radius = 9,
                fill = "accent",
                border = "accent-hover",
                borderWidth = 1,
                center = true,
                label = "Agent Lounge",
            }, {
                text("AL", { size = 11, weight = "semibold", color = "text-on-accent", noWrap = true }),
            }),
            ui.col({ grow = 1, shrink = true, minW = 92, gap = 0 }, {
                text("Agent Lounge", { size = 15, weight = "semibold", color = "text-strong", noWrap = true }),
                text(tagline, { size = 11, color = "text-weaker", truncate = true }),
            }),
            connectionPill(env),
            activeChip(env.globalActive()),
            chip(plural(#env.movements(), "movement"), "accent"),
            updatedLabel(env),
            ui.spacer({ grow = 1, minW = 4 }),
            ui.button({
                key = "refresh-lounge",
                text = "Refresh",
                icon = "refresh",
                size = "small",
                variant = "ghost",
                loading = env.state.loading,
                help = "Fetch a fresh snapshot now",
                onPress = v:Handler(function() env.refresh() end),
            }),
        })
    end)

    local searchRow = v:Memo("lounge-header-search", headerSearchVersion(env, props), function()
        local all = env.channels()
        local shown = 0
        for _, channel in ipairs(all) do
            if env.matchesSearch(channel) then shown += 1 end
        end
        local query = env.query()
        local countLabel = if query ~= ""
            then tostring(shown) .. " of " .. tostring(#all) .. " channels"
            else plural(#all, "channel")
        return ui.row({ w = "full", align = "center", gap = 8, wrap = true }, {
            ui.field({
                key = "channel-search",
                editor = env.searchEditor,
                placeholder = if props.width < 720
                    then "Search channels…"
                    else "Search channels, topics, members…",
                size = "small",
                icon = "magnifying-glass",
                clearable = query ~= "",
                label = "Search channels",
                help = "Filter by channel name, topic or member title",
                w = 320,
                grow = 1,
                shrink = true,
                minW = 150,
                maxW = 520,
            }),
            text(countLabel, { size = 11, color = "text-weaker", noWrap = true }),
            ui.spacer({ grow = 1, minW = 4 }),
            ui.row({ align = "center", gap = 4 }, {
                statusDot("text-weaker", 5),
                text("Read-only", { size = 11, color = "text-weaker", noWrap = true }),
            }),
        })
    end)

    return ui.col({
        w = "full",
        gap = 8,
        px = 16,
        pt = 10,
        pb = 8,
        fill = "bg-weak",
    }, {
        statusRow,
        searchRow,
        ui.divider({ w = "full", mt = 1 }),
    })
end

local function skeletonBar(width: any, height: number, extra: any?): UiNode
    local props: any = {
        w = width,
        h = height,
        minH = height,
        radius = 4,
        fill = "surface-2",
    }
    if type(extra) == "table" then
        for key, value in pairs(extra) do props[key] = value end
    end
    return ui.box(props)
end

local function skeletonChannelCard(index: number): UiNode
    return ui.col({
        key = "skeleton-channel-" .. tostring(index),
        w = "full",
        gap = 7,
        px = 9,
        py = 8,
        radius = 8,
        fill = "surface-1",
        border = "border-weak",
        borderWidth = 1,
    }, {
        ui.row({ w = "full", align = "center", gap = 8 }, {
            skeletonBar(26, 26, { radius = 7 }),
            skeletonBar(if index == 1 then 116 else 92, 10),
            ui.spacer({ grow = 1 }),
            skeletonBar(24, 9),
        }),
        skeletonBar("full", 9),
        skeletonBar(if index == 1 then "full" else 154, 9),
        ui.row({ w = "full", align = "center", gap = 6 }, {
            skeletonBar(30, 9),
            ui.spacer({ grow = 1 }),
            skeletonBar(20, 20, { radius = 10 }),
            skeletonBar(20, 20, { radius = 10, ml = -6 }),
        }),
    })
end

local function skeletonSidebar(width: any?): UiNode
    local cards: { UiNode } = {}
    for index = 1, 4 do table.insert(cards, skeletonChannelCard(index)) end
    return ui.col({
        key = "skeleton-sidebar",
        w = width or SIDEBAR_WIDTH,
        shrink = false,
        h = "full",
        minH = 0,
        gap = 6,
        px = 10,
        pt = 10,
        pb = 12,
        fill = "bg-weak",
        radius = 10,
        border = "border-weak",
        borderWidth = 1,
        clip = true,
    }, {
        ui.shimmer("Loading channels…", { size = 11, color = "text-weaker" }),
        table.unpack(cards),
    })
end

local function skeletonMessage(index: number): UiNode
    return ui.row({
        w = "full",
        gap = 10,
        px = 8,
        py = 8,
    }, {
        skeletonBar(34, 34, { radius = 17 }),
        ui.col({ grow = 1, shrink = true, minW = 0, gap = 6 }, {
            ui.row({ align = "center", gap = 6 }, {
                skeletonBar(if index == 1 then 116 else 88, 10),
                skeletonBar(54, 9),
                ui.spacer({ grow = 1 }),
                skeletonBar(32, 9),
            }),
            skeletonBar("full", 9),
            skeletonBar(if index == 1 then 260 else 190, 9),
        }),
    })
end

local function skeletonTranscript(): UiNode
    local rows: { UiNode } = {}
    for index = 1, 3 do table.insert(rows, skeletonMessage(index)) end
    return ui.col({
        key = "skeleton-transcript",
        grow = 1,
        shrink = true,
        minW = 0,
        h = "full",
        minH = 0,
        gap = 0,
        fill = "bg-base",
        radius = 10,
        border = "border-weak",
        borderWidth = 1,
        clip = true,
    }, {
        ui.row({ w = "full", align = "center", gap = 8, px = 14, pt = 12, pb = 10, fill = "bg-weak" }, {
            skeletonBar(30, 30, { radius = 8 }),
            ui.col({ grow = 1, gap = 5 }, {
                skeletonBar(130, 12),
                skeletonBar(220, 9),
            }),
            skeletonBar(74, 9),
        }),
        ui.divider({ w = "full" }),
        ui.shimmer("Loading messages…", { size = 11, color = "text-weaker", mt = 14, mx = 14 }),
        table.unpack(rows),
        ui.spacer({ grow = 1 }),
        ui.row({ w = "full", align = "center", gap = 6, px = 14, py = 9, fill = "bg-weak" }, {
            skeletonBar(120, 9),
            ui.spacer({ grow = 1 }),
            skeletonBar(96, 10),
        }),
    })
end

local function loadingBody(env: any, v: View, props: PanelProps, wide: boolean): UiNode
    if not wide then
        return ui.row({
            key = "loading-skeleton",
            w = "full",
            grow = 1,
            minH = 0,
            role = "status",
            label = "Loading the Agent Lounge",
        }, {
            ui.col({ w = "full", h = "full", minH = 0 }, {
                skeletonSidebar("full"),
            }),
        })
    end
    return ui.row({
        key = "loading-skeleton",
        w = "full",
        grow = 1,
        minH = 0,
        gap = 10,
        align = "stretch",
        role = "status",
        label = "Loading the Agent Lounge",
    }, {
        ui.col({ key = "skeleton-sidebar-pane", w = SIDEBAR_WIDTH, shrink = false, h = "full", minH = 0 }, {
            skeletonSidebar(),
        }),
        skeletonTranscript(),
    })
end

local function errorCard(env: any, v: View, message: string): UiNode
    return ui.col({
        w = "full",
        maxW = 520,
        gap = 9,
        pad = 20,
        radius = 10,
        fill = "status-danger-bg",
        border = "status-danger",
        borderWidth = 1,
        role = "alert",
        label = "Agent Lounge is unavailable",
    }, {
        ui.row({ align = "center", gap = 8 }, {
            ui.box({
                w = 34,
                h = 34,
                minW = 34,
                minH = 34,
                radius = 9,
                fill = "surface-1",
                center = true,
            }, {
                text("!", { size = 16, weight = "bold", color = "status-danger", noWrap = true }),
            }),
            text("Agent Lounge is unavailable", { size = 14, weight = "semibold", color = "status-danger-strong", noWrap = true }),
        }),
        ui.text(message, {
            size = 12,
            color = "status-danger-strong",
            wrap = true,
            selectable = true,
        }),
        ui.text("The panel reads agentmessage.lounge. Sending stays in agentmessage_send.", {
            size = 11,
            color = "text-weak",
            wrap = true,
        }),
        ui.row({ align = "center", gap = 8, wrap = true }, {
            ui.button({
                text = if env.state.loaded then "Retry" else "Try again",
                icon = "refresh",
                size = "small",
                variant = "primary",
                onPress = v:Handler(function() env.refresh() end),
            }),
            chip("Read-only", "accent"),
        }),
    })
end

local function stateBody(node: UiNode): UiNode
    return ui.col({
        w = "full",
        grow = 1,
        minH = 0,
        center = true,
        px = 16,
        pb = 20,
    }, { node })
end

local function reconnectBanner(env: any, v: View, message: string): UiNode
    return ui.row({
        key = "reconnect-banner",
        w = "full",
        align = "center",
        gap = 8,
        px = 10,
        py = 7,
        mb = 8,
        radius = 8,
        fill = "status-warning-bg",
        border = "status-warning",
        borderWidth = 1,
        help = message,
        role = "status",
        label = "Reconnecting to the lounge",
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
    local agent = env.selectedAgent()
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
        if agent ~= nil then directPane(env, v, agent, false) else transcriptPane(env, v, selected, false),
    })
end

local function narrowBody(env: any, v: View, selected: any?): UiNode
    if env.narrowChat() then
        local agent = env.selectedAgent()
        if agent ~= nil then return directPane(env, v, agent, true) end
        if selected ~= nil then return transcriptPane(env, v, selected, true) end
    end
    return sidebarPane(env, v)
end

function view.render(env: any, v: View, props: PanelProps): UiNode?
    local version = table.concat({
        tostring(env.changed:Version()),
        tostring(props.placement),
        tostring(props.sessionId),
        tostring(props.width),
        tostring(props.height),
        tostring(env.narrowChat()),
        tostring(env.state.agentID),
    }, ":")
    return v:Memo("agentlounge-panel", version, function()
        local wide = props.placement ~= "mobile" and props.width >= SPLIT_MIN_WIDTH
        local selected = env.selectedChannel()
        local body: UiNode

        if not env.state.loaded and not env.state.error then
            body = loadingBody(env, v, props, wide)
        elseif not env.state.loaded and env.state.error then
            body = stateBody(errorCard(env, v, env.state.error))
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
            header(env, v, props),
            ui.col({
                w = "full",
                grow = 1,
                minH = 0,
                gap = 0,
                px = 12,
                pt = 8,
                pb = 12,
            }, { body }),
        })
    end)
end

return view

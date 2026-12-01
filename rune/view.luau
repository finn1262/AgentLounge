--!strict
-- The Agent Lounge panel: a Discord-style voice-channel list with a live
-- movement feed and parent-child agent tree on the left, and either the
-- selected channel's recent transcript or a direct conversation with a
-- selected agent on the right. Read-only; sending stays in the
-- agentmessage_send tool.

local ui = require("@opencode/ui")

local view = {}

local LEFT_PANE_WIDTH = 300
local SPLIT_MIN_WIDTH = 720
local MOVEMENT_LIMIT = 5
local TREE_LIMIT = 40
local TREE_INDENT = 12
local TREE_MAX_DEPTH = 6

local MEMBER_DOT: { [string]: string } = {
    speaking = "status-success",
    thinking = "status-warning",
    working = "status-success",
    waiting = "status-warning",
    idle = "text-weaker",
    offline = "text-weaker",
}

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

local function zeroPad(value: number): string
    return string.format("%02d", math.max(0, math.floor(value)))
end

local function shortID(id: any): string
    local value = tostring(id or "")
    if #value <= 10 then return value end
    return string.sub(value, 1, 8)
end

local function shortText(value: any, maxLen: number): string
    local s = string.gsub(tostring(value or ""), "%s+", " ")
    if #s > maxLen then return string.sub(s, 1, maxLen - 1) .. "…" end
    return s
end

local function timeLabel(value: any): string
    local n = tonumber(value)
    if n == nil then return "" end
    local seconds = n
    if math.abs(seconds) > 100000000000 then seconds = seconds / 1000 end
    local ok, out = pcall(function()
        return os.date("%H:%M", math.floor(seconds))
    end)
    if ok and type(out) == "string" and out ~= "" then return out end
    return ""
end

local function sessionTitle(session: any): string
    if type(session) ~= "table" then return "Unknown session" end
    if type(session.title) == "string" and session.title ~= "" then return session.title end
    if type(session.agent) == "string" and session.agent ~= "" then return session.agent end
    local id = tostring(session.id or "")
    if id ~= "" then return shortID(id) end
    return "Unknown session"
end

local function fromLabel(from: any): string
    if type(from) ~= "table" then return "Unknown session" end
    if type(from.title) == "string" and from.title ~= "" then return from.title end
    if type(from.agent) == "string" and from.agent ~= "" then return from.agent end
    local id = tostring(from.sessionID or "")
    if id ~= "" then return shortID(id) end
    return "Unknown session"
end

local function text(value: any, props: any?): UiNode
    return ui.text(tostring(value or ""), props)
end

local function memberDot(session: any): string
    if type(session) ~= "table" then return "text-weaker" end
    local activity = tostring(session.activity or "")
    local color = MEMBER_DOT[activity]
    if color ~= nil then return color end
    if session.status == "working" then return "status-success" end
    return "text-weaker"
end

local function sessionIsActive(session: any): boolean
    if type(session) ~= "table" then return false end
    local activity = tostring(session.activity or "")
    if activity == "speaking" or activity == "thinking" or activity == "working" or activity == "waiting" then
        return true
    end
    return session.status == "working"
end

local function agentNameOf(session: any): string
    if type(session) ~= "table" then return "" end
    if type(session.agent) == "string" and session.agent ~= "" then return session.agent end
    return ""
end

local function sectionHeader(title: string, count: number): UiNode
    return ui.row({ w = "full", align = "center", gap = 6, py = 2 }, {
        ui.text(title, { size = 12, weight = "semibold", color = "text-weaker", noWrap = true }),
        ui.spacer({ grow = 1 }),
        ui.badge({ text = tostring(count) }),
    })
end

-- The short human sentence shown next to a movement dot.
local function movementAction(movement: any): string
    if type(movement) ~= "table" then return "moved" end
    local kind = tostring(movement.kind or "")
    if kind == "joined" then return "joined" end
    if kind == "left" then return "left" end
    if kind == "state" then
        local from = tostring(movement.from or "")
        local to = tostring(movement.to or "")
        if from ~= "" and to ~= "" then return from .. " → " .. to end
        if to ~= "" then return to end
        local detail = tostring(movement.detail or "")
        if detail ~= "" then return detail end
        return "state changed"
    end
    if kind == "tool" then
        local tool = tostring(movement.tool or "")
        if tool ~= "" then return "tool " .. tool end
        local detail = tostring(movement.detail or "")
        if detail ~= "" then return detail end
        return "tool"
    end
    if kind == "moved" then return "moved" end
    local detail = tostring(movement.detail or "")
    if detail ~= "" then return detail end
    return kind
end

local function movementTitle(env: any, movement: any): string
    if type(movement) ~= "table" then return "Unknown session" end
    local session = env.sessionByID(tostring(movement.sessionID or ""))
    if session ~= nil then return sessionTitle(session) end
    if type(movement.title) == "string" and movement.title ~= "" then return movement.title end
    if type(movement.agent) == "string" and movement.agent ~= "" then return movement.agent end
    local id = tostring(movement.sessionID or "")
    if id ~= "" then return shortID(id) end
    return "Unknown session"
end

local function movementRow(env: any, v: View, movement: any, index: number): UiNode
    if type(movement) ~= "table" then
        return ui.col({ w = "full", gap = 2 }, {})
    end
    local kind = tostring(movement.kind or "")
    local sessionID = tostring(movement.sessionID or "")
    local session = env.sessionByID(sessionID)
    local selected = session ~= nil and tostring(env.state.agentID or "") == tostring(session.id or "")
    local title = movementTitle(env, movement)
    local onPress: any = nil
    if session ~= nil then
        local target = tostring(session.id or "")
        onPress = v:Handler(function() env.selectAgent(target) end)
    end
    local children: { UiNode } = {
        ui.text("●", { size = 9, color = MOVEMENT_DOT[kind] or "text-weaker", noWrap = true }),
        ui.text(title, {
            size = 12,
            color = if selected then "text-strong" else "text-weak",
            truncate = true,
            shrink = true,
            minW = 0,
            grow = 1,
            help = title,
        }),
        ui.text(movementAction(movement), {
            size = 11,
            color = MOVEMENT_COLOR[kind] or "text-weaker",
            noWrap = true,
            maxW = 150,
            truncate = true,
        }),
    }
    local time = timeLabel(movement.ts)
    if time ~= "" then
        table.insert(children, ui.text(time, { size = 11, color = "text-weaker", mono = true, noWrap = true }))
    end
    return ui.row({
        key = "movement-" .. tostring(movement.id or index),
        w = "full",
        align = "center",
        gap = 6,
        py = 3,
        px = 4,
        radius = 5,
        fill = if selected then "surface-selected" else nil,
        border = if selected then "border-strong" else nil,
        borderWidth = if selected then 1 else nil,
        hover = "surface-hover",
        role = if session ~= nil then "button" else nil,
        label = if session ~= nil then title else nil,
        help = if type(movement.detail) == "string" and movement.detail ~= "" then movement.detail else title,
        focusable = session ~= nil,
        onPress = onPress,
    }, children)
end

local function movementSection(env: any, v: View): UiNode
    local list = env.movements()
    local shown = math.min(#list, MOVEMENT_LIMIT)
    local children: { UiNode } = { sectionHeader("Live movement", #list) }
    if shown == 0 then
        table.insert(children, ui.text("No movement yet", { size = 11, color = "text-weaker" }))
    else
        for index = 1, shown do
            table.insert(children, movementRow(env, v, list[index], index))
        end
    end
    return ui.col({ w = "full", gap = 3 }, children)
end

local function agentTreeRow(env: any, v: View, row: any, index: number): UiNode
    local session = if type(row) == "table" then row.session else nil
    if type(session) ~= "table" then
        return ui.col({ w = "full", gap = 2 }, {})
    end
    local depth = math.max(0, math.min(TREE_MAX_DEPTH, math.floor(tonumber(row.depth) or 0)))
    local id = tostring(session.id or "")
    local selected = id ~= "" and tostring(env.state.agentID or "") == id
    local title = sessionTitle(session)
    local children: { UiNode } = {}
    if depth > 0 then
        local indent = depth * TREE_INDENT
        table.insert(children, ui.box({ w = indent, minW = indent, h = 1 }))
    end
    table.insert(children, ui.text("●", { size = 9, color = memberDot(session), noWrap = true }))
    table.insert(children, ui.text(title, {
        size = 12,
        weight = if selected then "medium" else nil,
        color = if selected or sessionIsActive(session) then "text-strong" else "text-weak",
        truncate = true,
        shrink = true,
        minW = 0,
        grow = 1,
        help = title,
    }))
    local agent = agentNameOf(session)
    if agent ~= "" then
        table.insert(children, ui.text(agent, {
            size = 11,
            color = "text-weaker",
            truncate = true,
            shrink = true,
            minW = 0,
            maxW = 100,
        }))
    end
    local tool = tostring(session.tool or "")
    if tool ~= "" then
        table.insert(children, ui.badge({ text = tool }))
    end
    return ui.row({
        key = "agent-" .. tostring(id ~= "" and id or index),
        w = "full",
        align = "center",
        gap = 6,
        py = 3,
        px = 4,
        radius = 5,
        fill = if selected then "surface-selected" else nil,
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
    local children: { UiNode } = { sectionHeader("Agent tree", #rows) }
    if shown == 0 then
        table.insert(children, ui.text("No agents yet", { size = 11, color = "text-weaker" }))
    else
        for index = 1, shown do
            table.insert(children, agentTreeRow(env, v, rows[index], index))
        end
        if #rows > shown then
            table.insert(children, ui.text("+ " .. tostring(#rows - shown) .. " more agents", {
                size = 11,
                color = "text-weaker",
            }))
        end
    end
    return ui.col({ w = "full", gap = 3 }, children)
end

local function memberRow(session: any, index: number): UiNode
    local children = {
        ui.text("●", { size = 9, color = memberDot(session), noWrap = true }),
        ui.text(sessionTitle(session), {
            size = 12,
            color = "text-weak",
            truncate = true,
            shrink = true,
            minW = 0,
            grow = 1,
        }),
    }
    local agent = agentNameOf(session)
    if agent ~= "" then
        table.insert(children, ui.text(agent, { size = 11, color = "text-weaker", noWrap = true }))
    end
    return ui.row({
        key = "member-" .. tostring(session.id or index),
        w = "full",
        align = "center",
        gap = 6,
    }, children)
end

local function channelRow(env: any, v: View, channel: any, index: number): UiNode
    local key = env.channelKey(channel)
    local selected = env.selectedChannelID() == key and key ~= "" and env.state.agentID == nil
    local members = env.members(channel)
    local active = env.activeCount(channel)
    local total = #members
    local kind = env.channelKind(channel)

    local label = "🔊  " .. tostring(channel.name or "channel")
    label = label .. (if active > 0 then "    " .. zeroPad(active) .. " talking" else "    quiet")
    if kind == "room" then
        label = label .. "  · room"
    end

    local nested = {}
    local shown = math.min(total, 8)
    for memberIndex = 1, shown do
        table.insert(nested, memberRow(members[memberIndex], memberIndex))
    end
    if total == 0 then
        table.insert(nested, ui.text("No one is talking", { size = 11, color = "text-weaker" }))
    elseif total > shown then
        table.insert(nested, ui.text("+ " .. tostring(total - shown) .. " more", { size = 11, color = "text-weaker" }))
    end

    return ui.col({
        key = "channel-" .. key .. "-" .. tostring(index),
        w = "full",
        gap = 4,
        py = 4,
    }, {
        ui.button({
            text = label,
            size = "small",
            variant = if selected then "primary" else "ghost",
            w = "full",
            onPress = v:Handler(function()
                env.selectChannel(key)
            end),
        }),
        ui.col({ w = "full", gap = 3, px = 18 }, nested),
    })
end

local function channelsSection(env: any, v: View): UiNode
    local list = env.channels()
    local children: { UiNode } = { sectionHeader("Voice channels", #list) }

    if #list == 0 then
        table.insert(children, ui.col({ w = "full", gap = 4, py = 8 }, {
            text("No channels yet", { size = 13, weight = "medium", color = "text-strong" }),
            ui.text(
                "Create or join one with agentmessage_channel. The lounge only reads channels.",
                { size = 12, color = "text-weak", wrap = true }
            ),
        }))
    else
        for index, channel in ipairs(list) do
            table.insert(children, channelRow(env, v, channel, index))
        end
    end

    return ui.col({ w = "full", gap = 4 }, children)
end

local function sidebar(env: any, v: View, embedded: boolean): UiNode
    local children: { UiNode } = {
        movementSection(env, v),
        ui.divider({ w = "full" }),
        agentTreeSection(env, v),
        ui.divider({ w = "full" }),
        channelsSection(env, v),
    }
    if embedded then
        return ui.col({ key = "lounge-sidebar", w = "full", gap = 10, px = 4 }, children)
    end
    return ui.col({
        key = "lounge-sidebar",
        w = LEFT_PANE_WIDTH,
        shrink = false,
        h = "full",
        minH = 0,
        gap = 10,
        px = 10,
        scrollY = true,
    }, children)
end

local function messageRecipient(env: any, message: any): string
    if type(message) ~= "table" or type(message.to) ~= "table" or message.to.kind ~= "session" then
        return ""
    end
    local id = tostring(message.to.sessionID or "")
    if id == "" then return "" end
    local session = env.sessionByID(id)
    if session ~= nil then return sessionTitle(session) end
    return shortID(id)
end

local function messageCard(message: any, index: number, recipient: string?): UiNode
    local top: { UiNode } = {
        text(fromLabel(message.from), {
            size = 12,
            weight = "medium",
            color = "text-strong",
            truncate = true,
            shrink = true,
            minW = 0,
        }),
    }
    if type(message.from) == "table" and type(message.from.agent) == "string" and message.from.agent ~= "" then
        table.insert(top, text("· " .. message.from.agent, { size = 11, color = "text-weaker", noWrap = true }))
    end
    if recipient ~= nil and recipient ~= "" then
        table.insert(top, text("→", { size = 11, color = "text-weaker", noWrap = true }))
        table.insert(top, ui.text(recipient, {
            size = 11,
            color = "text-weak",
            truncate = true,
            shrink = true,
            minW = 0,
            maxW = 140,
            help = recipient,
        }))
    end
    -- Channel chat is plain message history: notes look like normal chat,
    -- asks and answers keep a small badge, replies keep a quiet reference.
    if message.kind == "ask" or message.kind == "answer" then
        table.insert(top, ui.badge({ text = message.kind }))
    end
    if message.replyTo ~= nil then
        table.insert(top, ui.badge({ text = "reply" }))
    end
    table.insert(top, ui.spacer({ grow = 1 }))
    local time = timeLabel(message.ts)
    if time ~= "" then
        table.insert(top, ui.text(time, { size = 11, color = "text-weaker", mono = true, noWrap = true }))
    end

    return ui.col({
        key = "message-" .. tostring(message.id or index),
        w = "full",
        gap = 3,
        py = 7,
        px = 2,
    }, {
        ui.row({ w = "full", align = "center", gap = 6 }, top),
        ui.text(tostring(message.text or message.preview or ""), {
            size = 13,
            color = "text-base",
            wrap = true,
            selectable = true,
        }),
    })
end

local function transcriptHeader(env: any, channel: any): UiNode
    local members = env.members(channel)
    local messages = env.messages(channel)
    local top = {
        ui.text("🔊", { size = 14, noWrap = true }),
        text(channel.name or "channel", {
            size = 14,
            weight = "semibold",
            color = "text-strong",
            grow = 1,
            shrink = true,
            minW = 0,
            truncate = true,
        }),
        ui.badge({ text = env.channelKind(channel) }),
        ui.spacer({ grow = 1 }),
        ui.badge({ text = tostring(#members) .. " talking" }),
        ui.badge({ text = tostring(#messages) .. " messages" }),
    }

    local children: { UiNode } = {
        ui.row({ w = "full", align = "center", gap = 8 }, top),
    }
    if type(channel.topic) == "string" and channel.topic ~= "" then
        table.insert(children, ui.text(shortText(channel.topic, 200), {
            size = 12,
            color = "text-weak",
            wrap = true,
            selectable = true,
        }))
    end
    return ui.col({ w = "full", gap = 6, pb = 8 }, children)
end

local function emptyChannelCard(embedded: boolean): UiNode
    local card = ui.col({
        w = "full",
        gap = 10,
        pad = 24,
        center = true,
        fill = "surface-1",
        border = "border-weak",
        borderWidth = 1,
        radius = 6,
    }, {
        text("No channel selected", { size = 14, weight = "semibold", color = "text-strong" }),
        ui.text(
            "Join or create a channel with the agentmessage tools and it will appear here.",
            { size = 12, color = "text-weak", wrap = true, textAlign = "center" }
        ),
    })
    if embedded then
        return ui.col({ key = "transcript-pane", w = "full", gap = 8, px = 4 }, { card })
    end
    return ui.col({
        key = "transcript-pane",
        grow = 1,
        shrink = true,
        minW = 0,
        h = "full",
        minH = 0,
        gap = 10,
        pad = 24,
        center = true,
        fill = "surface-1",
        border = "border-weak",
        borderWidth = 1,
        radius = 6,
    }, {
        text("No channel selected", { size = 14, weight = "semibold", color = "text-strong" }),
        ui.text(
            "Join or create a channel with the agentmessage tools and it will appear here.",
            { size = 12, color = "text-weak", wrap = true, textAlign = "center" }
        ),
    })
end

local function transcriptPane(env: any, v: View, channel: any?, embedded: boolean): UiNode
    if channel == nil then
        return emptyChannelCard(embedded)
    end

    local messages = env.messages(channel)
    local items: { UiNode } = {}
    if #messages == 0 then
        table.insert(items, ui.col({
            w = "full",
            gap = 5,
            pad = 14,
            radius = 6,
            fill = "surface-1",
            border = "border-weak",
            borderWidth = 1,
        }, {
            text("No messages yet", { size = 13, weight = "medium", color = "text-strong" }),
            ui.text(
                "Messages appear here when channel members talk. Read-only: send with agentmessage_send in a session.",
                { size = 12, color = "text-weak", wrap = true }
            ),
        }))
    else
        for index, message in ipairs(messages) do
            table.insert(items, messageCard(message, index))
        end
    end

    local list: UiNode
    if embedded then
        list = ui.col({ w = "full", gap = 8, px = 10 }, items)
        return ui.col({ key = "transcript-pane", w = "full", gap = 8, px = 4 }, {
            transcriptHeader(env, channel),
            list,
        })
    end
    list = ui.col({
        w = "full",
        grow = 1,
        minH = 0,
        gap = 8,
        px = 10,
        scrollY = true,
    }, items)
    return ui.col({
        key = "transcript-pane",
        grow = 1,
        shrink = true,
        minW = 0,
        h = "full",
        minH = 0,
        gap = 8,
        px = 4,
    }, {
        transcriptHeader(env, channel),
        list,
    })
end

local function directHeader(env: any, v: View, agent: any): UiNode
    local title = sessionTitle(agent)
    local top: { UiNode } = {
        ui.text("Direct · " .. title, {
            size = 14,
            weight = "semibold",
            color = "text-strong",
            grow = 1,
            shrink = true,
            minW = 0,
            truncate = true,
            help = title,
        }),
    }
    local agentName = agentNameOf(agent)
    if agentName ~= "" then
        table.insert(top, ui.badge({ text = agentName }))
    end
    table.insert(top, ui.spacer({ grow = 1, minW = 4 }))
    table.insert(top, ui.button({
        text = "Back to channel",
        size = "small",
        variant = "ghost",
        onPress = v:Handler(function()
            env.selectChannel(env.selectedChannelID() or "")
        end),
    }))

    local directory = tostring(agent.directory or "")
    local meta: { UiNode } = {
        ui.text(if directory ~= "" then directory else "unknown directory", {
            size = 11,
            mono = true,
            color = "text-weaker",
            truncate = true,
            shrink = true,
            minW = 0,
            grow = 1,
            help = if directory ~= "" then directory else nil,
        }),
    }
    local status = tostring(agent.status or "")
    if status ~= "" then
        table.insert(meta, ui.badge({ text = status }))
    end
    local activity = tostring(agent.activity or "")
    if activity ~= "" then
        table.insert(meta, ui.badge({ text = activity }))
    end
    local tool = tostring(agent.tool or "")
    if tool ~= "" then
        table.insert(meta, ui.badge({ text = "tool " .. tool }))
    end
    local seen = timeLabel(agent.lastSeen)
    if seen ~= "" then
        table.insert(meta, ui.text("seen " .. seen, { size = 11, color = "text-weaker", noWrap = true }))
    end

    return ui.col({ w = "full", gap = 6, pb = 8 }, {
        ui.row({ w = "full", align = "center", gap = 8, wrap = true }, top),
        ui.row({ w = "full", align = "center", gap = 6 }, meta),
    })
end

local function directPane(env: any, v: View, agent: any, embedded: boolean): UiNode
    local messages = env.directMessages(tostring(agent.id or ""))
    local items: { UiNode } = {}
    if #messages == 0 then
        table.insert(items, ui.col({
            w = "full",
            gap = 5,
            pad = 14,
            radius = 6,
            fill = "surface-1",
            border = "border-weak",
            borderWidth = 1,
        }, {
            text("No direct messages with this agent yet", {
                size = 13,
                weight = "medium",
                color = "text-strong",
            }),
            ui.text(
                "Direct messages between this session and the selected agent appear here. Read-only: send with agentmessage_send.",
                { size = 12, color = "text-weak", wrap = true }
            ),
        }))
    else
        for index, message in ipairs(messages) do
            table.insert(items, messageCard(message, index, messageRecipient(env, message)))
        end
    end

    local list: UiNode
    if embedded then
        list = ui.col({ w = "full", gap = 8, px = 10 }, items)
        return ui.col({ key = "direct-pane", w = "full", gap = 8, px = 4 }, {
            directHeader(env, v, agent),
            list,
        })
    end
    list = ui.col({
        w = "full",
        grow = 1,
        minH = 0,
        gap = 8,
        px = 10,
        scrollY = true,
    }, items)
    return ui.col({
        key = "direct-pane",
        grow = 1,
        shrink = true,
        minW = 0,
        h = "full",
        minH = 0,
        gap = 8,
        px = 4,
    }, {
        directHeader(env, v, agent),
        list,
    })
end

local function header(env: any, v: View): UiNode
    local active = env.globalActive()
    local top: { UiNode } = {
        text("Agent Lounge", { size = 15, weight = "semibold", color = "text-strong" }),
        ui.badge({ text = "read-only" }),
        ui.spacer({ grow = 1 }),
    }
    if active > 0 then
        table.insert(top, ui.badge({ text = tostring(active) .. " active" }))
    end
    table.insert(top, ui.badge({ text = tostring(env.agentCount()) .. " agents" }))
    table.insert(top, ui.badge({ text = tostring(env.activeAgents()) .. " moving" }))
    table.insert(top, ui.button({
        text = "Refresh",
        size = "small",
        variant = "ghost",
        loading = env.state.loading,
        onPress = v:Handler(function() env.refresh() end),
    }))

    local bottom = {
        text(tostring(#env.channels()) .. " channels", { size = 12, color = "text-weak" }),
        text("·", { size = 12, color = "text-weaker" }),
        text(tostring(#env.movements()) .. " movements", { size = 12, color = "text-weaker" }),
        text("·", { size = 12, color = "text-weaker" }),
        text("refreshes every 3s while open", { size = 12, color = "text-weaker" }),
    }

    return ui.col({
        w = "full",
        gap = 8,
        px = 16,
        pt = 14,
        pb = 10,
    }, {
        ui.row({ w = "full", align = "center", gap = 8, wrap = true }, top),
        ui.row({ w = "full", align = "center", gap = 8, wrap = true }, bottom),
        ui.divider({ w = "full" }),
    })
end

local function loadingBox(): UiNode
    return ui.col({ w = "full", gap = 8, pad = 24, center = true }, {
        ui.loader(),
        text("Loading Agent Lounge…", { size = 12, color = "text-weak" }),
    })
end

local function errorBox(env: any, v: View, message: string): UiNode
    return ui.col({
        w = "full",
        gap = 8,
        pad = 14,
        radius = 6,
        fill = "status-danger-bg",
        border = "status-danger",
        borderWidth = 1,
    }, {
        text("Agent Lounge is unavailable", { size = 13, weight = "semibold", color = "status-danger" }),
        ui.text(message, { size = 12, color = "status-danger", wrap = true, selectable = true }),
        ui.button({
            text = "Try again",
            size = "small",
            variant = "neutral",
            w = 140,
            onPress = v:Handler(function() env.refresh() end),
        }),
    })
end

local function splitBody(env: any, v: View): UiNode
    local agent = env.selectedAgent()
    local right: UiNode
    if agent ~= nil then
        right = directPane(env, v, agent, false)
    else
        right = transcriptPane(env, v, env.selectedChannel(), false)
    end
    return ui.row({
        key = "split-body",
        w = "full",
        grow = 1,
        minH = 0,
        gap = 12,
        align = "stretch",
    }, {
        sidebar(env, v, false),
        right,
    })
end

-- Narrow and mobile: one scrolling column, with the transcript or direct view
-- under the movement feed, tree and channels.
local function stackedBody(env: any, v: View): UiNode
    local agent = env.selectedAgent()
    local right: UiNode
    if agent ~= nil then
        right = directPane(env, v, agent, true)
    else
        right = transcriptPane(env, v, env.selectedChannel(), true)
    end
    return ui.col({
        key = "stacked-body",
        w = "full",
        grow = 1,
        minH = 0,
        gap = 12,
        px = 4,
        pb = 8,
        scrollY = true,
    }, {
        sidebar(env, v, true),
        ui.divider({ w = "full" }),
        right,
    })
end

function view.render(env: any, v: View, props: PanelProps): UiNode?
    local version = table.concat({
        tostring(env.changed:Version()),
        tostring(props.placement),
        tostring(props.sessionId),
        tostring(props.width),
        tostring(props.height),
        tostring(env.state.agentID),
    }, ":")
    return v:Memo("agentlounge-panel", version, function()
        local body: { UiNode } = {}
        if env.state.error then
            table.insert(body, errorBox(env, v, env.state.error))
        end
        if not env.state.loaded then
            if not env.state.error then
                table.insert(body, loadingBox())
            end
        else
            local split = props.placement ~= "mobile" and props.width >= SPLIT_MIN_WIDTH
            table.insert(body, if split then splitBody(env, v) else stackedBody(env, v))
        end

        return ui.col({ w = "full", h = "full", minH = 0, fill = "bg-base", clip = true }, {
            header(env, v),
            ui.col({ w = "full", grow = 1, minH = 0, gap = 10, px = 16, pb = 20 }, body),
        })
    end)
end

return view

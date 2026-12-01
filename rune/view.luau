--!strict
-- The Agent Lounge panel: a Discord-style voice-channel list on the left and
-- the selected channel's recent transcript on the right. Read-only; sending
-- stays in the agentmessage_send tool.

local ui = require("@opencode/ui")

local view = {}

local MEMBER_DOT: { [string]: string } = {
    speaking = "status-success",
    thinking = "status-warning",
    working = "status-success",
    waiting = "status-warning",
    idle = "text-weaker",
    offline = "text-weaker",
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
    if type(session.agent) == "string" and session.agent ~= "" then
        table.insert(children, ui.text(session.agent, { size = 11, color = "text-weaker", noWrap = true }))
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
    local selected = env.selectedChannelID() == key and key ~= ""
    local members = env.members(channel)
    local active = env.activeCount(channel)
    local total = #members
    local kind = env.channelKind(channel)

    local label = "🔊  " .. tostring(channel.name or "channel") .. "    " .. zeroPad(active) .. " / " .. zeroPad(total)
    if kind == "room" then
        label = label .. "  · room"
    end

    local nested = {}
    local shown = math.min(total, 8)
    for memberIndex = 1, shown do
        table.insert(nested, memberRow(members[memberIndex], memberIndex))
    end
    if total == 0 then
        table.insert(nested, ui.text("No live members", { size = 11, color = "text-weaker" }))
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

local function channelPane(env: any, v: View): UiNode
    local list = env.channels()
    local children: { UiNode } = {
        ui.row({ w = "full", align = "center", gap = 6 }, {
            text("Voice channels", { size = 12, weight = "semibold", color = "text-weaker" }),
            ui.spacer({ grow = 1 }),
            ui.badge({ text = tostring(#list) }),
        }),
    }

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

    return ui.col({
        w = 300,
        shrink = false,
        h = "full",
        minH = 0,
        gap = 8,
        px = 10,
        scrollY = true,
    }, children)
end

local function messageCard(message: any, index: number): UiNode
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
    if type(message.kind) == "string" and message.kind ~= "" then
        table.insert(top, ui.badge({ text = message.kind }))
    end
    if message.replyTo ~= nil then
        table.insert(top, ui.badge({ text = "reply" }))
    end
    table.insert(top, ui.spacer({ grow = 1 }))
    local time = timeLabel(message.ts)
    if time ~= "" then
        table.insert(top, ui.text(time, { size = 10, color = "text-weaker", mono = true, noWrap = true }))
    end

    return ui.col({
        key = "message-" .. tostring(message.id or index),
        w = "full",
        gap = 4,
        pad = 10,
        radius = 6,
        fill = "surface-1",
        border = "border-weak",
        borderWidth = 1,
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
    local directory = tostring(channel.directory or "")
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
        ui.badge({ text = tostring(#members) .. " members" }),
        ui.badge({ text = tostring(#messages) .. " messages" }),
    }

    local children: { UiNode } = {
        ui.row({ w = "full", align = "center", gap = 8 }, top),
    }
    if directory ~= "" then
        table.insert(children, ui.row({ w = "full", align = "center", gap = 6 }, {
            text("Directory", { size = 10, weight = "semibold", color = "text-weaker", noWrap = true }),
            ui.text(directory, {
                size = 11,
                color = "text-weaker",
                mono = true,
                truncate = true,
                shrink = true,
                minW = 0,
                grow = 1,
                selectable = true,
            }),
        }))
    end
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

local function transcriptPane(env: any, v: View, channel: any?): UiNode
    if channel == nil then
        return ui.col({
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

    return ui.col({
        grow = 1,
        shrink = true,
        minW = 0,
        h = "full",
        minH = 0,
        gap = 8,
        px = 4,
    }, {
        transcriptHeader(env, channel),
        ui.col({
            w = "full",
            grow = 1,
            minH = 0,
            gap = 8,
            px = 10,
            scrollY = true,
        }, items),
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
        text("refreshes every 3s while open", { size = 12, color = "text-weaker" }),
    }

    return ui.col({
        w = "full",
        gap = 8,
        px = 16,
        pt = 14,
        pb = 10,
    }, {
        ui.row({ w = "full", align = "center", gap = 8 }, top),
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

function view.render(env: any, v: View, props: PanelProps): UiNode?
    local version = table.concat({
        tostring(env.changed:Version()),
        tostring(props.placement),
        tostring(props.sessionId),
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
            table.insert(body, ui.row({
                w = "full",
                grow = 1,
                minH = 0,
                gap = 12,
                align = "start",
            }, {
                channelPane(env, v),
                transcriptPane(env, v, env.selectedChannel()),
            }))
        end

        return ui.col({ w = "full", h = "full", fill = "bg-base" }, {
            header(env, v),
            ui.col({ w = "full", grow = 1, minH = 0, gap = 10, px = 16, pb = 20 }, body),
        })
    end)
end

return view

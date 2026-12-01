--!strict
-- AgentMessage for OpenCode (Rune): a native, read-only "Agent Lounge" panel
-- over the agentmessage.lounge server RPC. The server plugin owns channels and
-- messages; this half only lists channels and shows recent channel transcripts.

local plugin = require("@opencode/plugin")
local api = require("@self/api")
local view = require("@self/view")

return plugin.defineWindow(function(ctx)
    local Server = ctx:GetService("Server")
    local Sessions = ctx:GetService("Sessions")
    local Layout = ctx:GetService("Layout")

    local changed = ctx:CreateSignal()
    local state = {
        disposed = false,
        generation = 0,
        loading = false,
        loaded = false,
        error = nil :: string?,
        directory = nil :: string?,
        sessionID = nil :: string?,
        snapshot = nil :: any,
        channelID = nil :: string?,
    }
    local titlebar: any = nil
    local ticks = 0

    local function channelKey(channel: any): string
        if type(channel) ~= "table" then return "" end
        if channel.id ~= nil then return tostring(channel.id) end
        if channel.name ~= nil then return tostring(channel.name) end
        return ""
    end

    local function channelKind(channel: any): string
        if type(channel) == "table" and (channel.kind == "group" or channel.kind == "room") then
            return channel.kind
        end
        return "room"
    end

    local function channels(): { any }
        local snapshot = state.snapshot
        if type(snapshot) ~= "table" then return {} end
        local list = snapshot.channels
        -- Older snapshots only have rooms; still show them rather than an empty panel.
        if type(list) ~= "table" then list = snapshot.rooms end
        if type(list) ~= "table" then return {} end
        local out = {}
        for _, channel in ipairs(list) do
            if type(channel) == "table" then
                table.insert(out, channel)
            end
        end
        return out
    end

    local function knownSessions(): { any }
        local snapshot = state.snapshot
        if type(snapshot) ~= "table" or type(snapshot.sessions) ~= "table" then return {} end
        local out = {}
        for _, session in ipairs(snapshot.sessions) do
            if type(session) == "table" then
                table.insert(out, session)
            end
        end
        return out
    end

    local function members(channel: any): { any }
        local out = {}
        if type(channel) ~= "table" then return out end
        local seen: { [string]: boolean } = {}
        local map: { [string]: any } = {}
        for _, session in ipairs(knownSessions()) do
            if type(session.id) == "string" then
                map[session.id] = session
            end
        end
        local ids = channel.memberIDs
        if type(ids) == "table" then
            for _, id in ipairs(ids) do
                local key = tostring(id)
                if not seen[key] then
                    seen[key] = true
                    local session = map[key]
                    if session ~= nil then
                        table.insert(out, session)
                    end
                end
            end
        end
        -- A room snapshot without memberIDs still knows its directory.
        if #out == 0 and channelKind(channel) == "room" then
            local directory = tostring(channel.directory or "")
            if directory ~= "" then
                for _, session in ipairs(knownSessions()) do
                    local id = tostring(session.id or "")
                    if id ~= "" and not seen[id] and tostring(session.directory or "") == directory then
                        seen[id] = true
                        table.insert(out, session)
                    end
                end
            end
        end
        table.sort(out, function(a, b)
            local aWorking = a.status == "working"
            local bWorking = b.status == "working"
            if aWorking ~= bWorking then return aWorking end
            local aLabel = string.lower(tostring(a.title or a.agent or a.id or ""))
            local bLabel = string.lower(tostring(b.title or b.agent or b.id or ""))
            return aLabel < bLabel
        end)
        return out
    end

    local function activeCount(channel: any): number
        if type(channel) ~= "table" then return 0 end
        local reported = tonumber(channel.active)
        if reported ~= nil then
            return math.max(0, math.floor(reported))
        end
        local count = 0
        for _, session in ipairs(members(channel)) do
            if session.status == "working" then count += 1 end
        end
        return count
    end

    local function globalActive(): number
        local count = 0
        for _, session in ipairs(knownSessions()) do
            if session.status == "working" then count += 1 end
        end
        return count
    end

    local function channelMessages(channel: any): { any }
        local out = {}
        local snapshot = state.snapshot
        if type(channel) ~= "table" or type(snapshot) ~= "table" or type(snapshot.messages) ~= "table" then
            return out
        end
        local kind = channelKind(channel)
        local directory = tostring(channel.directory or "")
        local channelID = tostring(channel.id or "")
        local channelName = tostring(channel.name or "")
        local inChannel: { [string]: boolean } = {}
        if kind == "room" then
            for _, session in ipairs(members(channel)) do
                local id = tostring(session.id or "")
                if id ~= "" then inChannel[id] = true end
            end
        end

        for _, message in ipairs(snapshot.messages) do
            if type(message) == "table" and type(message.to) == "table" then
                local to = message.to
                local match = false
                if kind == "group" then
                    if to.kind == "channel" then
                        if to.channelID ~= nil then
                            match = tostring(to.channelID) == channelID
                        elseif to.channelName ~= nil then
                            match = tostring(to.channelName) == channelName
                        end
                    end
                elseif to.kind == "directory" then
                    match = directory ~= "" and tostring(to.directory or "") == directory
                elseif to.kind == "session" then
                    local from = message.from
                    if type(from) == "table" then
                        match = inChannel[tostring(from.sessionID or "")] == true
                            and inChannel[tostring(to.sessionID or "")] == true
                    end
                end
                if match then table.insert(out, message) end
            end
        end

        -- Recent transcript only; the hub snapshot itself is already capped.
        if #out > 100 then
            local recent = {}
            for index = #out - 99, #out do
                table.insert(recent, out[index])
            end
            return recent
        end
        return out
    end

    local function chooseChannel(list: { any }, id: string?): string?
        if type(id) == "string" and id ~= "" then
            for _, channel in ipairs(list) do
                if channelKey(channel) == id then return id end
            end
        end
        if list[1] ~= nil then
            local key = channelKey(list[1])
            if key ~= "" then return key end
        end
        return nil
    end

    local function selectedChannel(): any?
        local list = channels()
        if #list == 0 then return nil end
        local id = chooseChannel(list, state.channelID)
        if id == nil then return nil end
        for _, channel in ipairs(list) do
            if channelKey(channel) == id then return channel end
        end
        return nil
    end

    local function selectedChannelID(): string?
        local channel = selectedChannel()
        if channel == nil then return nil end
        local key = channelKey(channel)
        if key == "" then return nil end
        return key
    end

    local function refresh(quiet: boolean?)
        if state.disposed or state.loading then return end
        state.loading = true
        if not quiet then changed:Fire() end
        local generation = state.generation

        task.spawn(function()
            local ok, out = pcall(function()
                return api.snapshot(Server)
            end)
            if state.disposed or generation ~= state.generation then return end
            if ok and type(out) == "table" then
                state.snapshot = out
                state.loaded = true
                state.error = nil
                state.channelID = chooseChannel(channels(), state.channelID)
            else
                state.error = if ok then "The lounge RPC returned no snapshot." else tostring(out)
            end
            state.loading = false
            changed:Fire()
            if titlebar then titlebar:Refresh() end
        end)
    end

    local function ensure(props: PanelProps)
        if state.directory ~= props.directory or state.sessionID ~= props.sessionId then
            state.generation += 1
            state.directory = props.directory
            state.sessionID = props.sessionId
            state.loading = false
            state.error = nil
            refresh(true)
        elseif not state.loaded and not state.loading and not state.error then
            refresh(true)
        end
    end

    local env = {
        state = state,
        changed = changed,
        snapshot = function() return state.snapshot end,
        channels = channels,
        members = members,
        messages = channelMessages,
        activeCount = activeCount,
        globalActive = globalActive,
        channelKind = channelKind,
        channelKey = channelKey,
        channelID = function() return state.channelID end,
        selectedChannel = selectedChannel,
        selectedChannelID = selectedChannelID,
        refresh = function() refresh(false) end,
        selectChannel = function(id: string)
            if state.channelID == id then return end
            state.channelID = id
            changed:Fire()
        end,
    }

    ctx:AddCommand({
        id = "open",
        title = "Agent Lounge: open",
        description = "Open the read-only voice-channel lounge",
        group = "Agent Lounge",
        section = "navigation",
        bind = "mod+shift+l",
        slash = { name = "lounge" },
        run = function()
            Layout:OpenPanel("main")
        end,
    })

    titlebar = ctx:AddTitlebarItem({
        id = "summary",
        show = function()
            local active = globalActive()
            local label = "Lounge"
            if active > 0 then
                label = "Lounge · " .. tostring(active) .. " active"
            end
            return {
                label = label,
                title = "Open the Agent Lounge",
                icon = "status",
            }
        end,
        run = function()
            Layout:OpenPanel("main")
        end,
    })

    ctx:AddPanel({
        id = "main",
        title = "Agent Lounge",
        description = "Voice channels, members and recent channel messages",
        icon = "status",
        width = 900,
        launcher = true,
        fallback = true,
        mobile = { title = "Agent Lounge", order = 43, kind = "menu", icon = "status" },
        render = function(v, props)
            ensure(props)
            return view.render(env, v, props)
        end,
    })

    ctx.Disposing:Connect(function()
        state.disposed = true
    end)

    Sessions.RoutedChanged:Connect(function()
        if state.disposed then return end
        refresh(true)
    end)

    -- Refresh every 3 seconds while the panel is visible; a hidden panel still
    -- refreshes the titlebar count about every 12 seconds.
    task.spawn(function()
        while not state.disposed do
            task.wait(3)
            if state.disposed then break end
            ticks += 1
            local visible = false
            if state.sessionID ~= nil then
                local panelState = Layout:PanelState("main", state.sessionID)
                visible = panelState == "selected" or panelState == "visible"
            end
            if visible or ticks % 4 == 0 then
                refresh(true)
            end
        end
    end)

    refresh(true)
end)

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
    local search = ctx:CreateEditor("")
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
        lastUpdated = nil :: number?,
        query = search:Text(),
        narrowChat = false,
        jumpSeq = 0,
    }

    search.Changed:Connect(function(value)
        if state.disposed then return end
        state.query = tostring(value or "")
        changed:Fire()
    end)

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

    local function sessionsByID(): { [string]: any }
        local map: { [string]: any } = {}
        for _, session in ipairs(knownSessions()) do
            if type(session.id) == "string" and session.id ~= "" then map[session.id] = session end
        end
        return map
    end

    -- Discord-style presence: an agent is "in" the channel only while it is in a live turn.
    local function isTalking(session: any): boolean
        if type(session) ~= "table" then return false end
        local activity = tostring(session.activity or "")
        if activity == "speaking" or activity == "thinking" or activity == "working" or activity == "waiting" then
            return true
        end
        return session.status == "working"
    end

    -- Every session that belongs to the channel, including idle and offline ones.
    -- Used for history filtering, never for the visible member list.
    local function memberIDs(channel: any): { string }
        local out: { string } = {}
        if type(channel) ~= "table" then return out end
        local seen: { [string]: boolean } = {}
        local ids = channel.memberIDs
        if type(ids) == "table" then
            for _, id in ipairs(ids) do
                local key = tostring(id)
                if key ~= "" and not seen[key] then
                    seen[key] = true
                    table.insert(out, key)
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
                        table.insert(out, id)
                    end
                end
            end
        end
        return out
    end

    -- Only agents that are actively talking appear under a channel.
    local function members(channel: any): { any }
        local out = {}
        if type(channel) ~= "table" then return out end
        local map: { [string]: any } = {}
        for _, session in ipairs(knownSessions()) do
            if type(session.id) == "string" then
                map[session.id] = session
            end
        end
        local seen: { [string]: boolean } = {}
        local declared = channel.activeMemberIDs
        if type(declared) == "table" then
            for _, id in ipairs(declared) do
                local key = tostring(id)
                local session = map[key]
                if key ~= "" and not seen[key] and session ~= nil and isTalking(session) then
                    seen[key] = true
                    table.insert(out, session)
                end
            end
        else
            for _, key in ipairs(memberIDs(channel)) do
                local session = map[key]
                if session ~= nil and not seen[key] and isTalking(session) then
                    seen[key] = true
                    table.insert(out, session)
                end
            end
        end
        table.sort(out, function(a, b)
            local order: { [string]: number } = { speaking = 0, thinking = 1, working = 2, waiting = 3 }
            local aRank = order[tostring(a.activity or "")] or 4
            local bRank = order[tostring(b.activity or "")] or 4
            if aRank ~= bRank then return aRank < bRank end
            local aLabel = string.lower(tostring(a.title or a.agent or a.id or ""))
            local bLabel = string.lower(tostring(b.title or b.agent or b.id or ""))
            return aLabel < bLabel
        end)
        return out
    end

    -- Every known session that belongs to the channel, including idle ones.
    -- Used for search, member totals and the transcript header; never for the
    -- live talking stack.
    local function allMembers(channel: any): { any }
        local out = {}
        if type(channel) ~= "table" then return out end
        local map = sessionsByID()
        local seen: { [string]: boolean } = {}
        for _, id in ipairs(memberIDs(channel)) do
            local session = map[id]
            if session ~= nil and not seen[id] then
                seen[id] = true
                table.insert(out, session)
            end
        end
        return out
    end

    local function totalCount(channel: any): number
        if type(channel) ~= "table" then return 0 end
        local ids = memberIDs(channel)
        if #ids > 0 then return #ids end
        if type(channel.memberIDs) == "table" then return #channel.memberIDs end
        return 0
    end

    local function activeCount(channel: any): number
        if type(channel) ~= "table" then return 0 end
        local declared = tonumber(channel.active)
        if declared ~= nil and declared >= 0 then return math.floor(declared) end
        if type(channel.activeMemberIDs) == "table" then return #channel.activeMemberIDs end
        return #members(channel)
    end

    local function globalActive(): number
        local count = 0
        for _, session in ipairs(knownSessions()) do
            if isTalking(session) then count += 1 end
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
            for _, id in ipairs(memberIDs(channel)) do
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

    local function lastMessage(channel: any): any?
        local list = channelMessages(channel)
        if #list == 0 then return nil end
        return list[#list]
    end

    local function allMessages(): { any }
        local snapshot = state.snapshot
        local out = {}
        if type(snapshot) ~= "table" or type(snapshot.messages) ~= "table" then return out end
        for _, message in ipairs(snapshot.messages) do
            if type(message) == "table" then table.insert(out, message) end
        end
        return out
    end

    local function cleanQuery(): string
        return string.match(tostring(state.query or ""), "^%s*(.-)%s*$") or ""
    end

    -- Search covers the channel name, topic, directory and every member title,
    -- agent id and session id. Matching is a plain case-insensitive substring.
    local function matchesSearch(channel: any): boolean
        local query = string.lower(cleanQuery())
        if query == "" then return true end
        if type(channel) ~= "table" then return false end
        local haystack = string.lower(
            tostring(channel.name or "") .. " " ..
            tostring(channel.topic or "") .. " " ..
            tostring(channel.directory or "")
        )
        if string.find(haystack, query, 1, true) then return true end
        for _, session in ipairs(allMembers(channel)) do
            local who = string.lower(
                tostring(session.title or "") .. " " ..
                tostring(session.agent or "") .. " " ..
                tostring(session.id or "")
            )
            if string.find(who, query, 1, true) then return true end
        end
        for _, id in ipairs(memberIDs(channel)) do
            if string.find(string.lower(id), query, 1, true) then return true end
        end
        return false
    end

    local function connection(): any
        local updated = state.lastUpdated
        local age: number? = nil
        if updated ~= nil then age = math.max(0, os.time() - updated) end
        if state.error ~= nil then
            if state.loaded then
                return {
                    state = "reconnecting",
                    label = "Reconnecting",
                    color = "status-warning",
                    detail = state.error,
                }
            end
            return {
                state = "offline",
                label = "Offline",
                color = "status-danger",
                detail = state.error,
            }
        end
        if not state.loaded then
            return {
                state = "reconnecting",
                label = "Connecting",
                color = "status-warning",
                detail = "Waiting for the first lounge snapshot.",
            }
        end
        if age ~= nil and age > 15 then
            return {
                state = "reconnecting",
                label = "Reconnecting",
                color = "status-warning",
                detail = "The last snapshot is " .. tostring(age) .. "s old; retrying.",
            }
        end
        return {
            state = "live",
            label = "Live",
            color = "status-success",
            detail = "Reading the agentmessage.lounge snapshot RPC.",
        }
    end

    local function chooseChannel(list: { any }, id: string?): string?
        if type(id) == "string" and id ~= "" then
            for _, channel in ipairs(list) do
                if channelKey(channel) == id then return id end
            end
        end
        for _, channel in ipairs(list) do
            if #members(channel) > 0 then
                local activeKey = channelKey(channel)
                if activeKey ~= "" then return activeKey end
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
                state.lastUpdated = os.time()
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
            state.narrowChat = false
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
        allMembers = allMembers,
        messages = channelMessages,
        allMessages = allMessages,
        lastMessage = lastMessage,
        activeCount = activeCount,
        totalCount = totalCount,
        globalActive = globalActive,
        channelKind = channelKind,
        channelKey = channelKey,
        channelID = function() return state.channelID end,
        selectedChannel = selectedChannel,
        selectedChannelID = selectedChannelID,
        searchEditor = search,
        query = cleanQuery,
        matchesSearch = matchesSearch,
        clearSearch = function()
            search:SetText("")
            state.query = ""
            changed:Fire()
        end,
        lastUpdated = function() return state.lastUpdated end,
        connection = connection,
        narrowChat = function() return state.narrowChat end,
        jumpSeq = function() return state.jumpSeq end,
        jumpToLatest = function()
            state.jumpSeq += 1
            changed:Fire()
        end,
        backToList = function()
            if not state.narrowChat then return end
            state.narrowChat = false
            changed:Fire()
        end,
        refresh = function() refresh(false) end,
        selectChannel = function(id: string)
            state.channelID = id
            state.narrowChat = true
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

--!strict
-- Dev-only preview half for the Agent Lounge Rune panel. The harness copies
-- this file, view.luau and data.luau into a temporary plugin folder and points
-- the Rune desktop at it. It never talks to an OpenCode server.

local plugin = require("@opencode/plugin")
local view = require("@self/view")
local data = require("@self/data")

return plugin.defineWindow(function(ctx)
    local Layout = ctx:GetService("Layout")
    local width = tonumber(data.width) or 1000
    local changed = ctx:CreateSignal()
    local search = ctx:CreateEditor("")

    local state = {
        loaded = true,
        loading = false,
        error = nil :: string?,
        query = search:Text(),
        channelID = data.selected :: string?,
        narrowChat = false,
        jumpSeq = 0,
        lastUpdated = math.max(0, math.floor(data.now / 1000) - 2),
    }

    search.Changed:Connect(function(value)
        state.query = tostring(value or "")
        changed:Fire()
    end)

    local function channelKind(channel: any): string
        if type(channel) == "table" and (channel.kind == "group" or channel.kind == "room") then
            return channel.kind
        end
        return "room"
    end

    local function channelKey(channel: any): string
        if type(channel) ~= "table" then return "" end
        if channel.id ~= nil then return tostring(channel.id) end
        if channel.name ~= nil then return tostring(channel.name) end
        return ""
    end

    local function channels(): { any }
        return data.channels or {}
    end

    local function sessionsByID(): { [string]: any }
        local map: { [string]: any } = {}
        for _, session in ipairs(data.sessions or {}) do
            if type(session) == "table" and type(session.id) == "string" then
                map[session.id] = session
            end
        end
        return map
    end

    local function isTalking(session: any): boolean
        if type(session) ~= "table" then return false end
        local activity = tostring(session.activity or "")
        return activity == "speaking" or activity == "thinking" or activity == "working"
            or activity == "waiting" or session.status == "working"
    end

    local function memberIDs(channel: any): { string }
        local out: { string } = {}
        if type(channel) ~= "table" or type(channel.memberIDs) ~= "table" then return out end
        for _, id in ipairs(channel.memberIDs) do
            local key = tostring(id)
            if key ~= "" then table.insert(out, key) end
        end
        return out
    end

    local function members(channel: any): { any }
        local out = {}
        if type(channel) ~= "table" then return out end
        local map = sessionsByID()
        local ids = channel.activeMemberIDs
        if type(ids) ~= "table" then ids = memberIDs(channel) end
        for _, id in ipairs(ids) do
            local session = map[tostring(id)]
            if session ~= nil and isTalking(session) then table.insert(out, session) end
        end
        return out
    end

    local function allMembers(channel: any): { any }
        local out = {}
        if type(channel) ~= "table" then return out end
        local map = sessionsByID()
        for _, id in ipairs(memberIDs(channel)) do
            local session = map[id]
            if session ~= nil then table.insert(out, session) end
        end
        return out
    end

    local function activeCount(channel: any): number
        if type(channel) ~= "table" then return 0 end
        local declared = tonumber(channel.active)
        if declared ~= nil and declared >= 0 then return math.floor(declared) end
        return #members(channel)
    end

    local function totalCount(channel: any): number
        return #memberIDs(channel)
    end

    local function globalActive(): number
        local count = 0
        for _, session in ipairs(data.sessions or {}) do
            if isTalking(session) then count += 1 end
        end
        return count
    end

    local function channelMessages(channel: any): { any }
        local out = {}
        if type(channel) ~= "table" then return out end
        local kind = channelKind(channel)
        local channelID = tostring(channel.id or "")
        local channelName = tostring(channel.name or "")
        local directory = tostring(channel.directory or "")
        local inChannel: { [string]: boolean } = {}
        for _, id in ipairs(memberIDs(channel)) do inChannel[id] = true end

        for _, message in ipairs(data.messages or {}) do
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
        return out
    end

    local function lastMessage(channel: any): any?
        local list = channelMessages(channel)
        if #list == 0 then return nil end
        return list[#list]
    end

    local function allMessages(): { any }
        return data.messages or {}
    end

    local function cleanQuery(): string
        return string.match(tostring(state.query or ""), "^%s*(.-)%s*$") or ""
    end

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
        return false
    end

    local function selectedChannel(): any?
        for _, channel in ipairs(channels()) do
            if channelKey(channel) == state.channelID then return channel end
        end
        for _, channel in ipairs(channels()) do
            if #members(channel) > 0 then return channel end
        end
        return channels()[1]
    end

    local function connection(): any
        return {
            state = "live",
            label = "Live",
            color = "status-success",
            detail = "Reading the local AgentMessage lounge preview fixture.",
        }
    end

    local env = {
        state = state,
        changed = changed,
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
        selectedChannel = selectedChannel,
        selectedChannelID = function()
            local channel = selectedChannel()
            return if channel ~= nil then channelKey(channel) else nil
        end,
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
        backToList = function()
            state.narrowChat = false
            changed:Fire()
        end,
        refresh = function() changed:Fire() end,
        selectChannel = function(id: string)
            state.channelID = id
            state.narrowChat = true
            changed:Fire()
        end,
        jumpSeq = function() return state.jumpSeq end,
        jumpToLatest = function()
            state.jumpSeq += 1
            changed:Fire()
        end,
    }

    ctx:AddTitlebarItem({
        id = "summary",
        show = function()
            return {
                label = "Lounge preview",
                title = "Open the Agent Lounge preview",
                icon = "status",
            }
        end,
        run = function()
            Layout:OpenPanel("main")
            Layout:ResizeSide(width)
            task.delay(0.15, function()
                Layout:ResizeSide(width)
            end)
        end,
    })

    ctx:AddPanel({
        id = "main",
        title = "Agent Lounge",
        description = "Headless preview of the Agent Lounge panel",
        icon = "status",
        width = width,
        launcher = true,
        fallback = true,
        render = function(v, props)
            return view.render(env, v, props)
        end,
    })
end)

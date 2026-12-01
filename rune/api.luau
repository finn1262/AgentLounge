--!strict
-- AgentMessage's "Agent Lounge" server RPC, called over the OpenCode server's
-- plugin RPC route. Read-only: the only method is `snapshot`.

local api = {}

local function errorMessage(res: any): string
    if type(res) == "table" then
        if type(res.error) == "string" and res.error ~= "" then
            return res.error
        end
        local body = res.json
        if type(body) == "table" then
            if type(body.message) == "string" and body.message ~= "" then
                return body.message
            end
            if type(body._tag) == "string" then
                return body._tag
            end
            if type(body.error) == "table" and type(body.error.message) == "string" then
                return body.error.message
            end
        end
    end
    return "AgentMessage lounge RPC snapshot failed"
end

local function invalidInput(res: any): boolean
    if type(res) ~= "table" then return false end
    local body = res.json
    if type(body) == "table" and body.type == "rpc.invalid_input" then return true end
    if type(res.text) == "string" then
        if string.find(res.text, "rpc.invalid_input", 1, true) then return true end
        if string.find(res.text, "Expected object", 1, true) then return true end
    end
    if type(res.error) == "string" then
        if string.find(res.error, "rpc.invalid_input", 1, true) then return true end
        if string.find(res.error, "Expected object", 1, true) then return true end
    end
    return false
end

local function attempt(server: any, payload: any): (boolean, any)
    return pcall(function()
        return server:RpcAsync("agentmessage.lounge", "snapshot", payload)
    end)
end

-- Rune 1.0 sends the input table as the request body; the OpenCode server's
-- RPC route expects { input = ... }. Discover which shape this host wants on
-- the first call, then keep using it. A newer host that wraps the input itself
-- succeeds on the raw shape, so it stays on that path.
local envelope: boolean? = nil

function api.snapshot(server: any): any
    local payload = {}
    local ok, res
    if envelope == true then
        ok, res = attempt(server, { input = payload })
    else
        ok, res = attempt(server, payload)
        if envelope == nil and (not ok or invalidInput(res)) then
            local retryOk, retryRes = attempt(server, { input = payload })
            if retryOk then
                envelope = true
            end
            ok, res = retryOk, retryRes
        elseif envelope == nil and ok then
            envelope = false
        end
    end
    if not ok then
        error(tostring(res), 0)
    end
    if type(res) ~= "table" then
        error("AgentMessage lounge RPC returned no response", 0)
    end
    if not res.ok then
        error(errorMessage(res), 0)
    end
    local body = res.json
    if type(body) == "table" then
        if body.output ~= nil then
            return body.output
        end
        if body.error ~= nil then
            local detail = body.error
            if type(detail) == "string" and detail ~= "" then
                error(detail, 0)
            end
            if type(detail) == "table" and type(detail.message) == "string" and detail.message ~= "" then
                error(detail.message, 0)
            end
            error("AgentMessage lounge RPC snapshot failed", 0)
        end
        if body._tag == "RpcError" or body._tag == "Failed" or body._tag == "rpc.invalid_input" then
            error(if type(body.message) == "string" and body.message ~= "" then body.message else body._tag, 0)
        end
        -- Some hosts return the snapshot body directly instead of { output }.
        if type(body.channels) == "table" or type(body.sessions) == "table" or type(body.rooms) == "table" then
            return body
        end
    end
    if body == nil then
        error("AgentMessage lounge RPC returned no snapshot", 0)
    end
    return body
end

return api

import { Rpc } from "@opencode/plugin"
import type { HubSnapshot } from "./hub"

type Json = Record<string, unknown>

const object = (properties: Record<string, Json>, required: string[] = []): Json => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
})

const method = (input: Json, output: Json) => ({
  input,
  output,
  errors: { failed: object({ message: { type: "string" } }, ["message"]) },
})

/**
 * Read-only Rune lounge RPC. The handler returns the same JSON-clean snapshot as
 * hub.snapshot(): { input: {}, output: HubSnapshot }. The output schema stays
 * open so optional snapshot fields never fail validation on the wire.
 */
export type LoungeSnapshot = HubSnapshot

export const loungeRpc = Rpc.define({
  id: "agentmessage.lounge",
  methods: {
    snapshot: method(object({}), { type: "object", additionalProperties: true }),
  },
  events: {},
})

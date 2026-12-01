import { readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { cleanupHomes, freshStore } from "./helpers"
import type { Participant } from "../src/store"

afterEach(() => {
  cleanupHomes()
})

function participant(sessionID: string, directory: string, extra: Partial<Participant> = {}): Participant {
  return { sessionID, directory, lastSeen: 0, ...extra }
}

describe("dataStamp", () => {
  it("changes when messages, participants or channels change", async () => {
    const { store, home } = await freshStore()
    const directory = join(home, "project")
    const initial = await store.dataStamp()

    await store.append({
      id: "m1",
      ts: Date.now(),
      from: participant("peer", directory),
      to: { kind: "session", sessionID: "me" },
      text: "hello",
    })
    const afterMessage = await store.dataStamp()
    expect(afterMessage).not.toBe(initial)

    await store.touchParticipant(participant("me", directory, { title: "Me" }))
    const afterParticipant = await store.dataStamp()
    expect(afterParticipant).not.toBe(afterMessage)

    await store.createChannel({ name: "room", directory, members: ["me"], createdBy: "me" })
    expect(await store.dataStamp()).not.toBe(afterParticipant)
  })
})

describe("touchParticipants", () => {
  it("persists a batch in one read-modify-write", async () => {
    const { store, home } = await freshStore()
    const directory = join(home, "project")
    await store.touchParticipants([
      participant("a", directory, { title: "A" }),
      participant("b", directory, { title: "B" }),
      participant("a", directory, { title: "A2" }),
    ])
    const all = await store.participants()
    expect(all.map((entry) => entry.sessionID).sort()).toEqual(["a", "b"])
    expect(all.find((entry) => entry.sessionID === "a")?.title).toBe("A2")
    const disk = JSON.parse(readFileSync(join(home, "participants.json"), "utf8")) as Record<
      string,
      Participant
    >
    expect(Object.keys(disk).sort()).toEqual(["a", "b"])
  })
})

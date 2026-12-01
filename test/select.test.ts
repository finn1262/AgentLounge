import { describe, expect, it } from "vitest"
import { hasMore, newestMessages } from "../src/select"

const items = ["oldest", "middle", "newest"]

describe("newestMessages", () => {
  it("takes the tail and returns it newest first", () => {
    expect(newestMessages(items, 2)).toEqual(["newest", "middle"])
    expect(newestMessages(items, 3)).toEqual(["newest", "middle", "oldest"])
  })

  it("returns everything when the limit exceeds the list", () => {
    expect(newestMessages(items, 50)).toEqual(["newest", "middle", "oldest"])
    expect(newestMessages(items, 0)).toEqual([])
    expect(newestMessages(items, -2)).toEqual([])
    expect(newestMessages(items, Number.NaN)).toEqual([])
    expect(newestMessages([], 5)).toEqual([])
  })

  it("does not mutate the input list", () => {
    const before = [...items]
    newestMessages(items, 2)
    expect(items).toEqual(before)
  })
})

describe("hasMore", () => {
  it("reports whether entries older than the limit exist", () => {
    expect(hasMore(items, 2)).toBe(true)
    expect(hasMore(items, 3)).toBe(false)
    expect(hasMore(items, 50)).toBe(false)
    expect(hasMore(items, 0)).toBe(true)
    expect(hasMore([], 5)).toBe(false)
  })
})

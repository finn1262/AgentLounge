import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { vi } from "vitest"
import type * as Store from "../src/store"

export type StoreModule = typeof Store

const homes: string[] = []

export function makeHome(prefix = "agentlounge-store-"): string {
  const home = mkdtempSync(join(tmpdir(), prefix))
  homes.push(home)
  return home
}

export async function loadStore(home: string): Promise<StoreModule> {
  vi.resetModules()
  vi.stubEnv("AGENTLOUNGE_HOME", home)
  vi.stubEnv("AGENTMESSAGE_HOME", "")
  return import("../src/store")
}

export async function freshStore(
  prefix?: string,
): Promise<{ store: StoreModule; home: string }> {
  const home = makeHome(prefix)
  return { store: await loadStore(home), home }
}

export function cleanupHomes(): void {
  for (const home of homes) rmSync(home, { recursive: true, force: true })
  homes.length = 0
  vi.unstubAllEnvs()
}

import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effect, Layer } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
	AdBlocker,
	AdBlockerHost,
	adBlockerHostOf,
	normalizeAdBlockerHost,
	readAdBlockerConfig,
} from "./adblocker.ts"
import { Storage } from "./storage.ts"

const testLayer = AdBlocker.layer.pipe(
	Layer.provide(Layer.mergeAll(Storage.layer, AdBlockerHost.noop)),
	Layer.provide(NodeServices.layer),
)

const dirs: Array<string> = []
const makeTempDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "bark-adblocker-"))
	dirs.push(dir)
	return dir
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("AdBlocker", () => {
	it("normalizes hosts and extracts web hosts from URLs", () => {
		expect(normalizeAdBlockerHost("  WWW.Example.COM ")).toBe("example.com")
		expect(adBlockerHostOf("https://www.nytimes.com/section/tech")).toBe("nytimes.com")
		expect(adBlockerHostOf("file:///tmp/page.html")).toBeNull()
	})

	it("persists global toggle and per-host allowlist via Storage", async () => {
		const dir = makeTempDir()

		await Effect.runPromise(
			Effect.gen(function* () {
				const blocker = yield* AdBlocker
				yield* blocker.load(dir)
				expect(blocker.snapshot().enabled).toBe(true)
				expect(blocker.isEnabledForHost("example.com")).toBe(true)

				yield* blocker.setHostEnabled("www.example.com", false)
				expect(blocker.isEnabledForHost("example.com")).toBe(false)
				expect(blocker.isEnabledForHost("other.com")).toBe(true)

				yield* blocker.setEnabled(false)
				expect(blocker.isEnabledForHost("other.com")).toBe(false)
			}).pipe(Effect.provide(testLayer)),
		)

		const reloaded = await Effect.runPromise(
			Effect.gen(function* () {
				const blocker = yield* AdBlocker
				yield* blocker.load(dir)
				return blocker.snapshot()
			}).pipe(Effect.provide(testLayer)),
		)

		expect(reloaded).toEqual({
			enabled: false,
			disabledHosts: ["example.com"],
		})
	})

	it("falls back cleanly on corrupt or missing config JSON", () => {
		expect(readAdBlockerConfig(undefined)).toEqual({ enabled: true, disabledHosts: [] })
		expect(readAdBlockerConfig("{bad")).toEqual({ enabled: true, disabledHosts: [] })
	})
})

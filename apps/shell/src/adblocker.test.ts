import { FiltersEngine, Request } from "@ghostery/adblocker"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effect, Layer } from "effect"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
	AdBlocker,
	AdBlockerHost,
	adBlockerHostOf,
	normalizeAdBlockerHost,
	readAdBlockerConfig,
	type AdBlockerAdapter,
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

	it("returns redirect payloads and resolves eTLD+1 domain for subdomain cosmetics and scriptlets", async () => {
		const dir = makeTempDir()
		const engine = FiltersEngine.parse(
			[
				"||adstudio-assets.scdn.co^$media,redirect=noop-1s.mp4,domain=open.spotify.com",
				"spotify.com##.spotify-ad-banner",
				"spotify.com##+js(set-constant, navigator.globalPrivacyControl, false)",
			].join("\n"),
		)
		engine.updateResources(
			JSON.stringify({
				redirects: [
					{
						name: "noop-1s.mp4",
						aliases: [],
						body: Buffer.from("ftypM4V ").toString("base64"),
						contentType: "video/mp4;base64",
					},
				],
				scriptlets: [
					{
						name: "set-constant.js",
						aliases: ["set-constant"],
						body: "window.__scriptletRan = true;",
						dependencies: [],
					},
				],
			}),
			"test",
		)
		writeFileSync(join(dir, "adblocker-engine.bin"), engine.serialize())

		let bound: AdBlockerAdapter | null = null
		const hostLayer = AdBlockerHost.layer({
			bind: (adapter) => {
				bound = adapter
				return () => {
					bound = null
				}
			},
		})
		const layer = AdBlocker.layer.pipe(
			Layer.provide(Layer.mergeAll(Storage.layer, hostLayer)),
			Layer.provide(NodeServices.layer),
		)

		await Effect.runPromise(
			Effect.gen(function* () {
				const blocker = yield* AdBlocker
				yield* blocker.load(dir)
				// Wait briefly for the forked refreshEngine fiber to deserialize the fresh cache file.
				yield* Effect.sleep("50 millis")
				expect(bound).not.toBeNull()
				if (bound === null) return

				const adRequest = Request.fromRawDetails({
					url: "https://adstudio-assets.scdn.co/mp3/ad.mp3",
					sourceUrl: "https://open.spotify.com/",
					type: "media",
				})
				const verdict = bound.evaluate("https://open.spotify.com/", adRequest, 7)
				expect(verdict._tag).toBe("Redirect")
				if (verdict._tag === "Redirect") {
					expect(verdict.resource.filename).toBe("noop-1s.mp4")
					expect(verdict.resource.contentType).toBe("video/mp4;base64")
				}
				expect(blocker.blockedCountFor(7)).toBe(1)

				// Domain-level rules on `spotify.com` must match subdomain `open.spotify.com`.
				expect(bound.cosmeticsFor("https://open.spotify.com/playlist/123")).toContain(
					".spotify-ad-banner",
				)
				const scripts = bound.scriptletsFor("https://open.spotify.com/playlist/123")
				expect(scripts.length).toBeGreaterThan(0)
				expect(scripts.join("\n")).toContain("__scriptletRan")

				// Disabling the host turns off redirects, cosmetics, and scriptlets.
				yield* blocker.setHostEnabled("open.spotify.com", false)
				expect(bound.evaluate("https://open.spotify.com/", adRequest, 7)).toEqual({ _tag: "Allow" })
				expect(bound.cosmeticsFor("https://open.spotify.com/playlist/123")).toBe("")
				expect(bound.scriptletsFor("https://open.spotify.com/playlist/123")).toEqual([])
			}).pipe(Effect.provide(layer)),
		)
	})
})

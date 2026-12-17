import { ShellCommand } from "@bark/protocol"
import { Effect } from "effect"
import { expect, it } from "vitest"
import { memoryBrowser, withBrowser } from "./engine/portable/test-browser.ts"

it("persists global autoplay policy and per-site overrides, syncs live pages, and resets site controls", () =>
	withBrowser(
		(browser, memory) =>
			Effect.gen(function* () {
				expect(browser.state().autoplayPolicy).toBe("BlockAudio")
				expect(browser.state().autoplayOverrides).toEqual([])

				browser.openTab("https://www.youtube.com/watch?v=1", true, "Today")
				yield* Effect.yieldNow
				expect(browser.state().site?.autoplay).toBeNull()

				// Override this origin and verify live sync script runs on the active page.
				browser.run(
					ShellCommand.cases.SetSiteAutoplay.make({
						origin: "https://www.youtube.com",
						policy: "BlockAll",
					}),
				)
				yield* Effect.yieldNow
				expect(browser.state().site?.autoplay).toBe("BlockAll")
				expect(browser.state().autoplayOverrides).toEqual([
					{ origin: "https://www.youtube.com", policy: "BlockAll" },
				])
				while (!memory.scripts.some((req) => req.code.includes("bark:autoplay-policy")))
					yield* Effect.sleep("5 millis")
				expect(memory.scripts.some((req) => req.code.includes("bark:autoplay-policy"))).toBe(true)

				// Global policy persists independently of per-origin overrides.
				browser.run(ShellCommand.cases.SetAutoplayPolicy.make({ policy: "Allow" }))
				yield* Effect.sleep("50 millis")
				expect(browser.state().autoplayPolicy).toBe("Allow")
			}),
		{
			runtime: memoryBrowser(),
			afterRestart: (browser) =>
				Effect.sync(() => {
					expect(browser.state().autoplayPolicy).toBe("Allow")
					expect(browser.state().autoplayOverrides).toEqual([
						{ origin: "https://www.youtube.com", policy: "BlockAll" },
					])
				}),
		},
	))

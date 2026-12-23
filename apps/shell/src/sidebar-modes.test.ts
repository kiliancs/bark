import { ShellCommand, sidebarLeftOf } from "@bark/protocol"
import { Effect } from "effect"
import { expect, it } from "vitest"
import { memoryBrowser, withBrowser } from "./engine/portable/test-browser.ts"

it("supports Visible, Minimal, and Hidden modes, compact layout, ToggleSidebar, and persistence", () =>
	withBrowser(
		(browser) =>
			Effect.gen(function* () {
				expect(browser.state().sidebarMode).toBe("Visible")
				expect(browser.state().sidebarVisible).toBe(true)
				expect(browser.state().compactSidebar).toBe(false)

				// Switching to Minimal leaves sidebarVisible false and computes Minimal page offset.
				browser.run(ShellCommand.cases.SetSidebarMode.make({ mode: "Minimal" }))
				yield* Effect.yieldNow
				expect(browser.state().sidebarMode).toBe("Minimal")
				expect(browser.state().sidebarVisible).toBe(false)
				expect(sidebarLeftOf("Minimal", 260)).toBe(56)

				// Toggling sidebar from Minimal shows Visible; toggling again returns to Minimal.
				browser.runUserAction("ToggleSidebar", "Ui")
				yield* Effect.yieldNow
				expect(browser.state().sidebarMode).toBe("Visible")
				expect(browser.state().sidebarVisible).toBe(true)

				browser.runUserAction("ToggleSidebar", "Ui")
				yield* Effect.yieldNow
				expect(browser.state().sidebarMode).toBe("Minimal")
				expect(browser.state().sidebarVisible).toBe(false)

				// Selecting Hidden makes ToggleSidebar cycle Visible <-> Hidden again.
				browser.run(ShellCommand.cases.SetSidebarMode.make({ mode: "Hidden" }))
				yield* Effect.yieldNow
				expect(browser.state().sidebarMode).toBe("Hidden")

				browser.runUserAction("ToggleSidebar", "Ui")
				yield* Effect.yieldNow
				expect(browser.state().sidebarMode).toBe("Visible")
				expect(browser.state().sidebarVisible).toBe(true)

				browser.runUserAction("ToggleSidebar", "Ui")
				yield* Effect.yieldNow
				expect(browser.state().sidebarMode).toBe("Hidden")
				expect(browser.state().sidebarVisible).toBe(false)

				// Minimal and compact mode are saved across restart.
				browser.run(ShellCommand.cases.SetSidebarMode.make({ mode: "Minimal" }))
				browser.run(ShellCommand.cases.SetCompactSidebar.make({ compact: true }))
				yield* Effect.sleep("50 millis")
				expect(browser.state().sidebarMode).toBe("Minimal")
				expect(browser.state().compactSidebar).toBe(true)
			}),
		{
			runtime: memoryBrowser(),
			afterRestart: (browser) =>
				Effect.gen(function* () {
					expect(browser.state().sidebarMode).toBe("Minimal")
					expect(browser.state().sidebarVisible).toBe(false)
					expect(browser.state().compactSidebar).toBe(true)
					// After restarting in Minimal mode, ⌘S still toggles Visible <-> Minimal.
					browser.runUserAction("ToggleSidebar", "Ui")
					yield* Effect.yieldNow
					expect(browser.state().sidebarMode).toBe("Visible")
					browser.runUserAction("ToggleSidebar", "Ui")
					yield* Effect.yieldNow
					expect(browser.state().sidebarMode).toBe("Minimal")
				}),
		},
	))

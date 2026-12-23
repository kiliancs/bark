import { HtmlLocator } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { expect, it } from "vitest"
import { publish, withBrowserPlay } from "./test-browser-play.ts"
import { mountOverlay as mount, runPlay as run } from "./test-play.ts"
import { testBrowser } from "./test-shell.ts"

const radio = (name: string) => HtmlLocator.role("radio", { name })
const switchControl = (name: string) => HtmlLocator.role("switch", { name })
const button = (name: string) => HtmlLocator.role("button", { name })
const sidebar = Locator.tag("aside")

it("switches Visible, Minimal, and Hidden modes and toggles compact sidebar in Settings", () =>
	run(
		Effect.gen(function* () {
			const { shell, play } = yield* mount
			yield* shell.state({
				...testBrowser,
				overlay: { _tag: "Settings", section: "General" },
			})
			yield* play.click(radio("Minimal"))
			expect(shell.sent).toContainEqual({ _tag: "SetSidebarMode", mode: "Minimal" })
			yield* play.click(radio("Hidden"))
			expect(shell.sent).toContainEqual({ _tag: "SetSidebarMode", mode: "Hidden" })
			yield* play.click(switchControl("Compact sidebar"))
			expect(shell.sent).toContainEqual({ _tag: "SetCompactSidebar", compact: true })
		}),
	))

it("shows Minimal rail, expands on hover, and hides header and New Tab when compact", () =>
	withBrowserPlay(({ app }, browser) =>
		Effect.gen(function* () {
			browser.openTab("https://example.com/", true, "Today")
			browser.openTab("https://pinned.example/", false, "Pinned")
			yield* publish

			browser.run({ _tag: "SetSidebarMode", mode: "Minimal" })
			yield* TestClock.adjust(400)
			yield* publish

			expect(browser.state().sidebarMode).toBe("Minimal")
			expect(browser.state().sidebarVisible).toBe(false)
			// Minimal rail renders the active profile's tabs, New Tab button, and profile button.
			yield* app.expect(button("example.com")).toExist()
			yield* app.expect(button("pinned.example")).toExist()
			yield* app.expect(button("Personal")).toExist()
			yield* app.expect(button("New Tab")).toExist()

			// Clicking a tab icon in the Minimal rail optimistically activates it and carries data-select-tab for Rune.
			yield* app.expect(button("pinned.example")).toHaveAttribute("data-select-tab")
			yield* app.click(button("pinned.example"))
			yield* app.expect(button("pinned.example")).toHaveAttribute("class", "minimal-tab active")

			// Hovering over the Minimal rail reveals the full floating sidebar.
			yield* app.fire(sidebar, "mouseenter", { x: 20, y: 200 })
			yield* TestClock.adjust(140)
			yield* publish
			expect(browser.state().sidebarFloating).toBe(true)

			// Show Sidebar pins back to Visible mode.
			yield* app.click(button("Show Sidebar"))
			yield* TestClock.adjust(400)
			yield* publish
			expect(browser.state().sidebarMode).toBe("Visible")
			expect(browser.state().sidebarVisible).toBe(true)

			// Compact mode hides the New Tab button while leaving tabs visible.
			browser.run({ _tag: "SetCompactSidebar", compact: true })
			yield* publish
			expect(browser.state().compactSidebar).toBe(true)
			yield* app.expect(button("New Tab")).toBeAbsent()
			yield* app.expect(button("example.com")).toExist()
		}),
	))

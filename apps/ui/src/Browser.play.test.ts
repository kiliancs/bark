import type { ShellCommand } from "@bark/protocol"
import { Channel } from "@bark/protocol/channels"
import { Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { expect, it } from "vitest"
import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing"
import { Locator, TestHost } from "@effect/ui/testing"
import { overlayHost } from "./test-overlay.ts"
import { App } from "./App.ts"
import { TAB_DRAG } from "./SplitDrop.ts"
import { Overlay } from "./Overlay.ts"
import { bridgeFrom, ShellBridge } from "./ShellBridge.ts"
import { DOWNLOADS_EXIT_MS, PALETTE_EXIT_MS, THEME_EDITOR_EXIT_MS } from "./overlay-exit.ts"
import { HOVER_LEAVE_GRACE_MS } from "./Sidebar.ts"
import { withBrowser, memoryBrowser } from "../../shell/src/engine/portable/test-browser.ts"
import type { memoryEngine } from "../../shell/src/engine/portable/memory.ts"
import type { Browser } from "../../shell/src/browser.ts"

type Memory = ReturnType<typeof memoryEngine>

/** Two documents, each with its own IPC state baseline and the same browser clock. */
const mount = (memory: Memory) =>
	Effect.gen(function* () {
		const commands: Array<ShellCommand["_tag"]> = []
		const documentBridge = (name: "overlay" | null) =>
			Effect.gen(function* () {
				const view = memory.commands.find(
					(cmd) => cmd.op === "ui" && new URL(cmd.url).searchParams.get("view") === name,
				)
				if (!view) return yield* Effect.die(new Error("Missing UI view"))
				const id = view.id
				return bridgeFrom({
					send: (payload) => {
						commands.push(payload._tag)
						memory.emit({ _tag: "Message", id, channel: Channel.command, payload })
					},
					ready: () => memory.emit({ _tag: "Message", id, channel: Channel.ready, payload: null }),
					onState: (receive) => memory.onMessage(id, Channel.state, receive),
					onHistory: (receive) => memory.onMessage(id, Channel.history, receive),
				})
			})
		const app = yield* HtmlPlay.make(App, {}).pipe(
			Effect.provideService(ShellBridge, yield* documentBridge(null)),
		)
		const play = yield* HtmlPlay.make(Overlay, {}).pipe(
			Effect.provideService(ShellBridge, yield* documentBridge("overlay")),
		)
		yield* publish
		return { app, play, commands }
	})

// Let the shell publish its batched updates before settling the renderer.
const publish = TestClock.adjust("32 millis").pipe(Effect.andThen(TestHost.settle))

const withBrowserPlay = <E>(
	steps: (
		views: Effect.Success<ReturnType<typeof mount>>,
		browser: Browser["Service"],
	) => Effect.Effect<void, E, TestHost.TestHost>,
	mode: "Memory" | "Hybrid" = "Memory",
) =>
	withBrowser(
		(browser, memory) =>
			mount(memory).pipe(
				Effect.flatMap((views) => steps(views, browser)),
				Effect.scoped,
				Effect.provide(overlayHost),
			),
		{
			trial: mode === "Hybrid" ? "Hybrid" : undefined,
			runtime: memoryBrowser().pipe(Layer.provideMerge(TestClock.layer())),
		},
	)

it.each(["Memory", "Hybrid"] as const)("opens a tab through the %s engine and updates the overlay", (mode) =>
	withBrowserPlay(
		({ app, play }, browser) =>
			Effect.gen(function* () {
				yield* app.click(HtmlLocator.role("button", { name: "New Tab" }))
				yield* publish
				const field = HtmlLocator.role("combobox", { name: "Search or enter URL" })
				const url = mode === "Hybrid" ? "https://www.netflix.com/browse" : "https://example.org/test"
				yield* play.type(field, url)
				yield* play.keydown(field, "Enter")
				yield* publish

				yield* TestClock.adjust(PALETTE_EXIT_MS)
				expect(browser.state().tabs.map((t) => t.url)).toContain(url)
				expect(browser.state().overlay).toBeNull()
				if (mode === "Hybrid") expect(browser.state().engineTrial?.current).toBe("WebKit")
				yield* play
					.expect(HtmlLocator.role("dialog", { name: "Command Bar" }))
					.toHaveAttribute("inert")
				yield* play.expect(field).toHaveValue("")
			}),
		mode,
	),
)

it("opens feedback from the sidebar and cancels without sending", () =>
	withBrowserPlay(({ app, play, commands }, browser) =>
		Effect.gen(function* () {
			yield* app.click(HtmlLocator.role("button", { name: "Send Feedback" }))
			yield* publish
			yield* play.expect(HtmlLocator.role("dialog", { name: "Send Feedback" })).toExist()
			yield* play.type(Locator.attr("aria-label", "Title"), "Discard this draft")
			yield* play.click(HtmlLocator.role("button", { name: "Cancel" }))
			yield* publish
			expect(browser.state().overlay).toBeNull()
			yield* TestClock.adjust(PALETTE_EXIT_MS)
			yield* play.expect(HtmlLocator.role("dialog", { name: "Send Feedback" })).toBeAbsent()
			expect(commands).toContain("CloseOverlay")
			expect(commands).not.toContain("SubmitFeedback")
		}),
	))

it("opens and dismisses downloads through the sidebar", () =>
	withBrowserPlay(({ app, play }, browser) =>
		Effect.gen(function* () {
			yield* app.click(HtmlLocator.role("button", { name: "Downloads" }))
			yield* publish
			yield* play.expect(HtmlLocator.role("dialog", { name: "Downloads" })).toExist()
			yield* play.keydown("document", "Escape")
			yield* publish
			expect(browser.state().overlay).toBeNull()
		}),
	))

it("creates a folder, pins a dropped tab into it and toggles the folder", () =>
	withBrowserPlay(({ app, play }, browser) =>
		Effect.gen(function* () {
			const id = browser.openTab("https://work.example/", true, "Today")
			yield* publish
			yield* app.click(HtmlLocator.role("button", { name: "New" }))
			yield* publish
			yield* play.click(HtmlLocator.role("menuitem", { name: /New Folder/ }))
			yield* publish
			const field = Locator.attr("aria-label", "Folder Name")
			yield* app.type(field, "Work")
			yield* app.keydown(field, "Enter")
			yield* publish
			const folder = HtmlLocator.role("button", { name: "Work" })
			yield* app.drop(folder, { data: { [TAB_DRAG]: id }, height: 30, y: 20 })
			yield* publish
			const work = browser.state().folders.find((item) => item.name === "Work")
			expect(work).toBeDefined()
			expect(browser.state().tabs.find((tab) => tab.id === id)).toMatchObject({
				zone: "Pinned",
				folder: work?.id,
			})
			yield* app.click(folder)
			yield* publish
			yield* app.expect(folder).toHaveAttribute("aria-expanded", "false")
			yield* app.click(folder)
			yield* publish
			yield* app.expect(folder).toHaveAttribute("aria-expanded", "true")
		}),
	))

it("opens a second pane from the split palette and restores a single tab on close", () =>
	withBrowserPlay(({ app, play }, browser) =>
		Effect.gen(function* () {
			const original = browser.openTab("https://first.example/", true, "Today")
			browser.runUserAction("SplitView", "Ui")
			yield* publish
			const field = HtmlLocator.role("combobox", { name: "Search or enter URL" })
			yield* play.type(field, "https://second.example/")
			yield* play.keydown(field, "Enter")
			yield* publish
			const split = Locator.attr("aria-label", "Split View")
			yield* app.expect(split).toExist()
			const second = browser.state().tabs.find((tab) => tab.url === "https://second.example/")
			expect(second).toBeDefined()
			expect(browser.state().splits[0]?.tabs).toEqual([original, second?.id])
			yield* app.click(HtmlLocator.role("button", { name: "Close second.example" }))
			yield* publish
			yield* app.expect(split).toBeAbsent()
			expect(browser.state().tabs.some((tab) => tab.id === second?.id)).toBe(false)
			expect(browser.activeTabId()).toBe(original)
		}),
	))

it("applies a theme mode to the active profile and reflects it after reopening", () =>
	withBrowserPlay(({ play }, browser) =>
		Effect.gen(function* () {
			browser.runUserAction("EditTheme", "Ui")
			yield* publish
			const dark = HtmlLocator.role("button", { name: "Dark" })
			yield* play.expect(dark).toHaveAttribute("aria-pressed", "false")
			yield* play.click(dark)
			yield* publish
			yield* play.expect(dark).toHaveAttribute("aria-pressed", "true")
			yield* play.keydown("document", "Escape")
			yield* publish
			expect(browser.state().overlay).toBeNull()
			yield* TestClock.adjust(THEME_EDITOR_EXIT_MS)
			yield* play.expect(dark).toBeAbsent()
			browser.runUserAction("EditTheme", "Ui")
			yield* publish
			yield* play.expect(dark).toHaveAttribute("aria-pressed", "true")
			const state = browser.state()
			expect(state.profiles.find((profile) => profile.id === state.activeProfileId)?.themeId).toBe(
				state.themeId,
			)
			expect(state.themes.find((theme) => theme.id === state.themeId)?.look).toMatchObject({
				_tag: "Fixed",
				backdrop: { scheme: "Dark" },
			})
		}),
	))

it.each([
	["ImportFromArc", "Arc isn’t on this computer"],
	["ImportBookmarks", "No other browser here"],
] as const)("shows an empty %s scan without reading local profiles", (action, heading) =>
	withBrowserPlay(({ play }, browser) =>
		Effect.gen(function* () {
			browser.runUserAction(action, "Ui")
			yield* publish
			yield* play.expect(Locator.text(heading)).toExist()
			yield* play.click(HtmlLocator.role("button", { name: "Close" }))
			yield* publish
			expect(browser.state().overlay).toBeNull()
		}),
	),
)

it("reuses the full sidebar on Minimal hover with current URL, profile switching and context menus", () =>
	withBrowserPlay(({ app, play }, browser) =>
		Effect.gen(function* () {
			const tabId = browser.openTab("https://docs.example.org/guide", true, "Today")
			browser.run({ _tag: "SetAddressBar", place: "Sidebar" })
			browser.run({ _tag: "SetSidebarMode", mode: "Minimal" })
			browser.runUserAction("NewPrivateProfile", "Ui")
			yield* publish
			browser.run({ _tag: "CloseOverlay" })
			yield* publish
			yield* TestClock.adjust(PALETTE_EXIT_MS)
			yield* publish

			const secondProfile = browser.state().activeProfileId
			const firstProfile = browser.state().profiles.find((p) => p.id !== secondProfile)
			expect(firstProfile).toBeDefined()
			if (firstProfile === undefined) return
			browser.run({ _tag: "SelectProfile", id: firstProfile.id })
			yield* publish

			// Hovering the minimal rail opens the floating Sidebar in the overlay view.
			yield* app.fire(Locator.tag("aside"), "mouseenter")
			yield* publish
			expect(browser.state().sidebarHovered).toBe(true)

			// Shows the current URL in the sidebar address bar, not just a static search button.
			const address = HtmlLocator.role("button", { name: "Search or enter URL" })
			yield* play.expect(address).toExist()
			yield* play.expect(Locator.text("docs.example.org")).toExist()
			yield* play.expect(HtmlLocator.role("button", { name: "Copy Link" })).toExist()

			// Right-clicking a tab opens its context menu while keeping the floating sidebar mounted.
			yield* play.fire(Locator.attr("data-tab", tabId), "contextmenu", { x: 40, y: 120 })
			yield* publish
			yield* play.expect(HtmlLocator.role("menu")).toExist()
			yield* play.expect(Locator.tag("aside")).toExist()
			yield* play.click(HtmlLocator.role("menuitem", { name: "Pin Tab" }))
			yield* publish
			expect(browser.state().tabs.find((tab) => tab.id === tabId)?.zone).toBe("Pinned")

			// Re-hovering allows switching profiles from the bottom bar.
			yield* TestClock.adjust(PALETTE_EXIT_MS)
			yield* publish
			yield* app.fire(Locator.tag("aside"), "mouseenter")
			yield* publish
			const otherProfile = browser.state().profiles.find((p) => p.id === secondProfile)
			expect(otherProfile).toBeDefined()
			if (otherProfile === undefined) return
			yield* play.click(HtmlLocator.role("button", { name: otherProfile.name }))
			yield* publish
			expect(browser.state().activeProfileId).toBe(secondProfile)
		}),
	))

it("preserves favorites grid height in Minimal mode so tabs keep their vertical position", () =>
	withBrowserPlay(({ app }, browser) =>
		Effect.gen(function* () {
			browser.openTab("https://one.example/", true, "Favorite")
			browser.openTab("https://two.example/", false, "Favorite")
			browser.run({ _tag: "SetSidebarMode", mode: "Minimal" })
			yield* publish
			yield* app
				.expect(Locator.attr("class", "favorites-zone"))
				.toHaveAttribute("style", /--favorites-height:\s*48px/)
		}),
	))

it("keeps the floating sidebar open when closing a tab and applies a grace period on mouse leave", () =>
	withBrowserPlay(({ app, play }, browser) =>
		Effect.gen(function* () {
			browser.openTab("https://keep.example/", true, "Today")
			browser.openTab("https://close-me.example/", false, "Today")
			browser.run({ _tag: "SetSidebarMode", mode: "Minimal" })
			yield* publish

			yield* app.fire(Locator.tag("aside"), "mouseenter")
			yield* publish
			expect(browser.state().sidebarHovered).toBe(true)

			// Closing a tab via the x button (and any synthetic mouseleave inside the sidebar) keeps it open.
			yield* play.click(HtmlLocator.role("button", { name: "Close close-me.example" }))
			yield* play.fire(Locator.tag("aside"), "mouseleave", { x: 220, y: 140 })
			yield* TestClock.adjust(HOVER_LEAVE_GRACE_MS + 50)
			yield* publish
			expect(browser.state().tabs.some((tab) => tab.url === "https://close-me.example/")).toBe(false)
			expect(browser.state().sidebarHovered).toBe(true)

			// Exiting the sidebar starts the grace period; re-entering before it expires cancels collapse.
			yield* play.fire(Locator.tag("aside"), "mouseleave", { x: 280, y: 140 })
			yield* TestClock.adjust(Math.floor(HOVER_LEAVE_GRACE_MS / 2))
			yield* publish
			expect(browser.state().sidebarHovered).toBe(true)
			yield* play.fire(Locator.tag("aside"), "mouseenter", { x: 200, y: 140 })
			yield* TestClock.adjust(HOVER_LEAVE_GRACE_MS + 50)
			yield* publish
			expect(browser.state().sidebarHovered).toBe(true)

			// Staying outside past the grace period collapses the floating sidebar.
			yield* play.fire(Locator.tag("aside"), "mouseleave", { x: 280, y: 140 })
			yield* TestClock.adjust(HOVER_LEAVE_GRACE_MS)
			yield* publish
			expect(browser.state().sidebarHovered).toBe(false)
		}),
	))

it("keeps the floating Minimal sidebar open when leaving the Downloads button inside the sidebar", () =>
	withBrowserPlay(({ app, play }, browser) =>
		Effect.gen(function* () {
			browser.run({ _tag: "SetSidebarMode", mode: "Minimal" })
			yield* publish

			yield* app.fire(Locator.tag("aside"), "mouseenter")
			yield* publish
			expect(browser.state().sidebarHovered).toBe(true)

			// Hovering the Downloads button opens the Downloads peek over the floating sidebar.
			yield* play.fire(HtmlLocator.role("button", { name: "Downloads" }), "mouseenter")
			yield* TestClock.adjust("140 millis")
			yield* publish
			expect(browser.state().overlay).toMatchObject({ _tag: "Downloads", expanded: false })
			expect(browser.state().sidebarHovered).toBe(true)

			// Moving off the Downloads button onto the expanded sidebar closes the peek but keeps the sidebar open.
			yield* play.fire(Locator.attr("data-downloads-bucket", "true"), "mouseleave", { x: 120, y: 400 })
			yield* play.fire(Locator.attr("data-downloads-region", "sidebar"), "mouseenter")
			yield* TestClock.adjust("220 millis")
			yield* publish
			yield* TestClock.adjust(DOWNLOADS_EXIT_MS)
			yield* publish
			expect(browser.state().overlay).toBeNull()
			expect(browser.state().sidebarHovered).toBe(true)

			// Leaving the floating sidebar past the grace period collapses it.
			yield* play.fire(Locator.tag("aside"), "mouseleave", { x: 320, y: 400 })
			yield* TestClock.adjust(HOVER_LEAVE_GRACE_MS)
			yield* publish
			expect(browser.state().sidebarHovered).toBe(false)
		}),
	))

it("collapses the floating Minimal sidebar when moving from Downloads peek outside the sidebar", () =>
	withBrowserPlay(({ app, play }, browser) =>
		Effect.gen(function* () {
			browser.run({ _tag: "SetSidebarMode", mode: "Minimal" })
			yield* publish

			yield* app.fire(Locator.tag("aside"), "mouseenter")
			yield* publish

			// Moving from the Downloads button onto the sidebar region then outside before WaitToClose collapses both.
			yield* play.fire(HtmlLocator.role("button", { name: "Downloads" }), "mouseenter")
			yield* TestClock.adjust("140 millis")
			yield* publish
			yield* play.fire(Locator.attr("data-downloads-bucket", "true"), "mouseleave", { x: 120, y: 400 })
			yield* play.fire(Locator.attr("data-downloads-region", "sidebar"), "mouseenter")
			yield* play.fire(Locator.attr("data-downloads-region", "sidebar"), "mouseleave", {
				x: 350,
				y: 400,
			})
			yield* play.fire(Locator.attr("data-downloads-region", "outside"), "mouseenter")
			yield* TestClock.adjust("220 millis")
			yield* publish
			yield* TestClock.adjust(DOWNLOADS_EXIT_MS)
			yield* publish
			expect(browser.state().overlay).toBeNull()
			expect(browser.state().sidebarHovered).toBe(false)

			// Moving directly outside the sidebar from the Downloads peek also collapses both.
			yield* app.fire(Locator.tag("aside"), "mouseenter")
			yield* publish
			yield* play.fire(HtmlLocator.role("button", { name: "Downloads" }), "mouseenter")
			yield* TestClock.adjust("140 millis")
			yield* publish
			yield* play.fire(Locator.attr("data-downloads-bucket", "true"), "mouseleave", { x: 350, y: 400 })
			yield* play.fire(Locator.attr("data-downloads-region", "outside"), "mouseenter")
			yield* TestClock.adjust("220 millis")
			yield* publish
			expect(browser.state().overlay).toBeNull()
			expect(browser.state().sidebarHovered).toBe(false)
		}),
	))

it("collapses the floating Minimal sidebar when moving outside during the Downloads exit animation", () =>
	withBrowserPlay(({ app, play }, browser) =>
		Effect.gen(function* () {
			browser.run({ _tag: "SetSidebarMode", mode: "Minimal" })
			yield* publish

			yield* app.fire(Locator.tag("aside"), "mouseenter")
			yield* publish

			yield* play.fire(HtmlLocator.role("button", { name: "Downloads" }), "mouseenter")
			yield* TestClock.adjust("140 millis")
			yield* publish
			yield* play.fire(Locator.attr("data-downloads-bucket", "true"), "mouseleave", { x: 120, y: 400 })
			yield* play.fire(Locator.attr("data-downloads-region", "sidebar"), "mouseenter")
			yield* TestClock.adjust("220 millis")
			yield* publish
			expect(browser.state().overlay).toBeNull()
			expect(browser.state().sidebarHovered).toBe(true)

			// Moving outside before DOWNLOADS_EXIT_MS finishes still clears sidebarHovered.
			yield* play.fire(Locator.attr("data-downloads-region", "outside"), "mouseenter")
			yield* TestClock.adjust(DOWNLOADS_EXIT_MS)
			yield* publish
			expect(browser.state().sidebarHovered).toBe(false)
		}),
	))

it("applies compact sidebar across Visible, Minimal, and Floating modes and hides header and New Tab button", () =>
	withBrowserPlay(({ app, play }, browser) =>
		Effect.gen(function* () {
			const profileName =
				browser.state().profiles.find((each) => each.id === browser.state().activeProfileId)?.name ??
				"Personal"
			const profileHeader = Locator.attr("title", `Rename ${profileName} or Change Its Icon`)
			const newTabButton = HtmlLocator.role("button", { name: "New Tab" })

			yield* app.expect(profileHeader).toExist()
			yield* app.expect(newTabButton).toExist()

			browser.run({ _tag: "SetCompactSidebar", compact: true })
			yield* publish
			expect(browser.state().compactSidebar).toBe(true)
			yield* app.expect(Locator.tag("aside")).toHaveAttribute("data-compact", "true")
			yield* app.expect(profileHeader).toBeAbsent()
			yield* app.expect(newTabButton).toBeAbsent()
			// Bottom bar profile button stays present.
			yield* app.expect(HtmlLocator.role("button", { name: profileName })).toExist()

			// Compact mode also applies in Minimal rail and Floating hover overlay.
			browser.run({ _tag: "SetSidebarMode", mode: "Minimal" })
			yield* publish
			yield* app.expect(Locator.tag("aside")).toHaveAttribute("data-compact", "true")
			yield* app.expect(profileHeader).toBeAbsent()
			yield* app.expect(newTabButton).toBeAbsent()

			yield* app.fire(Locator.tag("aside"), "mouseenter")
			yield* publish
			yield* play.expect(Locator.tag("aside")).toHaveAttribute("data-compact", "true")
			yield* play.expect(profileHeader).toBeAbsent()
			yield* play.expect(newTabButton).toBeAbsent()

			// Disabling compact sidebar restores both controls.
			browser.run({ _tag: "SetCompactSidebar", compact: false })
			yield* publish
			yield* play.expect(profileHeader).toExist()
			yield* play.expect(newTabButton).toExist()
		}),
	))

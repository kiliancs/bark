import { PromptId, SignInId, TabId } from "@bark/protocol"
import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing"
import { Locator, TestHost } from "@effect/ui/testing"
import { Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { expect, it } from "vitest"
import { overlayHost } from "./test-overlay.ts"
import { Overlay } from "./Overlay.ts"
import { TestShell, testBrowser, testShell } from "./test-shell.ts"

const mount = Effect.gen(function* () {
	const shell = yield* TestShell
	const play = yield* HtmlPlay.make(Overlay, {})
	return { play, shell }
})

const run = <E>(program: Effect.Effect<void, E, Effect.Services<typeof mount>>) =>
	program.pipe(
		Effect.scoped,
		Effect.provide(Layer.mergeAll(overlayHost, testShell(), TestClock.layer())),
		Effect.runPromise,
	)

const button = (name: string) => HtmlLocator.role("button", { name })

it("opts into and out of beta updates from About", () =>
	run(
		Effect.gen(function* () {
			const { play, shell } = yield* mount
			const state = { ...testBrowser, overlay: { _tag: "Settings", section: "About" } as const }
			yield* shell.state(state)
			const toggle = HtmlLocator.role("switch", { name: "Beta updates" })
			yield* play.click(toggle)
			expect(shell.sent).toEqual([{ _tag: "SetBetaUpdates", enabled: true }])
			yield* shell.state({ ...state, betaUpdates: true })
			yield* play.click(toggle)
			expect(shell.sent[1]).toEqual({ _tag: "SetBetaUpdates", enabled: false })
		}),
	))

it("keeps a failed report editable and sends only on explicit retry", () =>
	run(
		Effect.gen(function* () {
			const { play, shell } = yield* mount
			const sheet = { _tag: "Feedback", sending: false, failed: false } as const
			yield* shell.state({ ...testBrowser, overlay: sheet })
			const title = Locator.attr("aria-label", "Title")
			yield* play.type(title, "Crash on launch")
			yield* play.click(button("Send Report"))
			yield* shell.state({ ...testBrowser, overlay: { ...sheet, sending: true } })
			yield* play.expect(button("Sending…")).toExist()
			yield* shell.state({ ...testBrowser, overlay: { ...sheet, failed: true } })
			yield* play.expect(HtmlLocator.role("alert")).toExist()
			yield* play.expect(title).toHaveValue("Crash on launch")
			expect(shell.sent).toHaveLength(1)
			yield* play.click(button("Try Again"))
			const report = {
				_tag: "SubmitFeedback",
				kind: "Bug",
				title: "Crash on launch",
				details: "",
				screenshot: true,
				diagnostics: true,
			}
			expect(shell.sent).toEqual([report, report])
		}),
	))

it("opens a URL from the palette with Enter", () =>
	run(
		Effect.gen(function* () {
			const { play, shell } = yield* mount
			yield* shell.state({ ...testBrowser, overlay: { _tag: "Palette", mode: "NewTab" } })
			const field = HtmlLocator.role("combobox", { name: "Search or enter URL" })
			yield* play.type(field, "https://example.org/")
			yield* play.keydown(field, "Enter")
			expect(shell.sent).toEqual([{ _tag: "OpenTab", input: "https://example.org/" }])
		}),
	))

it("renders incoming history and chooses a result by keyboard", () =>
	run(
		Effect.gen(function* () {
			const { play, shell } = yield* mount
			yield* shell.state({ ...testBrowser, overlay: { _tag: "Palette", mode: "NewTab" } })
			const field = HtmlLocator.role("combobox", { name: "Search or enter URL" })
			yield* play.type(field, "documentation")
			yield* shell.history([
				{
					url: "https://example.org/docs",
					title: "Documentation guide",
					visits: 2,
					lastVisit: 10,
					favicon: null,
				},
			])
			yield* play.expect(Locator.text("Documentation guide")).toExist()
			yield* play.keydown(field, "ArrowDown")
			yield* play.keydown(field, "Enter")
			expect(shell.sent).toEqual([{ _tag: "OpenTab", input: "https://example.org/docs" }])
		}),
	))

it("displays find results, searches backwards, then dismisses", () =>
	run(
		Effect.gen(function* () {
			const { play, shell } = yield* mount
			const find = { _tag: "Find", request: 1, searched: false, matches: 0, active: 0 } as const
			yield* shell.state({ ...testBrowser, overlay: find })
			yield* play.type(Locator.attr("aria-label", "Find in page"), "Bark")
			yield* shell.state({
				...testBrowser,
				overlay: { ...find, searched: true, matches: 3, active: 2 },
			})
			yield* play.expect(Locator.text("2 of 3")).toExist()
			yield* play.click(button("Previous Match"))
			yield* play.click(button("Done"))
			expect(shell.sent).toEqual([
				{ _tag: "FindInPage", text: "Bark", forward: true },
				{ _tag: "FindInPage", text: "Bark", forward: false },
				{ _tag: "CloseOverlay" },
			])
		}),
	))

it("changes the archive retention interval", () =>
	run(
		Effect.gen(function* () {
			const { play, shell } = yield* mount
			yield* shell.state({ ...testBrowser, overlay: { _tag: "Archive" } })
			yield* play.click(HtmlLocator.role("radio", { name: "7 days" }))
			expect(shell.sent).toEqual([{ _tag: "SetArchiveAfter", after: "7Days" }])
		}),
	))

it("opens the downloads folder from the empty list", () =>
	run(
		Effect.gen(function* () {
			const { play, shell } = yield* mount
			yield* shell.state({
				...testBrowser,
				overlay: { _tag: "Downloads", anchor: null, expanded: true },
			})
			yield* play.expect(Locator.text("Nothing downloaded yet")).toExist()
			yield* play.click(button("Open Folder"))
			expect(shell.sent).toEqual([{ _tag: "OpenDownloadsFolder" }])
		}),
	))

it("dismisses a shortcut search with Escape and ignores a stale exit after reopening", () =>
	run(
		Effect.gen(function* () {
			const { play, shell } = yield* mount
			const state = { ...testBrowser, overlay: { _tag: "Shortcuts" } as const }
			yield* shell.state(state)
			const field = Locator.attr("aria-label", "Search shortcuts")
			yield* play.type(field, "zzznosuchshortcut")
			yield* play.expect(Locator.text("No matching shortcuts. Try a different action name.")).toExist()
			yield* play.keydown("document", "Escape")
			yield* shell.state(testBrowser)
			yield* TestHost.settle
			yield* shell.state(state)
			yield* TestHost.settle
			yield* TestClock.adjust("1 second")
			yield* play.expect(field).toExist()
			expect(shell.sent).toEqual([{ _tag: "CloseOverlay" }])
			yield* shell.state(testBrowser)
			yield* TestHost.settle
			yield* TestClock.adjust("1 second")
			yield* TestHost.settle
			expect(shell.sent).toEqual([{ _tag: "CloseOverlay" }, { _tag: "FinishedOverlayExit" }])
		}),
	))

it("starts the permission delay again when a new origin replaces the prompt", () =>
	run(
		Effect.gen(function* () {
			const { play, shell } = yield* mount
			const ask = (origin: string) =>
				shell.state({
					...testBrowser,
					overlay: { _tag: "PermissionPrompt" },
					prompt: {
						id: PromptId.make(origin),
						origin,
						permissions: ["Camera"],
						embedder: null,
						link: null,
					},
				})
			const allow = button("Allow Once")
			yield* ask("https://first.example")
			yield* play.expect(allow).toHaveAttribute("disabled")
			yield* TestClock.adjust(400)
			yield* ask("https://second.example")
			yield* TestHost.settle
			yield* TestClock.adjust(100)
			yield* play.expect(allow).toHaveAttribute("disabled")
			yield* TestClock.adjust(400)
			yield* play.click(allow)
			expect(shell.sent).toEqual([
				{ _tag: "AnswerPermissionPrompt", id: "https://second.example", answer: "AllowOnce" },
			])
		}),
	))

it("clears sign-in fields when the request changes and cancels only the current request", () =>
	run(
		Effect.gen(function* () {
			const { play, shell } = yield* mount
			const ask = (host: string) =>
				shell.state({
					...testBrowser,
					overlay: { _tag: "SignIn" },
					signIn: { id: SignInId.make(host), host, realm: "", proxy: false },
				})
			const username = Locator.attr("aria-label", "Username")
			const password = Locator.attr("aria-label", "Password")
			yield* ask("first.example")
			yield* play.type(username, "test")
			yield* play.type(password, "example")
			yield* ask("second.example")
			yield* play.expect(username).toHaveValue("")
			yield* play.expect(password).toHaveValue("")
			yield* play.click(button("Cancel"))
			expect(shell.sent).toEqual([{ _tag: "AnswerSignIn", id: "second.example", credentials: null }])
		}),
	))

it("routes a sync join through dedicated IPC without recording a passphrase in shell commands", () =>
	run(
		Effect.gen(function* () {
			const { play, shell } = yield* mount
			yield* shell.state({
				...testBrowser,
				overlay: { _tag: "Settings", section: "Profiles" },
				sync: { connected: false, busy: false, lastSync: null, problem: null },
			})
			yield* play.click(button("Join existing sync"))
			yield* play.type(Locator.attr("aria-label", "Sync passphrase"), "only a test phrase")
			yield* play.click(button("Choose folder…"))
			expect(shell.operations).toEqual(["Join"])
			expect(shell.sent).toEqual([])
			yield* play.expect(Locator.attr("aria-label", "Sync passphrase")).toBeAbsent()
		}),
	))

it("wraps to the last item in the plus menu and selects it", () =>
	run(
		Effect.gen(function* () {
			const { play, shell } = yield* mount
			yield* shell.state({
				...testBrowser,
				overlay: { _tag: "NewMenu", anchor: { x: 10, y: 100, width: 20, height: 20 } },
			})
			yield* play.keydown("document", "ArrowUp")
			yield* play.keydown("document", "Enter")
			expect(shell.sent).toEqual([{ _tag: "RunAction", id: "NewTab" }])
		}),
	))

it("retries an Arc scan and hides an ongoing import without cancelling it", () =>
	run(
		Effect.gen(function* () {
			const { play, shell } = yield* mount
			const overlay = { _tag: "ArcImport" } as const
			yield* shell.state({
				...testBrowser,
				overlay,
				arcImport: { _tag: "Failed", reason: "Missing sidebar" },
			})
			yield* play.click(button("Try Again"))
			expect(shell.sent).toEqual([{ _tag: "OpenArcImport" }])
			yield* shell.state({
				...testBrowser,
				overlay,
				arcImport: { _tag: "Importing", step: "Tabs", finished: 1, total: 2 },
			})
			yield* play.click(button("Hide"))
			expect(shell.sent).toEqual([{ _tag: "OpenArcImport" }, { _tag: "CloseOverlay" }])
		}),
	))

it("imports only the selected Chrome data and shows partial failures", () =>
	run(
		Effect.gen(function* () {
			const { play, shell } = yield* mount
			const overlay = { _tag: "ChromiumImport" } as const
			yield* shell.state({
				...testBrowser,
				overlay,
				chromiumImport: {
					_tag: "Ready",
					profiles: [
						{
							id: "work",
							name: "Work",
							browser: "Chrome",
							bookmarks: 3,
							bookmarksProblem: null,
							history: true,
						},
					],
				},
			})
			yield* play.click(HtmlLocator.role("button", { name: /^History/ }))
			yield* play.click(button("Import 3 Bookmarks"))
			expect(shell.sent).toEqual([
				{
					_tag: "ImportFromChromium",
					selection: { profileId: "work", bookmarks: true, history: false },
				},
			])
			yield* shell.state({
				...testBrowser,
				overlay,
				chromiumImport: {
					_tag: "Done",
					browser: "Chrome",
					pinned: 2,
					skipped: 0,
					history: 0,
					problems: ["One bookmark was unreadable"],
				},
			})
			yield* play.expect(Locator.text("One bookmark was unreadable")).toExist()
			yield* play.click(button("Done"))
			expect(shell.sent.at(-1)).toEqual({ _tag: "CloseOverlay" })
		}),
	))

it("changes the global autoplay default and manages site overrides in Settings ▸ Privacy", () =>
	run(
		Effect.gen(function* () {
			const { play, shell } = yield* mount
			const state = {
				...testBrowser,
				overlay: { _tag: "Settings", section: "Privacy" } as const,
				autoplayOverrides: [{ origin: "https://www.youtube.com", policy: "BlockAll" as const }],
			}
			yield* shell.state(state)
			yield* play.click(HtmlLocator.role("radio", { name: "Block All" }))
			expect(shell.sent).toEqual([{ _tag: "SetAutoplayPolicy", policy: "BlockAll" }])

			yield* play.expect(Locator.text("youtube.com")).toExist()
			yield* play.click(button("Reset"))
			expect(shell.sent[1]).toEqual({
				_tag: "SetSiteAutoplay",
				origin: "https://www.youtube.com",
				policy: null,
			})
		}),
	))

it("overrides and resets per-site autoplay from Site Controls", () =>
	run(
		Effect.gen(function* () {
			const { play, shell } = yield* mount
			const baseSite = {
				origin: "https://www.youtube.com",
				permissions: {
					Camera: "Ask" as const,
					Microphone: "Ask" as const,
					Location: "Ask" as const,
					Notifications: "Ask" as const,
					Apps: "Ask" as const,
					LocalNetwork: "Ask" as const,
				},
				autoplay: null,
				popups: null,
				blockedPopups: [],
				muted: false,
				zoom: 100,
				boostHost: "youtube.com",
				boost: null,
				adBlockerDisabled: false,
				blockedCount: 0,
			}
			const tab = {
				id: TabId.make("tab-1"),
				url: "https://www.youtube.com/watch?v=1",
				title: "YouTube",
				zone: "Today" as const,
				folder: null,
				favicon: null,
				tint: null,
				color: null,
				loading: false,
				canGoBack: false,
				canGoForward: false,
				audible: false,
				muted: false,
				problem: null,
				waking: false,
				asleep: false,
				snapshot: null,
				certificateError: false,
				name: null,
			}
			const base = {
				...testBrowser,
				tabs: [tab],
				activeTabId: tab.id,
				overlay: { _tag: "SiteControls", anchor: { x: 120, y: 40, width: 32, height: 32 } } as const,
				site: baseSite,
			}
			yield* shell.state(base)
			yield* play.expect(Locator.text("Default · Block Audio")).toExist()

			yield* play.click(HtmlLocator.role("radio", { name: "Block All" }))
			expect(shell.sent).toEqual([
				{ _tag: "SetSiteAutoplay", origin: "https://www.youtube.com", policy: "BlockAll" },
			])

			yield* shell.state({ ...base, site: { ...baseSite, autoplay: "BlockAll" as const } })
			yield* play.expect(Locator.text("Block All on this site")).toExist()
			yield* play.click(button("Use Default Autoplay Setting"))
			expect(shell.sent[1]).toEqual({
				_tag: "SetSiteAutoplay",
				origin: "https://www.youtube.com",
				policy: null,
			})
		}),
	))

it("toggles the compact sidebar setting in Settings ▸ General", () =>
	run(
		Effect.gen(function* () {
			const { play, shell } = yield* mount
			yield* shell.state({
				...testBrowser,
				overlay: { _tag: "Settings", section: "General" },
			})
			yield* play.click(HtmlLocator.role("switch", { name: "Compact sidebar" }))
			expect(shell.sent).toEqual([{ _tag: "SetCompactSidebar", compact: true }])
		}),
	))

it("shows a hovered link destination, fades it on clear, and drops immediately when a toast takes over", () =>
	run(
		Effect.gen(function* () {
			const { play, shell } = yield* mount
			const status = HtmlLocator.role("status")
			yield* shell.state({
				...testBrowser,
				linkPreview: { url: "https://example.org/docs", side: "Left" },
			})
			yield* play.expect(Locator.text("https://example.org/docs")).toExist()
			yield* play.expect(status).toHaveAttribute("class", "link-preview")

			yield* shell.state({
				...testBrowser,
				linkPreview: { url: "https://example.org/footer", side: "Right" },
			})
			yield* play.expect(Locator.text("https://example.org/footer")).toExist()
			yield* play.expect(status).toHaveAttribute("class", "link-preview right")

			// Clearing linkPreview keeps it rendered while it fades out, then removes it after LINK_PREVIEW_EXIT_MS.
			yield* shell.state({ ...testBrowser, linkPreview: null })
			yield* TestHost.settle
			yield* play.expect(Locator.text("https://example.org/footer")).toExist()
			yield* TestClock.adjust(120)
			yield* TestHost.settle
			yield* play.expect(Locator.text("https://example.org/footer")).toBeAbsent()

			// When a toast takes the overlay view, the link preview clears immediately without lingering.
			yield* shell.state({
				...testBrowser,
				linkPreview: { url: "https://example.org/preempted", side: "Left" },
			})
			yield* play.expect(Locator.text("https://example.org/preempted")).toExist()
			yield* shell.state({
				...testBrowser,
				linkPreview: null,
				toast: { id: 1, kind: "CopiedUrl" },
			})
			yield* play.expect(Locator.text("https://example.org/preempted")).toBeAbsent()
			yield* play.expect(Locator.text("Copied URL")).toExist()
		}),
	))

import { describe, expect, it } from "vitest"
import { type BrowserState, DEFAULT_BROWSING_DATA, type ShellCommand } from "@bark/protocol"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Locator, TestHost } from "@effect/ui/testing"
import { Effect, Layer } from "effect"
import { SendShellCommand } from "./SendShellCommand.ts"
import { WaitForExit } from "./overlay-exit.ts"
import { testBrowser, TestHtmlHost, testShell } from "./test-shell.ts"
import {
	appIconPicture,
	appIconTitle,
	clearSummary,
	SettingsNoDeps,
	steppedSection,
	updateText,
	windowButtonsDetail,
} from "./Settings.ts"

describe("steppedSection", () => {
	it("moves down and up the sections, round at either end", () => {
		expect(steppedSection("General", 1)).toBe("Appearance")
		expect(steppedSection("General", -1)).toBe("About")
		expect(steppedSection("About", 1)).toBe("General")
		expect(steppedSection("Extensions", 1)).toBe("Privacy")
	})
})

describe("clearSummary", () => {
	it("names what will be cleared, and from when", () => {
		expect(clearSummary(DEFAULT_BROWSING_DATA)).toBe(
			"Clear browsing history, cookies and site data and cached images and files from the last hour?",
		)
		expect(clearSummary({ ...DEFAULT_BROWSING_DATA, range: "Today", cookies: false, cache: false })).toBe(
			"Clear browsing history from today?",
		)
		expect(
			clearSummary({
				range: "AllTime",
				history: false,
				cookies: false,
				cache: true,
				downloads: true,
			}),
		).toBe("Clear cached images and files and downloads list from all time?")
	})
})

describe("app icons", () => {
	it("shows Bark's own in the system's appearance and each alternate as it is", () => {
		expect(appIconPicture("Default", "Light")).toBe("./app-icons/Default.webp")
		expect(appIconPicture("Default", "Dark")).toBe("./app-icons/Default-Dark.webp")
		expect(appIconPicture("GoldOnyx", "Dark")).toBe("./app-icons/GoldOnyx.webp")
	})

	it("calls Kark's own plain Kark and the others by their name after it", () => {
		expect(appIconTitle("Default")).toBe("Kark")
		expect(appIconTitle("RoseGold")).toBe("Kark Rose Gold")
	})
})

describe("windowButtonsDetail", () => {
	it("says where the buttons are while they show, and what stands in for them once hidden", () => {
		expect(windowButtonsDetail({ windowButtons: "Windows", addressBar: "Sidebar" })).toContain(
			"Minimize, maximize and close",
		)
		expect(windowButtonsDetail({ windowButtons: "Hidden", addressBar: "Sidebar" })).toBe(
			"Hidden: your window manager's keys move, resize and close the window.",
		)
		expect(windowButtonsDetail({ windowButtons: "Hidden", addressBar: "TopBar" })).toContain(
			"with the sidebar's top row",
		)
	})

	it("places them in the unified top bar, and says they left it", () => {
		expect(windowButtonsDetail({ windowButtons: "Windows", addressBar: "Unified" })).toContain(
			"at the right of the top bar",
		)
		expect(windowButtonsDetail({ windowButtons: "Hidden", addressBar: "Unified" })).toContain(
			"Hidden from the top bar",
		)
	})
})

describe("updateText", () => {
	it("says what the update is doing", () => {
		const update = (status: Parameters<typeof updateText>[0]["status"]) => ({
			version: "0.1.2",
			manual: true,
			status,
		})
		expect(updateText(update({ _tag: "Ready", version: "0.2.0" }))).toBe(
			"Kark 0.2.0 is ready, and installs when Kark restarts.",
		)
		expect(updateText(update({ _tag: "Failed", message: "No network." }))).toBe("No network.")
	})
})

it("opts into and out of beta updates from About", () => {
	const sent: Array<ShellCommand> = []
	const layer = Layer.mergeAll(
		TestHost.layer(),
		TestHtmlHost,
		WaitForExit.layer,
		SendShellCommand.layer,
	).pipe(Layer.provideMerge(testShell(sent)))
	return Effect.gen(function* () {
		const root = yield* TestHost.mount(SettingsNoDeps, {})
		const state: BrowserState = { ...testBrowser, overlay: { _tag: "Settings", section: "About" } }
		const toggle = HtmlLocator.role("switch", { name: "Beta updates" })
		root.send({ _tag: "ChangedBrowserState", state })
		yield* TestHost.settle
		Locator.fire(root.get(toggle), "click")
		yield* TestHost.settle
		expect(sent).toEqual([{ _tag: "SetBetaUpdates", enabled: true }])
		root.send({ _tag: "ChangedBrowserState", state: { ...state, betaUpdates: true } })
		yield* TestHost.settle
		Locator.fire(root.get(toggle), "click")
		yield* TestHost.settle
		expect(sent[1]).toEqual({ _tag: "SetBetaUpdates", enabled: false })
	}).pipe(Effect.scoped, Effect.provide(layer), Effect.runPromise)
})

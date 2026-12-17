import { ACTIONS } from "@bark/protocol"
import { describe, expect, it } from "vitest"
import { SHORTCUT_SECTIONS, shortcutMatches } from "./shortcut-list.ts"

describe("SHORTCUT_SECTIONS", () => {
	it("lists every action that has a shortcut, once", () => {
		const listed = SHORTCUT_SECTIONS.flatMap((section) => section.rows.map((row) => row.title))
		const withShortcuts = ACTIONS.filter((each) => each.shortcut !== null).map((each) =>
			each.title.replace(/…$/, ""),
		)
		for (const title of withShortcuts) expect(listed.filter((each) => each === title)).toHaveLength(1)
	})

	it("gives each key a chip of its own, with no empty rows", () => {
		const rows = SHORTCUT_SECTIONS.flatMap((section) => section.rows)
		for (const row of rows) expect(row.keys.length).toBeGreaterThan(0)
		const copy = rows.find((row) => row.title === "Copy URL")
		expect(copy?.keys).toEqual(["⇧", "⌘", "C"])
		expect(rows.find((row) => row.title === "New Tab in Profile 1 to 9")).toEqual({
			title: "New Tab in Profile 1 to 9",
			keys: ["⌃", "⌥", "1–9"],
		})
		expect(rows.find((row) => row.title === "Back")?.altKeys).toEqual(["⌫"])
		expect(rows.find((row) => row.title === "Forward")?.altKeys).toEqual(["⇧", "⌫"])
	})
})

describe("shortcutMatches", () => {
	it("offers keys in Settings to the actions that come without any", () => {
		const found = (query: string) =>
			shortcutMatches(query, null, true).flatMap((section) => section.rows.map((row) => row.action))
		expect(found("mute")).toEqual(["ToggleMute"])
		expect(found("clean url")).toEqual(["CopyCleanUrl"])
		expect(found("split view")).toEqual([
			"SplitView",
			"CloseSplitPane",
			"FlipSplit",
			"SeparateSplit",
			undefined,
		])
		expect(found("current split")).toEqual(["ExpandSplitPane"])
		expect(found("pause media")).toEqual(["PauseAllMedia"])
		expect(shortcutMatches("mute")).toEqual([])
	})

	it("keeps the rows with every word typed, in their sections", () => {
		expect(shortcutMatches("copy markdown")).toEqual([
			{
				title: "Page",
				rows: [
					{ title: "Copy URL as Markdown", keys: ["⌥", "⇧", "⌘", "C"], action: "CopyMarkdownUrl" },
				],
			},
		])
		expect(shortcutMatches("new tab profile")).toEqual([
			{
				title: "Window",
				rows: [{ title: "New Tab in Profile 1 to 9", keys: ["⌃", "⌥", "1–9"] }],
			},
		])
	})

	it("leaves out the actions the host cannot run, and keeps the numbered rows", () => {
		const titles = (sections: ReturnType<typeof shortcutMatches>) =>
			sections.flatMap((section) => section.rows.map((row) => row.title))
		const limited = titles(shortcutMatches("", { unsupported: ["DevTools", "UiDevTools", "ViewSource"] }))
		expect(titles(shortcutMatches(""))).toContain("Developer Tools")
		expect(limited).not.toContain("Developer Tools")
		expect(limited).not.toContain("View Page Source")
		expect(limited).toContain("Go to Tab 1 to 8")
		expect(limited).toContain("Reload")
		expect(shortcutMatches("source", { unsupported: ["ViewSource"] })).toEqual([])
	})

	it("lists everything with nothing typed, and nothing for words no row has", () => {
		expect(shortcutMatches("  ")).toBe(SHORTCUT_SECTIONS)
		expect(shortcutMatches("teleport")).toEqual([])
	})
})

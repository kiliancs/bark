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
	})
	it("lists New Tab in Profile 1 to 9 and Back/Forward Backspace shortcuts", () => {
		const rows = SHORTCUT_SECTIONS.flatMap((section) => section.rows)
		expect(rows.find((row) => row.title === "New Tab in Profile 1 to 9")).toEqual({
			title: "New Tab in Profile 1 to 9",
			keys: ["⌃", "⇧", "1–9"],
		})
		expect(rows.find((row) => row.title === "Back")?.altKeys).toEqual(["⌫"])
		expect(rows.find((row) => row.title === "Forward")?.altKeys).toEqual(["⇧", "⌫"])
	})
})

describe("shortcutMatches", () => {
	it("keeps the rows with every word typed, in their sections", () => {
		expect(shortcutMatches("copy markdown")).toEqual([
			{ title: "Page", rows: [{ title: "Copy URL as Markdown", keys: ["⌥", "⇧", "⌘", "C"] }] },
		])
		expect(shortcutMatches("new tab profile")).toEqual([
			{
				title: "Window",
				rows: [{ title: "New Tab in Profile 1 to 9", keys: ["⌃", "⇧", "1–9"] }],
			},
		])
	})

	it("lists everything with nothing typed, and nothing for words no row has", () => {
		expect(shortcutMatches("  ")).toBe(SHORTCUT_SECTIONS)
		expect(shortcutMatches("teleport")).toEqual([])
	})
})

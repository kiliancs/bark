import { describe, expect, it } from "vitest"
import {
	extractVisitedCssFromRules,
	extractVisitedDeclarations,
	filterVisitedUrls,
	hasVisitedPseudo,
	rewriteVisitedSelector,
	type StyleDeclarationLike,
	type StyleRuleLike,
	VISITED_ATTRIBUTE,
	visitedKeySet,
	visitedLinkKey,
} from "./visited-links.ts"

const makeStyle = (
	entries: Readonly<Record<string, string | readonly [string, "important"]>>,
): StyleDeclarationLike => ({
	getPropertyValue: (prop) => {
		const entry = entries[prop]
		if (entry === undefined) return ""
		return typeof entry === "string" ? entry : entry[0]
	},
	getPropertyPriority: (prop) => {
		const entry = entries[prop]
		return Array.isArray(entry) ? entry[1] : ""
	},
})

describe("visitedLinkKey and filterVisitedUrls", () => {
	it("normalizes http/https and trailing slashes while keeping query and hash distinct", () => {
		expect(visitedLinkKey("http://Example.COM/post/")).toBe("https://example.com/post")
		expect(visitedLinkKey("https://example.com/post")).toBe("https://example.com/post")
		expect(visitedLinkKey("https://example.com")).toBe("https://example.com/")
		expect(visitedLinkKey("https://example.com/")).toBe("https://example.com/")
		expect(visitedLinkKey("https://example.com/item?id=1")).not.toBe(
			visitedLinkKey("https://example.com/item?id=2"),
		)
		expect(visitedLinkKey("https://example.com/post#a")).not.toBe(
			visitedLinkKey("https://example.com/post#b"),
		)
		expect(visitedLinkKey("https://example.com/#")).toBe("https://example.com/#")
		expect(visitedLinkKey("https://example.com/#")).not.toBe(visitedLinkKey("https://example.com/"))
	})

	it("ignores non-HTTP(S) and invalid URLs", () => {
		expect(visitedLinkKey("about:blank")).toBeNull()
		expect(visitedLinkKey("javascript:void(0)")).toBeNull()
		expect(visitedLinkKey("mailto:test@example.com")).toBeNull()
		expect(visitedLinkKey("not a url")).toBeNull()
	})

	it("filters only visited candidates and deduplicates them", () => {
		const keys = visitedKeySet([
			"https://news.ycombinator.com/item?id=123",
			"https://blog.example.com/article/",
		])
		expect(
			filterVisitedUrls(
				[
					"https://news.ycombinator.com/item?id=123",
					"https://news.ycombinator.com/item?id=123",
					"http://blog.example.com/article",
					"https://blog.example.com/other",
					"javascript:void(0)",
				],
				keys,
			),
		).toEqual(["https://news.ycombinator.com/item?id=123", "http://blog.example.com/article"])
	})
})

const VISITED_SELECTOR = `[${VISITED_ATTRIBUTE}][${VISITED_ATTRIBUTE}]`

describe("rewriteVisitedSelector", () => {
	it("rewrites hckrnews-style multi-selector :visited rules", () => {
		expect(rewriteVisitedSelector(".entries a.hn:visited, .entries a.link:visited")).toBe(
			`.entries a.hn${VISITED_SELECTOR}, .entries a.link${VISITED_SELECTOR}`,
		)
	})

	it("drops non-visited selectors from mixed selector lists", () => {
		expect(rewriteVisitedSelector("h1, a:visited, .muted")).toBe(`a${VISITED_SELECTOR}`)
	})

	it("handles :is(), :hover, case-insensitivity, and avoids false positives in attributes or identifiers", () => {
		expect(rewriteVisitedSelector(":is(a, area):VISITED:hover")).toBe(
			`:is(a, area)${VISITED_SELECTOR}:hover`,
		)
		expect(rewriteVisitedSelector('a[title="foo:visited"]')).toBeNull()
		expect(rewriteVisitedSelector("a:visited-custom")).toBeNull()
		expect(rewriteVisitedSelector("a::visited")).toBeNull()
	})
})

describe("hasVisitedPseudo", () => {
	it("detects :visited pseudo-classes without matching longer identifiers", () => {
		expect(hasVisitedPseudo(".entries a.link:visited { color: #999; }")).toBe(true)
		expect(hasVisitedPseudo("a:VISITED{color:gray}")).toBe(true)
		expect(hasVisitedPseudo("a:visited-state { color: gray; }")).toBe(false)
		expect(hasVisitedPseudo("a { color: blue; }")).toBe(false)
	})
})

describe("extractVisitedDeclarations and extractVisitedCssFromRules", () => {
	it("keeps only privacy-safe color properties and preserves !important", () => {
		const style = makeStyle({
			color: ["#999", "important"],
			"background-color": "rgb(240, 240, 240)",
			display: "none",
			"font-size": "20px",
		})
		expect(extractVisitedDeclarations(style)).toBe(
			"color: #999 !important; background-color: rgb(240, 240, 240);",
		)
	})

	it("mirrors :visited rules across top-level, @media, @supports, @layer, and nested rules", () => {
		const rules: ReadonlyArray<StyleRuleLike> = [
			{
				selectorText: ".entries a.hn:visited, .entries a.link:visited",
				style: makeStyle({ color: "rgb(153, 153, 153)" }),
			},
			{
				selectorText: ".entries a",
				style: makeStyle({ color: "rgb(0, 0, 0)" }),
			},
			{
				media: { mediaText: "(prefers-color-scheme: dark)" },
				cssRules: [
					{
						selectorText: "a:visited",
						style: makeStyle({ color: "rgb(180, 180, 180)" }),
					},
				],
			},
			{
				cssText: "@layer base { a:visited { color: purple; } }",
				name: "base",
				cssRules: [
					{
						selectorText: "a:visited",
						style: makeStyle({ color: "purple" }),
					},
				],
			},
			{
				selectorText: ".story",
				style: makeStyle({}),
				cssRules: [
					{
						selectorText: "& a:visited",
						style: makeStyle({ color: "gray" }),
					},
				],
			},
		]

		expect(extractVisitedCssFromRules(rules)).toBe(
			[
				`.entries a.hn${VISITED_SELECTOR}, .entries a.link${VISITED_SELECTOR} { color: rgb(153, 153, 153); }`,
				`@media (prefers-color-scheme: dark) { a${VISITED_SELECTOR} { color: rgb(180, 180, 180); } }`,
				`@layer base { a${VISITED_SELECTOR} { color: purple; } }`,
				`.story { & a${VISITED_SELECTOR} { color: gray; } }`,
			].join("\n"),
		)
	})

	it("collects unreadable cross-origin @import stylesheet URLs", () => {
		const unreadable = new Set<string>()
		const rules: ReadonlyArray<StyleRuleLike> = [
			{
				styleSheet: {
					href: "https://cdn.example.com/theme.css",
					get cssRules(): ArrayLike<StyleRuleLike> {
						throw new Error("SecurityError")
					},
				},
			},
		]
		expect(extractVisitedCssFromRules(rules, unreadable)).toBe("")
		expect([...unreadable]).toEqual(["https://cdn.example.com/theme.css"])
	})
})

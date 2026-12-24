import { describe, expect, it } from "vitest"
import {
	applyCrossOriginVisitedCssScript,
	applyVisitedUrlsScript,
	collectVisitedLinksScript,
	extractVisitedCssFromRules,
	extractVisitedDeclarations,
	filterVisitedUrls,
	hasVisitedPseudo,
	rewriteVisitedSelector,
	type StyleDeclarationLike,
	type StyleRuleLike,
	VISITED_ATTRIBUTE,
	VISITED_SELECTOR,
	visitedKeySet,
	visitedLinkKey,
} from "./visited-links.ts"

const makeStyle = (
	entries: Record<string, string>,
	important: ReadonlyArray<string> = [],
): StyleDeclarationLike => ({
	getPropertyValue: (property) => entries[property] ?? "",
	getPropertyPriority: (property) => (important.includes(property) ? "important" : ""),
})

describe("visitedLinkKey", () => {
	it("normalizes http/https and trailing slashes on non-root paths", () => {
		expect(visitedLinkKey("http://example.com/post/")).toBe("https://example.com/post")
		expect(visitedLinkKey("https://example.com/post")).toBe("https://example.com/post")
		expect(visitedLinkKey("http://example.com")).toBe("https://example.com/")
		expect(visitedLinkKey("https://example.com/")).toBe("https://example.com/")
	})

	it("keeps query strings, fragments, and bare trailing # distinct", () => {
		expect(visitedLinkKey("https://example.com/page?a=1")).not.toBe(
			visitedLinkKey("https://example.com/page?a=2"),
		)
		expect(visitedLinkKey("https://example.com/page#one")).not.toBe(
			visitedLinkKey("https://example.com/page#two"),
		)
		expect(visitedLinkKey("https://example.com/page#")).toBe("https://example.com/page#")
		expect(visitedLinkKey("https://example.com/page#")).not.toBe(
			visitedLinkKey("https://example.com/page"),
		)
	})

	it("ignores non-HTTP(S) and invalid URLs", () => {
		expect(visitedLinkKey("mailto:test@example.com")).toBeNull()
		expect(visitedLinkKey("javascript:void(0)")).toBeNull()
		expect(visitedLinkKey("bark://settings")).toBeNull()
		expect(visitedLinkKey("not a url")).toBeNull()
	})
})

describe("filterVisitedUrls", () => {
	it("returns only matching unique candidates in original form", () => {
		const keys = visitedKeySet(["https://news.ycombinator.com/item?id=1", "http://example.com/post/"])
		expect(
			filterVisitedUrls(
				[
					"https://example.com/post",
					"https://example.com/post",
					"https://example.com/other",
					"mailto:a@b.com",
					"http://news.ycombinator.com/item?id=1",
				],
				keys,
			),
		).toEqual(["https://example.com/post", "http://news.ycombinator.com/item?id=1"])
	})
})

describe("rewriteVisitedSelector", () => {
	it("doubles attribute specificity for :visited rules", () => {
		expect(rewriteVisitedSelector(".entries a.hn:visited, .entries a.link:visited")).toBe(
			`.entries a.hn${VISITED_SELECTOR}, .entries a.link${VISITED_SELECTOR}`,
		)
	})

	it("drops non-visited selectors from mixed selector lists", () => {
		expect(rewriteVisitedSelector("h1, a:visited, .muted")).toBe(`a${VISITED_SELECTOR}`)
	})

	it("handles :is(), :hover, case-insensitivity, and avoids false positives", () => {
		expect(rewriteVisitedSelector(":is(a, area):VISITED:hover")).toBe(
			`:is(a, area)${VISITED_SELECTOR}:hover`,
		)
		expect(rewriteVisitedSelector('a[title="foo:visited"]')).toBeNull()
		expect(rewriteVisitedSelector("a:visited-custom")).toBeNull()
		expect(rewriteVisitedSelector("a::visited")).toBeNull()
	})
})

describe("hasVisitedPseudo and CSS extraction", () => {
	it("detects :visited pseudo-classes without matching longer identifiers", () => {
		expect(hasVisitedPseudo("a:visited { color: purple; }")).toBe(true)
		expect(hasVisitedPseudo("a:visited-foo { color: purple; }")).toBe(false)
	})

	it("keeps only privacy-safe color declarations and preserves !important", () => {
		const style = makeStyle(
			{
				color: "rgb(153, 153, 153)",
				"background-color": "yellow",
				display: "none",
				"font-size": "99px",
			},
			["color"],
		)
		expect(extractVisitedDeclarations(style)).toBe(
			"color: rgb(153, 153, 153) !important; background-color: yellow;",
		)
	})

	it("preserves @media, @layer, nested rules, and records unreadable @import URLs", () => {
		const unreadable = new Set<string>()
		const rules: ReadonlyArray<StyleRuleLike> = [
			{
				selectorText: ".entries a.hn:visited, .entries a.link:visited",
				style: makeStyle({ color: "rgb(153, 153, 153)" }),
			},
			{
				media: { mediaText: "(prefers-color-scheme: dark)" },
				cssRules: [{ selectorText: "a:visited", style: makeStyle({ color: "rgb(180, 180, 180)" }) }],
			},
			{
				name: "base",
				cssText: "@layer base { a:visited { color: purple; } }",
				cssRules: [{ selectorText: "a:visited", style: makeStyle({ color: "purple" }) }],
			},
			{
				selectorText: ".story",
				cssRules: [{ selectorText: "& a:visited", style: makeStyle({ color: "gray" }) }],
			},
			{
				styleSheet: {
					href: "https://cdn.example.com/styles.css",
					get cssRules(): ReadonlyArray<StyleRuleLike> {
						throw new Error("SecurityError")
					},
				},
			},
		]

		expect(extractVisitedCssFromRules(rules, unreadable)).toBe(
			[
				`.entries a.hn${VISITED_SELECTOR}, .entries a.link${VISITED_SELECTOR} { color: rgb(153, 153, 153); }`,
				`@media (prefers-color-scheme: dark) { a${VISITED_SELECTOR} { color: rgb(180, 180, 180); } }`,
				`@layer base { a${VISITED_SELECTOR} { color: purple; } }`,
				`.story { & a${VISITED_SELECTOR} { color: gray; } }`,
			].join("\n"),
		)
		expect([...unreadable]).toEqual(["https://cdn.example.com/styles.css"])
	})
})

describe("isolated world script builders", () => {
	it("produces scripts containing expected attribute and payload data", () => {
		expect(collectVisitedLinksScript()).toContain("a[href], area[href]")
		const apply = applyVisitedUrlsScript(
			["https://example.com/a"],
			["https://example.com/a", "https://example.com/b"],
		)
		expect(apply).toContain(VISITED_ATTRIBUTE)
		expect(apply).toContain("https://example.com/a")
		expect(apply).toContain("https://example.com/b")
		const cross = applyCrossOriginVisitedCssScript(
			"https://cdn.example.com/site.css",
			"a:visited{color:gray}",
		)
		expect(cross).toContain(VISITED_SELECTOR)
		expect(cross).toContain("https://cdn.example.com/site.css")
	})
})

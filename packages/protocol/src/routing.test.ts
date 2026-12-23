import { Option } from "effect"
import { describe, expect, it } from "vitest"
import {
	baseHostOf,
	formatPattern,
	fromLinkRoute,
	matchesPattern,
	matchRoutingRule,
	normalizeHost,
	normalizePathPrefix,
	parsePatternText,
	patternFromUrl,
	ProfileId,
	RouteAction,
	type RoutingRule,
	RoutingRuleId,
	toLinkRoute,
	wildcardPatternFromUrl,
} from "./index.ts"

const workProfile = ProfileId.make("work")
const personalProfile = ProfileId.make("personal")

const rule = (
	id: string,
	host: string,
	pathPrefix: string | null,
	profileId: ProfileId,
	overrides: Partial<RoutingRule> = {},
): RoutingRule => ({
	id: RoutingRuleId.make(id),
	enabled: true,
	name: id,
	scope: "All",
	pattern: { host, includeSubdomains: false, pathPrefix },
	action: RouteAction.cases.OpenInProfile.make({ profileId, target: "Tab" }),
	...overrides,
})

describe("routing normalization and pattern extraction", () => {
	it("normalizes hosts and path prefixes", () => {
		expect(normalizeHost("  *.GitHub.COM/foo ")).toBe("github.com")
		expect(normalizeHost("https://OpenGov.GitHub.com:443/bar")).toBe("opengov.github.com")
		expect(normalizePathPrefix("opengov/")).toBe("/opengov")
		expect(normalizePathPrefix("/")).toBeNull()
		expect(normalizePathPrefix("   ")).toBeNull()
	})

	it("extracts host-only or first-segment patterns from URLs", () => {
		expect(patternFromUrl("https://github.com/opengov/bark/pulls", false)).toEqual({
			host: "github.com",
			includeSubdomains: false,
			pathPrefix: null,
		})
		expect(patternFromUrl("https://github.com/opengov/bark/pulls", true)).toEqual({
			host: "github.com",
			includeSubdomains: false,
			pathPrefix: "/opengov",
		})
		expect(patternFromUrl("file:///tmp/index.html", true)).toBeNull()
	})
})

describe("matchRoutingRule", () => {
	it("prefers more specific path prefixes regardless of rule order", () => {
		const rules = [
			rule("gh-general", "github.com", null, personalProfile),
			rule("gh-opengov", "github.com", "/opengov", workProfile),
		]

		const orgMatch = matchRoutingRule(rules, "https://github.com/opengov/repo", "InApp")
		expect(Option.isSome(orgMatch)).toBe(true)
		expect(Option.getOrThrow(orgMatch).id).toBe(RoutingRuleId.make("gh-opengov"))

		const caseInsensitive = matchRoutingRule(rules, "https://github.com/OpenGov/repo", "InApp")
		expect(Option.getOrThrow(caseInsensitive).id).toBe(RoutingRuleId.make("gh-opengov"))

		const otherMatch = matchRoutingRule(rules, "https://github.com/effect-ts/effect", "InApp")
		expect(Option.getOrThrow(otherMatch).id).toBe(RoutingRuleId.make("gh-general"))
	})

	it("enforces path segment boundaries so /opengov does not match /opengov-labs", () => {
		const rules = [
			rule("gh-general", "github.com", null, personalProfile),
			rule("gh-opengov", "github.com", "/opengov", workProfile),
		]
		const sibling = matchRoutingRule(rules, "https://github.com/opengov-labs/foo", "InApp")
		expect(Option.getOrThrow(sibling).id).toBe(RoutingRuleId.make("gh-general"))
	})

	it("prefers exact host matches over subdomain wildcards", () => {
		const rules = [
			rule("sub", "github.com", null, personalProfile, {
				pattern: { host: "github.com", includeSubdomains: true, pathPrefix: null },
			}),
			rule("exact", "gist.github.com", null, workProfile),
		]
		expect(Option.getOrThrow(matchRoutingRule(rules, "https://gist.github.com/ada", "External")).id).toBe(
			RoutingRuleId.make("exact"),
		)
		expect(Option.getOrThrow(matchRoutingRule(rules, "https://docs.github.com/en", "External")).id).toBe(
			RoutingRuleId.make("sub"),
		)
	})

	it("respects scope and enabled flags", () => {
		const rules = [
			rule("disabled", "github.com", "/opengov", workProfile, { enabled: false }),
			rule("external-only", "github.com", null, workProfile, { scope: "External" }),
		]
		expect(Option.isNone(matchRoutingRule(rules, "https://github.com/opengov", "InApp"))).toBe(true)
		expect(Option.getOrThrow(matchRoutingRule(rules, "https://github.com/opengov", "External")).id).toBe(
			RoutingRuleId.make("external-only"),
		)
	})

	it("shares www, default port, trailing dot, and punycode normalization with link routes", () => {
		expect(
			matchesPattern(
				{ host: "www.example.com:443", includeSubdomains: false, pathPrefix: null },
				"https://example.com./page",
			),
		).not.toBeNull()
		expect(
			matchesPattern(
				{ host: "münchen.de", includeSubdomains: false, pathPrefix: null },
				"https://xn--mnchen-3ya.de/info",
			),
		).not.toBeNull()
	})
})

describe("unified pattern helpers and LinkRoute conversion", () => {
	it("parses and formats wildcard and path patterns", () => {
		const wildcard = parsePatternText("*.example.com")
		expect(wildcard).toEqual({ host: "example.com", includeSubdomains: true, pathPrefix: null })
		expect(formatPattern(wildcard!)).toBe("*.example.com")

		const withPath = parsePatternText("https://www.example.com/some-company/")
		expect(withPath).toEqual({
			host: "example.com",
			includeSubdomains: false,
			pathPrefix: "/some-company",
		})
		expect(formatPattern(withPath!)).toBe("example.com/some-company")
		expect(baseHostOf("app.docs.example.com")).toBe("example.com")
		expect(wildcardPatternFromUrl("https://app.example.com/some-company/team")).toEqual({
			host: "example.com",
			includeSubdomains: true,
			pathPrefix: null,
		})
	})

	it("round-trips Air Traffic Control LinkRoute entries through RoutingRule", () => {
		const meet = fromLinkRoute({
			id: "google-meet",
			match: "Contains",
			text: "meet.google.com",
			destination: { _tag: "MostRecent" },
		})
		expect(meet.action).toEqual({ _tag: "OpenInMostRecent", target: "Tab" })
		expect(toLinkRoute(meet)).toEqual({
			id: "google-meet",
			match: "Contains",
			text: "meet.google.com",
			destination: { _tag: "MostRecent" },
		})
	})
})

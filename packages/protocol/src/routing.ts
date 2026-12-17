/**
 * Domain and path-based profile routing rules, and the gate for external links opened from the OS.
 * Pure schemas and matching logic shared by the shell and the UI (including Settings' live URL tester).
 */
import { Option, Schema } from "effect"
import { ProfileId } from "./profile.ts"

export const RoutingRuleId = Schema.String.pipe(Schema.brand("RoutingRuleId"))
export type RoutingRuleId = typeof RoutingRuleId.Type

export const PendingLinkId = Schema.String.pipe(Schema.brand("PendingLinkId"))
export type PendingLinkId = typeof PendingLinkId.Type

/**
 * Matches a URL by host (optionally including subdomains) and an optional segment-boundary path prefix.
 * For example, `{ host: "github.com", includeSubdomains: false, pathPrefix: "/opengov" }` matches
 * `https://github.com/opengov` and `https://github.com/opengov/repo`,
 * but not `https://github.com/opengov-labs`.
 */
export const UrlPattern = Schema.Struct({
	host: Schema.String,
	includeSubdomains: Schema.Boolean,
	pathPrefix: Schema.NullOr(Schema.String),
})
export type UrlPattern = typeof UrlPattern.Type

/** Where a routing rule applies: links/navigations inside Bark, links arriving from the OS, or both. */
export const RuleScope = Schema.Literals(["All", "InApp", "External"])
export type RuleScope = typeof RuleScope.Type

/** Where a matched or approved link opens. */
export const OpenTarget = Schema.Literals(["Tab", "LittleArc"])
export type OpenTarget = typeof OpenTarget.Type

/** What happens when a URL matches a routing rule. */
export const RouteAction = Schema.TaggedUnion({
	/** Automatically open the URL in `profileId` as a Tab or Little Arc. */
	OpenInProfile: { profileId: ProfileId, target: OpenTarget },
	/** Capture the URL and ask the user to approve, block, or pick a profile. */
	Prompt: { suggestedProfileId: Schema.NullOr(ProfileId), defaultTarget: OpenTarget },
	/** Refuse the URL without opening it. */
	Block: {},
})
export type RouteAction = typeof RouteAction.Type

export const RoutingRule = Schema.Struct({
	id: RoutingRuleId,
	enabled: Schema.Boolean,
	name: Schema.String,
	scope: RuleScope,
	pattern: UrlPattern,
	action: RouteAction,
})
export type RoutingRule = typeof RoutingRule.Type

/** Default behavior for external OS links when no routing rule matches. */
export const ExternalLinkPolicy = Schema.Literals(["LittleArcActiveProfile", "TabActiveProfile", "Prompt"])
export type ExternalLinkPolicy = typeof ExternalLinkPolicy.Type

export const DEFAULT_EXTERNAL_LINK_POLICY: ExternalLinkPolicy = "LittleArcActiveProfile"

/** How an external link arrived at Bark. */
export const ExternalLinkSource = Schema.Literals(["OpenUrl", "OpenFile", "Cli", "SecondInstance"])
export type ExternalLinkSource = typeof ExternalLinkSource.Type

/** An external link held at the gate waiting for the user's approval or profile pick. */
export const PendingExternalLink = Schema.Struct({
	id: PendingLinkId,
	url: Schema.String,
	source: ExternalLinkSource,
	matchedRuleId: Schema.NullOr(RoutingRuleId),
	suggestedProfileId: Schema.NullOr(ProfileId),
	defaultTarget: OpenTarget,
})
export type PendingExternalLink = typeof PendingExternalLink.Type

/** The user's answer to a `PendingExternalLink` in the LinkGate overlay. */
export const LinkDecision = Schema.TaggedUnion({
	Approve: {
		profileId: ProfileId,
		target: OpenTarget,
		/** When non-null, also save a new `OpenInProfile` routing rule for this pattern. */
		rememberPattern: Schema.NullOr(UrlPattern),
	},
	Deny: {},
})
export type LinkDecision = typeof LinkDecision.Type

const HTTP_URL = /^https?:\/\/([^/?#]+)(\/[^?#]*)?(?:[?#].*)?$/i

/** Extracts lowercase hostname and pathname from an http(s) URL without relying on DOM/Node globals. */
const parseHttpUrl = (raw: string): { readonly hostname: string; readonly pathname: string } | null => {
	const match = HTTP_URL.exec(raw.trim())
	if (match === null) return null
	const authority = match[1] ?? ""
	const pathname = match[2] ?? "/"
	const at = authority.lastIndexOf("@")
	const hostPort = at === -1 ? authority : authority.slice(at + 1)
	if (hostPort === "") return null
	if (hostPort.startsWith("[")) {
		const end = hostPort.indexOf("]")
		if (end === -1) return null
		return { hostname: hostPort.slice(0, end + 1).toLowerCase(), pathname }
	}
	const colon = hostPort.indexOf(":")
	const hostname = (colon === -1 ? hostPort : hostPort.slice(0, colon)).toLowerCase()
	if (hostname === "") return null
	return { hostname, pathname }
}

/** Normalizes a host input (e.g. `*.GitHub.com` or `https://github.com/foo`) into a lowercase hostname. */
export const normalizeHost = (raw: string): string => {
	const trimmed = raw.trim()
	if (trimmed === "") return ""
	const parsed = parseHttpUrl(trimmed)
	if (parsed !== null) return parsed.hostname
	const withoutWildcard = trimmed.startsWith("*.") ? trimmed.slice(2) : trimmed
	const hostOnly = withoutWildcard.split("/")[0]?.split(":")[0] ?? ""
	return hostOnly.toLowerCase()
}

/** Normalizes a path prefix (e.g. `opengov/` -> `/opengov`, `/` or empty -> `null`). */
export const normalizePathPrefix = (raw: string | null): string | null => {
	if (raw === null) return null
	const trimmed = raw.trim()
	if (trimmed === "" || trimmed === "/") return null
	const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`
	const withoutTrailing = withLeading.replace(/\/+$/, "")
	return withoutTrailing === "" ? null : withoutTrailing
}

/** Builds a `UrlPattern` from an http/https URL, optionally including its first path segment. */
export const patternFromUrl = (url: string, includeFirstSegment: boolean): UrlPattern | null => {
	const parsed = parseHttpUrl(url)
	if (parsed === null) return null
	if (!includeFirstSegment) {
		return { host: parsed.hostname, includeSubdomains: false, pathPrefix: null }
	}
	const firstSegment = parsed.pathname.split("/").find((part) => part !== "")
	return {
		host: parsed.hostname,
		includeSubdomains: false,
		pathPrefix: firstSegment === undefined ? null : `/${firstSegment}`,
	}
}

interface PatternMatch {
	readonly exactHost: boolean
	readonly pathLength: number
}

/** Tests whether `url` matches `pattern`, returning specificity info or `null`. */
export const matchesPattern = (pattern: UrlPattern, url: string): PatternMatch | null => {
	const host = normalizeHost(pattern.host)
	if (host === "") return null
	const parsed = parseHttpUrl(url)
	if (parsed === null) return null
	const exactHost = parsed.hostname === host
	const subdomainMatch = pattern.includeSubdomains && parsed.hostname.endsWith(`.${host}`)
	if (!exactHost && !subdomainMatch) return null

	const prefix = normalizePathPrefix(pattern.pathPrefix)
	if (prefix === null) return { exactHost, pathLength: 0 }

	const targetPath = parsed.pathname.toLowerCase()
	const lowerPrefix = prefix.toLowerCase()
	if (targetPath !== lowerPrefix && !targetPath.startsWith(`${lowerPrefix}/`)) return null
	return { exactHost, pathLength: lowerPrefix.length }
}

const ruleAppliesTo = (scope: RuleScope, context: "InApp" | "External"): boolean =>
	scope === "All" || scope === context

const isMoreSpecific = (a: PatternMatch, b: PatternMatch): boolean => {
	if (a.exactHost !== b.exactHost) return a.exactHost
	return a.pathLength > b.pathLength
}

/**
 * Finds the best enabled routing rule matching `url` in `context`.
 * Specificity order: exact host > subdomain wildcard, then longest segment-boundary path prefix,
 * then earlier rule order.
 */
export const matchRoutingRule = (
	rules: ReadonlyArray<RoutingRule>,
	url: string,
	context: "InApp" | "External",
): Option.Option<RoutingRule> => {
	let bestRule: RoutingRule | null = null
	let bestMatch: PatternMatch | null = null
	for (const rule of rules) {
		if (!rule.enabled || !ruleAppliesTo(rule.scope, context)) continue
		const match = matchesPattern(rule.pattern, url)
		if (match === null) continue
		if (bestMatch === null || isMoreSpecific(match, bestMatch)) {
			bestRule = rule
			bestMatch = match
		}
	}
	return Option.fromNullishOr(bestRule)
}

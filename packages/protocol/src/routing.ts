/**
 * Domain and path-based profile routing rules, and the gate for external links opened from the OS.
 * Pure schemas and matching logic shared by the shell and the UI (including Settings' live URL tester).
 */
import { Option, Schema } from "effect"
import {
	asciiHost,
	type LinkDestination,
	type LinkRoute,
	linkRouteMatches,
	normalizeRouteHost,
} from "./link-routes.ts"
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

/** How a routing rule matches URLs: structured host/path pattern (default), or Arc-style Contains/Equals text. */
export const RoutingMatchMode = Schema.Literals(["Pattern", "Contains", "Equals"])
export type RoutingMatchMode = typeof RoutingMatchMode.Type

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
	/** Open the URL in the most recent non-Private profile as a Tab or Little Arc (e.g. Meet default). */
	OpenInMostRecent: { target: OpenTarget },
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
	/** Match mode; when omitted or `"Pattern"`, uses `pattern` with specificity ranking. */
	match: Schema.optionalKey(RoutingMatchMode),
	/** Raw text for `"Contains"` or `"Equals"` rules (migrated from Arc-style Air Traffic Control). */
	text: Schema.optionalKey(Schema.String),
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

/** Extracts normalized lowercase hostname and pathname from an http(s) URL without relying on DOM/Node globals. */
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
	const isDefaultPort =
		colon !== -1 && (hostPort.slice(colon) === ":80" || hostPort.slice(colon) === ":443")
	const bareHost =
		colon === -1 || isDefaultPort ? hostPort.replace(/:(80|443)$/, "") : hostPort.slice(0, colon)
	const hostname = asciiHost(
		bareHost
			.toLowerCase()
			.replace(/^www\./, "")
			.replace(/\.+$/, ""),
	)
	if (hostname === "") return null
	return { hostname, pathname }
}

/** Normalizes a host input (e.g. `*.GitHub.com` or `https://www.github.com/foo`) into a lowercase punycode hostname. */
export const normalizeHost = (raw: string): string => {
	const trimmed = raw.trim()
	if (trimmed === "") return ""
	const parsed = parseHttpUrl(trimmed)
	if (parsed !== null) return parsed.hostname
	const withoutWildcard = trimmed.startsWith("*.") ? trimmed.slice(2) : trimmed
	const authority = withoutWildcard.split(/[/?#]/)[0] ?? ""
	const at = authority.lastIndexOf("@")
	const hostPort = at === -1 ? authority : authority.slice(at + 1)
	if (hostPort.startsWith("[")) {
		const end = hostPort.indexOf("]")
		return end === -1 ? "" : hostPort.slice(0, end + 1).toLowerCase()
	}
	const colon = hostPort.indexOf(":")
	const bare = colon === -1 ? hostPort : hostPort.slice(0, colon)
	return normalizeRouteHost(bare.toLowerCase())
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

/** Formats a `UrlPattern` concisely, e.g. `*.example.com` or `example.com/some-company`. */
export const formatPattern = (pattern: UrlPattern): string => {
	const host = pattern.includeSubdomains ? `*.${pattern.host}` : pattern.host
	return pattern.pathPrefix === null ? host : `${host}${pattern.pathPrefix}`
}

/**
 * Returns a suggested parent domain for wildcard matching, e.g. `app.example.com` -> `example.com`.
 * Keeps simple two-label hosts, IPs, and `localhost` unchanged.
 */
export const baseHostOf = (host: string): string => {
	const clean = normalizeHost(host)
	if (clean === "" || clean.startsWith("[") || /^\d+(?:\.\d+){3}$/.test(clean)) return clean
	const parts = clean.split(".").filter(Boolean)
	if (parts.length <= 2) return clean
	const secondLast = parts.at(-2) ?? ""
	const last = parts.at(-1) ?? ""
	const multiPartTld = last.length === 2 && secondLast.length <= 3
	return parts.slice(multiPartTld ? -3 : -2).join(".")
}

/**
 * Parses a user-entered pattern string such as `example.com`, `*.example.com`,
 * `example.com/some-company`, or `https://www.example.com/org/repo` into a `UrlPattern`.
 */
export const parsePatternText = (raw: string): UrlPattern | null => {
	const trimmed = raw.trim()
	if (trimmed === "") return null
	const withoutScheme = trimmed.replace(/^https?:\/\//i, "")
	const includeSubdomains = withoutScheme.startsWith("*.")
	const rest = includeSubdomains ? withoutScheme.slice(2) : withoutScheme
	const slash = rest.search(/[/?#]/)
	const hostPart = slash === -1 ? rest : rest.slice(0, slash)
	const pathPart = slash === -1 ? "" : (rest.slice(slash).split(/[?#]/)[0] ?? "")
	const host = normalizeHost(hostPart)
	if (host === "") return null
	return {
		host,
		includeSubdomains,
		pathPrefix: normalizePathPrefix(pathPart),
	}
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

/**
 * Builds a `UrlPattern` covering subdomains of the URL's base host, e.g.
 * `https://app.example.com/foo` -> `{ host: "example.com", includeSubdomains: true, pathPrefix: null }`.
 */
export const wildcardPatternFromUrl = (url: string): UrlPattern | null => {
	const parsed = parseHttpUrl(url)
	if (parsed === null) return null
	const host = baseHostOf(parsed.hostname)
	if (host === "") return null
	return { host, includeSubdomains: true, pathPrefix: null }
}

/** Converts an upstream Air Traffic Control `LinkRoute` into a unified `RoutingRule`. */
export const fromLinkRoute = (route: LinkRoute): RoutingRule => {
	const parsed = parsePatternText(route.text) ?? {
		host: normalizeHost(route.text) || route.text.trim(),
		includeSubdomains: false,
		pathPrefix: null,
	}
	const action: RouteAction =
		route.destination._tag === "Profile"
			? RouteAction.cases.OpenInProfile.make({ profileId: route.destination.id, target: "Tab" })
			: route.destination._tag === "LittleArc"
				? RouteAction.cases.OpenInMostRecent.make({ target: "LittleArc" })
				: RouteAction.cases.OpenInMostRecent.make({ target: "Tab" })
	return {
		id: RoutingRuleId.make(route.id),
		enabled: true,
		name: route.text.trim(),
		scope: "All",
		pattern: parsed,
		match: route.match,
		text: route.text.trim(),
		action,
	}
}

/** Projects a unified `RoutingRule` back into an upstream `LinkRoute` when representable. */
export const toLinkRoute = (rule: RoutingRule): LinkRoute | null => {
	let destination: LinkDestination
	if (rule.action._tag === "OpenInProfile") {
		destination = { _tag: "Profile", id: rule.action.profileId }
	} else if (rule.action._tag === "OpenInMostRecent") {
		destination = rule.action.target === "LittleArc" ? { _tag: "LittleArc" } : { _tag: "MostRecent" }
	} else {
		return null
	}
	const match = rule.match === "Equals" ? "Equals" : "Contains"
	const text = rule.text ?? formatPattern(rule.pattern)
	return { id: rule.id, match, text, destination }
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
 * - Text rules (`Contains` / `Equals`) match via `linkRouteMatches` in list order, compatible with Arc/ATC.
 * - Structured `UrlPattern` rules rank by specificity: exact host > subdomain wildcard,
 *   then longest segment-boundary path prefix, then earlier rule order.
 * If a text rule matches earlier than any higher-specificity pattern rule, the text rule is still respected
 * by keeping text matches at priority equal to their rule order when no more specific pattern matches.
 */
export const matchRoutingRule = (
	rules: ReadonlyArray<RoutingRule>,
	url: string,
	context: "InApp" | "External",
): Option.Option<RoutingRule> => {
	let bestPatternRule: RoutingRule | null = null
	let bestPatternMatch: PatternMatch | null = null
	let bestPatternIndex = -1
	let firstTextRule: RoutingRule | null = null
	let firstTextIndex = -1

	for (let i = 0; i < rules.length; i++) {
		const rule = rules[i]
		if (rule === undefined || !rule.enabled || !ruleAppliesTo(rule.scope, context)) continue
		if (rule.match === "Contains" || rule.match === "Equals") {
			const text = rule.text ?? formatPattern(rule.pattern)
			if (linkRouteMatches({ match: rule.match, text }, url) && firstTextRule === null) {
				firstTextRule = rule
				firstTextIndex = i
			}
			continue
		}
		const match = matchesPattern(rule.pattern, url)
		if (match === null) continue
		if (bestPatternMatch === null || isMoreSpecific(match, bestPatternMatch)) {
			bestPatternRule = rule
			bestPatternMatch = match
			bestPatternIndex = i
		}
	}

	if (firstTextRule === null) return Option.fromNullishOr(bestPatternRule)
	if (bestPatternRule === null) return Option.some(firstTextRule)
	// When both match, respect explicit order for user-ordered text rules unless a more specific pattern came first.
	return firstTextIndex < bestPatternIndex ? Option.some(firstTextRule) : Option.some(bestPatternRule)
}

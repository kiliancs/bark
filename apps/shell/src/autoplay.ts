/**
 * Per-profile autoplay overrides (`autoplay.json`), saved alongside site permissions and consulted
 * whenever a page checks its effective autoplay policy. Pure, so it is tested without native engines.
 */
import { AutoplayOverride, type AutoplayPolicy, autoplayOriginLabel } from "@bark/protocol"
import { Schema } from "effect"
import { originOf } from "./permissions.ts"
import { listOf } from "./recovery.ts"

export const AUTOPLAY_OVERRIDES_FILE = "autoplay.json"

const OverridesJson = Schema.fromJsonString(Schema.Array(AutoplayOverride))
export const encodeAutoplayOverrides = Schema.encodeSync(OverridesJson)

/**
 * The saved overrides, read one by one: an entry this version cannot read is left out, not every one.
 * None when the file is missing or is not a list.
 */
const savedOverrides = listOf(Schema.decodeUnknownOption(AutoplayOverride))
export const decodeAutoplayOverrides = (text: string | undefined): ReadonlyArray<AutoplayOverride> =>
	savedOverrides.read(text)
/** How much of `autoplay.json` reads, for `Storage.load`. */
export const autoplayOverridesReadable = savedOverrides.readable

/** The explicit per-origin override for `origin`, or `null` when the site inherits the global default. */
export const autoplayOverrideFor = (
	overrides: ReadonlyArray<AutoplayOverride>,
	origin: string | null,
): AutoplayPolicy | null =>
	origin === null ? null : (overrides.find((each) => each.origin === origin)?.policy ?? null)

/**
 * The effective policy for `url`: extension pages are always allowed (matching Firefox's
 * `media.autoplay.allow-extension-background-pages`), web origins use any per-site override before
 * falling back to `globalPolicy`.
 */
export const effectiveAutoplayPolicy = (
	globalPolicy: AutoplayPolicy,
	overrides: ReadonlyArray<AutoplayOverride>,
	url: string,
): AutoplayPolicy => {
	if (url.startsWith("chrome-extension:")) return "Allow"
	const origin = originOf(url)
	return autoplayOverrideFor(overrides, origin) ?? globalPolicy
}

/**
 * The overrides with `origin` set to `policy`; `null` removes the override so the site returns to
 * the global default.
 */
export const withAutoplayOverride = (
	overrides: ReadonlyArray<AutoplayOverride>,
	origin: string,
	policy: AutoplayPolicy | null,
): ReadonlyArray<AutoplayOverride> => {
	const rest = overrides.filter((each) => each.origin !== origin)
	return policy === null ? rest : [...rest, { origin, policy }]
}

/** Removes any autoplay override for `origin` (used by Reset Permissions for This Site). */
export const withoutAutoplayOrigin = (
	overrides: ReadonlyArray<AutoplayOverride>,
	origin: string,
): ReadonlyArray<AutoplayOverride> => overrides.filter((each) => each.origin !== origin)

/** Overrides ordered alphabetically by their readable host label for Settings ▸ Privacy. */
export const sortedAutoplayOverrides = (
	overrides: ReadonlyArray<AutoplayOverride>,
): ReadonlyArray<AutoplayOverride> =>
	overrides.toSorted((a, b) => autoplayOriginLabel(a.origin).localeCompare(autoplayOriginLabel(b.origin)))

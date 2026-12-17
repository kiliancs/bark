/**
 * How Bark handles media autoplay (Settings ▸ Privacy, and per-site in the site controls):
 * - `Allow`: audio and video play automatically once a tab is shown (background tabs wait until focused).
 * - `BlockAudio` (default, matching Firefox): blocks unmuted autoplay until you interact with the page;
 *   muted clips still play, and background tabs wait until shown.
 * - `BlockAll`: blocks all autoplay, including muted clips, until you interact with the page.
 */
import { Match, Schema } from "effect"

export const AutoplayPolicy = Schema.Literals(["Allow", "BlockAudio", "BlockAll"])
export type AutoplayPolicy = typeof AutoplayPolicy.Type

export const AUTOPLAY_POLICIES: ReadonlyArray<AutoplayPolicy> = AutoplayPolicy.literals
export const DEFAULT_AUTOPLAY_POLICY: AutoplayPolicy = "BlockAudio"

/** A per-origin autoplay override kept in a profile, replacing the global default for that site. */
export const AutoplayOverride = Schema.Struct({
	origin: Schema.String,
	policy: AutoplayPolicy,
})
export type AutoplayOverride = typeof AutoplayOverride.Type

/** Short label for segmented controls, selectors and site controls. */
export const autoplayPolicyLabel = (policy: AutoplayPolicy): string =>
	Match.value(policy).pipe(
		Match.when("Allow", () => "Allow"),
		Match.when("BlockAudio", () => "Block Audio"),
		Match.when("BlockAll", () => "Block All"),
		Match.exhaustive,
	)

/** What the global default does, in a line for Settings ▸ Privacy. */
export const autoplayPolicyDescription = (policy: AutoplayPolicy): string =>
	Match.value(policy).pipe(
		Match.when(
			"Allow",
			() =>
				"Audio and video play automatically once a tab is focused. Background tabs wait until shown.",
		),
		Match.when(
			"BlockAudio",
			() =>
				"Blocks unmuted audio and video until you interact with the page. Muted videos still play, and background tabs wait.",
		),
		Match.when(
			"BlockAll",
			() => "Blocks all audio and video, including muted clips, until you interact with the page.",
		),
		Match.exhaustive,
	)

/** One-line summary of a per-site override in Settings ▸ Privacy. */
export const autoplayPolicySummary = (policy: AutoplayPolicy): string =>
	Match.value(policy).pipe(
		Match.when("Allow", () => "Allow audio and video"),
		Match.when("BlockAudio", () => "Block audio until interaction"),
		Match.when("BlockAll", () => "Block audio and video until interaction"),
		Match.exhaustive,
	)

/** A readable site name for an origin (`https://www.youtube.com` -> `youtube.com`). */
export const autoplayOriginLabel = (origin: string): string => {
	const match = /^(https?):\/\/([^/?#]+)/i.exec(origin)
	if (match === null) return origin
	const protocol = (match[1] ?? "").toLowerCase()
	const host = match[2] ?? ""
	if (host === "") return origin
	const bare = host.startsWith("www.") ? host.slice(4) : host
	return protocol === "http" ? `http://${bare}` : bare
}

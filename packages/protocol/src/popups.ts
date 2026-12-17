/**
 * Popup blocking policies and blocked-popup entries shared across the shell, protocol and UI.
 *
 * - `Block` (default, matching Chromium and Firefox): blocks pop-ups and redirects that lack a fresh,
 *   unconsumed transient user activation (or happen during page unload / in background tabs).
 * - `Allow`: allows sites to open pop-ups and new tabs without user activation.
 */
import { Match, Schema } from "effect"

export const PopupPolicy = Schema.Literals(["Block", "Allow"])
export type PopupPolicy = typeof PopupPolicy.Type

export const POPUP_POLICIES: ReadonlyArray<PopupPolicy> = PopupPolicy.literals
export const DEFAULT_POPUP_POLICY: PopupPolicy = "Block"

/** A per-origin pop-up override kept in a profile, replacing the global default for that site. */
export const PopupOverride = Schema.Struct({
	origin: Schema.String,
	policy: PopupPolicy,
})
export type PopupOverride = typeof PopupOverride.Type

export const BlockedPopupId = Schema.String.pipe(Schema.brand("BlockedPopupId"))
export type BlockedPopupId = typeof BlockedPopupId.Type

/** How the blocked pop-up asked to open, so opening it later honours its original intent. */
export const BlockedPopupDisposition = Schema.Literals([
	"ForegroundTab",
	"BackgroundTab",
	"NewWindow",
	"Other",
])
export type BlockedPopupDisposition = typeof BlockedPopupDisposition.Type

/** A pop-up blocked on the active page load, kept so the user can open it or allow the site. */
export const BlockedPopup = Schema.Struct({
	id: BlockedPopupId,
	url: Schema.String,
	disposition: BlockedPopupDisposition,
	/** How many times the page tried to open this same URL since the last navigation. */
	count: Schema.Int,
	/** Epoch ms when this URL was first blocked on the current page load. */
	blockedAt: Schema.Finite,
})
export type BlockedPopup = typeof BlockedPopup.Type

/** Short label for segmented controls and site controls. */
export const popupPolicyLabel = (policy: PopupPolicy): string =>
	Match.value(policy).pipe(
		Match.when("Block", () => "Block"),
		Match.when("Allow", () => "Allow"),
		Match.exhaustive,
	)

/** What the global default does, in a line for Settings ▸ Privacy. */
export const popupPolicyDescription = (policy: PopupPolicy): string =>
	Match.value(policy).pipe(
		Match.when(
			"Block",
			() =>
				"Blocks pop-ups and redirects opened without a click or key press, or more than one per click.",
		),
		Match.when("Allow", () => "Sites can open pop-ups and new tabs automatically."),
		Match.exhaustive,
	)

/** One-line summary of a per-site override in Settings ▸ Privacy. */
export const popupPolicySummary = (policy: PopupPolicy): string =>
	Match.value(policy).pipe(
		Match.when("Allow", () => "Allow pop-ups and redirects"),
		Match.when("Block", () => "Block pop-ups and redirects"),
		Match.exhaustive,
	)

/** A readable site name for an origin (`https://www.example.com` -> `example.com`). */
export const popupOriginLabel = (origin: string): string => {
	const match = /^(https?):\/\/([^/?#]+)/i.exec(origin)
	if (match === null) return origin
	const protocol = (match[1] ?? "").toLowerCase()
	const host = match[2] ?? ""
	if (host === "") return origin
	const bare = host.startsWith("www.") ? host.slice(4) : host
	return protocol === "http" ? `http://${bare}` : bare
}

/** A compact, readable display string for a blocked pop-up URL in Site Controls. */
export const popupUrlLabel = (url: string): string => {
	const match = /^https?:\/\/([^/?#]+)(\/[^?#]*)?(\?[^#]*)?/i.exec(url)
	if (match === null) return url.length > 60 ? `${url.slice(0, 57)}…` : url
	const rawHost = match[1] ?? ""
	const host = rawHost.startsWith("www.") ? rawHost.slice(4) : rawHost
	const rawPath = match[2] ?? ""
	const path = rawPath === "/" ? "" : rawPath
	const search = match[3] ?? ""
	const combined = `${host}${path}${search}`
	return combined.length > 60 ? `${combined.slice(0, 57)}…` : combined
}

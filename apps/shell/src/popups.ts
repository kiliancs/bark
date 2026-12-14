/**
 * Pop-up blocking policy, per-profile overrides (`popups.json`), and per-tab blocked pop-up queue.
 *
 * Follows Chromium's User Activation v2 model (one pop-up per user gesture within 5s) and Firefox's
 * burst cap (`MAX_BLOCKED_PER_TAB = 20`) and unload protection. Pure evaluation and an Effect
 * `Context.Service` (`PopupBlocker`) so everything is tested without Electron.
 */
import type { OpenActivation, OpenDisposition } from "@bark/engine"
import {
	type BlockedPopup,
	type BlockedPopupDisposition,
	BlockedPopupId,
	PopupOverride,
	type PopupPolicy,
	popupOriginLabel,
	type TabId,
} from "@bark/protocol"
import { Clock, Context, Data, Effect, Layer, Match, Schema } from "effect"
import { originOf } from "./permissions.ts"
import { listOf } from "./recovery.ts"

export const POPUP_OVERRIDES_FILE = "popups.json"

/** Maximum distinct blocked pop-up URLs kept per tab load (matching Firefox's `dom.popup_maximum`). */
export const MAX_BLOCKED_PER_TAB = 20

const OverridesJson = Schema.fromJsonString(Schema.Array(PopupOverride))
export const encodePopupOverrides = Schema.encodeSync(OverridesJson)

/**
 * The saved overrides, read one by one: an entry this version cannot read is left out, not every one.
 * None when the file is missing or is not a list.
 */
const savedOverrides = listOf(Schema.decodeUnknownOption(PopupOverride))
export const decodePopupOverrides = (text: string | undefined): ReadonlyArray<PopupOverride> =>
	savedOverrides.read(text)
/** How much of `popups.json` reads, for `Storage.load`. */
export const popupOverridesReadable = savedOverrides.readable

/** The explicit per-origin override for `origin`, or `null` when the site inherits the global default. */
export const popupOverrideFor = (
	overrides: ReadonlyArray<PopupOverride>,
	origin: string | null,
): PopupPolicy | null =>
	origin === null ? null : (overrides.find((each) => each.origin === origin)?.policy ?? null)

/** Schemes that are part of the browser or its extensions and are never pop-up blocked. */
const isExemptPage = (url: string): boolean =>
	url.startsWith("chrome-extension:") || url.startsWith("bark:") || url.startsWith("about:")

/**
 * The effective pop-up policy for `pageUrl`: extension and internal browser pages are always allowed;
 * web origins consult any per-site override before falling back to `globalPolicy`.
 */
export const effectivePopupPolicy = (
	globalPolicy: PopupPolicy,
	overrides: ReadonlyArray<PopupOverride>,
	pageUrl: string,
): PopupPolicy => {
	if (isExemptPage(pageUrl)) return "Allow"
	const origin = originOf(pageUrl)
	return popupOverrideFor(overrides, origin) ?? globalPolicy
}

/**
 * The overrides with `origin` set to `policy`; `null` removes the override so the site returns to
 * the global default.
 */
export const withPopupOverride = (
	overrides: ReadonlyArray<PopupOverride>,
	origin: string,
	policy: PopupPolicy | null,
): ReadonlyArray<PopupOverride> => {
	const rest = overrides.filter((each) => each.origin !== origin)
	return policy === null ? rest : [...rest, { origin, policy }]
}

/** Removes any pop-up override for `origin` (used by Reset Permissions for This Site). */
export const withoutPopupOrigin = (
	overrides: ReadonlyArray<PopupOverride>,
	origin: string,
): ReadonlyArray<PopupOverride> => overrides.filter((each) => each.origin !== origin)

/** Overrides ordered alphabetically by their readable host label for Settings ▸ Privacy. */
export const sortedPopupOverrides = (overrides: ReadonlyArray<PopupOverride>): ReadonlyArray<PopupOverride> =>
	overrides.toSorted((a, b) => popupOriginLabel(a.origin).localeCompare(popupOriginLabel(b.origin)))

export type PopupBlockReason = "NoActivation" | "Duplicate" | "Unloading" | "BackgroundTab"

/**
 * The pop-up blocker's verdict for one open request:
 * - `Allow`: proceed with opening the tab or window.
 * - `Block`: deny the open. When `record` is `true`, add it to the tab's blocked pop-ups queue so the
 *   user sees the address bar indicator and can open it or allow the site; when `false`
 *   (`DuplicateInGesture`), drop it silently without nagging.
 */
export type PopupVerdict = Data.TaggedEnum<{
	Allow: {}
	Block: { readonly reason: PopupBlockReason; readonly record: boolean }
}>
export const PopupVerdict = Data.taggedEnum<PopupVerdict>()

export interface PopupRequest {
	readonly globalPolicy: PopupPolicy
	readonly overrides: ReadonlyArray<PopupOverride>
	readonly pageUrl: string
	readonly activation: OpenActivation
	/** Whether the page is currently visible to the user; hidden/background tabs cannot open pop-ups. */
	readonly isVisible: boolean
}

/** Pure pop-up policy evaluation for one open request. */
export const evaluatePopup = (request: PopupRequest): PopupVerdict => {
	if (effectivePopupPolicy(request.globalPolicy, request.overrides, request.pageUrl) === "Allow") {
		return PopupVerdict.Allow()
	}
	return Match.value(request.activation).pipe(
		Match.tags({
			Active: () =>
				request.isVisible
					? PopupVerdict.Allow()
					: PopupVerdict.Block({ reason: "BackgroundTab", record: true }),
			DuplicateInGesture: () => PopupVerdict.Block({ reason: "Duplicate", record: false }),
			Unloading: () => PopupVerdict.Block({ reason: "Unloading", record: true }),
			Inactive: () => PopupVerdict.Block({ reason: "NoActivation", record: true }),
		}),
		Match.exhaustive,
	)
}

const dispositionOf = (disposition: OpenDisposition): BlockedPopupDisposition =>
	Match.value(disposition).pipe(
		Match.when("ForegroundTab", () => "ForegroundTab" as const),
		Match.when("BackgroundTab", () => "BackgroundTab" as const),
		Match.when("NewWindow", () => "NewWindow" as const),
		Match.when("Other", () => "Other" as const),
		Match.exhaustive,
	)

/**
 * Per-tab bounded, URL-deduplicated queue of blocked pop-ups. Cleared when a tab navigates to a new
 * document or closes.
 */
export const makeBlockedPopups = (now: () => number = Date.now) => {
	const byTab = new Map<TabId, ReadonlyArray<BlockedPopup>>()
	let lastId = 0

	return {
		/** Records a blocked pop-up for `tab`, incrementing `count` if `url` is already listed. */
		record: (tab: TabId, url: string, disposition: OpenDisposition): boolean => {
			const current = byTab.get(tab) ?? []
			const existingIndex = current.findIndex((each) => each.url === url)
			if (existingIndex !== -1) {
				const existing = current[existingIndex]
				if (existing === undefined) return false
				const updated = current.with(existingIndex, { ...existing, count: existing.count + 1 })
				byTab.set(tab, updated)
				return true
			}
			if (current.length >= MAX_BLOCKED_PER_TAB) return false
			lastId += 1
			const entry: BlockedPopup = {
				id: BlockedPopupId.make(String(lastId)),
				url,
				disposition: dispositionOf(disposition),
				count: 1,
				blockedAt: now(),
			}
			byTab.set(tab, [...current, entry])
			return true
		},
		/** Blocked pop-ups recorded on `tab`'s current document. */
		list: (tab: TabId): ReadonlyArray<BlockedPopup> => byTab.get(tab) ?? [],
		/** Removes and returns one blocked pop-up from `tab`, if present. */
		take: (tab: TabId, id: BlockedPopupId): BlockedPopup | undefined => {
			const current = byTab.get(tab)
			if (current === undefined) return undefined
			const found = current.find((each) => each.id === id)
			if (found === undefined) return undefined
			const rest = current.filter((each) => each.id !== id)
			if (rest.length === 0) byTab.delete(tab)
			else byTab.set(tab, rest)
			return found
		},
		/** Removes and returns all blocked pop-ups for `tab`. */
		takeAll: (tab: TabId): ReadonlyArray<BlockedPopup> => {
			const current = byTab.get(tab) ?? []
			byTab.delete(tab)
			return current
		},
		/** Clears blocked pop-ups for `tab` (on navigation, close, or dismiss). Returns whether any were cleared. */
		clear: (tab: TabId): boolean => byTab.delete(tab),
	}
}

/**
 * Effect service coordinating pop-up evaluation and per-tab blocked pop-up tracking across the browser.
 * Synchronous methods match Electron's synchronous `setWindowOpenHandler`.
 */
export class PopupBlocker extends Context.Service<PopupBlocker>()("bark/PopupBlocker", {
	make: Effect.gen(function* () {
		const clock = yield* Clock.Clock
		const queue = makeBlockedPopups(() => clock.currentTimeMillisUnsafe())
		return {
			evaluate: evaluatePopup,
			record: queue.record,
			list: queue.list,
			take: queue.take,
			takeAll: queue.takeAll,
			clear: queue.clear,
		}
	}),
}) {
	static readonly layer = Layer.effect(this, this.make)
}

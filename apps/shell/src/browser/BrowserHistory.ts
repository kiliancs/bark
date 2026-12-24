/** Visit journal, palette memory, search suggestions and clearing browsing data. */
import type { Page } from "@bark/engine"
import { Desktop } from "@bark/engine/desktop"
import {
	type BrowsingData,
	Channel,
	clearedSince,
	describeVisit,
	forgetHistorySince,
	forgetPage,
	forgetPicksOf,
	type HistoryEntry,
	keepSwitchesOf,
	learnPick,
	noteActionUse,
	noteSwitch,
	Overlay,
	type PaletteMemory,
	PalettePick,
	recordVisit,
	type ShellCommand,
	TabId,
	VisitPage,
} from "@bark/protocol"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { historyOf, live, type OpenTab, type Profile, visitedLinksFile } from "../browser-model.ts"
import { atPin, samePage, SETTLING_HOME_MS } from "../pinned-page.ts"
import { savedVisitedLinks, type VisitedLinkEntry } from "../saved.ts"
import {
	applyCrossOriginVisitedCssScript,
	applyVisitedUrlsScript,
	collectVisitedLinksScript,
	filterVisitedUrls,
	hasVisitedPseudo,
	VISITED_WORLD,
	visitedKeySet,
	visitedLinkKey,
} from "../visited-links.ts"
import { BrowserPrefs } from "./BrowserPrefs.ts"
import { BrowserRuntime } from "./BrowserRuntime.ts"
import type { CommandHandlers } from "./commands.ts"
import { PageLifecycle } from "./PageLifecycle.ts"
import { ProfileRegistry } from "./ProfileRegistry.ts"
import { makeSearchSuggestions } from "./search-suggestions.ts"
import { SecondaryWindows } from "./SecondaryWindows.ts"
import { SiteControls } from "./SiteControls.ts"
import { TabStore } from "./TabStore.ts"
import { WindowChrome } from "./WindowChrome.ts"

const VisitedMessageSchema = Schema.Union([
	Schema.TaggedStruct("Check", { urls: Schema.Array(Schema.String) }),
	Schema.TaggedStruct("Stylesheet", { url: Schema.String }),
	Schema.TaggedStruct("Click", { url: Schema.String }),
])
const decodeVisitedMessage = Schema.decodeUnknownOption(VisitedMessageSchema)
const decodeStringArray = Schema.decodeUnknownOption(Schema.Array(Schema.String))

const MAX_VISITED_REDIRECTS = 2000
const MAX_VISITED_STYLESHEET_BYTES = 5 * 1024 * 1024

const encodeVisitPage = Schema.encodeSync(VisitPage)

/** The icon history keeps for a page: not an inline (`data:`) one, which would swell its file. */
const keptIcon = (favicon: string | null) => (favicon?.startsWith("data:") === true ? null : favicon)

export class BrowserHistory extends Context.Service<BrowserHistory>()("bark/browser/BrowserHistory", {
	make: Effect.gen(function* () {
		const runtime = yield* BrowserRuntime
		const browserPrefs = yield* BrowserPrefs
		const chrome = yield* WindowChrome
		const profileRegistry = yield* ProfileRegistry
		const tabStore = yield* TabStore
		const pageLifecycle = yield* PageLifecycle
		const secondaryWindows = yield* SecondaryWindows
		const siteControls = yield* SiteControls
		const desktop = yield* Desktop
		const { clock, runFork, publish, write } = runtime
		const { prefs } = browserPrefs
		const { window, overlayView, overlays } = chrome
		const { current } = profileRegistry
		const { tabs, tabIdOf, tabPersistence } = tabStore
		const { downloads } = siteControls

		/** The journal's id for the visit each tab is on, which a rewrite in place or a title updates. */
		const visitIds = new WeakMap<OpenTab, number>()
		/** Pages that have actively sent a `bark:visited` message from `bark-isolated`. */
		const visitedPages = new WeakSet<Page>()
		/** Last clicked HTTP(S) URL per page before any server redirects commit. */
		const pendingClickedUrl = new WeakMap<Page, string>()
		/** Optional secondary-window (Peek / Little Arc) page-to-profile resolver. */
		const secondaryOwners = new WeakMap<Page, Profile>()
		/** Cached canonical visited-link key set per profile, invalidated by history/visitedLinks ref changes. */
		const visitedCache = new WeakMap<
			Profile,
			{
				readonly history: Profile["history"]
				readonly visitedLinks: Profile["visitedLinks"]
				readonly keys: ReadonlySet<string>
			}
		>()
		const EMPTY_KEYS: ReadonlySet<string> = new Set()

		const visitedKeysOf = (owner: Profile): ReadonlySet<string> => {
			if (owner.private) return EMPTY_KEYS
			const cached = visitedCache.get(owner)
			if (
				cached !== undefined &&
				cached.history === owner.history &&
				cached.visitedLinks === owner.visitedLinks
			) {
				return cached.keys
			}
			const keys = visitedKeySet([
				...owner.history.map((entry) => entry.url),
				...owner.visitedLinks.map((entry) => entry.url),
			])
			visitedCache.set(owner, { history: owner.history, visitedLinks: owner.visitedLinks, keys })
			return keys
		}

		const ownerOfPage = (page: Page): Profile | undefined => {
			const id = tabIdOf(page)
			if (id !== undefined) return tabs.get(id)?.profile
			return secondaryOwners.get(page)
		}

		const hasVisitedPage = (owner: Profile): boolean => {
			for (const open of tabs.values()) {
				if (open.profile !== owner) continue
				const contents = live(open)
				if (contents !== undefined && visitedPages.has(contents)) return true
			}
			return false
		}

		const refreshVisitedPage = (owner: Profile, contents: Page) => {
			const keys = visitedKeysOf(owner)
			void runFork(
				contents.runIsolated(VISITED_WORLD, collectVisitedLinksScript()).pipe(
					Effect.flatMap((result) => {
						const urls = Option.getOrElse(decodeStringArray(result), () => [])
						const matched = filterVisitedUrls(urls, keys)
						return contents.runIsolated(
							VISITED_WORLD,
							applyVisitedUrlsScript(matched, urls, true),
						)
					}),
					Effect.catch(() => Effect.void),
				),
			)
		}

		/** Tells every live tab of `owner` that participates in `bark:visited` to refresh its link marks. */
		const syncVisitedPages = (owner: Profile) => {
			for (const open of tabs.values()) {
				if (open.profile !== owner) continue
				const contents = live(open)
				if (contents !== undefined && visitedPages.has(contents)) refreshVisitedPage(owner, contents)
			}
		}

		const saveVisitedLinks = (owner: Profile, next: ReadonlyArray<VisitedLinkEntry>) => {
			if (owner.private || next === owner.visitedLinks) return
			owner.visitedLinks = next
			write(visitedLinksFile(owner), savedVisitedLinks.write(next))
			if (hasVisitedPage(owner)) syncVisitedPages(owner)
		}

		const recordVisitedRedirect = (owner: Profile, contents: Page, committedUrl: string) => {
			const requested = pendingClickedUrl.get(contents)
			pendingClickedUrl.delete(contents)
			if (owner.private || requested === undefined) return
			const requestedKey = visitedLinkKey(requested)
			if (requestedKey === null || requestedKey === visitedLinkKey(committedUrl)) return
			const at = clock.currentTimeMillisUnsafe()
			const next: ReadonlyArray<VisitedLinkEntry> = [
				{ url: requested, lastVisit: at },
				...owner.visitedLinks.filter((entry) => visitedLinkKey(entry.url) !== requestedKey),
			].slice(0, MAX_VISITED_REDIRECTS)
			saveVisitedLinks(owner, next)
		}

		/** `journaled` says the profile's journal took the change, which it may not have (a full disk). */
		const changeHistory = (
			owner: Profile,
			history: ReadonlyArray<HistoryEntry>,
			journaled = false,
			syncVisited = true,
		) => {
			if (history === owner.history || owner.private) return
			const checkVisited = syncVisited && hasVisitedPage(owner)
			const previousKeys = checkVisited ? visitedKeysOf(owner) : undefined
			owner.history = history
			tabPersistence.historyChanged(owner, journaled)
			if (previousKeys !== undefined && visitedKeysOf(owner).size !== previousKeys.size) {
				syncVisitedPages(owner)
			}
		}

		const changePalette = (owner: Profile, palette: PaletteMemory) => {
			if (palette === owner.palette || owner.private) return
			owner.palette = palette
			tabPersistence.paletteChanged(owner)
		}

		const noteTabSwitch = (owner: Profile, id: TabId) => {
			// Asked of the tabs switched to alone, rather than of every tab there is.
			const open = { has: (tab: string) => tabs.get(TabId.make(tab))?.profile === owner }
			changePalette(
				owner,
				keepSwitchesOf(noteSwitch(owner.palette, id, clock.currentTimeMillisUnsafe()), open),
			)
		}

		const remember = (open: OpenTab, url: string, title: string, inPage: boolean, replace?: boolean) => {
			const previous = open.visited
			const before = open.committed
			open.visited = url
			open.url = url
			const now = clock.currentTimeMillisUnsafe()
			if (!inPage) {
				if (open.homing && open.pin !== null)
					open.pin = { ...open.pin, landed: samePage(url, open.pin.url) ? null : url }
				open.homing = false
				open.homeUntil = open.pin !== null && atPin(open.pin, url) ? now + SETTLING_HOME_MS : 0
			} else if (
				open.pin !== null &&
				now <= open.homeUntil &&
				previous !== null &&
				atPin(open.pin, previous) &&
				!atPin(open.pin, url)
			) {
				open.pin = { ...open.pin, landed: url }
				open.homeUntil = 0
			}
			tabPersistence.changed(open.profile)
			open.committed = historyOf(open)
			// A rewrite in place keeps Back and Forward as they were; a new page within it (`pushState`, a
			// fragment) adds an entry, and going Back or Forward moves along them.
			// The engine says when it knows (`replaceState`); otherwise Back and Forward staying as they were does.
			const rewritten =
				replace ??
				(inPage &&
					before !== null &&
					open.committed !== null &&
					before.index === open.committed.index &&
					before.entries.length === open.committed.entries.length)
			const replacing = rewritten && previous !== null ? previous : undefined
			let journaled = false
			if (open.profile.journal) {
				try {
					const id = open.profile.journal.record(
						url,
						title,
						now,
						rewritten ? visitIds.get(open) : undefined,
					)
					if (id === undefined) visitIds.delete(open)
					else visitIds.set(open, id)
					journaled = true
				} catch {
					void runFork(Effect.logWarning("Could not save a visit"))
				}
			}
			const contents = live(open)
			if (contents !== undefined && !inPage) recordVisitedRedirect(open.profile, contents, url)
			changeHistory(
				open.profile,
				recordVisit(
					open.profile.history,
					// A new page within the document keeps the document's icon, and the engine says no
					// other: unless it is given here, the visit would go without one.
					{ url, title, favicon: inPage ? keptIcon(open.favicon) : null },
					now,
					replacing,
				),
				journaled,
			)
		}

		const describePage = (
			open: OpenTab,
			page: { readonly url: string; readonly title: string; readonly favicon: string | null },
		) => {
			const owner = open.profile
			let journaled = false
			try {
				const id = visitIds.get(open)
				if (id !== undefined && page.title) owner.journal?.describe(page.url, page.title, id)
				journaled = owner.journal !== undefined && id !== undefined
			} catch {
				void runFork(Effect.logWarning("Could not update a visit"))
			}
			changeHistory(
				owner,
				describeVisit(owner.history, { ...page, favicon: keptIcon(page.favicon) }),
				journaled,
				false,
			)
		}

		/** The History sheet's page of visits, or the page after one is forgotten, sent to the overlay. */
		const showVisits = (
			command: Extract<ShellCommand, { readonly _tag: "QueryVisits" | "ForgetVisit" }>,
		) => {
			const cur = current()
			const shown = overlays.current()
			if (!Overlay.guards.History(shown) || cur.private || command.profile !== cur.id) return
			const { request, filter } = command
			const journal = cur.journal
			let page: VisitPage
			try {
				if (!journal) throw Error("History unavailable")
				if (command._tag === "ForgetVisit") {
					const removed = journal.remove(command.id)
					cur.history = journal.recent(cur.history)
					if (!tabPersistence.flushHistory(cur)) throw Error("Could not clear the history cache")
					if (removed !== undefined && !cur.history.some((entry) => entry.url === removed))
						changePalette(cur, forgetPicksOf(cur.palette, new Set([removed])))
				}
				page = { profile: cur.id, request, failed: false, ...journal.page(filter) }
			} catch {
				page = { profile: cur.id, request, failed: true, rows: [], total: 0, offset: 0 }
			}
			overlayView.page.send(Channel.visitPage, encodeVisitPage(page))
		}

		const deleteHistoryEntry = (url: string) => {
			const cur = current()
			// The journal forgets the page too, or the next refill of the cache would bring it back.
			let next = forgetPage(cur.history, url)
			if (cur.journal) {
				try {
					cur.journal.forget(url)
					next = cur.journal.recent(cur.history)
				} catch {
					void runFork(Effect.logWarning("Could not forget a page's visits"))
				}
			}
			if (!cur.private) {
				cur.history = next
				tabPersistence.flushHistory(cur)
				const key = visitedLinkKey(url)
				if (key !== null) {
					const kept = cur.visitedLinks.filter((entry) => visitedLinkKey(entry.url) !== key)
					if (kept.length !== cur.visitedLinks.length) saveVisitedLinks(cur, kept)
					else syncVisitedPages(cur)
				} else {
					syncVisitedPages(cur)
				}
				publish()
			}
			// Nor is the page boosted for what was typed to reach it, if it is visited again.
			changePalette(cur, forgetPicksOf(cur.palette, new Set([url])))
		}

		const clearBrowsingData = (owner: Profile, data: BrowsingData) => {
			const since = clearedSince(data.range, clock.currentTimeMillisUnsafe())
			if (data.history) {
				if (!owner.private) {
					try {
						if (!owner.journal) throw Error("History unavailable")
						owner.journal.clear(since)
						owner.history = owner.journal.recent(owner.history)
						if (!tabPersistence.flushHistory(owner)) throw Error("History cache unavailable")
					} catch {
						owner.history = forgetHistorySince(owner.history, since)
						tabPersistence.flushHistory(owner)
						void runFork(
							desktop.ask(window, {
								kind: "Warning",
								message: "Browsing history may not be fully cleared",
								detail: "Bark could not update the history database or its cache. Check disk space and try again.",
							}),
						)
					}
					const keptLinks =
						data.range === "AllTime"
							? []
							: owner.visitedLinks.filter((entry) => entry.lastVisit < since)
					if (keptLinks.length !== owner.visitedLinks.length) saveVisitedLinks(owner, keptLinks)
					else syncVisitedPages(owner)
				}
				const kept = new Set(owner.history.map(({ url }) => url))
				const gone = new Set(owner.palette.picks.flatMap(({ url }) => (kept.has(url) ? [] : [url])))
				changePalette(
					owner,
					data.range === "AllTime"
						? { ...owner.palette, picks: [] }
						: forgetPicksOf(owner.palette, gone),
				)
				if (data.range === "AllTime") {
					owner.dispatch({ _tag: "ForgetClosed" })
					for (const open of tabs.values()) {
						if (open.profile !== owner) continue
						live(open)?.forgetHistory()
						open.history = null
						open.committed = null
					}
					tabPersistence.changed(owner)
					tabPersistence.save(owner)
				}
			}
			if (data.downloads) downloads.forgetSince(since)
			const clearing = [
				data.cookies ? owner.session.clearSiteData : Effect.void,
				data.cache ? owner.session.clearCache : Effect.void,
			]
			void runFork(
				Effect.all(clearing, { concurrency: "unbounded", discard: true }).pipe(
					Effect.catch((error) => Effect.logWarning("Could not clear browsing data", error)),
					Effect.withSpan("Browser.clearBrowsingData"),
				),
			)
			publish()
		}

		// BOUNDARY: visited-link check, cross-origin stylesheet, and click reports from bark-isolated.
		const handleVisitedMessage = (page: Page, payload: unknown) => {
			const message = decodeVisitedMessage(payload)
			if (Option.isNone(message)) return
			const owner = ownerOfPage(page)
			if (owner === undefined || owner.private) return
			visitedPages.add(page)
			switch (message.value._tag) {
				case "Click": {
					pendingClickedUrl.set(page, message.value.url)
					return
				}
				case "Check": {
					const urls = message.value.urls
					if (urls.length === 0) return
					const matched = filterVisitedUrls(urls, visitedKeysOf(owner))
					if (matched.length === 0) return
					void runFork(
						page
							.runIsolated(VISITED_WORLD, applyVisitedUrlsScript(matched, urls, false))
							.pipe(Effect.catch(() => Effect.void)),
					)
					return
				}
				case "Stylesheet": {
					const rawUrl = message.value.url
					if (!/^https?:\/\//i.test(rawUrl)) return
					void runFork(
						Effect.tryPromise(async () => {
							const response = await fetch(rawUrl, { credentials: "omit" })
							if (!response.ok) return ""
							const length = Number(response.headers.get("content-length") ?? "0")
							if (Number.isFinite(length) && length > MAX_VISITED_STYLESHEET_BYTES) return ""
							const text = await response.text()
							if (text.length > MAX_VISITED_STYLESHEET_BYTES || !hasVisitedPseudo(text))
								return ""
							return text
						}).pipe(
							Effect.flatMap((cssText) =>
								cssText === ""
									? Effect.void
									: page.runIsolated(
											VISITED_WORLD,
											applyCrossOriginVisitedCssScript(rawUrl, cssText),
										),
							),
							Effect.catch(() => Effect.void),
						),
					)
				}
			}
		}

		const recordSecondaryVisit = (owner: Profile, contents: Page, url: string) => {
			secondaryOwners.set(contents, owner)
			if (owner.private) return
			recordVisitedRedirect(owner, contents, url)
			const now = clock.currentTimeMillisUnsafe()
			changeHistory(owner, recordVisit(owner.history, { url, title: "", favicon: null }, now))
		}

		const searchSuggestions = yield* makeSearchSuggestions({
			prefs,
			isPrivate: () => current().private,
			currentOverlay: () => overlays.current(),
			overlayPage: () => overlayView.page,
			runFork,
		})

		chrome.registerHooks({ suggestions: searchSuggestions.stop })
		tabStore.registerHooks({ noteTabSwitch })
		pageLifecycle.registerHooks({ remember, describePage })
		secondaryWindows.registerHooks({ recordSecondaryVisit })
		const commands = {
			QueryVisits: showVisits,
			ForgetVisit: showVisits,
			ClearBrowsingData: ({ data }) => clearBrowsingData(current(), data),
			SuggestSearches: ({ text }) => searchSuggestions.suggest(text),
			DeleteHistoryEntry: ({ url }) => deleteHistoryEntry(url),
			RememberPalettePick: ({ typed, pick }) => {
				const cur = current()
				changePalette(
					cur,
					PalettePick.match(pick, {
						Page: ({ url }) => learnPick(cur.palette, typed, url),
						Action: ({ id }) => noteActionUse(cur.palette, id),
					}),
				)
			},
		} satisfies CommandHandlers<
			| "QueryVisits"
			| "ForgetVisit"
			| "ClearBrowsingData"
			| "SuggestSearches"
			| "DeleteHistoryEntry"
			| "RememberPalettePick"
		>
		return { commands, changeHistory, handleVisitedMessage, recordSecondaryVisit }
	}),
}) {
	static readonly layer = Layer.effect(this, this.make)
}

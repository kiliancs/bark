/**
 * Peek: a link from a Favorite or Pinned tab floats in a card over it, as in Arc 1.171. Escape, a press
 * outside it or another overlay closes it; Open in Tab keeps its page as a Today tab. The page in Peek is
 * this module's until it becomes a tab's.
 */
import type { ContextMenuRequest, Page, PageEvent, OpenActivation, View } from "@bark/engine"
import { Overlay, PageProblem, type TabId, type TabZone } from "@bark/protocol"
import { Effect, type Fiber, Match } from "effect"
import { live, type OpenTab, type PeekPage, type Profile, type SleepingTab } from "../browser-model.ts"
import { isWebLink, opensFromPage } from "../link-sites.ts"
import type { TabEngines } from "./tab-engines.ts"

export interface PeeksOptions {
	readonly tabs: ReadonlyMap<TabId, OpenTab>
	readonly tabEngines: TabEngines
	readonly publish: () => void
	readonly openLink: (owner: Profile, url: string, activate: boolean, from?: TabId) => OpenTab
	/** The tab `tab` was opened from, which closing it goes back to. */
	readonly openedFrom: (tab: TabId, opener: TabId) => void
	/** The tab a real window a page opened (`popup`, its page's id) came from. */
	readonly windowOpenedFrom: (popup: number, opener: TabId) => void
	/** Hears a person's presses on the page, and opens its modified link clicks with `open`. */
	readonly hearLinks: (
		contents: Page,
		owner: Profile,
		open: (target: string, activate: boolean) => void,
	) => void
	readonly watch: (contents: Page, handle: (event: PageEvent) => Effect.Effect<void>) => Fiber.Fiber<void>
	readonly contextMenu: (contents: Page, request: ContextMenuRequest, owner: Profile) => void
	readonly setProblem: (open: OpenTab, problem: PageProblem | null) => void
	/** Takes the view out of the window's layout. */
	readonly detach: (view: View) => void
	readonly closeLoosePage: (view: View) => void
	readonly openOverlay: (next: Overlay, focus: boolean) => void
	readonly closeOverlay: () => void
	readonly closeIfShowing: (tag: "Peek") => void
	/** Gives the page `owner`'s sites drawn dark. */
	readonly darken: (owner: Profile, contents: Page) => void
	readonly syncAutoplayOnNavigated?: (owner: Profile, contents: Page, url: string) => void
	readonly recordSecondaryVisit?: (owner: Profile, contents: Page, url: string) => void
	readonly evaluatePopup?: (
		owner: Profile,
		pageUrl: string,
		activation: OpenActivation,
		isVisible: boolean,
	) => boolean
	/** Loads the page once `carry` has synced its site's cookies (`loadCarrying`). */
	readonly loadCarrying: (page: Page, carry: Effect.Effect<void> | undefined, load: () => void) => void
	readonly addTab: (owner: Profile, zone: TabZone, page: SleepingTab) => OpenTab
	readonly attach: (open: OpenTab, view: View) => void
	readonly select: (id: TabId) => void
	/** Gives the tab its page and loads it. */
	readonly wake: (open: OpenTab) => View
}

export const makePeeks = (options: PeeksOptions) => {
	const {
		tabs,
		tabEngines,
		publish,
		openLink,
		openedFrom,
		windowOpenedFrom,
		hearLinks,
		watch,
		contextMenu,
		setProblem,
		detach,
		closeLoosePage,
		openOverlay,
		closeOverlay,
		closeIfShowing,
		darken,
		loadCarrying,
		addTab,
		attach,
		select,
		wake,
	} = options
	/** The page in Peek, while there is one. */
	let peek: PeekPage | null = null

	/**
	 * Floats `url` in Peek over the tab `opener`, a Favorite or Pinned tab, whose link opened it. Escape, a
	 * press outside it or another overlay closes it; Open in Tab keeps it as a Today tab.
	 */
	const openPeek = (owner: Profile, url: string, opener: TabId) => {
		dropPeek()
		// With both engines in the window, the page opens in the engine its site does, as a tab would.
		const pageEngine = tabEngines.forAddress(owner, url)
		const view = tabEngines.createView(owner.session, pageEngine)
		view.setBorderRadius(10)
		const contents = view.page
		const current = () => peek?.view === view
		const openFromPeek = (target: string, activate: boolean) => {
			const opened = openLink(owner, target, activate, opener)
			openedFrom(opened.id, opener)
		}
		hearLinks(contents, owner, (target, activate) => {
			if (current()) openFromPeek(target, activate)
		})
		contents.handle({
			// A link in Peek that opens a tab opens a real one, and that tab takes Peek's place on screen.
			openWindow: (target, disposition, activation) => {
				if (!opensFromPage(target)) return "Deny"
				if (options.evaluatePopup?.(owner, contents.url(), activation, current())) return "Deny"
				if (disposition === "NewWindow") return "Allow"
				openFromPeek(target, disposition !== "BackgroundTab")
				return "Deny"
			},
			keyDown: (key) => {
				if (!current() || key !== "Escape") return false
				closeOverlay()
				return true
			},
		})
		const watcher = watch(contents, (event) =>
			Effect.sync(() =>
				Match.value(event).pipe(
					Match.tags({
						StartedLoading: publish,
						StoppedLoading: publish,
						TitleChanged: publish,
						Navigated: ({ url }) => {
							options.syncAutoplayOnNavigated?.(owner, contents, url)
							options.recordSecondaryVisit?.(owner, contents, url)
							publish()
						},
						NavigatedInPage: publish,
						OpenedWindow: ({ popup }) => windowOpenedFrom(popup.id, opener),
						ContextMenu: ({ request }) => {
							if (current()) contextMenu(contents, request, owner)
						},
						// A crashed page would leave the card blank: it becomes a tab, which says so in its
						// place, with Reload, as a tab's crash does.
						RendererGone: ({ crashed }) => {
							if (!crashed || !current()) return
							const open = peekToTab()
							if (open !== undefined) setProblem(open, PageProblem.cases.Crashed.make({}))
						},
						// The page closed itself (`window.close()`): its view must not stay over the tab.
						Destroyed: () => {
							if (!current()) return
							peek = null
							detach(view)
							closeIfShowing("Peek")
						},
					}),
					Match.orElse(() => undefined),
				),
			),
		)
		peek = { owner, view, opener, watcher }
		darken(owner, contents)
		openOverlay(Overlay.cases.Peek.make({}), false)
		contents.focus()
		// Its site's cookies synced with the profile's store first, as a tab's are when it opens.
		const carry = tabEngines.syncCookies(owner.session, url, pageEngine)
		loadCarrying(contents, carry, () => {
			if (current() && !contents.isDestroyed()) contents.load(url)
		})
	}

	/** Takes Peek's page away and closes it. */
	const dropPeek = () => {
		if (peek === null) return
		const { view, watcher } = peek
		peek = null
		watcher.interruptUnsafe()
		detach(view)
		closeLoosePage(view)
	}

	/** Makes the page in Peek a Today tab, as it is, history and all, and goes to it. */
	const peekToTab = (): OpenTab | undefined => {
		if (peek === null || peek.view.page.isDestroyed()) return undefined
		const { owner, view, opener, watcher } = peek
		// No longer Peek's: closing the overlay leaves it open, and the tab hears its page from now on.
		peek = null
		watcher.interruptUnsafe()
		const contents = view.page
		const open = addTab(owner, "Today", { url: contents.url(), title: contents.title() })
		openedFrom(open.id, opener)
		attach(open, view)
		closeOverlay()
		select(open.id)
		return open
	}

	/**
	 * Open in Tab: keeps the page in Peek as a Today tab. ⌘-clicked (`inSourceTab`), the tab Peek came
	 * from loads it instead, so a pinned app's link stays in its tab, and Back there returns to the page Peek
	 * opened over. With that tab gone, or no page to load, it is a Today tab as ever.
	 */
	const openPeekInTab = (inSourceTab = false) => {
		const source = peek === null ? undefined : tabs.get(peek.opener)
		const url = peek === null || peek.view.page.isDestroyed() ? "" : peek.view.page.url()
		if (!inSourceTab || source === undefined || source.profile !== peek?.owner || !isWebLink(url))
			return void peekToTab()
		closeOverlay()
		select(source.id)
		// The source's own page, if it is awake, loads it: its history and state go on.
		const page = live(source) ?? wake(source).page
		page.load(url)
	}

	return {
		/** The page in Peek, while there is one. */
		current: () => peek,
		openPeek,
		dropPeek,
		peekToTab,
		openPeekInTab,
	}
}

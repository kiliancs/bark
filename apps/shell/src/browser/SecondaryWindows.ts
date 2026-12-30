/**
 * Auxiliary browsing surfaces & link interaction: Peek cards, Little Arc windows, extension side panels,
 * extension popups, detached Bark mod windows, floating PiP videos, Air Traffic Control link routing, and
 * hovered/modified link clicks.
 */
import { shownIdsOf } from "@bark/browser-state"
import {
	forEachEvent,
	type Page,
	type PressKeys,
	UiHost,
	type OpenActivation,
	WindowEvent,
	WindowHost,
	type WindowOptions,
	type WindowShortcut,
} from "@bark/engine"
import { Desktop } from "@bark/engine/desktop"
import {
	answeredKeys,
	formatPattern,
	fromLinkRoute,
	linkClickOf,
	linkDefaultOf,
	type LinkKeys,
	type LinkPlaces,
	type LinkPreview,
	LinkReport,
	type LittleArc,
	type LittleArcId,
	MAX_SPLIT_TABS,
	Overlay,
	pageTopOf,
	type Peek,
	type PermissionPrompt,
	type ProfileId,
	RouteAction,
	RoutingRuleId,
	type SidePanel,
	type TabId,
	PRIVACY_URL,
} from "@bark/protocol"
import { Context, Effect, Layer, Match, Option, Schema, Stream } from "effect"
import { randomUUID } from "node:crypto"
import {
	type ModWindowPanel,
	type LittleArcWindow,
	live,
	type OpenTab,
	type Profile,
} from "../browser-model.ts"
import { peekBounds, splitBounds } from "../layout.ts"
import { LinkGate } from "../link-gate.ts"
import { LinkRouter } from "../link-router.ts"
import { isWebLink, opensFromPage } from "../link-sites.ts"
import { samePage } from "../pinned-page.ts"
import { webAddress } from "../web-address.ts"
import { BrowserPrefs } from "./BrowserPrefs.ts"
import { BrowserRuntime } from "./BrowserRuntime.ts"
import type { FeatureCommands } from "./commands.ts"
import { makeExtensionPopups } from "./extension-popups.ts"
import { makeFloatingVideos } from "./floating-videos.ts"
import { makeLinkRouting } from "./link-routing.ts"
import { makeLittleArcs, PRESS_TO_CLICK_MS } from "./little-arcs.ts"
import { PageLifecycle } from "./PageLifecycle.ts"
import { makePeeks } from "./peeks.ts"
import { ProfileRegistry } from "./ProfileRegistry.ts"
import { makeSidePanels } from "./side-panels.ts"
import { TabStore } from "./TabStore.ts"
import { WindowChrome } from "./WindowChrome.ts"

const MODIFIED_CLICK_GAP_MS = 1_000
const MAX_HOVERED_ADDRESS = 2_048
const decodeLinkReport = Schema.decodeUnknownOption(LinkReport)
const parsedHref = (url: string) => (URL.canParse(url) ? new URL(url).href : url)

interface SecondaryWindowsHooks {
	readonly shortcutsFor?: (role: WindowOptions["role"]) => ReadonlyMap<string, WindowShortcut>
	readonly darken?: (owner: Profile, contents: Page) => void
	/** The permission prompt a Little Arc's page waits on, for its prompt's view, or `null`. */
	readonly littlePrompt?: (id: LittleArcId) => PermissionPrompt | null
	readonly littlePromptsLeft?: (id: LittleArcId) => void
	readonly littlePromptsMoved?: (id: LittleArcId, tab: TabId) => void
	readonly littlePromptDismissed?: (id: LittleArcId) => boolean
	readonly littleFramesLeft?: (id: LittleArcId) => void
	readonly syncAutoplayOnNavigated?: (owner: Profile, contents: Page, url: string) => void
	readonly recordSecondaryVisit?: (owner: Profile, contents: Page, url: string) => void
	readonly evaluatePopup?: (
		owner: Profile,
		pageUrl: string,
		activation: OpenActivation,
		isVisible: boolean,
	) => boolean
	readonly syncPrompt?: () => void
}

interface MutableSecondaryHooks {
	shortcutsFor: (role: WindowOptions["role"]) => ReadonlyMap<string, WindowShortcut>
	darken: (owner: Profile, contents: Page) => void
	littlePrompt: (id: LittleArcId) => PermissionPrompt | null
	littlePromptsLeft: (id: LittleArcId) => void
	littlePromptsMoved: (id: LittleArcId, tab: TabId) => void
	littlePromptDismissed: (id: LittleArcId) => boolean
	littleFramesLeft: (id: LittleArcId) => void
	syncAutoplayOnNavigated: (owner: Profile, contents: Page, url: string) => void
	recordSecondaryVisit: (owner: Profile, contents: Page, url: string) => void
	evaluatePopup: (
		owner: Profile,
		pageUrl: string,
		activation: OpenActivation,
		isVisible: boolean,
	) => boolean
	syncPrompt: () => void
}

export class SecondaryWindows extends Context.Service<SecondaryWindows>()("bark/browser/SecondaryWindows", {
	make: Effect.gen(function* () {
		const runtime = yield* BrowserRuntime
		const browserPrefs = yield* BrowserPrefs
		const chrome = yield* WindowChrome
		const profileRegistry = yield* ProfileRegistry
		const tabStore = yield* TabStore
		const pageLifecycle = yield* PageLifecycle
		const windowHost = yield* WindowHost
		const uiHost = yield* UiHost
		const desktop = yield* Desktop
		const linkRouter = yield* LinkRouter
		const linkGate = yield* LinkGate

		const { engine, userData, routes, tabEngines, clock, runFork, showIn, tearingDown, cell, publish } =
			runtime
		const { savedRoutes, prefs, resolve, saveLinkRouting } = browserPrefs
		yield* linkRouter.load(userData, savedRoutes)
		const { window, ui, iconUrl, toasts, overlays, openedSettingsPage } = chrome
		const { profiles, current, publicProfile } = profileRegistry
		const {
			tabs,
			openers,
			windowOpeners,
			views,
			sidebar,
			splitView,
			placeOf,
			tabIdOf,
			active,
			splitWith,
			shownTabs,
			isShown,
			layout,
			addTab,
			openTab,
			openLink,
			goBackIn,
			select,
			selectProfile,
			close,
		} = tabStore
		const {
			navigate,
			routeToChromium,
			setProblem,
			contextMenu,
			watch,
			hearPresses,
			loadCarrying,
			peeks,
			attach,
			wake,
			loosePage,
			closeLoosePage,
			isClosing,
		} = pageLifecycle

		const hooks: MutableSecondaryHooks = {
			shortcutsFor: () => new Map(),
			darken: () => {},
			littlePrompt: () => null,
			littlePromptsLeft: () => {},
			littlePromptsMoved: () => {},
			littlePromptDismissed: () => false,
			littleFramesLeft: () => {},
			syncAutoplayOnNavigated: () => {},
			recordSecondaryVisit: () => {},
			evaluatePopup: () => false,
			syncPrompt: () => {},
		}
		const REQUIRED_HOOKS: ReadonlyArray<keyof SecondaryWindowsHooks> = [
			"shortcutsFor",
			"darken",
			"littlePrompt",
			"littlePromptsLeft",
			"littlePromptsMoved",
			"littlePromptDismissed",
			"littleFramesLeft",
		]
		const registered = new Set<string>()
		const registerHooks = (next: SecondaryWindowsHooks) => {
			for (const [key, value] of Object.entries(next)) if (value !== undefined) registered.add(key)
			if (next.shortcutsFor) hooks.shortcutsFor = next.shortcutsFor
			if (next.darken) hooks.darken = next.darken
			if (next.littlePrompt) hooks.littlePrompt = next.littlePrompt
			if (next.littlePromptsLeft) hooks.littlePromptsLeft = next.littlePromptsLeft
			if (next.littlePromptsMoved) hooks.littlePromptsMoved = next.littlePromptsMoved
			if (next.littlePromptDismissed) hooks.littlePromptDismissed = next.littlePromptDismissed
			if (next.littleFramesLeft) hooks.littleFramesLeft = next.littleFramesLeft
			if (next.syncAutoplayOnNavigated) hooks.syncAutoplayOnNavigated = next.syncAutoplayOnNavigated
			if (next.recordSecondaryVisit) hooks.recordSecondaryVisit = next.recordSecondaryVisit
			if (next.evaluatePopup) hooks.evaluatePopup = next.evaluatePopup
			if (next.syncPrompt) hooks.syncPrompt = next.syncPrompt
		}
		const verifyHooks = () => {
			const missing = REQUIRED_HOOKS.filter((name) => !registered.has(name))
			if (missing.length > 0)
				throw new Error(`SecondaryWindows missing required hooks: ${missing.join(", ")}`)
		}

		const routableProfile = (id: ProfileId) => profiles.find((each) => !each.private && each.id === id)

		const routeInApp = (
			url: string,
			owner: Profile,
			kind: "Navigation" | "OpenTab" | "Redirect" = "Navigation",
		): Profile | null =>
			Match.value(linkRouter.decideInApp(url, owner.id, owner.private, kind)).pipe(
				Match.tags({
					Stay: () => null,
					RouteToProfile: ({ profileId }) => {
						const target = routableProfile(profileId)
						return target !== undefined && target !== owner ? target : null
					},
				}),
				Match.exhaustive,
			)

		/** The link under the pointer in a tab's page, and the keys held, as the page said (`Channel.link`). */
		let linkHover: { readonly tab: TabId; readonly url: string; readonly keys: LinkKeys } | null = null
		/** Whether a page that is no tab's (a Little Arc's) plays media, as its media report last said. */
		const pagePlaying = new WeakMap<Page, boolean>()
		/** The link under the pointer in the top frame of a page that is no tab's. */
		const pagePointed = new WeakMap<Page, string>()
		const linkOpeners = new WeakMap<
			Page,
			{
				readonly owner: Profile
				readonly open: (url: string, activate: boolean, keys: LinkKeys, top: boolean) => void
			}
		>()
		const lastModifiedClick = new WeakMap<Page, number>()
		const pressedAt = new WeakMap<Page, { readonly at: number; readonly keys: PressKeys }>()
		const pressed = (page: Page, keys: PressKeys | undefined) => {
			if (keys === undefined) pressedAt.delete(page)
			else pressedAt.set(page, { at: clock.currentTimeMillisUnsafe(), keys })
		}

		const floatingVideos = makeFloatingVideos({
			pictureInPicture: engine.capabilities.pictureInPicture,
			window: () => window,
			hasFocus: () => windowHost.hasFocus(),
			tabs,
			shownTabs,
			isShown,
			isClosing,
			engineOfTab: (open) => open.engine,
			tearingDown,
			runFork,
		})

		const extensionPopups = makeExtensionPopups({
			cell,
			content: () => window.contentSize(),
			watch,
			layout,
			tearingDown,
			runFork,
		})

		const peekCard = makePeeks({
			tabs,
			tabEngines,
			publish,
			openLink,
			openedFrom: (tab, opener) => void openers.set(tab, opener),
			windowOpenedFrom: (popup, opener) => void windowOpeners.set(popup, opener),
			hearLinks: (contents, owner, open) => {
				hearPresses(contents)
				linkOpeners.set(contents, { owner, open })
			},
			watch,
			contextMenu,
			setProblem,
			detach: (view) => views.detach(view),
			closeLoosePage,
			openOverlay: overlays.open,
			closeOverlay: overlays.close,
			closeIfShowing: overlays.closeIfShowing,
			darken: (owner, contents) => hooks.darken(owner, contents),
			syncAutoplayOnNavigated: (owner, contents, url) =>
				hooks.syncAutoplayOnNavigated(owner, contents, url),
			recordSecondaryVisit: (owner, contents, url) => hooks.recordSecondaryVisit(owner, contents, url),
			evaluatePopup: (owner, pageUrl, activation, isVisible) =>
				hooks.evaluatePopup(owner, pageUrl, activation, isVisible),
			loadCarrying,
			addTab,
			attach,
			select,
			wake,
		})

		const sidePanels = makeSidePanels({
			tearingDown,
			has: (owner) => profiles.includes(owner),
			profile: current,
			covered: () => overlays.current() !== null || chrome.fullScreenTab() !== null,
			createView: (owner) =>
				tabEngines.createView(owner.session, routes?.extensionEngine ?? engine.name),
			isWebLink,
			opensFromPage,
			openTab: (owner, url, activate) => void openTab(owner, url, activate, "Today"),
			openLink: (owner, url, activate) => void openLink(owner, url, activate),
			evaluatePopup: (owner, pageUrl, activation, isVisible) =>
				hooks.evaluatePopup(owner, pageUrl, activation, isVisible),
			hearLinks: (contents, owner, open) => {
				hearPresses(contents)
				linkOpeners.set(contents, { owner, open })
			},
			watch,
			contextMenu,
			closeView: (view) => {
				views.detach(view)
				if (!view.page.isDestroyed()) closeLoosePage(view)
			},
			changed: () => {
				layout()
				publish()
			},
		})

		const littleArcWindows = makeLittleArcs({
			tearingDown,
			clock,
			runFork,
			desktop,
			windowHost,
			uiHost,
			window,
			profiles,
			publicProfile,
			shortcutsFor: (role) => hooks.shortcutsFor(role),
			loosePage,
			closeLoosePage,
			publish,
			openLink,
			openTab,
			addTab,
			attach,
			select,
			hearPresses: (contents) => void hearPresses(contents),
			watch,
			linkOpeners,
			pressedAt,
			pagePointed,
			contextMenu,
			showIn,
			tabLeft: () => sidebar.left(),
			pageTop: () => pageTopOf(prefs().addressBar, desktop.drawsCaption),
			nextToastId: () => toasts.nextId(),
			promptWaiting: (id) => hooks.littlePrompt(id) !== null,
			promptsLeft: (id) => hooks.littlePromptsLeft(id),
			promptsMoved: (id, tab) => hooks.littlePromptsMoved(id, tab),
			promptDismissed: (id) => hooks.littlePromptDismissed(id),
			framesLeft: (id) => hooks.littleFramesLeft(id),
			syncAutoplayOnNavigated: (owner, contents, url) =>
				hooks.syncAutoplayOnNavigated(owner, contents, url),
			recordSecondaryVisit: (owner, contents, url) => hooks.recordSecondaryVisit(owner, contents, url),
			evaluatePopup: (owner, pageUrl, activation, isVisible) =>
				hooks.evaluatePopup(owner, pageUrl, activation, isVisible),
			routeInApp,
			selectProfile,
		})
		const littleArcs = littleArcWindows.windows

		const modWindows = new Map<Page, ModWindowPanel>()

		const popOutMod = (owner: Profile, id: string, command: string, height: number) => {
			const existing = [...modWindows.values()].find(
				(panel) => panel.owner === owner && panel.id === id && panel.command === command,
			)
			if (existing && !existing.window.isDestroyed()) return existing.window.activate()
			const panel = windowHost.createWindow({
				role: "mod",
				shortcuts: hooks.shortcutsFor("mod"),
				size: { width: 380, height: Math.max(168, height + 60) },
				minimumSize: { width: 300, height: 144 },
				center: true,
				fullScreenable: false,
				buttons: { x: 14, y: 13 },
			})
			const view = uiHost.createUiView("mod")
			modWindows.set(view.page, { window: panel, owner, id, command })
			panel.addView(view)
			const place = () => view.setBounds({ x: 0, y: 0, ...panel.contentSize() })
			place()
			panel.onResize(place)
			runFork(
				forEachEvent(
					panel.events,
					(event) =>
						Effect.sync(() => {
							if (WindowEvent.$is("Closed")(event)) {
								modWindows.delete(view.page)
								view.page.close()
							}
						}),
					"A mod window event",
				),
			)
			uiHost.loadUi(view, { view: "mod", id, command })
			showIn(panel)
		}

		const linkRouting = makeLinkRouting({
			cell,
			initial: savedRoutes,
			save: saveLinkRouting,
			now: () => clock.currentTimeMillisUnsafe(),
			profiles,
			profile: current,
			publicProfile,
			tabs,
			tabIdOf,
			tearingDown,
			selectProfile,
			openTab,
			openLittleArc: littleArcWindows.openLittleArc,
			close: (open) => close(open.id, false),
			focusWindow: () => window.focus(),
			routedBehind: (owner) => toasts.show("RoutedTab", { title: owner.name }),
			openedSettingsPage,
			resolve,
			navigate,
			routeToChromium,
			searchEngine: () => prefs().searchEngine,
			routeInApp,
			onAddRoute: (route) =>
				void runFork(
					linkRouter.upsert(fromLinkRoute(route)).pipe(
						Effect.andThen(
							Effect.sync(() => {
								saveLinkRouting(linkRouter.derivedLinkRouting())
								publish()
							}),
						),
					),
				),
			onRemoveRoute: (id) =>
				void runFork(
					linkRouter.remove(RoutingRuleId.make(id)).pipe(
						Effect.andThen(
							Effect.sync(() => {
								saveLinkRouting(linkRouter.derivedLinkRouting())
								publish()
							}),
						),
					),
				),
			onMoveRoute: (id, up) =>
				void runFork(
					linkRouter.move(RoutingRuleId.make(id), up).pipe(
						Effect.andThen(
							Effect.sync(() => {
								saveLinkRouting(linkRouter.derivedLinkRouting())
								publish()
							}),
						),
					),
				),
			onSetFallback: (destination) =>
				void runFork(
					linkRouter
						.setExternalPolicy(
							destination._tag === "LittleArc" ? "LittleArcActiveProfile" : "TabActiveProfile",
						)
						.pipe(
							Effect.andThen(
								Effect.sync(() => {
									saveLinkRouting(linkRouter.derivedLinkRouting())
									publish()
								}),
							),
						),
				),
		})

		const hoveredAddress = (said: string) =>
			said !== "" && said.length <= MAX_HOVERED_ADDRESS && URL.canParse(said)
				? new URL(said).href
				: null

		const linkPlacesOf = (id: TabId): LinkPlaces => {
			const owner = tabs.get(id)?.profile
			const kept = owner === undefined || owner.private
			const split =
				placeOf(id)?.zone !== "Favorite" && (splitWith(id)?.tabs.length ?? 1) < MAX_SPLIT_TABS
			return { peek: !kept, littleArc: !kept, split }
		}

		const linkPreviewRoom = () =>
			desktop.nativeToasts || (toasts.current() === null && overlays.fits() !== "Toast")

		const linkTabShown = (id: TabId) => {
			const open = tabs.get(id)
			const cur = current()
			return (
				open !== undefined &&
				open.problem === null &&
				open.profile === cur &&
				shownIdsOf(cur).includes(id)
			)
		}

		const linkFromShown = (id: TabId) =>
			linkTabShown(id) && overlays.current() === null && !overlays.exiting()

		const linkHoverShown = () => linkHover !== null && linkFromShown(linkHover.tab) && linkPreviewRoom()

		const existingTabFor = (owner: Profile, url: string): OpenTab | undefined => {
			for (const open of tabs.values()) {
				if (open.profile !== owner) continue
				const shown = live(open)?.url()
				const currentUrl = shown !== undefined && shown !== "" ? shown : open.url
				if (samePage(currentUrl, url)) return open
			}
			return undefined
		}

		const modifiedClickOf = (id: TabId, url: string, keys: LinkKeys) => {
			const click = linkClickOf(url, keys, linkPlacesOf(id))
			const open = tabs.get(id)
			if (click === "NewTab" && open !== undefined && existingTabFor(open.profile, url) !== undefined)
				return "SwitchTab"
			if (click !== "NewTabFocused" || !keys.shift || !keys.meta || keys.alt) return click
			const contents = open === undefined ? undefined : live(open)
			return open !== undefined && contents !== undefined && peeks(open, contents, url) ? "Peek" : click
		}

		const linkPreviewShown = (): LinkPreview | null => {
			if (linkHover === null || !linkHoverShown()) return null
			const { tab, url, keys } = linkHover
			const cur = current()
			const at = shownIdsOf(cur).indexOf(tab)
			const { width, height } = window.contentSize()
			const page = views.geometry(width, height).page
			const split = cur.activeTabId === null ? undefined : splitWith(cur.activeTabId)
			const frame =
				tab === chrome.fullScreenTab()
					? { x: 0, y: 0, width, height }
					: ((split === undefined ? [page] : splitBounds(page, split.sizes, split.orientation))[
							at
						] ?? page)
			return { url, click: modifiedClickOf(tab, url, keys), frame }
		}

		const openModifiedLink = (id: TabId, address: string, keys: LinkKeys) => {
			const open = tabs.get(id)
			const url = webAddress(address)?.href
			if (open === undefined || url === undefined || tearingDown() || !linkTabShown(id)) return
			if (overlays.current() !== null || overlays.exiting()) return
			const owner = open.profile
			linkHover = null
			Match.value(linkClickOf(url, keys, linkPlacesOf(id))).pipe(
				Match.when("Peek", () => peekCard.openPeek(owner, url, id)),
				Match.when("LittleArc", () => littleArcWindows.openLittleArc(url)),
				Match.when("SplitView", () => {
					if (current().activeTabId !== id) select(id)
					splitView.withUrl(url, null)
				}),
				Match.when("NewTab", () => {
					const existing = existingTabFor(owner, url)
					if (existing !== undefined) {
						if (current().activeTabId !== existing.id) select(existing.id)
					} else {
						openers.set(openLink(owner, url, false, id).id, id)
					}
				}),
				Match.orElse(() => void openTab(owner, url, true, "Today")),
			)
			overlays.fitIdle()
			publish()
		}

		// BOUNDARY: link hover, gesture, Undo and modified-click reports from injected page scripts.
		const handleLinkMessage = (
			page: Page,
			payload: unknown,
			undo: (page: Page, kept: boolean) => void,
		) => {
			const id = tabIdOf(page)
			const report = decodeLinkReport(payload)
			if (Option.isNone(report) || tearingDown()) return
			const clicked = (keys: LinkKeys): "Answer" | "AsEngine" | "Drop" => {
				const now = clock.currentTimeMillisUnsafe()
				const last = lastModifiedClick.get(page)
				const press = pressedAt.get(page)
				if (
					!answeredKeys(keys) ||
					press === undefined ||
					(["shift", "alt", "meta", "ctrl"] as const).some((key) => press.keys[key] !== keys[key])
				)
					return "Drop"
				pressedAt.delete(page)
				if (now - press.at > PRESS_TO_CLICK_MS) return "AsEngine"
				if (last !== undefined && now - last < MODIFIED_CLICK_GAP_MS) return "AsEngine"
				lastModifiedClick.set(page, now)
				return "Answer"
			}
			const asEngine = (
				owner: Profile,
				url: string,
				keys: LinkKeys,
				open: (url: string, activate: boolean) => void,
			) =>
				Match.value(linkDefaultOf(keys)).pipe(
					Match.when("Download", () => owner.session.download(url)),
					Match.when("TabBehind", () => open(url, false)),
					Match.when("TabInFront", () => open(url, true)),
					Match.exhaustive,
				)
			const navigateHistory = (target: Page, direction: "Back" | "Forward", open?: OpenTab) => {
				if (target.isDestroyed()) return
				Match.value(direction).pipe(
					Match.when("Back", () => {
						if (open !== undefined) goBackIn(open, true)
						else if (target.canGoBack()) target.goBack()
					}),
					Match.when("Forward", () => {
						if (target.canGoForward()) target.goForward()
					}),
					Match.exhaustive,
				)
			}
			if (id === undefined) {
				LinkReport.match(report.value, {
					Hover: ({ url, top }) =>
						void pagePointed.set(page, top === true ? (webAddress(url)?.href ?? "") : ""),
					Gesture: () => undefined,
					Undo: () => undefined,
					NavigateHistory: ({ direction }) => {
						const inPeek =
							Overlay.guards.Peek(overlays.current()) && peekCard.current()?.view.page === page
						const inLittleArc = [...littleArcs.values()].some(
							(little) => little.view.page === page,
						)
						if (inPeek || inLittleArc) navigateHistory(page, direction)
					},
					Click: ({ url, keys, top }) => {
						const address = webAddress(url)?.href
						const opener = linkOpeners.get(page)
						if (address === undefined || opener === undefined) return
						Match.value(clicked(keys)).pipe(
							Match.when("Answer", () =>
								opener.open(
									address,
									!(keys.meta && !keys.shift && !keys.alt),
									keys,
									top === true,
								),
							),
							Match.when("AsEngine", () =>
								asEngine(opener.owner, address, keys, (target, activate) =>
									opener.open(target, activate, keys, top === true),
								),
							),
							Match.when("Drop", () => undefined),
							Match.exhaustive,
						)
					},
				})
				return
			}
			LinkReport.match(report.value, {
				Hover: ({ url: said, keys }) => {
					const before = linkHover
					const url = hoveredAddress(said)
					if (url !== null && linkTabShown(id)) linkHover = { tab: id, url, keys }
					else if (before?.tab === id) linkHover = null
					if (linkHover === before) return
					overlays.fitIdle()
					publish()
				},
				Undo: ({ kept }) => undo(page, kept),
				Gesture: () => {
					linkRouting.stopWatching(tabs.get(id))
				},
				NavigateHistory: ({ direction }) => {
					const open = tabs.get(id)
					const overlay = overlays.current()
					if (
						open !== undefined &&
						isShown(id) &&
						(overlay === null || Overlay.guards.PermissionPrompt(overlay))
					)
						navigateHistory(page, direction, open)
				},
				Click: ({ url, keys }) => {
					const open = tabs.get(id)
					const address = webAddress(url)?.href
					Match.value(clicked(keys)).pipe(
						Match.when("Answer", () => openModifiedLink(id, url, keys)),
						Match.when("AsEngine", () => {
							if (open === undefined || address === undefined) return
							asEngine(open.profile, address, keys, (target, activate) => {
								openers.set(openLink(open.profile, target, activate, id).id, id)
							})
						}),
						Match.when("Drop", () => undefined),
						Match.exhaustive,
					)
				},
			})
		}

		const peekShown = (): Peek | null => {
			const peek = peekCard.current()
			if (!Overlay.guards.Peek(overlays.current()) || peek === null) return null
			const contents = peek.view.page
			if (contents.isDestroyed()) return null
			const { width, height } = window.contentSize()
			return {
				url: contents.url(),
				title: contents.title(),
				loading: contents.isLoading(),
				frame: peekBounds(views.geometry(width, height).page).card,
			}
		}

		const sidePanelShown = (): SidePanel | null => {
			const panel = sidePanels.of(current())
			if (panel === undefined) return null
			const { width, height } = window.contentSize()
			return {
				extension: panel.extension,
				name: panel.name,
				icon: panel.icon,
				frame: views.geometry(width, height).panel.card,
			}
		}

		const littleArcOf = (little: LittleArcWindow): LittleArc => {
			const contents = little.view.page
			const alive = !contents.isDestroyed()
			return {
				id: little.id,
				profile: little.owner.id,
				url: alive ? contents.url() : "",
				title: alive ? contents.title() : "",
				favicon: iconUrl(little.favicon, little.owner.session),
				loading: alive && contents.isLoading(),
				canGoBack: alive && contents.canGoBack(),
				canGoForward: alive && contents.canGoForward(),
				toast: little.toast,
				move: little.move,
				prompt: hooks.littlePrompt(little.id),
			}
		}

		const openPages = () => {
			const peek = peekCard.current()
			return [
				...[...tabs.values()].map((open) => {
					const page = live(open)
					return page === undefined ? undefined : { owner: open.profile, page }
				}),
				...[...littleArcs.values()].map((little) => ({
					owner: little.owner,
					page: little.view.page,
				})),
				peek === null ? undefined : { owner: peek.owner, page: peek.view.page },
			].filter((each) => each !== undefined)
		}

		const closeShownSidePanel = () => sidePanels.close(current())

		yield* Effect.addFinalizer(() =>
			Effect.sync(() => {
				for (const little of littleArcs.values()) little.growth?.interruptUnsafe()
				sidePanels.closeAll()
				for (const panel of modWindows.values()) if (!panel.window.isDestroyed()) panel.window.close()
			}),
		)

		// Register SecondaryWindows hooks into lower tiers.
		chrome.registerHooks({
			peek: peekCard.dropPeek,
			giveBackKeyboard: () => (peekCard.current()?.view.page ?? active() ?? ui.page).focus(),
			idleFits: () =>
				toasts.current() !== null
					? "Toast"
					: !desktop.nativeToasts && linkHover !== null && linkFromShown(linkHover.tab)
						? "LinkPreview"
						: "Window",
		})

		tabStore.registerHooks({
			dismissExtensionPopup: extensionPopups.dismiss,
			extensionPopupView: extensionPopups.view,
			extensionPopupBounds: extensionPopups.bounds,
			peekView: () => peekCard.current()?.view,
			peekOpener: () => peekCard.current()?.opener,
			sidePanelView: (owner) => sidePanels.of(owner)?.view,
			clearLinkHover: (match) => {
				if (linkHover === null) return
				if (
					match === undefined ||
					match.kind === "all" ||
					(match.kind === "tab" && linkHover.tab === match.id) ||
					(match.kind === "other" && linkHover.tab !== match.id)
				)
					linkHover = null
			},
			linkHoverShown,
			hasLinkHover: () => linkHover !== null,
			linkPreviewShown,
			onHidePage: (id, contents) => floatingVideos.left(id, contents),
			onShowPage: (id, page) => floatingVideos.land(id, page),
			leavingProfile: (run) => floatingVideos.leavingProfile(run),
		})

		const openRouted = (
			url: string,
			targetProfile: Profile,
			target: "Tab" | "LittleArc",
			from?: string,
		) =>
			Match.value(target).pipe(
				Match.when("LittleArc", () => littleArcWindows.openLittleArc(url, targetProfile, from)),
				Match.when("Tab", () => {
					const opened = openTab(targetProfile, url, true, "Today")
					linkRouting.watch(opened)
					selectProfile(targetProfile)
					showIn(window)
					window.focus()
				}),
				Match.exhaustive,
			)

		const handleExternalLink = (rawUrl: string, from?: string): Effect.Effect<void> =>
			Effect.gen(function* () {
				if (tearingDown()) return
				const url = parsedHref(rawUrl)
				const decision = yield* linkRouter.decideExternal(url)
				yield* Match.value(decision).pipe(
					Match.tags({
						OpenInProfile: ({ profileId, target }) =>
							Effect.sync(() =>
								openRouted(url, routableProfile(profileId) ?? publicProfile(), target, from),
							),
						OpenActive: ({ target }) =>
							Effect.sync(() => openRouted(url, publicProfile(), target, from)),
						Prompt: ({ matchedRuleId, suggestedProfileId, defaultTarget }) =>
							Effect.gen(function* () {
								const answer = yield* linkGate.request({
									url,
									source: "OpenUrl",
									matchedRuleId,
									suggestedProfileId,
									defaultTarget,
								})
								if (tearingDown()) return
								yield* Match.value(answer).pipe(
									Match.tags({
										Approve: ({ profileId, target, rememberPattern }) =>
											Effect.gen(function* () {
												if (rememberPattern !== null) {
													const ruleName = formatPattern(rememberPattern)
													yield* linkRouter.upsert({
														id: RoutingRuleId.make(randomUUID()),
														enabled: true,
														name: ruleName,
														scope: "All",
														pattern: rememberPattern,
														action: RouteAction.cases.OpenInProfile.make({
															profileId,
															target,
														}),
													})
													saveLinkRouting(linkRouter.derivedLinkRouting())
													publish()
												}
												openRouted(
													url,
													routableProfile(profileId) ?? publicProfile(),
													target,
													from,
												)
											}),
										Deny: () => Effect.void,
									}),
									Match.exhaustive,
								)
							}),
						Block: () => Effect.void,
					}),
					Match.exhaustive,
				)
			})

		runFork(
			Stream.runForEach(linkGate.changes, (pending) =>
				Effect.sync(() => {
					if (tearingDown()) return
					if (pending !== null) {
						showIn(window)
						window.focus()
					}
					hooks.syncPrompt()
				}),
			),
		)

		pageLifecycle.registerHooks({
			openPeek: peekCard.openPeek,
			peekOpener: () => peekCard.current()?.opener,
			linkRoutingSettled: linkRouting.settled,
			linkRoutingStopWatching: linkRouting.stopWatching,
			linkRoutingRouteRedirect: linkRouting.routeRedirect,
			clearLinkHover: (tab, fit) => {
				if (linkHover?.tab === tab) {
					linkHover = null
					if (fit) overlays.fitIdle()
				}
			},
			pressed,
			dismissExtensionPopup: extensionPopups.dismiss,
			closeFloatingVideo: floatingVideos.closing,
			routeInApp,
		})

		profileRegistry.registerHooks({
			extensionPopupOpened: (profileSession, popup, scope, isPrivate) =>
				extensionPopups.opened(profileSession, popup, scope, isPrivate),
			extensionsChanged: (owner) => sidePanels.extensionsChanged(owner),
			sidePanelRequest: (owner, request) => sidePanels.answer(owner, request),
			leaveProfile: (target, reopenable) => {
				for (const { id } of target.order) close(id, reopenable)
				if (peekCard.current()?.owner === target) overlays.closeIfShowing("Peek")
				sidePanels.close(target)
				for (const little of Array.from(littleArcs.values()))
					if (little.owner === target) little.window.close()
				for (const panel of modWindows.values()) if (panel.owner === target) panel.window.close()
				if (!target.private) void runFork(linkRouter.pruneProfile(target.id))
			},
		})

		return {
			registerHooks,
			verifyHooks,
			floatingVideos,
			extensionPopups,
			peekCard,
			littleArcWindows,
			littleArcs,
			modWindows,
			focusedMod: () => {
				const focused = windowHost.focusedWindow()
				return [...modWindows.values()].find((panel) => panel.window === focused)
			},
			popOutMod,
			linkRouting,
			linkRouter,
			linkGate,
			routeInApp,
			handleExternalLink,
			pagePlaying,
			hasLinkHover: () => linkHover !== null,
			handleLinkMessage,
			peekShown,
			sidePanelShown,
			linkPreviewShown,
			littleArcOf,
			openPages,
			commands: {
				OpenLittleArc: ({ input }) => {
					overlays.closeIfShowing("Palette")
					if (!openedSettingsPage(input)) littleArcWindows.openLittleArc(resolve(input))
				},
				OpenPeekInTab: ({ inSourceTab }) => peekCard.openPeekInTab(inSourceTab === true),
				CloseSidePanel: closeShownSidePanel,
				NavigateLittleArc: ({ id, navigation }) => littleArcWindows.navigateLittleArc(id, navigation),
				CopyLittleArcUrl: ({ id }) => {
					const little = littleArcs.get(id)
					if (little !== undefined) littleArcWindows.copyLittleArcUrl(little, "CopiedUrl")
				},
				OpenLittleArcInWindow: ({ id }) => littleArcWindows.openLittleArcInWindow(id),
				ShowLittleArcMove: ({ id, shown }) => littleArcWindows.showLittleMove(id, shown),
				SearchLittleArcMove: ({ id, search }) => littleArcWindows.searchLittleMove(id, search),
				MoveLittleArc: ({ id, profile: target }) => littleArcWindows.moveLittleArc(id, target),
				ShowPrivacyPolicy: () => littleArcWindows.openLittleArc(PRIVACY_URL),
				UpsertRoutingRule: ({ rule }) =>
					void runFork(
						linkRouter.upsert(rule).pipe(
							Effect.andThen(
								Effect.sync(() => {
									saveLinkRouting(linkRouter.derivedLinkRouting())
									publish()
								}),
							),
						),
					),
				DeleteRoutingRule: ({ id }) =>
					void runFork(
						linkRouter.remove(id).pipe(
							Effect.andThen(
								Effect.sync(() => {
									saveLinkRouting(linkRouter.derivedLinkRouting())
									publish()
								}),
							),
						),
					),
				ReorderRoutingRules: ({ ids }) =>
					void runFork(
						linkRouter.reorder(ids).pipe(
							Effect.andThen(
								Effect.sync(() => {
									saveLinkRouting(linkRouter.derivedLinkRouting())
									publish()
								}),
							),
						),
					),
				SetExternalLinkPolicy: ({ policy }) =>
					void runFork(
						linkRouter.setExternalPolicy(policy).pipe(
							Effect.andThen(
								Effect.sync(() => {
									saveLinkRouting(linkRouter.derivedLinkRouting())
									publish()
								}),
							),
						),
					),
				AnswerPendingLink: ({ id, decision }) => void runFork(linkGate.answer(id, decision)),
			} satisfies FeatureCommands,
		}
	}),
}) {
	static readonly layer = Layer.effect(this, this.make)
}

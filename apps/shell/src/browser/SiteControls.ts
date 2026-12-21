/**
 * Per-site controls, privacy, media, find-in-page, and downloads: owns
 * `siteDarkMode`, `blockedCounts`, `sitePermissions`, `signIns`, `syncPrompt`, `find`, `mediaControls`,
 * `downloadBucket`, zoom/mute/clear/share/capture, and `siteOf`/`nowPlaying`.
 */
import { shownIdsOf } from "@bark/browser-state"
import type { Frame, OpenActivation, OpenDisposition, Page } from "@bark/engine"
import { Desktop } from "@bark/engine/desktop"
import {
	type AutoplayOverride,
	type AutoplayPolicy,
	type BlockedPopup,
	type BlockedPopupId,
	boostFor,
	boostHostOf,
	type Credentials,
	DEFAULT_AUTOPLAY_POLICY,
	type NowPlaying,
	Overlay,
	type PopupOverride,
	type PopupPolicy,
	type Rect,
	type ScreenshotResult,
	type SignInPrompt,
	type Site,
	type TabId,
	type ZoomDirection,
	zoomed,
} from "@bark/protocol"
import { Context, Effect, Layer, Match, Option } from "effect"
import {
	autoplayOverrideFor,
	effectiveAutoplayPolicy,
	encodeAutoplayOverrides,
	sortedAutoplayOverrides,
	withAutoplayOverride,
	withoutAutoplayOrigin,
} from "../autoplay.ts"
import { blockingHostOf, ContentBlocking } from "../blocking/content-blocking.ts"
import {
	autoplayOverridesFile,
	darkSitesFile,
	live,
	popupOverridesFile,
	type Profile,
	sitePermissionsFile,
	titleOf,
	urlOf,
} from "../browser-model.ts"
import { framesMedia, nowPlayingOf, playingTabs } from "../now-playing.ts"
import { encodeDecisions, originOf, permissionsFor } from "../permissions.ts"
import {
	encodePopupOverrides,
	PopupBlocker,
	popupOverrideFor,
	sortedPopupOverrides,
	withPopupOverride,
	withoutPopupOrigin,
} from "../popups.ts"
import { savedDarkSites } from "../saved.ts"
import { makeSignIns } from "../sign-ins.ts"
import { BrowserPrefs } from "./BrowserPrefs.ts"
import { BrowserRuntime } from "./BrowserRuntime.ts"
import type { FeatureCommands } from "./commands.ts"
import { makeDownloadBucket } from "./download-bucket.ts"
import { makeFind } from "./find.ts"
import { makeMediaControls } from "./media-controls.ts"
import { takesNoKeyboard } from "./overlay.ts"
import { PageLifecycle } from "./PageLifecycle.ts"
import { ProfileRegistry } from "./ProfileRegistry.ts"
import { makeScreenshotWriter } from "./screenshot-writer.ts"
import { SecondaryWindows } from "./SecondaryWindows.ts"
import { makeSiteDarkMode } from "./site-dark-mode.ts"
import { makeSitePermissions } from "./site-permissions.ts"
import { TabStore } from "./TabStore.ts"
import { WindowChrome } from "./WindowChrome.ts"

export class SiteControls extends Context.Service<SiteControls>()("bark/browser/SiteControls", {
	make: Effect.gen(function* () {
		const runtime = yield* BrowserRuntime
		const browserPrefs = yield* BrowserPrefs
		const chrome = yield* WindowChrome
		const profileRegistry = yield* ProfileRegistry
		const tabStore = yield* TabStore
		const pageLifecycle = yield* PageLifecycle
		const secondaryWindows = yield* SecondaryWindows
		const desktop = yield* Desktop
		const saveScreenshot = yield* makeScreenshotWriter()
		const blocking = yield* ContentBlocking
		const popupBlocker = yield* PopupBlocker

		const { engine, tabEngines, runFork, write, tearingDown, publish } = runtime
		const { prefs, changeLayout, appearance } = browserPrefs
		const { window, overlayView, iconUrl, toasts, overlays, menus } = chrome
		const { profiles, current, privateTo } = profileRegistry
		const {
			tabs,
			openers,
			openLink,
			tabIdOf,
			pageOf,
			ownerOf,
			shownTab,
			active,
			drivenOrOpenedByDriven,
		} = tabStore
		const { engineAsks } = pageLifecycle
		const { floatingVideos, peekCard, littleArcs, pagePlaying, openPages } = secondaryWindows

		const siteDarkMode = makeSiteDarkMode({
			darkenInDarkAppearance: () => prefs().darkenInDarkAppearance,
			setDarkenInDarkAppearance: (enabled) => changeLayout({ darkenInDarkAppearance: enabled }),
			darkAppearance: () => appearance() === "Dark",
			active,
			ownerOf,
			openPages,
			save: (owner, next) => write(darkSitesFile(owner), savedDarkSites.write(next)),
			publish,
		})

		const blockedCounts = new Map<TabId, number>()

		const siteBlockingOf = (contents: Page, url: string) => {
			const host = blockingHostOf(url)
			const tab = tabIdOf(contents)
			if (!blocking.isOn() || host === null || tab === undefined) return undefined
			const counted = tabEngines.countsBlocked(tabs.get(tab)?.view)
			const on = !blocking.isPaused(ownerOf(contents), url)
			return { host, on, blocked: blockedCounts.get(tab) ?? 0, counted }
		}

		const signIns = makeSignIns()

		const signInShown = (): SignInPrompt | null => {
			const shown = shownTab()
			const request = shown === undefined ? undefined : signIns.first(shown.id)
			if (request === undefined) return null
			const { id, host, realm, proxy } = request
			return { id, host, realm, proxy }
		}

		const syncPrompt = () => {
			if (tearingDown()) return
			engineAsks.prune()
			const gating = secondaryWindows.linkGate.current() !== null
			const shown = shownTab()
			const signing = shown !== undefined && signIns.first(shown.id) !== undefined
			const waiting = shown !== undefined && sitePermissions.waiting(shown.id)
			const askingEngine = !waiting && engineAsks.shown() !== null
			const over = overlays.current()
			// An external link gate takes precedence over idle page prompts, and takes the keyboard.
			if (gating && (over === null || takesNoKeyboard(over)))
				return overlays.open(Overlay.cases.LinkGate.make({}))
			if (signing && (over === null || takesNoKeyboard(over)))
				return overlays.open(Overlay.cases.SignIn.make({}))
			const ask = () => overlays.open(Overlay.cases.PermissionPrompt.make({}), false)
			const askEngine = () => overlays.open(Overlay.cases.EnginePrompt.make({}), false)
			Match.value(overlays.current()).pipe(
				Match.when(null, waiting ? ask : askingEngine ? askEngine : publish),
				Match.tag("LinkGate", gating ? publish : overlays.close),
				Match.tag("SignIn", signing ? publish : overlays.close),
				Match.tag("PermissionPrompt", waiting ? publish : overlays.close),
				Match.tag("EnginePrompt", askingEngine ? publish : overlays.close),
				Match.orElse(publish),
			)
		}

		const sitePermissions = makeSitePermissions({
			profile: current,
			tabs,
			tabIdOf,
			littleArcs,
			shownTab,
			active,
			ownerOf,
			tearingDown,
			save: (owner, next) => write(sitePermissionsFile(owner), encodeDecisions(next)),
			syncPrompt,
			syncLittlePrompts: () => secondaryWindows.littleArcWindows.syncLittlePrompts(),
			publish,
		})

		const autoplayEventCode = (policy: AutoplayPolicy) =>
			`document.dispatchEvent(new CustomEvent("bark:autoplay-policy",{detail:${JSON.stringify(policy)}}))`

		const syncAutoplayPage = (owner: Profile, contents: Page) => {
			const effective = effectiveAutoplayPolicy(
				prefs().autoplayPolicy,
				owner.autoplayOverrides,
				contents.url(),
			)
			const code = `${autoplayEventCode(effective)};"Synced"`
			void runFork(contents.runInFrames(code, false).pipe(Effect.ignore))
		}

		const syncAutoplayOnNavigated = (owner: Profile, contents: Page, url: string) => {
			const effective = effectiveAutoplayPolicy(prefs().autoplayPolicy, owner.autoplayOverrides, url)
			if (effective !== DEFAULT_AUTOPLAY_POLICY) syncAutoplayPage(owner, contents)
		}

		const syncAutoplayFrame = (owner: Profile, contents: Page, frame: Frame) => {
			const effective = effectiveAutoplayPolicy(
				prefs().autoplayPolicy,
				owner.autoplayOverrides,
				contents.url(),
			)
			return effective === DEFAULT_AUTOPLAY_POLICY
				? Effect.void
				: frame.run(autoplayEventCode(effective), false).pipe(Effect.ignore)
		}

		const syncAutoplayPages = (target?: Profile) => {
			for (const open of tabs.values()) {
				const contents = live(open)
				if (contents !== undefined && (target === undefined || open.profile === target))
					syncAutoplayPage(open.profile, contents)
			}
			const peek = peekCard.current()
			if (peek !== null && (target === undefined || peek.owner === target))
				syncAutoplayPage(peek.owner, peek.view.page)
			for (const little of littleArcs.values())
				if (target === undefined || little.owner === target)
					syncAutoplayPage(little.owner, little.view.page)
		}

		const saveAutoplayOverrides = (next: ReadonlyArray<AutoplayOverride>, owner = current()) => {
			owner.autoplayOverrides = next
			if (!owner.private) write(autoplayOverridesFile(owner), encodeAutoplayOverrides(next))
			syncAutoplayPages(owner)
			publish()
		}

		const setSiteAutoplay = (rawOrigin: string, policy: AutoplayPolicy | null, owner = current()) => {
			const origin = originOf(rawOrigin)
			if (origin === null) return
			saveAutoplayOverrides(withAutoplayOverride(owner.autoplayOverrides, origin, policy), owner)
		}

		const resetSiteAutoplay = (origin: string, owner = current()) => {
			if (owner.autoplayOverrides.some((each) => each.origin === origin))
				saveAutoplayOverrides(withoutAutoplayOrigin(owner.autoplayOverrides, origin), owner)
		}

		const savePopupOverrides = (next: ReadonlyArray<PopupOverride>, owner = current()) => {
			owner.popupOverrides = next
			if (!owner.private) write(popupOverridesFile(owner), encodePopupOverrides(next))
			publish()
		}

		const setSitePopups = (rawOrigin: string, policy: PopupPolicy | null, owner = current()) => {
			const origin = originOf(rawOrigin)
			if (origin === null) return
			savePopupOverrides(withPopupOverride(owner.popupOverrides, origin, policy), owner)
		}

		const resetSitePopups = (origin: string, owner = current()) => {
			if (owner.popupOverrides.some((each) => each.origin === origin))
				savePopupOverrides(withoutPopupOrigin(owner.popupOverrides, origin), owner)
		}

		const openBlockedEntry = (owner: Profile, fromTab: TabId, entry: BlockedPopup) => {
			const activate = entry.disposition !== "BackgroundTab"
			const routed = secondaryWindows.routeInApp(entry.url, owner)
			if (routed !== null) {
				tabStore.openTab(routed, entry.url, activate, "Today")
				if (activate) tabStore.selectProfile(routed)
				return
			}
			const opened = openLink(owner, entry.url, activate, fromTab)
			openers.set(opened.id, fromTab)
		}

		const openBlockedPopup = (id: BlockedPopupId) => {
			const shown = shownTab()
			if (shown === undefined) return
			const entry = popupBlocker.take(shown.id, id)
			if (entry === undefined) return
			openBlockedEntry(shown.profile, shown.id, entry)
			publish()
		}

		const allowBlockedPopups = () => {
			const shown = shownTab()
			const contents = shown === undefined ? undefined : live(shown)
			if (shown === undefined || contents === undefined) return
			const origin = originOf(contents.url())
			if (origin !== null) {
				savePopupOverrides(
					withPopupOverride(shown.profile.popupOverrides, origin, "Allow"),
					shown.profile,
				)
			}
			for (const entry of popupBlocker.takeAll(shown.id)) {
				openBlockedEntry(shown.profile, shown.id, entry)
			}
			publish()
		}

		const dismissBlockedPopups = () => {
			const shown = shownTab()
			if (shown !== undefined && popupBlocker.clear(shown.id)) publish()
		}

		const evaluatePopup = (
			owner: Profile,
			pageUrl: string,
			activation: OpenActivation,
			isVisible: boolean,
			tabId?: TabId,
			target?: string,
			disposition?: OpenDisposition,
		): boolean => {
			const verdict = popupBlocker.evaluate({
				globalPolicy: prefs().popupPolicy,
				overrides: owner.popupOverrides,
				pageUrl,
				activation,
				isVisible,
			})
			if (verdict._tag === "Block") {
				if (
					tabId !== undefined &&
					target !== undefined &&
					disposition !== undefined &&
					verdict.record &&
					popupBlocker.record(tabId, target, disposition)
				) {
					publish()
				}
				return true
			}
			return false
		}

		const clearBlockedPopups = (tabId: TabId) => {
			popupBlocker.clear(tabId)
		}

		const siteOf = (contents: Page): Site => {
			const url = contents.url()
			const origin = originOf(url)
			const owner = ownerOf(contents)
			const tab = tabIdOf(contents)
			const siteBlocking = siteBlockingOf(contents, url)
			return {
				...(siteBlocking !== undefined && { blocking: siteBlocking }),
				origin,
				permissions: permissionsFor(current().decisions, origin),
				autoplay: autoplayOverrideFor(owner.autoplayOverrides, origin),
				popups: popupOverrideFor(owner.popupOverrides, origin),
				blockedPopups: tab === undefined ? [] : popupBlocker.list(tab),
				muted: contents.isMuted(),
				...siteDarkMode.of(contents),
				zoom: Math.round(contents.zoom() * 100),
				boostHost: boostHostOf(url),
				boost: boostFor(owner.boosts, url) ?? null,
			}
		}

		const activeSite = (): Site | null => {
			const contents = active()
			return contents === undefined ? null : siteOf(contents)
		}

		const openSiteControls = (anchor: Rect) =>
			active() === undefined
				? overlays.close()
				: overlays.toggle(Overlay.cases.SiteControls.make({ anchor }))

		const find = makeFind({
			overlay: overlays.current,
			setOverlay: overlays.replace,
			openOverlay: overlays.open,
			focusOverlay: () => overlayView.page.focus(),
			activeTab: () => current().activeTabId,
			pageOf,
			runFork,
		})

		const zoomSite = (direction: ZoomDirection, contents = active()) => {
			if (contents === undefined) return
			contents.setZoom(zoomed(Math.round(contents.zoom() * 100), direction) / 100)
			publish()
		}

		const zoomShown = (direction: ZoomDirection) => {
			const contents = active()
			if (contents === undefined) return
			const zoom = zoomed(Math.round(contents.zoom() * 100), direction)
			contents.setZoom(zoom / 100)
			publish()
			toasts.showZoom(zoom)
		}

		const setSiteMuted = (contents: Page, muted: boolean) => {
			contents.setMuted(muted)
			publish()
		}

		const toggleSiteBlocking = () => {
			const contents = active()
			const host = contents === undefined ? null : blockingHostOf(contents.url())
			if (contents === undefined || host === null) return
			runFork(
				blocking.togglePaused(ownerOf(contents), contents.url()).pipe(
					Effect.andThen(
						Effect.sync(() => {
							if (!contents.isDestroyed()) contents.reload()
							publish()
						}),
					),
				),
			)
		}

		const toggleSiteMuted = () => {
			const contents = active()
			if (contents !== undefined) setSiteMuted(contents, !contents.isMuted())
		}

		const mediaControls = makeMediaControls({
			tabs,
			looseViews: () => {
				const peek = peekCard.current()
				return [
					...[...littleArcs.values()].map((little) => little.view),
					...(peek === null ? [] : [peek.view]),
				]
			},
			pictureInPicture: engine.capabilities.pictureInPicture,
			pictureInPicturedByHand: floatingVideos.forget,
			setMuted: setSiteMuted,
			paused: (count) => toasts.show("PausedMedia", { count }),
			runFork,
			publish,
		})

		const nowPlaying = (): ReadonlyArray<NowPlaying> => {
			const playing = playingTabs(
				[...tabs.values()].flatMap((open) => {
					const contents = live(open)
					return contents === undefined
						? []
						: [
								{
									id: open.id,
									profileId: open.profile.id,
									title: titleOf(open),
									url: urlOf(open),
									favicon: iconUrl(open.favicon, open.profile.session),
									audible: contents.isAudible(),
									muted: contents.isMuted(),
									heardAt: open.heardAt,
									media: open.media,
									mediaAt: open.mediaAt,
									frameMedia: framesMedia(open.frameMedia.values()),
								},
							]
				}),
				shownIdsOf(current()),
			)
			const artwork = (src: string) => (/^https?:\/\//i.test(src) && src.length <= 4096 ? src : null)
			return playing.map((tab) => nowPlayingOf(tab, artwork))
		}

		const downloadBucket = yield* makeDownloadBucket({
			window,
			overlayPage: () => overlayView.page,
			currentOverlay: overlays.current,
			openOverlay: overlays.open,
			closeOverlay: overlays.close,
			popupMenu: menus.popup,
			driven: drivenOrOpenedByDriven,
			sessionOf: (id) =>
				id === undefined ? current().session : profiles.find((each) => each.id === id)?.session,
			showToast: (kind) => toasts.show(kind),
			publish,
		})
		const { downloads } = downloadBucket

		const clearSiteData = (contents: Page) =>
			Effect.suspend(() => {
				const origin = originOf(contents.url())
				if (origin === null) return Effect.void
				return ownerOf(contents)
					.session.clearData(origin)
					.pipe(
						Effect.catch((error) => Effect.logWarning("Could not clear the site's data", error)),
						Effect.andThen(
							Effect.sync(() => {
								if (!contents.isDestroyed()) contents.reload()
							}),
						),
					)
			})

		const shareSite = (x: number, y: number) => {
			const contents = active()
			if (contents === undefined) return
			overlays.close()
			desktop.share(window, contents.url(), x, y)
		}

		let captureId = 0
		const captureSite = () => {
			const panel = overlays.current()
			const page = active()
			const url = page?.url()
			const priv = privateTo(current())
			const id = ++captureId
			const report = (result: ScreenshotResult) => {
				if (id !== captureId) return
				if (!Overlay.guards.SiteControls(panel)) return toasts.show(result)
				if (overlays.current() === panel && active() === page && page?.url() === url)
					overlays.replace(
						Overlay.cases.SiteControls.make({ anchor: panel.anchor, screenshot: { id, result } }),
					)
			}
			void runFork(
				Effect.gen(function* () {
					if (!page) return report("ScreenshotFailed")
					const image = yield* page.capture.pipe(
						Effect.orElseSucceed(() => Option.none<Uint8Array>()),
					)
					if (Option.isNone(image)) return report("ScreenshotFailed")
					const png = image.value
					const { savedFile, result } = yield* saveScreenshot(png)
					if (savedFile !== undefined) downloads.addFile(savedFile, priv)
					report(result)
				}).pipe(Effect.withSpan("Browser.captureSite")),
			)
		}

		// Register SiteControls hooks into lower tiers.
		chrome.registerHooks({
			find: find.stop,
			syncPrompt,
		})

		secondaryWindows.registerHooks({
			darken: siteDarkMode.darken,
			littlePrompt: sitePermissions.shownIn,
			littlePromptsLeft: sitePermissions.forgetIn,
			littlePromptsMoved: sitePermissions.moveToTab,
			littlePromptDismissed: sitePermissions.dismissShownIn,
			littleFramesLeft: sitePermissions.dropLeftFramesIn,
			syncAutoplayOnNavigated,
			evaluatePopup,
			syncPrompt,
		})

		tabStore.registerHooks({
			findTab: find.tab,
			syncPrompt,
		})

		pageLifecycle.registerHooks({
			darken: siteDarkMode.darken,
			dismissPermissionPrompt: sitePermissions.dismissShown,
			forgetSitePermissions: sitePermissions.forget,
			dropLeftFrames: sitePermissions.dropLeftFrames,
			forgetSignIns: signIns.forget,
			syncPrompt,
			deleteBlockedCount: (tab) => {
				blockedCounts.delete(tab)
			},
			incrementBlockedCount: (tab) => {
				blockedCounts.set(tab, (blockedCounts.get(tab) ?? 0) + 1)
			},
			findTab: find.tab,
			stopFinding: find.stop,
			foundInPage: find.found,
			seekMedia: mediaControls.seek,
			syncAutoplayOnNavigated,
			syncAutoplayFrame,
			evaluatePopup,
			clearBlockedPopups,
		})

		profileRegistry.registerHooks({
			requestPermission: (owner, request) => sitePermissions.request(owner, request),
			checkPermission: (owner, check) => sitePermissions.check(owner, check),
			signIn: ({ page, host, realm, proxy }) =>
				Effect.callback<Option.Option<Credentials>>((resume) => {
					const tab = tabIdOf(page)
					if (tab === undefined) return resume(Effect.succeedNone)
					signIns.add({ tab, host, realm, proxy }, (username, password) =>
						resume(
							Effect.succeed(
								username === undefined || password === undefined
									? Option.none()
									: Option.some({ username, password }),
							),
						),
					)
					syncPrompt()
				}),
			download: (item, id, priv) => downloads.track(item, id, priv),
			forgetPrivate: (id) => {
				downloads.forgetPrivate(id)
				blocking.forgetPrivate(id)
			},
		})

		return {
			siteDarkMode,
			sitePermissions,
			resetSiteAutoplay,
			resetSitePopups,
			state: () => ({
				site: activeSite(),
				prompt: sitePermissions.shown(),
				signIn: signInShown(),
				nowPlaying: nowPlaying(),
				contentBlocking: blocking.state(),
				autoplayOverrides: sortedAutoplayOverrides(current().autoplayOverrides),
				popupOverrides: sortedPopupOverrides(current().popupOverrides),
				downloads: downloads.list(),
			}),
			zoomSite,
			setSiteMuted,
			actions: {
				ToggleMute: toggleSiteMuted,
				PauseAllMedia: mediaControls.pauseAll,
				FindInPage: find.open,
				FindNext: () => find.again(true),
				FindPrevious: () => find.again(false),
				ZoomIn: () => zoomShown("In"),
				ZoomOut: () => zoomShown("Out"),
				ActualSize: () => zoomShown("Reset"),
				TakeScreenshot: captureSite,
			},
			commands: {
				...downloadBucket.commands,
				OpenSiteControls: ({ anchor }) => openSiteControls(anchor),
				FindInPage: ({ text, forward }) => find.search(text, forward),
				ShareSite: ({ x, y }) => shareSite(x, y),
				CaptureSite: captureSite,
				...sitePermissions.commands,
				AnswerEnginePrompt: ({ id, answer }) => engineAsks.answer(id, answer),
				AnswerSignIn: ({ id, credentials }) => {
					signIns.answer(id, credentials)
					syncPrompt()
				},
				ToggleSiteMuted: toggleSiteMuted,
				...siteDarkMode.commands,
				...mediaControls.commands,
				ZoomSite: ({ direction }) => zoomSite(direction),

				SetContentBlocking: ({ enabled }) => void runFork(blocking.setEnabled(enabled)),
				SetBlockingList: ({ id, enabled }) => void runFork(blocking.setList(id, enabled)),
				UpdateBlockingLists: () => void runFork(blocking.update),
				ToggleSiteBlocking: toggleSiteBlocking,
				SetAutoplayPolicy: ({ policy }) => {
					if (changeLayout({ autoplayPolicy: policy })) syncAutoplayPages()
				},
				SetSiteAutoplay: ({ origin, policy }) => setSiteAutoplay(origin, policy),
				SetPopupPolicy: ({ policy }) => {
					changeLayout({ popupPolicy: policy })
				},
				SetSitePopups: ({ origin, policy }) => setSitePopups(origin, policy),
				OpenBlockedPopup: ({ id }) => openBlockedPopup(id),
				AllowBlockedPopups: () => allowBlockedPopups(),
				DismissBlockedPopups: () => dismissBlockedPopups(),
			} satisfies FeatureCommands,
			downloadBucket,
			downloads,
			clearSiteData,
		}
	}),
}) {
	static readonly layer = Layer.effect(this, this.make)
}

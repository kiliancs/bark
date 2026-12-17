/**
 * Persistent browser-wide preferences and boot-time files: `LayoutPrefs`, themes file, profiles index,
 * saved key bindings, saved link-routing rules, shared site engines, first-launch intro flag, Dock icon,
 * and agent control setting.
 */
import { changedLayout, keptSearchEngine, type LayoutPrefs } from "@bark/browser-state/layout-prefs"
import { Desktop } from "@bark/engine/desktop"
import {
	addedSiteSearch,
	normalizeAddressBar,
	removedSiteSearch,
	updateBusy,
	resolveInput,
	type KeyBindings,
	type LinkRouting,
	type Scheme,
	ThemeId as ThemeIdSchema,
	type ThemeId,
} from "@bark/protocol"
import { Context, Effect, Layer, Option } from "effect"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { appDirectory } from "../app-directory.ts"
import { DOCK_ICONS_DIR, dockIconFile } from "../app-icon.ts"
import { agentControlOf } from "../env.ts"
import { squarePage, windowButtonsOf } from "../layout.ts"
import { readableProfiles, readProfiles } from "../profiles.ts"
import {
	savedAgent,
	savedIntro,
	savedKeyBindings,
	savedLayout,
	savedLinkRouting,
	savedThemes,
} from "../saved.ts"
import { noSiteEngines, savedSiteEngines, type SiteEngines } from "../site-engines.ts"
import { Storage } from "../storage.ts"
import { Updater } from "../updater.ts"
import { launchedAs, updatedCardOf } from "../updates.ts"
import { BrowserRuntime } from "./BrowserRuntime.ts"
import type { CommandHandlers } from "./commands.ts"

const dockIconsIn = (packaged: boolean, resourcesPath: string) =>
	packaged ? join(resourcesPath, DOCK_ICONS_DIR) : join(appDirectory, DOCK_ICONS_DIR)

export class BrowserPrefs extends Context.Service<BrowserPrefs>()("bark/browser/BrowserPrefs", {
	make: Effect.gen(function* () {
		const runtime = yield* BrowserRuntime
		const storage = yield* Storage
		const desktop = yield* Desktop
		const updater = yield* Updater

		const { userData, write, cell, routes, unsupported } = runtime

		const layoutFile = join(userData, savedLayout.name)
		const introFile = join(userData, savedIntro.name)
		const themesFile = join(userData, savedThemes.name)
		const agentFile = join(userData, savedAgent.name)
		/** The profiles and which is active; each profile's own files are in its directory (`profiles.ts`). */
		const profilesFile = join(userData, "profiles.json")
		const keyBindingsFile = join(userData, savedKeyBindings.name)
		const linkRoutingFile = join(userData, savedLinkRouting.name)

		/**
		 * Where each site opened when both engines shared the window, from before each profile kept its own
		 * (`Profile.siteEngines`): the default profile starts from it until it saves its own.
		 */
		const sharedSiteEngines: SiteEngines = routes
			? savedSiteEngines.read(
					yield* storage.load(join(userData, savedSiteEngines.name), savedSiteEngines.readable),
				)
			: noSiteEngines

		const savedBindings = savedKeyBindings.read(
			yield* storage.load(keyBindingsFile, savedKeyBindings.readable),
		)
		const savedRoutes = savedLinkRouting.read(
			yield* storage.load(linkRoutingFile, savedLinkRouting.readable),
		)

		const layoutText = yield* storage.load(layoutFile, savedLayout.readable)
		const drawnButtons = desktop.drawsWindowButtons
		/** The window has no title bar of the system's, so the address can go across its top. */
		const allowUnified = drawnButtons || desktop.drawsCaption
		const restoredLayout = savedLayout.read(layoutText, allowUnified ? "Unified" : "Sidebar")

		/** The layout and the settings kept with it (`layout.json`). */
		const layoutPrefs = cell<LayoutPrefs>({
			...restoredLayout,
			addressBar: normalizeAddressBar(restoredLayout.addressBar, allowUnified),
		})
		const prefs = layoutPrefs.get
		updater.setBetaUpdates(prefs().betaUpdates)

		const saveLayout = () => write(layoutFile, savedLayout.write(prefs()))

		// A launch of a newer release than last ran here says so, as Arc's "Arc updated!" card does.
		const launched = changedLayout(prefs(), launchedAs(prefs(), desktop.version))
		if (launched !== undefined) {
			layoutPrefs.set(launched)
			saveLayout()
		}

		/**
		 * Applies `patch` to the layout and, when it changed anything, sends the UI the state and saves it;
		 * whether it did, so the caller applies the change to the window too.
		 */
		const changeLayout = (patch: Partial<LayoutPrefs>) => {
			const next = changedLayout(prefs(), patch)
			if (next === undefined) return false
			layoutPrefs.set(next)
			saveLayout()
			return true
		}

		/** Whether a picture has been put in the Dock this launch, which stays until another replaces it. */
		let dockIconChanged = false
		const dockIcons = dockIconsIn(desktop.isPackaged, desktop.resourcesPath)
		const appearance = (): Scheme => desktop.appearance()

		/** Puts the chosen icon in the Dock, on macOS, unless the app's own already shows there (`dockIconFile`). */
		const showAppIcon = () => {
			if (unsupported.includes("AppIcon")) return
			const file = dockIconFile({
				icon: prefs().appIcon,
				scheme: appearance(),
				changed: dockIconChanged,
				packaged: desktop.isPackaged,
			})
			if (file !== null && desktop.setDockIcon(join(dockIcons, file))) dockIconChanged = true
		}

		/**
		 * Whether the traffic lights show: with the sidebar, and over a top bar, which leaves them room.
		 * With neither, Arc hides them, since they would sit over the page.
		 */
		const buttonsVisible = () =>
			!drawnButtons && (prefs().sidebarVisible || prefs().addressBar !== "Sidebar")

		/** What the user typed or pasted, as the address it opens or the search it makes. */
		const resolve = (input: string) => resolveInput(input, prefs().searchEngine)

		/**
		 * A profile's first launch opens on the intro, over everything from the window's first frame, and
		 * the intro goes on into the onboarding. It is marked seen as it starts, so one that goes wrong is
		 * not what every launch after it opens on.
		 */
		const introduces = !savedIntro.read(yield* storage.load(introFile, savedIntro.readable))
		if (introduces) write(introFile, savedIntro.write({ played: true }))

		const themesText = yield* storage.load(themesFile, savedThemes.readable)
		const initialThemes = savedThemes.read(themesText)
		const profilesText = yield* storage.load(profilesFile, readableProfiles)
		const savedProfiles = readProfiles(profilesText, initialThemes.themeId)

		const agentControl = yield* agentControlOf(process.env)
		const initialAgentEnabled =
			!unsupported.includes("AgentControl") &&
			(Option.isSome(agentControl)
				? agentControl.value
				: savedAgent.read(yield* storage.load(agentFile, savedAgent.readable)))

		const commands = {
			SetSearchEngine: ({ engine: nextEngine }) => {
				const kept = keptSearchEngine(nextEngine)
				if (kept !== undefined) void changeLayout({ searchEngine: kept })
			},
			AddSiteSearch: ({ search }) => {
				const siteSearches = addedSiteSearch(prefs().siteSearches, search)
				if (siteSearches !== null) void changeLayout({ siteSearches })
			},
			SetSearchSuggestions: ({ mode }) => void changeLayout({ searchSuggestions: mode }),
			RemoveSiteSearch: ({ keyword }) =>
				void changeLayout({ siteSearches: removedSiteSearch(prefs().siteSearches, keyword) }),
			SetBetaUpdates: ({ enabled }) => {
				if (updateBusy(updater.state().status) || !changeLayout({ betaUpdates: enabled })) return
				updater.setBetaUpdates(enabled)
				if (desktop.isPackaged) updater.check()
			},
			SetWindowButtonsShown: ({ shown }) => void changeLayout({ windowButtonsShown: shown }),
			SetAppIcon: ({ icon }) => {
				if (unsupported.includes("AppIcon")) return
				if (changeLayout({ appIcon: icon })) showAppIcon()
			},
			SetConfirmQuit: ({ confirm }) => void changeLayout({ confirmQuit: confirm }),
			SetCompactSidebar: ({ compact }) => void changeLayout({ compactSidebar: compact }),
		} satisfies CommandHandlers<
			| "SetSearchEngine"
			| "AddSiteSearch"
			| "SetSearchSuggestions"
			| "RemoveSiteSearch"
			| "SetBetaUpdates"
			| "SetWindowButtonsShown"
			| "SetAppIcon"
			| "SetConfirmQuit"
			| "SetCompactSidebar"
		>

		return {
			commands,
			files: {
				layout: layoutFile,
				intro: introFile,
				themes: themesFile,
				agent: agentFile,
				profiles: profilesFile,
				keyBindings: keyBindingsFile,
				linkRouting: linkRoutingFile,
			},
			sharedSiteEngines,
			savedBindings,
			savedRoutes,
			initialThemes,
			savedProfiles,
			initialText: {
				layout: layoutText,
				themes: themesText,
				profiles: profilesText,
			},
			introduces,
			initialAgentEnabled,
			settings: (fullScreen: boolean) => {
				const layout = prefs()
				return {
					sidebarVisible: layout.sidebarVisible,
					sidebarMode: layout.sidebarMode,
					compactSidebar: layout.compactSidebar,
					sidebarFloats: desktop.floatsSidebar,
					pageSquare: squarePage(fullScreen, layout.sidebarVisible, layout.sidebarMode),
					sidebarWidth: layout.sidebarWidth,
					addressBar: layout.addressBar,
					appearance: appearance(),
					defaultBrowserRoute: desktop.defaultBrowserRoute,
					update: updater.state(),
					updatedCard: updatedCardOf(layout),
					betaUpdates: layout.betaUpdates,
					windowOpacity: layout.windowOpacity,
					confirmQuit: layout.confirmQuit,
					shareFavorites: layout.shareFavorites,
					memorySaver: layout.memorySaver,
					searchEngine: layout.searchEngine,
					siteSearches: layout.siteSearches,
					searchSuggestions: layout.searchSuggestions,
					appIcon: layout.appIcon,
					darkenInDarkAppearance: layout.darkenInDarkAppearance,
					autoplayPolicy: layout.autoplayPolicy,
					popupPolicy: layout.popupPolicy,
					platform: desktop.platform,
					revealLabel: desktop.revealLabel,
					windowButtons: windowButtonsOf({
						drawn: drawnButtons,
						caption: desktop.drawsCaption,
						shown: layout.windowButtonsShown,
						fullScreen: fullScreen,
					}),
				}
			},
			allowUnified,
			layoutPrefs,
			prefs,
			saveLayout,
			changeLayout,
			buttonsVisible,
			resolve,
			appearance,
			showAppIcon,
			saveKeyBindings: (next: KeyBindings) => write(keyBindingsFile, savedKeyBindings.write(next)),
			saveLinkRouting: (next: LinkRouting) => write(linkRoutingFile, savedLinkRouting.write(next)),
			saveAgentEnabled: (enabled: boolean) => write(agentFile, savedAgent.write({ enabled })),
			newThemeId: (): ThemeId => ThemeIdSchema.make(`custom-${randomUUID()}`),
		}
	}),
}) {
	static readonly layer = Layer.effect(this, this.make)
}

/** Window, profile and settings commands. Restart and quit share one download guard. */
import { Desktop } from "@bark/engine/desktop"
import { clampWindowOpacity, DEFAULT_THEME_ID, Overlay, SIDEBAR_WIDTH } from "@bark/protocol"
import { Context, Effect, Layer, Match } from "effect"
import { live } from "../browser-model.ts"
import { makeQuit } from "../quit.ts"
import { deleteTheme, editActiveTheme, selectTheme, setActiveThemeMode } from "../themes.ts"
import { Updater } from "../updater.ts"
import { BrowserPrefs } from "./BrowserPrefs.ts"
import { BrowserRuntime } from "./BrowserRuntime.ts"
import type { ActionHandlers, FeatureCommands } from "./commands.ts"
import { makeFeedbackSheet } from "./feedback-sheet.ts"
import { PageLifecycle } from "./PageLifecycle.ts"
import { ProfileRegistry } from "./ProfileRegistry.ts"
import { SiteControls } from "./SiteControls.ts"
import { TabStore } from "./TabStore.ts"
import { WindowChrome } from "./WindowChrome.ts"

const WEB_STORE_URL = "https://chromewebstore.google.com/category/extensions"

export class ApplicationCommands extends Context.Service<ApplicationCommands>()(
	"bark/browser/ApplicationCommands",
	{
		make: Effect.gen(function* () {
			const { engine, runFork, publish, tearingDown } = yield* BrowserRuntime
			const browserPrefs = yield* BrowserPrefs
			const { prefs, changeLayout, saveLayout, newThemeId, appearance } = browserPrefs
			const { window, overlays, menus, startedIntro, takeOverlayKeyboard, toasts, integration } =
				yield* WindowChrome
			const { makeDefaultBrowser, installCommandLineTool } = integration
			const profileRegistry = yield* ProfileRegistry
			const { profiles, current, profileOf, saveProfiles, themeStore, lifecycle } = profileRegistry
			const { tabs, active, sidebar, floatingSidebar, selectProfile, stepProfile, openTab } =
				yield* TabStore
			const { askingToLeave, letPagesGoForQuit } = yield* PageLifecycle
			const { downloads, downloadBucket } = yield* SiteControls
			const desktop = yield* Desktop
			const updater = yield* Updater

			const feedbackSheet = yield* makeFeedbackSheet({
				about: {
					version: desktop.version,
					platform: desktop.platform,
					engine: engine.version,
					runtimeVersions: engine.runtimeVersions,
				},
				extensions: () => current().session.extensions.list().length,
				profiles: () => profiles.filter((each) => !each.private).length,
				active,
				overlays,
				closeOverlay: overlays.close,
				sent: () => toasts.show("SentFeedback"),
				runFork,
			})

			const { afterAskingAboutDownloads, guardDownloads, guardPages, requestQuit } = yield* makeQuit({
				window,
				arriving: () => downloads.arriving(),
				tearingDown,
				confirmQuit: () => prefs().confirmQuit,
				stopConfirmingQuit: () => void changeLayout({ confirmQuit: false }),
				hasPrivateProfile: () => profiles.some((each) => each.private),
				letPagesGo: Effect.suspend(() => letPagesGoForQuit),
				hasLivePages: () => [...tabs.values()].some((open) => live(open) !== undefined),
				askingToLeave,
			})

			const runFootAction = (id: "EditTheme" | "ImportArcThemes" | "ShowDownloads") => {
				const closing = Match.value({ id, overlay: overlays.current() }).pipe(
					Match.when({ id: "EditTheme", overlay: { _tag: "ThemeEditor" } }, () => true),
					Match.when(
						{ id: "ShowDownloads", overlay: { _tag: "Downloads", expanded: true } },
						() => true,
					),
					Match.orElse(() => false),
				)
				if (closing) return overlays.close()
				if (!prefs().sidebarVisible) sidebar.toggle()
				Match.value(id).pipe(
					Match.when("EditTheme", () => overlays.open(Overlay.cases.ThemeEditor.make({}))),
					Match.when("ImportArcThemes", () => void runFork(themeStore.importArc)),
					Match.when("ShowDownloads", () => downloadBucket.open(null, true)),
					Match.exhaustive,
				)
			}

			profileRegistry.registerHooks({
				editTheme: () => {
					if (!Overlay.guards.ThemeEditor(overlays.current())) runFootAction("EditTheme")
				},
			})

			const actions = {
				ShowHistory: () => {
					if (!current().private) overlays.toggle(Overlay.cases.History.make({}))
				},
				ShowArchive: () => overlays.toggle(Overlay.cases.Archive.make({})),
				NewProfile: lifecycle.newProfile,
				NextProfile: () => stepProfile(1),
				PreviousProfile: () => stepProfile(-1),
				ToggleSidebar: sidebar.toggle,
				SwitchAddressBar: sidebar.switchAddressBar,
				ResetSidebarWidth: () => {
					sidebar.resize(SIDEBAR_WIDTH)
					saveLayout()
				},
				EditTheme: () => runFootAction("EditTheme"),
				ImportArcThemes: () => runFootAction("ImportArcThemes"),
				ShowDownloads: () => runFootAction("ShowDownloads"),
				ToggleFullScreen: () => window.setFullScreen(!window.isFullScreen()),
				InstallCommandLineTool: installCommandLineTool,
				MakeDefaultBrowser: makeDefaultBrowser,
				CheckForUpdates: () => {
					if (!prefs().sidebarVisible) sidebar.setMode("Visible")
					updater.check()
				},
				RestartToUpdate: () => afterAskingAboutDownloads(updater.restart),
				ShowShortcuts: () => overlays.toggle(Overlay.cases.Shortcuts.make({})),
				SendFeedback: () =>
					overlays.toggle(Overlay.cases.Feedback.make({ sending: false, failed: false })),
				NewPrivateProfile: lifecycle.newPrivateProfile,
				ClosePrivateProfile: () => void runFork(lifecycle.closePrivateProfile()),
				ShowSettings: () => overlays.toggle(Overlay.cases.Settings.make({ section: null })),
				ClearBrowsingData: () => overlays.open(Overlay.cases.Settings.make({ section: "Privacy" })),
				ManageExtensions: () => overlays.open(Overlay.cases.Settings.make({ section: "Extensions" })),
				ChangeAppIcon: () => overlays.open(Overlay.cases.Settings.make({ section: "Appearance" })),
				AddExtension: () => void openTab(current(), WEB_STORE_URL, true, "Today"),
			} satisfies Partial<ActionHandlers>
			const commands = {
				...browserPrefs.commands,
				SetSidebarMode: ({ mode }) => sidebar.setMode(mode),
				CloseOverlay: overlays.close,
				FinishedOverlayExit: overlays.finishExit,
				StartedIntro: startedIntro,
				SubmitFeedback: feedbackSheet.submit,
				BeginSidebarResize: sidebar.beginResize,
				ResizeSidebar: ({ width }) => sidebar.resize(width),
				EndSidebarResize: sidebar.endResize,
				ShowFloatingSidebar: () => {
					sidebar.finish()
					floatingSidebar.show()
				},
				HideFloatingSidebar: floatingSidebar.hide,
				HideSidebarByDrag: ({ width }) => sidebar.hideByDrag(width),
				SelectProfile: ({ id }) => {
					const next = profileOf(id)
					if (next !== undefined) selectProfile(next)
				},
				ShowProfileMenu: ({ id, x, y }) => lifecycle.menu(id, x, y),
				SetProfileIcon: ({ id, icon }) => lifecycle.setIcon(id, icon),
				RenameProfile: ({ id, name }) => lifecycle.rename(id, name),
				EditProfile: ({ id, x, y }) => lifecycle.edit(id, x, y),
				TogglePinnedCollapsed: ({ id }) => {
					// A third click can reach the header before the editor covers it.
					const shown = overlays.current()
					if (shown?._tag === "EditProfile" && shown.id === id) return
					const owner = profileOf(id)
					if (owner === undefined || owner.private || owner.pinnedTree.length === 0) return
					owner.pinnedCollapsed = !owner.pinnedCollapsed
					saveProfiles()
					publish()
				},
				ShowNewMenu: ({ anchor }) => overlays.toggle(Overlay.cases.NewMenu.make({ anchor })),
				SelectTheme: ({ id }) => themeStore.change(selectTheme(themeStore.current(), id)),
				EditTheme: ({ backdrop }) =>
					themeStore.change(editActiveTheme(themeStore.current(), backdrop, newThemeId())),
				SetThemeMode: ({ mode }) =>
					themeStore.change(
						setActiveThemeMode(themeStore.current(), appearance(), mode, newThemeId()),
					),
				DeleteTheme: ({ id }) => {
					for (const each of profiles) if (each.themeId === id) each.themeId = DEFAULT_THEME_ID
					saveProfiles()
					themeStore.change(deleteTheme(themeStore.current(), id))
				},
				TakeOverlayKeyboard: takeOverlayKeyboard,
				DismissUpdatedCard: () => {
					changeLayout({ updatedCard: null })
				},
				ChooseMenuItem: ({ menu: id, item }) => menus.choose(id, item),
				DismissMenu: ({ menu: id }) => menus.dismiss(id),
				ShowAppMenu: ({ menu: shown, x, y }) => desktop.popupAppMenu(shown, window, x, y),
				PressWindowButton: ({ button }) =>
					Match.value(button).pipe(
						Match.when("Close", () => window.close()),
						Match.when("Minimize", () => {
							if (!window.isFullScreen()) window.minimize()
						}),
						Match.when("Zoom", () =>
							window.isFullScreen() ? window.setFullScreen(false) : window.toggleMaximized(),
						),
						Match.exhaustive,
					),
				SetAddressBar: ({ place }) => sidebar.setAddressBar(place),
				SetWindowOpacity: ({ opacity }) => {
					if (changeLayout({ windowOpacity: clampWindowOpacity(opacity) }))
						window.setTranslucent(prefs().windowOpacity < 1)
				},
				RefreshWebsiteStorage: () => {
					if (overlays.current()?._tag === "Settings")
						runFork(current().session.websiteStorage.refresh)
				},
			} satisfies FeatureCommands
			return { actions, commands, guardDownloads, guardPages, requestQuit }
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}

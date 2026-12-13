/**
 * The browser's own UI: a Dia-style top bar over an Arc-style sidebar. The top bar runs across the window:
 * the window controls with the sidebar toggle and navigation, the address, and at its right end the pinned
 * extensions and the site controls' button (`SiteControls.ts` draws their popover). The sidebar (`Sidebar.ts`)
 * is mounted here either full-width (`Docked`) or as the compact icon rail (`Minimal`), and the same
 * component floats over the page in `SidebarHover.ts` when hovered. The active tab is not drawn here: the
 * shell lays its view over the space right of the sidebar. A split's panes are the shell's too; drawn here
 * are only what shows between them, the dividers that resize them and the ring round the focused one
 * (`PagePanes`), and its one row in the sidebar.
 */
import {
	clampSidebarWidth,
	dragDivider,
	evenSizes,
	MIN_PANE_WIDTH,
	Rect,
	SIDE_PANEL_WIDTH,
	SIDEBAR_WIDTH,
	SPLIT_GAP,
	ShellCommand,
} from "@bark/protocol"
import { Command, Component, Subscription } from "@effect/ui"
import { HtmlCommand } from "@effect/ui/html"
import { Effect, Layer, Option, Stream } from "effect"
import { TopBar, UnifiedBar } from "./app/Bars.ts"
import { AllMenusButton, AppDef, appMenuButton, AppMessage, SiteControlsButton } from "./app/def.ts"
import { TrackSidebarEdge } from "./app/mounts.ts"
import { Backdrops, EmptyPage, PagePanes, SidePanelCard } from "./app/Page.ts"
import { CHECK_MS } from "./motion.ts"
import { runAction, send, SendShellCommand } from "./SendShellCommand.ts"
import { ShellBridge } from "./ShellBridge.ts"
import { Sidebar } from "./Sidebar.ts"
import { activeTab } from "./tabs.ts"
import { shownTheme, shownWindowOpacity, themeStyle, windowVeil } from "./theme.ts"

/** How long the top bar's copy button shows its check after copying (`CHECK_MS`). */
class WaitAfterCopy extends Command.Service<WaitAfterCopy>()("topBar/WaitAfterCopy", {
	args: {},
	success: AppMessage,
	// A second copy restarts the wait, so the check stays for the whole time after the last one.
	mode: "switch",
}) {
	static readonly layer = this.toLayer(
		Effect.succeed(() => Effect.sleep(CHECK_MS).pipe(Effect.as(AppMessage.CompletedWaitAfterCopy()))),
	)
}

/** A measured element's box, as the shell takes an anchor: `null` when there was none to measure. */
const anchorOf = (rect: Option.Option<Rect>): Rect | null =>
	Option.match(rect, {
		onNone: () => null,
		onSome: ({ x, y, width, height }) => ({ x, y, width, height }),
	})

const AppNoDeps = AppDef.make({
	init: () => ({
		browser: null,
		resizeFrom: null,
		splitResize: null,
		copiedLink: false,
		reloads: 0,
	}),
	update: {
		ChangedBrowserState: ($, { state }) => $.evolve({ browser: state }),
		ClickedCopyLink: ($) =>
			$.evolve({ copiedLink: true }).run(runAction("CopyUrl")).run(WaitAfterCopy.make({})),
		CompletedWaitAfterCopy: ($) => $.evolve({ copiedLink: false }),
		// The popover's arrow points at the button, so the shell is told where the button is.
		ClickedSiteControls: ($) =>
			$.run(
				HtmlCommand.measure(SiteControlsButton, (rect) =>
					AppMessage.CompletedMeasureSiteControls({
						anchor: anchorOf(rect),
					}),
				),
			),
		CompletedMeasureSiteControls: ($, { anchor }) =>
			anchor === null ? $.model : $.run(send(ShellCommand.cases.OpenSiteControls.make({ anchor }))),
		// With no tab on screen there is no address to edit: the palette opens a new one.
		ClickedAddress: ($) =>
			$.run(
				send(
					ShellCommand.cases.OpenPalette.make({
						mode: activeTab($.model.browser) === undefined ? "NewTab" : "CurrentTab",
					}),
				),
			),
		ClickedNewTab: ($) => $.run(send(ShellCommand.cases.OpenPalette.make({ mode: "NewTab" }))),
		ClickedReopenClosedTab: ($) => $.run(runAction("ReopenClosedTab")),
		ClickedToggleSidebar: ($) => $.run(runAction("ToggleSidebar")),
		PressedSidebarEdge: ($) =>
			$.model.browser === null
				? $.model
				: $.evolve({ resizeFrom: $.model.browser.sidebarWidth }).run(
						send(ShellCommand.cases.BeginSidebarResize.make({})),
					),
		DraggedSidebarEdge: ($, { dx }) => {
			const from = $.model.resizeFrom
			if (from === null) return $.model
			const width = clampSidebarWidth(from + dx)
			return width === $.model.browser?.sidebarWidth
				? $.model
				: $.run(send(ShellCommand.cases.ResizeSidebar.make({ width })))
		},
		ReleasedSidebarEdge: ($) =>
			$.evolve({ resizeFrom: null }).run(send(ShellCommand.cases.EndSidebarResize.make({}))),
		DoubleClickedSidebarEdge: ($) => $.run(runAction("ResetSidebarWidth")),
		ClickedBack: ($) => $.run(runAction("GoBack")),
		ClickedForward: ($) => $.run(runAction("GoForward")),
		ClickedReload: ($) => $.evolve({ reloads: $.model.reloads + 1 }).run(runAction("Reload")),
		ClickedWindowButton: ($, { button }) =>
			$.run(send(ShellCommand.cases.PressWindowButton.make({ button }))),
		// The menu drops from under its button, so the shell is told where the button is.
		ClickedAppMenu: ($, { menu }) =>
			$.run(
				HtmlCommand.measure(menu === null ? AllMenusButton : appMenuButton(menu), (rect) =>
					AppMessage.CompletedMeasureAppMenu({
						menu,
						anchor: anchorOf(rect),
					}),
				),
			),
		CompletedMeasureAppMenu: ($, { menu, anchor }) =>
			anchor === null
				? $.model
				: $.run(
						send(
							ShellCommand.cases.ShowAppMenu.make({
								menu,
								x: Math.round(anchor.x),
								y: Math.round(anchor.y + anchor.height),
							}),
						),
					),
		ClickedModCommand: ($, { profile, id, command }) =>
			$.run(send(ShellCommand.cases.OpenModCommand.make({ profile, id, command, detach: false }))),
		PressedSplitDivider: ($, { id, index }) => {
			const split = $.model.browser?.splits.find((each) => each.id === id)
			return split === undefined ? $.model : $.evolve({ splitResize: { id, index, from: split.sizes } })
		},
		DraggedSplitDivider: ($, { dx, room }) => {
			const resizing = $.model.splitResize
			if (resizing === null) return $.model
			const sizes = dragDivider(resizing.from, resizing.index, dx / room, MIN_PANE_WIDTH / room)
			return $.run(send(ShellCommand.cases.ResizeSplit.make({ id: resizing.id, sizes })))
		},
		ReleasedSplitDivider: ($) => $.evolve({ splitResize: null }),
		ClickedReloadTab: ($, { id }) => $.run(send(ShellCommand.cases.ReloadTab.make({ id }))),
		ClickedCloseSidePanel: ($) => $.run(send(ShellCommand.cases.CloseSidePanel.make({}))),
		DoubleClickedSplitDivider: ($, { id }) => {
			const split = $.model.browser?.splits.find((each) => each.id === id)
			return split === undefined
				? $.model
				: $.run(
						send(
							ShellCommand.cases.ResizeSplit.make({ id, sizes: evenSizes(split.tabs.length) }),
						),
					)
		},
	},
	subscriptions: () => [
		Subscription.make(
			"browserState",
			Stream.unwrap(ShellBridge.useSync((bridge) => bridge.states)).pipe(
				Stream.map((state) => AppMessage.ChangedBrowserState({ state })),
			),
		),
	],
	view: (h, model) => {
		const { backdrop } = shownTheme(model.browser)
		const mode = model.browser?.sidebarMode ?? "Visible"
		return h.div
			.class(
				"app",
				backdrop.scheme === "Dark" ? "theme-dark" : "theme-light",
				mode === "Hidden" && "sidebar-hidden",
				mode === "Minimal" && "sidebar-minimal",
				model.browser !== null && model.browser.windowButtons !== "System" && "own-buttons",
				model.browser?.windowButtons === "Hidden" && "no-window-buttons",
				model.browser?.addressBar === "Sidebar" && "address-in-sidebar",
				model.browser?.addressBar === "Unified" && "address-unified",
				model.resizeFrom !== null && "resizing",
				model.splitResize !== null && "resizing-split",
				model.browser?.sidePanel != null && "side-panel-open",
			)
			.style({
				...themeStyle(backdrop),
				"--veil": String(windowVeil(backdrop.scheme, shownWindowOpacity(model.browser))),
				"--sidebar-width": `${model.browser?.sidebarWidth ?? SIDEBAR_WIDTH}px`,
				// What the page's place leaves at its right for an extension's side panel (`SidePanelCard`).
				"--side-panel-room": `${model.browser?.sidePanel == null ? 0 : SIDE_PANEL_WIDTH + SPLIT_GAP}px`,
			})
			.children(
				Backdrops(h, model.browser),
				model.browser?.addressBar === "TopBar" && TopBar(h, model),
				model.browser?.addressBar === "Unified" && UnifiedBar(h, model),
				Sidebar(h, { props: { variant: mode === "Minimal" ? "Minimal" : "Docked" } }),
				h.div
					.class("sidebar-edge")
					.attr("aria-hidden", "true")
					.on("dblclick", AppMessage.DoubleClickedSidebarEdge())
					.onMount(TrackSidebarEdge()),
				h.main
					.class("content")
					.children(
						model.browser !== null && PagePanes(h, model.browser),
						model.browser !== null &&
							activeTab(model.browser) === undefined &&
							EmptyPage(h, model.browser),
						model.browser?.sidePanel != null && SidePanelCard(h, model.browser.sidePanel),
					),
			)
	},
})

export const App = AppNoDeps.pipe(
	Component.provide(Layer.mergeAll(SendShellCommand.layer, WaitAfterCopy.layer)),
)

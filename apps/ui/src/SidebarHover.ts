/**
 * Floating expanded sidebar shown in the overlay view when `sidebarMode === "Minimal"` and the
 * pointer hovers over the compact icon rail. Reuses the exact `Sidebar` component (`variant: "Floating"`)
 * so every control, address bar, profile switcher, folder, and context menu matches the docked sidebar.
 */
import { BrowserState, SIDEBAR_WIDTH } from "@bark/protocol"
import { Subscription, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema, Stream } from "effect"
import { ShellBridge } from "./ShellBridge.ts"
import { Sidebar } from "./Sidebar.ts"
import { shownTheme, shownWindowOpacity, themeStyle, windowVeil } from "./theme.ts"

const SidebarHoverMessage = UiSchema.TaggedEnum({
	ChangedBrowserState: { state: BrowserState },
})

const SidebarHoverModel = Schema.Struct({
	browser: Schema.NullOr(BrowserState),
})

const SidebarHoverDef = Html.component({
	name: "SidebarHover",
	model: SidebarHoverModel,
	message: SidebarHoverMessage,
})

const isShown = (browser: BrowserState | null): browser is BrowserState =>
	browser !== null && browser.sidebarMode === "Minimal" && browser.sidebarHovered

export const SidebarHover = SidebarHoverDef.make({
	init: () => ({ browser: null }),
	update: {
		ChangedBrowserState: ($, { state }) => $.evolve({ browser: state }),
	},
	subscriptions: () => [
		Subscription.make(
			"browserState",
			Stream.unwrap(ShellBridge.useSync((bridge) => bridge.states)).pipe(
				Stream.map((state) => SidebarHoverMessage.ChangedBrowserState({ state })),
			),
		),
	],
	view: (h, model) => {
		if (!isShown(model.browser)) return h.div.class("sidebar-hover-layer")
		const browser = model.browser
		const { backdrop } = shownTheme(browser)

		return h.div
			.class(
				"sidebar-hover-layer",
				"open",
				backdrop.scheme === "Dark" ? "theme-dark" : "theme-light",
				browser.windowButtons !== "System" && "own-buttons",
				browser.windowButtons === "Hidden" && "no-window-buttons",
				browser.addressBar === "Sidebar" && "address-in-sidebar",
				browser.addressBar === "Unified" && "address-unified",
				browser.overlay !== null && "overlay-open",
			)
			.style({
				...themeStyle(backdrop),
				"--veil": String(windowVeil(backdrop.scheme, shownWindowOpacity(browser))),
				"--sidebar-width": `${browser.sidebarWidth ?? SIDEBAR_WIDTH}px`,
			})
			.children(Sidebar(h, { props: { variant: "Floating" } }))
	},
})

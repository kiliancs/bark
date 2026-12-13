/**
 * Floating expanded sidebar shown in the overlay view when `sidebarMode === "Minimal"` and the
 * pointer hovers over the compact icon rail. Because the overlay view is bounded to the sidebar's
 * width plus shadow room, it floats *over* the active page without resizing or reflowing it.
 */
import {
	BrowserState,
	type Profile,
	ProfileId,
	ShellCommand,
	SIDEBAR_WIDTH,
	type Tab,
	TabId,
} from "@bark/protocol"
import { Component, Subscription, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Layer, Schema, Stream } from "effect"
import { Favicon, Icon, ProfileMark } from "./Icon.ts"
import { send, SendShellCommand } from "./SendShellCommand.ts"
import { ShellBridge } from "./ShellBridge.ts"
import { titleOf } from "./tabs.ts"
import { shownTheme, shownWindowOpacity, themeStyle, windowVeil } from "./theme.ts"

const SidebarHoverMessage = UiSchema.TaggedEnum({
	ChangedBrowserState: { state: BrowserState },
	LeftSidebar: {},
	ClickedPinOpen: {},
	ClickedSearch: {},
	ClickedNewTab: {},
	ClickedTab: { id: TabId },
	ClickedCloseTab: { id: TabId },
	ClickedProfile: { id: ProfileId },
})

const SidebarHoverModel = Schema.Struct({
	browser: Schema.NullOr(BrowserState),
})

const SidebarHoverDef = Html.component({
	name: "SidebarHover",
	model: SidebarHoverModel,
	message: SidebarHoverMessage,
})

type H = Component.Helper<typeof SidebarHoverDef>

const isShown = (browser: BrowserState | null): browser is BrowserState =>
	browser !== null &&
	browser.sidebarMode === "Minimal" &&
	browser.sidebarHovered &&
	browser.overlay === null

const TabRow = (h: H, tab: Tab, active: boolean) =>
	h.div.class("sidebar-hover-tab", active && "active").children(
		h.button
			.class("sidebar-hover-tab-main")
			.on("click", SidebarHoverMessage.ClickedTab({ id: tab.id }))
			.children(
				h.span.class("sidebar-hover-favicon").children(Favicon(h, tab)),
				h.span.class("sidebar-hover-title").children(titleOf(tab)),
			),
		h.button
			.class("sidebar-hover-close")
			.attrs({ "aria-label": `Close ${titleOf(tab)}`, title: "Close tab" })
			.on("click", SidebarHoverMessage.ClickedCloseTab({ id: tab.id }))
			.children(Icon(h, "close")),
	)

const ProfileButton = (h: H, profile: Profile, active: boolean) =>
	h.button
		.class("sidebar-hover-profile", active && "active")
		.attrs({ title: profile.name, "aria-label": profile.name })
		.on("click", SidebarHoverMessage.ClickedProfile({ id: profile.id }))
		.children(ProfileMark(h, profile))

const SidebarHoverNoDeps = SidebarHoverDef.make({
	init: () => ({ browser: null }),
	update: {
		ChangedBrowserState: ($, { state }) => $.evolve({ browser: state }),
		LeftSidebar: ($) => $.run(send(ShellCommand.cases.SetSidebarHovered.make({ hovered: false }))),
		ClickedPinOpen: ($) => $.run(send(ShellCommand.cases.SetSidebarMode.make({ mode: "Visible" }))),
		ClickedSearch: ($) =>
			$.run(send(ShellCommand.cases.SetSidebarHovered.make({ hovered: false }))).run(
				send(ShellCommand.cases.OpenPalette.make({ mode: "CurrentTab" })),
			),
		ClickedNewTab: ($) =>
			$.run(send(ShellCommand.cases.SetSidebarHovered.make({ hovered: false }))).run(
				send(ShellCommand.cases.OpenPalette.make({ mode: "NewTab" })),
			),
		ClickedTab: ($, { id }) =>
			$.run(send(ShellCommand.cases.SelectTab.make({ id }))).run(
				send(ShellCommand.cases.SetSidebarHovered.make({ hovered: false })),
			),
		ClickedCloseTab: ($, { id }) => $.run(send(ShellCommand.cases.CloseTab.make({ id }))),
		ClickedProfile: ($, { id }) => $.run(send(ShellCommand.cases.SelectProfile.make({ id }))),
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
		const activeProfile = browser.profiles.find((each) => each.id === browser.activeProfileId)
		const favorites = browser.tabs.filter((each) => each.zone === "Favorite")
		const pinned = browser.tabs.filter((each) => each.zone === "Pinned")
		const today = browser.tabs.filter((each) => each.zone === "Today")

		return h.div
			.class("sidebar-hover-layer", "open", backdrop.scheme === "Dark" ? "theme-dark" : "theme-light")
			.style({
				...themeStyle(backdrop),
				"--veil": String(windowVeil(backdrop.scheme, shownWindowOpacity(browser))),
				"--sidebar-width": `${browser.sidebarWidth ?? SIDEBAR_WIDTH}px`,
			})
			.children(
				h.aside
					.class("sidebar-hover-panel")
					.on("mouseleave", SidebarHoverMessage.LeftSidebar())
					.children(
						h.div
							.class("sidebar-hover-header")
							.children(
								h.button
									.class("sidebar-hover-icon-btn")
									.attrs({ title: "Expand sidebar", "aria-label": "Expand sidebar" })
									.on("click", SidebarHoverMessage.ClickedPinOpen())
									.children(Icon(h, "sidebar")),
								h.span
									.class("sidebar-hover-space")
									.children(activeProfile?.name ?? "Personal"),
							),
						h.button
							.class("sidebar-hover-action")
							.on("click", SidebarHoverMessage.ClickedSearch())
							.children(Icon(h, "search"), h.span.children("Search or enter URL")),
						h.div.class("sidebar-hover-divider"),
						h.div.class("sidebar-hover-list").children(
							favorites.map((tab) => TabRow(h, tab, tab.id === browser.activeTabId)),
							pinned.map((tab) => TabRow(h, tab, tab.id === browser.activeTabId)),
							favorites.length + pinned.length > 0 &&
								today.length > 0 &&
								h.div.class("sidebar-hover-divider"),
							today.map((tab) => TabRow(h, tab, tab.id === browser.activeTabId)),
							h.button
								.class("sidebar-hover-new-tab")
								.attrs({ title: "New Tab (⌘T)", "aria-label": "New Tab" })
								.on("click", SidebarHoverMessage.ClickedNewTab())
								.children(Icon(h, "plus")),
						),
						browser.profiles.length > 1 &&
							h.div
								.class("sidebar-hover-profiles")
								.children(
									browser.profiles.map((profile) =>
										ProfileButton(h, profile, profile.id === browser.activeProfileId),
									),
								),
					),
			)
	},
})

export const SidebarHover = SidebarHoverNoDeps.pipe(
	Component.provide(SendShellCommand.layer.pipe(Layer.provideMerge(ShellBridge.layer))),
)

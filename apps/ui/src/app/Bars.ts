/**
 * The browser's bars and the controls in them (`App.ts` and `Sidebar.ts`): the window's own buttons,
 * navigation, and the address wherever the user put it, in the Dia-style top bar, the unified top bar off
 * macOS with the app menu's menus, or the sidebar as Arc has it.
 */
import {
	type AddressBarPlace,
	APP_MENUS,
	BrowserState,
	hasOverlay,
	paletteModeOf,
	type ProfileId,
	type Tab,
	type WindowButton,
} from "@bark/protocol"
import type { Html } from "@effect/ui/html"
import { Match } from "effect"
import { ExtensionButton } from "../ExtensionButton.ts"
import { Icon } from "../Icon.ts"
import { Spark } from "../Spark.ts"
import { activeTab, displayAddress } from "../tabs.ts"
import { addressPath, barStyle } from "../top-bar.ts"
import { AllMenusButton, appMenuButton, AppMessage, AppModel, type H, SiteControlsButton } from "./def.ts"
import { SidebarMessage, SidebarModel, SidebarSiteControlsButton, type SidebarH } from "./sidebar-def.ts"
import { ModStrip } from "./Widget.ts"

interface BarState {
	readonly browser: BrowserState | null
	readonly copiedLink: boolean
	readonly reloads: number
}

interface BarActions<Msg> {
	readonly siteControlsRef: typeof SiteControlsButton
	readonly clickedAddress: () => Msg
	readonly clickedCopyLink: () => Msg
	readonly clickedSiteControls: () => Msg
	readonly clickedToggleSidebar: () => Msg
	readonly clickedBack: () => Msg
	readonly clickedForward: () => Msg
	readonly clickedReload: () => Msg
	readonly clickedWindowButton: (button: WindowButton) => Msg
	readonly clickedModCommand: (profile: ProfileId, id: string, command: string) => Msg
}

const appBarActions: BarActions<AppMessage> = {
	siteControlsRef: SiteControlsButton,
	clickedAddress: () => AppMessage.ClickedAddress(),
	clickedCopyLink: () => AppMessage.ClickedCopyLink(),
	clickedSiteControls: () => AppMessage.ClickedSiteControls(),
	clickedToggleSidebar: () => AppMessage.ClickedToggleSidebar(),
	clickedBack: () => AppMessage.ClickedBack(),
	clickedForward: () => AppMessage.ClickedForward(),
	clickedReload: () => AppMessage.ClickedReload(),
	clickedWindowButton: (button) => AppMessage.ClickedWindowButton({ button }),
	clickedModCommand: (profile, id, command) => AppMessage.ClickedModCommand({ profile, id, command }),
}

const sidebarBarActions: BarActions<SidebarMessage> = {
	siteControlsRef: SidebarSiteControlsButton,
	clickedAddress: () => SidebarMessage.ClickedAddress(),
	clickedCopyLink: () => SidebarMessage.ClickedCopyLink(),
	clickedSiteControls: () => SidebarMessage.ClickedSiteControls(),
	clickedToggleSidebar: () => SidebarMessage.ClickedToggleSidebar(),
	clickedBack: () => SidebarMessage.ClickedBack(),
	clickedForward: () => SidebarMessage.ClickedForward(),
	clickedReload: () => SidebarMessage.ClickedReload(),
	clickedWindowButton: (button) => SidebarMessage.ClickedWindowButton({ button }),
	clickedModCommand: (profile, id, command) => SidebarMessage.ClickedModCommand({ profile, id, command }),
}

const IconButton = <Msg>(h: Html.H<Msg>, glyph: Parameters<typeof Icon>[1], label: string, message: Msg) =>
	h.button
		.class("icon-button")
		.attrs({ "aria-label": label, title: label })
		.on("click", message)
		.children(Icon(h, glyph))

/**
 * The window's close, minimize and zoom, drawn where the system's sit, for full screen: there macOS only
 * shows its own with the menu bar. Minimize is disabled, as the system's is in full screen.
 */
export const WindowButtons = (h: SidebarH) =>
	h.div.class("traffic-lights", "window-buttons").children(
		h.button
			.class("window-button", "close")
			.attr("aria-label", "Close")
			.on("click", SidebarMessage.ClickedWindowButton({ button: "Close" })),
		h.button.class("window-button", "minimize").attr("aria-label", "Minimize").disabled(true),
		h.button
			.class("window-button", "zoom")
			.attr("aria-label", "Exit Full Screen")
			.on("click", SidebarMessage.ClickedWindowButton({ button: "Zoom" })),
	)

/**
 * Off macOS, the window's minimize, maximize and close, in the sidebar's top row where the traffic lights
 * would be, rather than the system's over the page's top right.
 */
const CaptionButtonsFor = <Msg>(h: Html.H<Msg>, actions: BarActions<Msg>) =>
	h.div
		.class("caption-buttons")
		.children(
			h.button
				.class("caption-button", "minimize")
				.attrs({ title: "Minimize", "aria-label": "Minimize" })
				.on("click", actions.clickedWindowButton("Minimize")),
			h.button
				.class("caption-button", "maximize")
				.attrs({ title: "Maximize", "aria-label": "Maximize" })
				.on("click", actions.clickedWindowButton("Zoom")),
			h.button
				.class("caption-button", "close")
				.attrs({ title: "Close", "aria-label": "Close" })
				.on("click", actions.clickedWindowButton("Close")),
		)

export const SidebarCaptionButtons = (h: SidebarH) => CaptionButtonsFor(h, sidebarBarActions)

/**
 * Off macOS the system draws no menu bar, so the unified top bar leads with the app menu's menus, as the
 * macOS menu bar has them. Where the window is too narrow for them, one button opens them all
 * (`.app-menus` in `styles.css` shows one or the other). The shell opens the menus themselves, the
 * system's, with their shortcuts (`ShowAppMenu`).
 */
const AppMenus = (h: H) =>
	h.nav
		.class("app-menus")
		.attr("aria-label", "Menu")
		.children(
			h.button
				.ref(AllMenusButton)
				.class("icon-button", "app-menus-all")
				.attrs({ "aria-label": "Menu", title: "Menu", "aria-haspopup": "menu" })
				.on("click", AppMessage.ClickedAppMenu({ menu: null }))
				.children(Icon(h, "more")),
			...APP_MENUS.map((menu) =>
				h.button
					.ref(appMenuButton(menu))
					.class("app-menu")
					.attr("aria-haspopup", "menu")
					.on("click", AppMessage.ClickedAppMenu({ menu }))
					.children(menu),
			),
		)

/**
 * The unified top chrome bar (Windows and Linux): a full-width strip in the window's theme colour carrying
 * navigation on the left, a centred address pill in the middle, and pinned extensions with the window's
 * caption buttons on the right, unless the user hid them (Settings ▸ General): the bar's three columns
 * keep the address centred either way. The sidebar and the page start flush underneath it.
 */
export const UnifiedBar = (h: H, model: AppModel) => {
	const browser = model.browser
	const tab = activeTab(browser)
	const controlling = hasOverlay(browser, "SiteControls")
	return h.header.class("unified-bar").children(
		h.div.class("unified-bar-start").children(AppMenus(h), ...NavButtonsFor(h, browser, appBarActions)),
		h.div
			.class("unified-bar-center")
			.children(
				Address(h, browser, "Unified").children(
					h.div
						.class("unified-address-start")
						.children(tab !== undefined && SiteControlsOpener(h, controlling, appBarActions)),
					AddressSite(h, tab, "Unified", appBarActions),
					h.div
						.class("unified-address-end")
						.children(
							tab !== undefined &&
								(browser?.site?.blockedPopups.length ?? 0) > 0 &&
								PopupBlockedBadge(h, browser?.site?.blockedPopups.length ?? 0, appBarActions),
							tab !== undefined &&
								CopyLinkButton(h, model.copiedLink, appBarActions, "unified-copy"),
							ReloadButtonFor(h, model, "address-button", appBarActions),
						),
					AddressShine(h),
				),
			),
		h.div.class("unified-bar-end").children(
			browser !== null && PinnedExtensions(h, browser, appBarActions),
			Match.value(browser?.windowButtons ?? "Windows").pipe(
				Match.whenOr("System", "FullScreen", "Windows", () => CaptionButtonsFor(h, appBarActions)),
				Match.when("Hidden", () => null),
				Match.exhaustive,
			),
		),
	)
}

/**
 * The top bar, as Dia's: navigation and the address on top of the page, in the colour along the page's
 * top edge (`Tab.color`), so bar and page read as one card apart from the sidebar. It follows the page's
 * left edge as the sidebar comes and goes, and with the sidebar hidden it makes room for the traffic
 * lights. The sidebar toggle, Back, Forward and Reload, then the address, which takes the rest of the
 * row: the site's host and, after it, the page's title. Under the pointer it shows as a field across the
 * row, as Dia's does, with the whole URL (the path after the host) and copy link and the site controls
 * at its right end. It opens the palette on this tab. The pinned extensions sit at the bar's right end.
 */
export const TopBar = (h: H, model: AppModel) => {
	const browser = model.browser
	const tab = activeTab(browser)
	return h.header
		.class("top-bar")
		.style(barStyle(tab?.color ?? null))
		.children(
			// Off macOS with the sidebar hidden, the window's buttons come with the bar, as the lights stay.
			browser?.windowButtons === "Windows" &&
				!browser.sidebarVisible &&
				CaptionButtonsFor(h, appBarActions),
			...NavButtonsFor(h, browser, appBarActions),
			ReloadButtonFor(h, model, "icon-button", appBarActions),
			Address(h, browser, "TopBar").children(
				AddressSite(h, tab, "TopBar", appBarActions),
				AddressActions(h, model, appBarActions),
			),
			h.div
				.class("top-bar-end")
				.children(browser !== null && PinnedExtensions(h, browser, appBarActions)),
		)
}

/**
 * Before the address, in either place, while the page's host is one whose untrusted certificate the user
 * chose to visit anyway (Visit Anyway): as Chrome says it, in the site controls' warning colour.
 */
const NotSecure = <Msg>(h: Html.H<Msg>) =>
	h.span
		.class("address-not-secure")
		.attr("title", "Its certificate is not trusted, and you chose to visit it anyway")
		.children(Icon(h, "unlocked"), "Not Secure")

/**
 * The sidebar toggle, Back and Forward, wherever navigation is: in either top bar, or the sidebar's top
 * row.
 */
const NavButtonsFor = <Msg>(h: Html.H<Msg>, browser: BrowserState | null, actions: BarActions<Msg>) => {
	const tab = activeTab(browser)
	return [
		IconButton(
			h,
			"sidebar",
			browser?.sidebarVisible === false ? "Show Sidebar" : "Hide Sidebar",
			actions.clickedToggleSidebar(),
		)
			.class("icon-button", "sidebar-toggle-button")
			.attr("aria-expanded", String(browser?.sidebarVisible !== false)),
		IconButton(h, "back", "Back", actions.clickedBack()).disabled(tab?.canGoBack !== true),
		IconButton(h, "forward", "Forward", actions.clickedForward()).disabled(tab?.canGoForward !== true),
	]
}

export const SidebarNavButtons = (h: SidebarH, browser: BrowserState | null) =>
	NavButtonsFor(h, browser, sidebarBarActions)

/**
 * Reload, beside navigation or at the unified address's end. Its arrow is keyed by the clicks, so each one
 * draws it anew and it turns once (`.reload-button`).
 */
const ReloadButtonFor = <Msg>(
	h: Html.H<Msg>,
	model: BarState,
	look: "icon-button" | "address-button",
	actions: BarActions<Msg>,
) =>
	h.button
		.class(look, "reload-button", model.reloads > 0 && "turned")
		.attr("aria-label", "Reload")
		.on("click", actions.clickedReload())
		.disabled(activeTab(model.browser) === undefined)
		.children(Icon(h, "reload").key(`reload-${model.reloads}`))

export const SidebarReloadButton = (h: SidebarH, model: SidebarModel) =>
	ReloadButtonFor(h, model, "icon-button", sidebarBarActions)

const PinnedExtensions = <Msg>(h: Html.H<Msg>, browser: BrowserState, actions: BarActions<Msg>) => [
	ModStrip(h, browser, "toolbar", (id, command) =>
		actions.clickedModCommand(browser.activeProfileId, id, command),
	),
	h.div
		.key("pinned-extensions")
		.class("extensions")
		.children(
			browser.extensions
				.filter((e) => e.pinned)
				.map((e) =>
					h.button
						.key(e.id)
						.class("extension-action")
						.attrs({ "aria-label": e.name, title: e.name })
						.onMount(
							ExtensionButton({
								id: e.id,
								profile: browser.activeProfileId,
								ephemeral: browser.profiles.some(
									(p) => p.id === browser.activeProfileId && p.private,
								),
								sidebar: browser.addressBar === "Sidebar",
								toolbar: true,
							}),
						)
						.children(h.img.attrs({ alt: "" }), h.span.class("extension-badge")),
				),
		),
]

/** The address's box, wherever it is, lit while the page loads and marked while the palette edits it. */
const Address = <Msg>(h: Html.H<Msg>, browser: BrowserState | null, place: AddressBarPlace) =>
	h.div.class(
		"address",
		place === "Unified" && "unified-address",
		browser !== null && paletteModeOf(browser) === "CurrentTab" && "editing",
		activeTab(browser)?.loading === true && "loading",
	)

/**
 * The site's host, which opens the palette on this tab, or what to do with no page. The top bar follows
 * the host with the page's title, and both top bars with the rest of the URL, which shows under the
 * pointer.
 */
const AddressSite = <Msg>(
	h: Html.H<Msg>,
	tab: Tab | undefined,
	place: AddressBarPlace,
	actions: BarActions<Msg>,
) => {
	const address = displayAddress(tab?.url ?? "")
	const { withTitle, withPath } = Match.value(place).pipe(
		Match.when("TopBar", () => ({ withTitle: true, withPath: true })),
		Match.when("Unified", () => ({ withTitle: false, withPath: true })),
		Match.when("Sidebar", () => ({ withTitle: false, withPath: false })),
		Match.exhaustive,
	)
	const title =
		!withTitle || tab === undefined || tab.title === "" || tab.title === address ? null : tab.title
	const path = withPath ? addressPath(tab?.url ?? "") : ""
	return h.button
		.class("address-site")
		.attrs({ "aria-label": "Search or enter URL", title: tab?.url ?? "" })
		.on("click", actions.clickedAddress())
		.children(
			place === "Sidebar" && h.span.class("address-minimal-icon").children(Icon(h, "search")),
			address === ""
				? h.span.class("address-placeholder").children("Search or Enter URL…")
				: [
						tab?.certificateError === true && NotSecure(h),
						h.span.class("address-text").children(address),
						title !== null && h.span.class("address-title").children(` / ${title}`),
						path !== "" && h.span.class("address-path").children(path),
					],
		)
}

/** The loading light: always there so it can fade out where it stopped, lit while the page loads. */
const AddressShine = <Msg>(h: Html.H<Msg>) =>
	h.span
		.class("address-shine")
		.attr("aria-hidden", "true")
		.children(h.span.class("address-rim").children(h.i, h.i), h.b, h.b)

/** Copies the page's link, and shows a check with a spark for a moment after (`WaitAfterCopy`). */
const CopyLinkButton = <Msg>(
	h: Html.H<Msg>,
	copied: boolean,
	actions: BarActions<Msg>,
	extra: string | false = false,
) =>
	h.button
		.class("address-button", extra, copied && "copied")
		.attrs({ "aria-label": "Copy Link", title: "Copy Link" })
		.on("click", actions.clickedCopyLink())
		.children(Icon(h, copied ? "check" : "link"), copied && Spark(h))

/** Subtle indicator in the address bar when the active page had pop-ups blocked; opens Site Controls. */
const PopupBlockedBadge = <Msg>(h: Html.H<Msg>, count: number, actions: BarActions<Msg>) =>
	h.button
		.class("address-button", "address-popup-badge")
		.attrs({
			"aria-label": count === 1 ? "1 pop-up blocked" : `${count} pop-ups blocked`,
			title: count === 1 ? "1 pop-up blocked" : `${count} pop-ups blocked`,
		})
		.on("click", actions.clickedSiteControls())
		.children(Icon(h, "duplicate"), h.span.class("address-popup-count").children(String(count)))

/** The sliders, which open the site controls with their arrow pointing at it. */
const SiteControlsOpener = <Msg>(h: Html.H<Msg>, controlling: boolean, actions: BarActions<Msg>) =>
	h.button
		.ref(actions.siteControlsRef)
		.class("address-button", controlling && "active")
		.attrs({
			"aria-label": "Site Controls",
			"aria-expanded": String(controlling),
			title: "Site Controls",
		})
		.on("click", actions.clickedSiteControls())
		.children(Icon(h, "sliders"))

/** Copy link, blocked-popup badge when present, and the site controls, at the address's right end. */
const AddressActions = <Msg>(h: Html.H<Msg>, model: BarState, actions: BarActions<Msg>) => {
	const controlling = hasOverlay(model.browser, "SiteControls")
	const blockedPopups = model.browser?.site?.blockedPopups.length ?? 0
	return (
		activeTab(model.browser) !== undefined &&
		h.div
			.class("address-actions", (controlling || blockedPopups > 0) && "open")
			.children(
				blockedPopups > 0 && PopupBlockedBadge(h, blockedPopups, actions),
				CopyLinkButton(h, model.copiedLink, actions),
				SiteControlsOpener(h, controlling, actions),
			)
	)
}

/**
 * The address in the sidebar, as Arc's, when it is there rather than in the top bar: a soft pill with the
 * site's host, then the pinned extensions, then copy link and the site controls, all always there so the
 * extensions stay put under the pointer. The site opens the palette on this tab.
 */
export const SidebarAddress = (h: SidebarH, model: SidebarModel) => {
	const browser = model.browser
	return Address(h, browser, "Sidebar").children(
		AddressSite(h, activeTab(browser), "Sidebar", sidebarBarActions),
		browser !== null && PinnedExtensions(h, browser, sidebarBarActions),
		AddressActions(h, model, sidebarBarActions),
		AddressShine(h),
	)
}

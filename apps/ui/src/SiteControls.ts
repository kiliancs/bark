/**
 * The site controls, after Arc's: a popover under the address bar's sliders button with what can be done
 * to the page (share, copy its link, take its picture, inspect it), the extensions, what the site is
 * allowed, and whether the connection is secure. Its Boost section changes the site for the user, as
 * Arc's Boosts do: a switch turns the site's boost off and on, chips pick its font, Zap
 * picks elements on the page to hide, and Code opens the boost's CSS and JavaScript in the popover.
 *
 * It is drawn in the overlay's view, over the page (`apps/shell/src/browser.ts`), while `BrowserState.overlay` is `SiteControls`; a press outside it or
 * Escape closes it. The shell keeps everything it shows, so each row only says what was clicked.
 *
 * Closed, it shrinks back into its button before it goes: it keeps drawing what it last showed, with
 * `leaving` on its layer, for as long as Rune takes to animate that (`SITE_EXIT_MS`), and then tells the shell,
 * which only then takes the overlay's view off the page (`FinishedOverlayExit`).
 */
import {
	AUTOPLAY_POLICIES,
	AutoplayPolicy,
	autoplayPolicyLabel,
	BlockedPopupId,
	runnableExtensions,
	actionAvailable,
	BOOST_FONTS,
	type Boost,
	type BoostChange,
	BoostFont,
	BoostId,
	BrowserState,
	DEFAULT_AUTOPLAY_POLICY,
	DEFAULT_POPUP_POLICY,
	hasOverlay,
	POPUP_POLICIES,
	PopupPolicy,
	popupPolicyLabel,
	popupUrlLabel,
	privateOnScreen,
	securityOf,
	nextPermissionSetting,
	type PermissionSetting,
	Rect,
	ShellCommand,
	ScreenshotResult,
	type Site,
	type SiteDarkMode,
	type SiteBlocking,
	SITE_PERMISSIONS,
	SitePermission,
	supports,
	type Tab,
	ZOOM_MAX,
	ZOOM_MIN,
} from "@bark/protocol"
import { Command, Component, Subscription, UiSchema } from "@effect/ui"
import { HtmlSubscription } from "@effect/ui/html"
import { Effect, Layer, Match, Schema, Stream } from "effect"
import { barkScreen } from "./tessera/screen.ts"
import type { Glyph } from "./Icon.ts"
import { CHECK_MS } from "./motion.ts"
import { closeOverlay, finishExit, SITE_EXIT_MS, WaitForExit, waitForExit } from "./overlay-exit.ts"
import { runAction, send, SendShellCommand } from "./SendShellCommand.ts"
import { ShellBridge } from "./ShellBridge.ts"
import { screenshotText } from "./Toast.ts"
import { activeTab } from "./tabs.ts"
import { SiteControlsOverlay } from "./tessera/panels.ts"

const WEB_STORE_URL = "https://chromewebstore.google.com"

/** What a button of the top row just did, shown as a check in its place for a moment. */
const Feedback = Schema.Literals(["CopiedLink", ...ScreenshotResult.literals])

const SiteControlsMessage = UiSchema.TaggedEnum({
	ChangedBrowserState: { state: BrowserState },
	PressedOutside: {},
	CompletedWaitForExit: {},
	PressedEscape: {},
	ClickedShare: { x: Schema.Finite, y: Schema.Finite },
	ClickedCopyLink: {},
	ClickedScreenshot: {},
	CompletedWaitAfterFeedback: {},
	ClickedDeveloperTools: {},
	ClickedExtension: { id: Schema.String },
	ClickedPinExtension: { id: Schema.String },
	ClickedAddExtension: {},
	ClickedPermission: { permission: SitePermission },
	ClickedSound: {},
	ClickedEngine: {},
	ClickedDarkMode: {},
	ClickedSiteBlocking: {},
	ClickedSiteAutoplay: { policy: Schema.NullOr(AutoplayPolicy) },
	ClickedSitePopups: { policy: Schema.NullOr(PopupPolicy) },
	ClickedOpenBlockedPopup: { id: BlockedPopupId },
	ClickedAllowBlockedPopups: {},
	ClickedDismissBlockedPopups: {},
	ClickedZoomOut: {},
	ClickedZoomIn: {},
	ClickedMore: { x: Schema.Finite, y: Schema.Finite },
	ClickedCreateBoost: {},
	ClickedBoostSwitch: {},
	ClickedBoostFont: { font: BoostFont },
	ClickedZap: {},
	ClickedRestoreZapped: {},
	ClickedEditCode: {},
	UpdatedBoostCss: { value: Schema.String },
	UpdatedBoostJs: { value: Schema.String },
	ClickedSaveCode: {},
	ClickedCloseCode: {},
	ClickedDeleteBoost: {},
})

const SiteControlsModel = Schema.Struct({
	browser: Schema.NullOr(BrowserState),
	/** What the site controls showed when they closed, which they keep showing while they animate away. */
	leaving: Schema.NullOr(BrowserState),
	feedback: Schema.NullOr(Feedback),
	/**
	 * The boost whose CSS and JavaScript are open in the popover, as edited and not saved yet. Kept when
	 * the popover closes, so a press outside does not lose the edit: opened again on that boost's site, it
	 * shows the code where it was.
	 */
	code: Schema.NullOr(
		Schema.Struct({
			id: BoostId,
			css: Schema.String,
			js: Schema.String,
			/** The CSS and JavaScript as they were when the edit began: only what changed from them is saved. */
			fromCss: Schema.String,
			fromJs: Schema.String,
		}),
	),
})
type SiteControlsModel = typeof SiteControlsModel.Type

const SiteControlsDef = barkScreen({
	name: "SiteControls",
	model: SiteControlsModel,
	message: SiteControlsMessage,
})

/** How long a top-row button shows its check (`CHECK_MS`), as the address bar's copy button does. */
class WaitAfterFeedback extends Command.Service<WaitAfterFeedback>()("site/WaitAfterFeedback", {
	args: {},
	success: SiteControlsMessage,
	// Another button's feedback restarts the wait, so the check stays for the whole time after the last.
	mode: "switch",
}) {
	static readonly layer = this.toLayer(
		Effect.succeed(() =>
			Effect.sleep(CHECK_MS).pipe(Effect.as(SiteControlsMessage.CompletedWaitAfterFeedback())),
		),
	)
}

/** The site controls' anchor while they are open, which is all that says they are. */
const anchorOf = (browser: BrowserState | null): Rect | null =>
	hasOverlay(browser, "SiteControls") ? browser.overlay.anchor : null

/** Each permission's glyph, here and in the permission prompt. */
export const PERMISSION_GLYPHS = {
	Camera: "video",
	Microphone: "microphone",
	Location: "location",
	Notifications: "bell",
	Apps: "share",
	LocalNetwork: "link",
} satisfies Record<SitePermission, Glyph>

/** Each permission's row title, where its name is not already the words. */
const PERMISSION_TITLES = {
	Camera: "Camera",
	Microphone: "Microphone",
	Location: "Location",
	Notifications: "Notifications",
	Apps: "Apps",
	LocalNetwork: "Local network",
} satisfies Record<SitePermission, string>

const SETTING_LABELS = {
	Ask: "Ask",
	Allow: "Allowed",
	Block: "Blocked",
} satisfies Record<PermissionSetting, string>

/**
 * What the Dark Mode row says of its site: On or Off where the site is set, and Auto, with what it draws
 * now, where it follows the system's appearance (Settings ▸ Appearance ▸ Darken sites in Dark appearance).
 */
const darkModeLabel = (setting: SiteDarkMode, dark: boolean) =>
	Match.value(setting).pipe(
		Match.when("Dark", () => "On"),
		Match.when("Light", () => "Off"),
		Match.when("Auto", () => (dark ? "Auto (on)" : "Auto (off)")),
		Match.exhaustive,
	)

/** What the blocking row says: how many requests the page had blocked, where its engine counts them. */
const siteBlockingState = (blocking: SiteBlocking): string =>
	!blocking.on
		? "Paused on this site"
		: !blocking.counted
			? "On"
			: blocking.blocked === 1
				? "1 blocked"
				: `${blocking.blocked} blocked`

const FONT_LABELS = {
	Original: "Site's Own",
	Sans: "Sans Serif",
	Serif: "Serif",
	Mono: "Monospace",
	Rounded: "Rounded",
} satisfies Record<BoostFont, string>

const codeState = (boost: Boost, scripts: boolean) => {
	const css = boost.css.trim() !== ""
	const js = boost.js.trim() !== ""
	if (css && js) return "CSS and JavaScript"
	if (css) return "CSS"
	if (js) return "JavaScript"
	return scripts ? "Add CSS or JavaScript" : "Add CSS"
}

/** The site's boost and the code open for it, when what is open is that boost's. */
const openCode = (model: SiteControlsModel, site: Site | null) => {
	const boost = site?.boost ?? null
	return model.code === null || boost === null || model.code.id !== boost.id
		? null
		: { boost, code: model.code }
}

/**
 * The command that makes `change` to the site's boost, or `null` when the site has none. Only the change
 * is sent, so the shell makes it on the boost as it is then.
 */
const saveBoost = (model: SiteControlsModel, change: BoostChange) => {
	const boost = model.browser?.site?.boost ?? null
	return boost === null ? null : send(ShellCommand.cases.ChangeBoost.make({ id: boost.id, change }))
}

/** The chip's look and words for the page's connection, and what it says under the pointer. */
const securityChip = (tab: Tab) =>
	Match.value(securityOf(tab)).pipe(
		Match.when("Secure", () => ({ secure: true, label: "Secure", title: "Connected over HTTPS" })),
		Match.when("NotSecure", () => ({
			secure: false,
			label: "Not Secure",
			title: "Not connected over HTTPS",
		})),
		Match.when("CertificateError", () => ({
			secure: false,
			label: "Not Secure",
			title: "Its certificate is not trusted, and you chose to visit it anyway",
		})),
		Match.exhaustive,
	)

const isBoostFont = Schema.is(BoostFont)
const isPermission = Schema.is(SitePermission)

const viewProps = (model: SiteControlsModel) => {
	const leaving = anchorOf(model.browser) === null
	const browser = leaving ? model.leaving : model.browser
	const anchor = anchorOf(browser)
	const tab = activeTab(browser)
	if (browser === null || anchor === null) {
		return {
			open: false,
			leaving: false,
			hasPopover: false,
			actions: [],
			boost: { _tag: "None" as const },
			showExtensions: false,
			extensions: [],
			canAddExtension: false,
			settings: [],
			zoom: 100,
			canZoomOut: false,
			canZoomIn: false,
			secure: true,
			securityLabel: "",
			securityTitle: "",
			code: null,
		}
	}
	const site = browser.site
	if (site === null || tab === undefined) {
		return {
			open: true,
			leaving,
			hasPopover: false,
			actions: [],
			boost: { _tag: "None" as const },
			showExtensions: false,
			extensions: [],
			canAddExtension: false,
			settings: [],
			zoom: 100,
			canZoomOut: false,
			canZoomIn: false,
			secure: true,
			securityLabel: "",
			securityTitle: "",
			code: null,
		}
	}
	const scripts = supports(browser, "BoostJavaScript")
	const copied = model.feedback === "CopiedLink"
	const result = model.feedback !== "CopiedLink" ? model.feedback : null
	const captured = result === "CopiedScreenshot"
	const actions = [
		{ id: "share", glyph: "share", label: "Share…", done: false },
		{
			id: "copy",
			glyph: copied ? "check" : "link",
			label: copied ? "Copied" : "Copy Link",
			done: copied,
		},
		{
			id: "screenshot",
			glyph: captured ? "check" : result ? "close" : "camera",
			label: result ? screenshotText[result] : "Screenshot",
			done: captured,
		},
		...(supports(browser, "DevTools")
			? [{ id: "devtools", glyph: "code", label: "Developer Tools", done: false }]
			: []),
	]
	const boost =
		site.boostHost === null
			? { _tag: "None" as const }
			: site.boost === null
				? { _tag: "Create" as const, host: site.boostHost }
				: {
						_tag: "Active" as const,
						host: site.boost.host,
						enabled: site.boost.enabled,
						fonts: BOOST_FONTS.map((font) => ({
							font,
							label: FONT_LABELS[font],
							chosen: font === site.boost?.font,
						})),
						zapped: site.boost.zaps.length,
						codeHasContent: site.boost.css.trim() !== "" || site.boost.js.trim() !== "",
						codeState: codeState(site.boost, scripts),
					}
	const settings: Array<{
		readonly id: string
		readonly glyph: string
		readonly title: string
		readonly state: string
		readonly on: boolean
		readonly blocked: boolean
		readonly disabled: boolean
		readonly role: "switch" | null
		readonly ariaChecked: boolean | null
		readonly ariaPressed: boolean | null
		readonly ariaLabel: string | null
		readonly titleAttr: string | null
	}> = []
	if (site.blocking !== undefined) {
		settings.push({
			id: "blocking",
			glyph: "shield",
			title: "Block trackers",
			state: siteBlockingState(site.blocking),
			on: site.blocking.on,
			blocked: false,
			disabled: false,
			role: "switch",
			ariaChecked: site.blocking.on,
			ariaPressed: null,
			ariaLabel: "Block trackers on this site",
			titleAttr: site.blocking.on
				? `Allow trackers on ${site.blocking.host}`
				: `Block trackers on ${site.blocking.host}`,
		})
	}
	for (const permission of SITE_PERMISSIONS) {
		if (
			permission !== "Apps" &&
			(!supports(browser, "SitePermissions") ||
				(permission === "Notifications" && !supports(browser, "WebNotifications")))
		)
			continue
		const setting = site.permissions[permission]
		settings.push({
			id: `perm:${permission}`,
			glyph: PERMISSION_GLYPHS[permission],
			title: PERMISSION_TITLES[permission],
			state: SETTING_LABELS[setting],
			on: setting === "Allow",
			blocked: setting === "Block",
			disabled: site.origin === null,
			role: null,
			ariaChecked: null,
			ariaPressed: null,
			ariaLabel: null,
			titleAttr: null,
		})
	}
	if (supports(browser, "Sound")) {
		settings.push({
			id: "sound",
			glyph: site.muted ? "muted" : "sound",
			title: "Sound",
			state: site.muted ? "Muted" : "On",
			on: !site.muted,
			blocked: false,
			disabled: false,
			role: null,
			ariaChecked: null,
			ariaPressed: null,
			ariaLabel: null,
			titleAttr: null,
		})
	}
	if (site.darkMode !== null) {
		settings.push({
			id: "darkMode",
			glyph: site.darkMode ? "moon" : "sun",
			title: "Dark Mode",
			state: darkModeLabel(site.darkModeSetting ?? "Auto", site.darkMode),
			on: site.darkMode,
			blocked: false,
			disabled: false,
			role: null,
			ariaChecked: null,
			ariaPressed: site.darkMode,
			ariaLabel: null,
			titleAttr: null,
		})
	}
	const trial = browser.engineTrial
	if (trial?.sameWindow === true && actionAvailable("ToggleSiteEngine", browser)) {
		const webKit = trial.current === "WebKit"
		settings.push({
			id: "engine",
			glyph: "switch",
			title: "WebKit",
			state: webKit ? "On" : "Off",
			on: webKit,
			blocked: false,
			disabled: false,
			role: null,
			ariaChecked: null,
			ariaPressed: webKit,
			ariaLabel: null,
			titleAttr: "Open this site in WebKit, which plays protected video",
		})
	}
	const chip = securityChip(tab)
	const open = openCode(model, site)
	const globalAutoplay = browser.autoplayPolicy ?? DEFAULT_AUTOPLAY_POLICY
	const siteAutoplay = site.autoplay ?? null
	const effectiveAutoplay = siteAutoplay ?? globalAutoplay
	const autoplay = {
		disabled: site.origin === null,
		override: siteAutoplay,
		effective: effectiveAutoplay,
		stateText:
			siteAutoplay === null
				? `Default · ${autoplayPolicyLabel(globalAutoplay)}`
				: `${autoplayPolicyLabel(siteAutoplay)} on this site`,
		choices: AUTOPLAY_POLICIES.map((policy) => ({
			value: policy,
			label: autoplayPolicyLabel(policy),
			checked: effectiveAutoplay === policy,
			inherited: siteAutoplay === null && globalAutoplay === policy,
			chosen: siteAutoplay === policy,
			blocked: siteAutoplay === policy && policy === "BlockAll",
		})),
	}
	const globalPopups = browser.popupPolicy ?? DEFAULT_POPUP_POLICY
	const sitePopups = site.popups ?? null
	const effectivePopups = sitePopups ?? globalPopups
	const popups = {
		disabled: site.origin === null,
		override: sitePopups,
		effective: effectivePopups,
		stateText:
			sitePopups === null
				? `Default · ${popupPolicyLabel(globalPopups)}`
				: `${popupPolicyLabel(sitePopups)} on this site`,
		choices: POPUP_POLICIES.map((policy) => ({
			value: policy,
			label: popupPolicyLabel(policy),
			checked: effectivePopups === policy,
			inherited: sitePopups === null && globalPopups === policy,
			chosen: sitePopups === policy,
			blocked: sitePopups === policy && policy === "Block",
		})),
	}
	const blockedPopups = (site.blockedPopups ?? []).map((entry) => ({
		id: entry.id,
		label: popupUrlLabel(entry.url),
		url: entry.url,
		count: entry.count,
	}))
	return {
		open: true,
		leaving,
		hasPopover: true,
		actions,
		blockedPopups,
		boost,
		showExtensions: supports(browser, "Extensions"),
		extensions: runnableExtensions(browser).map((ext) => ({
			id: ext.id,
			name: ext.name,
			icon: ext.icon ?? null,
			pinned: ext.pinned,
		})),
		canAddExtension: !privateOnScreen(browser),
		settings,
		autoplay,
		popups,
		zoom: site.zoom,
		canZoomOut: site.zoom > ZOOM_MIN,
		canZoomIn: site.zoom < ZOOM_MAX,
		secure: chip.secure,
		securityLabel: chip.label,
		securityTitle: chip.title,
		code:
			open === null
				? null
				: {
						host: open.boost.host,
						css: open.code.css,
						js: scripts ? open.code.js : null,
						changed: open.code.css !== open.code.fromCss || open.code.js !== open.code.fromJs,
					},
	}
}

const SiteControlsNoDeps = SiteControlsDef.make({
	init: () => ({ browser: null, leaving: null, feedback: null, code: null }),
	update: {
		ChangedBrowserState: ($, { state }) => {
			// Open, or opened again mid-exit, which turns the exit around from wherever it got to.
			if (anchorOf(state) !== null) {
				const previous = activeTab($.model.browser)
				const current = activeTab(state)
				const sameVisit =
					anchorOf($.model.browser) !== null &&
					previous?.id === current?.id &&
					previous?.url === current?.url
				const before = $.model.browser?.overlay
				const shot = state.overlay?._tag === "SiteControls" ? state.overlay.screenshot : undefined
				if (sameVisit && shot && before?._tag === "SiteControls" && before.screenshot?.id !== shot.id)
					return $.evolve({ browser: state, leaving: null, feedback: shot.result }).run(
						WaitAfterFeedback.make({}),
					)
				return $.evolve({
					browser: state,
					leaving: null,
					feedback: sameVisit ? $.model.feedback : null,
				})
			}
			return anchorOf($.model.browser) === null
				? $.evolve({ browser: state })
				: $.evolve({ browser: state, leaving: $.model.browser }).run(
						waitForExit(SITE_EXIT_MS, SiteControlsMessage.CompletedWaitForExit()),
					)
		},
		PressedOutside: ($) => {
			if (anchorOf($.model.browser) !== null) return $.run(closeOverlay)
			// A press while it animates away is meant for the page: the exit ends now, so the next one lands.
			return $.model.leaving === null
				? $.model
				: $.evolve({ leaving: null, feedback: null }).run(finishExit)
		},
		CompletedWaitForExit: ($) =>
			// Opened again, it would start without the last visit's check.
			$.model.leaving === null ? $.model : $.evolve({ leaving: null, feedback: null }).run(finishExit),
		PressedEscape: ($) => $.run(closeOverlay),
		ClickedShare: ($, { x, y }) =>
			$.run(send(ShellCommand.cases.ShareSite.make({ x: Math.round(x), y: Math.round(y) }))),
		ClickedCopyLink: ($) =>
			$.evolve({ feedback: "CopiedLink" }).run(runAction("CopyUrl")).run(WaitAfterFeedback.make({})),
		ClickedScreenshot: ($) =>
			$.evolve({ feedback: null }).run(send(ShellCommand.cases.CaptureSite.make({}))),
		CompletedWaitAfterFeedback: ($) => $.evolve({ feedback: null }),
		ClickedDeveloperTools: ($) => $.run(runAction("OpenDevTools")).run(closeOverlay),
		ClickedExtension: ($, { id }) => {
			const anchor = anchorOf($.model.browser)
			return $.model.browser === null || anchor === null
				? $.model
				: $.run(
						send(
							ShellCommand.cases.ActivateExtension.make({
								id,
								profile: $.model.browser.activeProfileId,
								menu: false,
								anchor,
								alignment:
									$.model.browser.addressBar === "Sidebar" ? "bottom right" : "bottom left",
							}),
						),
					)
		},
		ClickedPinExtension: ($, { id }) =>
			$.run(send(ShellCommand.cases.ToggleExtensionPinned.make({ id }))),
		ClickedAddExtension: ($) =>
			$.run(send(ShellCommand.cases.OpenTab.make({ input: WEB_STORE_URL }))).run(closeOverlay),
		ClickedPermission: ($, { permission }) => {
			const site = $.model.browser?.site
			return site === null || site === undefined
				? $.model
				: $.run(
						send(
							ShellCommand.cases.SetSitePermission.make({
								permission,
								setting: nextPermissionSetting(site.permissions[permission]),
							}),
						),
					)
		},
		ClickedSound: ($) => $.run(send(ShellCommand.cases.ToggleSiteMuted.make({}))),
		ClickedEngine: ($) => {
			const trial = $.model.browser?.engineTrial
			return $.run(
				runAction(trial?.current === trial?.siteEngine ? "ToggleSiteEngine" : "OpenInOtherEngine"),
			)
		},
		ClickedDarkMode: ($) => $.run(send(ShellCommand.cases.ToggleSiteDarkMode.make({}))),
		ClickedSiteBlocking: ($) => $.run(send(ShellCommand.cases.ToggleSiteBlocking.make({}))),
		ClickedSiteAutoplay: ($, { policy }) => {
			const origin = $.model.browser?.site?.origin ?? null
			return origin === null
				? $.model
				: $.run(send(ShellCommand.cases.SetSiteAutoplay.make({ origin, policy })))
		},
		ClickedSitePopups: ($, { policy }) => {
			const origin = $.model.browser?.site?.origin ?? null
			return origin === null
				? $.model
				: $.run(send(ShellCommand.cases.SetSitePopups.make({ origin, policy })))
		},
		ClickedOpenBlockedPopup: ($, { id }) => $.run(send(ShellCommand.cases.OpenBlockedPopup.make({ id }))),
		ClickedAllowBlockedPopups: ($) => $.run(send(ShellCommand.cases.AllowBlockedPopups.make({}))),
		ClickedDismissBlockedPopups: ($) => $.run(send(ShellCommand.cases.DismissBlockedPopups.make({}))),
		ClickedZoomOut: ($) => $.run(send(ShellCommand.cases.ZoomSite.make({ direction: "Out" }))),
		ClickedZoomIn: ($) => $.run(send(ShellCommand.cases.ZoomSite.make({ direction: "In" }))),
		ClickedMore: ($, { x, y }) =>
			$.run(send(ShellCommand.cases.ShowSiteMenu.make({ x: Math.round(x), y: Math.round(y) }))),
		ClickedCreateBoost: ($) => $.run(send(ShellCommand.cases.CreateBoost.make({}))),
		ClickedBoostSwitch: ($) => {
			const save = saveBoost($.model, { enabled: !($.model.browser?.site?.boost?.enabled ?? false) })
			return save === null ? $.model : $.run(save)
		},
		// Picking a setting on a boost that is off turns it on, as that is what picking it asks to see.
		ClickedBoostFont: ($, { font }) => {
			const save = saveBoost($.model, { font, enabled: true })
			return save === null ? $.model : $.run(save)
		},
		ClickedZap: ($) => $.run(send(ShellCommand.cases.ZapElements.make({}))),
		ClickedRestoreZapped: ($) => {
			const save = saveBoost($.model, { zaps: [] })
			return save === null ? $.model : $.run(save)
		},
		ClickedEditCode: ($) => {
			const boost = $.model.browser?.site?.boost ?? null
			if (boost === null) return $.model
			// An edit left open for this boost comes back as it was.
			return $.model.code?.id === boost.id
				? $.model
				: $.evolve({
						code: {
							id: boost.id,
							css: boost.css,
							js: boost.js,
							fromCss: boost.css,
							fromJs: boost.js,
						},
					})
		},
		UpdatedBoostCss: ($, { value }) =>
			$.model.code === null ? $.model : $.evolve({ code: { ...$.model.code, css: value } }),
		UpdatedBoostJs: ($, { value }) =>
			$.model.code === null ? $.model : $.evolve({ code: { ...$.model.code, js: value } }),
		ClickedSaveCode: ($) => {
			const open = openCode($.model, $.model.browser?.site ?? null)
			if (open === null) return $.model
			const { css, js, fromCss, fromJs } = open.code
			// Only what was edited: CSS or JavaScript changed meanwhile elsewhere is kept.
			const cssChange: BoostChange = css === fromCss ? {} : { css }
			const change: BoostChange = js === fromJs ? cssChange : { ...cssChange, js }
			return $.evolve({ code: null }).run(
				send(ShellCommand.cases.ChangeBoost.make({ id: open.boost.id, change })),
			)
		},
		ClickedCloseCode: ($) => $.evolve({ code: null }),
		ClickedDeleteBoost: ($) => {
			const boost = $.model.browser?.site?.boost ?? null
			return boost === null
				? $.model
				: $.evolve({ code: null }).run(send(ShellCommand.cases.DeleteBoost.make({ id: boost.id })))
		},
	},
	subscriptions: ({ model }) => [
		Subscription.make(
			"browserState",
			Stream.unwrap(
				ShellBridge.useSync((bridge) => bridge.statesWhen((state) => anchorOf(state) !== null)),
			).pipe(Stream.map((state) => SiteControlsMessage.ChangedBrowserState({ state }))),
		),
		// A menu open over the popover (its "…") takes Escape for itself.
		anchorOf(model.browser) !== null &&
			model.browser?.menu === null &&
			HtmlSubscription.onDocument("keydown", ({ key }) =>
				key === "Escape" ? SiteControlsMessage.PressedEscape() : undefined,
			),
	],
	view: (h, model) =>
		h
			.extension(SiteControlsOverlay, viewProps(model))
			.on("dismiss", () => SiteControlsMessage.PressedOutside())
			.on("action", ({ id, x, y }) =>
				id === "share"
					? SiteControlsMessage.ClickedShare({ x, y })
					: id === "copy"
						? SiteControlsMessage.ClickedCopyLink()
						: id === "screenshot"
							? SiteControlsMessage.ClickedScreenshot()
							: SiteControlsMessage.ClickedDeveloperTools(),
			)
			.on("openBlockedPopup", ({ id }) =>
				SiteControlsMessage.ClickedOpenBlockedPopup({ id: BlockedPopupId.make(id) }),
			)
			.on("allowBlockedPopups", () => SiteControlsMessage.ClickedAllowBlockedPopups())
			.on("dismissBlockedPopups", () => SiteControlsMessage.ClickedDismissBlockedPopups())
			.on("clickExtension", ({ id }) => SiteControlsMessage.ClickedExtension({ id }))
			.on("pinExtension", ({ id }) => SiteControlsMessage.ClickedPinExtension({ id }))
			.on("addExtension", () => SiteControlsMessage.ClickedAddExtension())
			.on("setting", ({ id }) => {
				if (id === "blocking") return SiteControlsMessage.ClickedSiteBlocking()
				if (id === "sound") return SiteControlsMessage.ClickedSound()
				if (id === "darkMode") return SiteControlsMessage.ClickedDarkMode()
				if (id === "engine") return SiteControlsMessage.ClickedEngine()
				const name = id.slice("perm:".length)
				return isPermission(name)
					? SiteControlsMessage.ClickedPermission({ permission: name })
					: SiteControlsMessage.ClickedSound()
			})
			.on("setAutoplay", ({ policy }) => {
				const parsed =
					policy === null
						? null
						: AUTOPLAY_POLICIES.find((each) => each === policy) ?? null
				return SiteControlsMessage.ClickedSiteAutoplay({ policy: parsed })
			})
			.on("setPopups", ({ policy }) => {
				const parsed =
					policy === null ? null : POPUP_POLICIES.find((each) => each === policy) ?? null
				return SiteControlsMessage.ClickedSitePopups({ policy: parsed })
			})
			.on("zoomOut", () => SiteControlsMessage.ClickedZoomOut())
			.on("zoomIn", () => SiteControlsMessage.ClickedZoomIn())
			.on("more", ({ x, y }) => SiteControlsMessage.ClickedMore({ x, y }))
			.on("createBoost", () => SiteControlsMessage.ClickedCreateBoost())
			.on("toggleBoost", () => SiteControlsMessage.ClickedBoostSwitch())
			.on("pickBoostFont", ({ font }) =>
				isBoostFont(font)
					? SiteControlsMessage.ClickedBoostFont({ font })
					: SiteControlsMessage.ClickedBoostSwitch(),
			)
			.on("zap", () => SiteControlsMessage.ClickedZap())
			.on("restoreZapped", () => SiteControlsMessage.ClickedRestoreZapped())
			.on("editCode", () => SiteControlsMessage.ClickedEditCode())
			.on("updateCss", ({ value }) => SiteControlsMessage.UpdatedBoostCss({ value }))
			.on("updateJs", ({ value }) => SiteControlsMessage.UpdatedBoostJs({ value }))
			.on("saveCode", () => SiteControlsMessage.ClickedSaveCode())
			.on("closeCode", () => SiteControlsMessage.ClickedCloseCode())
			.on("deleteBoost", () => SiteControlsMessage.ClickedDeleteBoost()),
})

export const SiteControls = SiteControlsNoDeps.pipe(
	Component.provide(Layer.mergeAll(WaitAfterFeedback.layer, WaitForExit.layer, SendShellCommand.layer)),
)

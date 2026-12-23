/**
 * What floats on the web's site surface: the site controls with their boost section, the permission
 * and sign-in prompts under the address, Bark's own menus and the find bar.
 *
 * Visual tokens and styles are resolved declaratively from `BarkDesign.ts` across themes
 * `findBar`, `promptPopover`, `popovers`, `macPopovers`, and `macSettings`. Dynamic anchor/viewport
 * geometry (`hungBox`, `site-arrow`, `bark-menu`) and live state hooks stay here.
 */
import type { BrowserState } from "@bark/protocol"
import type { BrandedStyle } from "@mapletechlabs/tessera/style"
import { MENU_MARGIN, MENU_WIDTH } from "../menu-nav.ts"
import { isMac } from "../keys.ts"
import { addressAnchor } from "../top-bar.ts"
import {
	barkThemes,
	FIND_BAR_HEIGHT,
	FIND_BAR_WIDTH,
	findBarStyles,
	macPopoverStyles,
	macSettingsStyles,
	panelStyles,
	popoverStyles,
	promptPopoverStyles,
	resolveStyle,
} from "./BarkDesign.ts"
import type { Node } from "./Host.ts"
import { nativeStyle, type ShellStyle } from "./Styles.ts"
import { numberRow } from "./Wire.ts"

type Size = { width: number; height: number }
type Attrs = Record<string, string>

/** `.site-layer`'s `--site-width`, and the permission and sign-in prompts' (`.prompt-layer`). */
const SITE_WIDTH = 304
const PROMPT_WIDTH = 320
/** `--site-arrow-height`: how far the arrow stands over the panel. Its glyph is 36 by 15. */
const ARROW_HEIGHT = 14
const ARROW_WIDTH = 36
/** `.find-bar`: 340 by 44, 16 into the view the shell fits round it (`findBounds`). */
const FIND_BAR = { left: 16, top: 16, width: FIND_BAR_WIDTH, height: FIND_BAR_HEIGHT }
void FIND_BAR

/**
 * Where a panel hangs under the point its arrow starts from, as `.site-layer` places it: centred on
 * the point but 8 from the window's sides, 3 under the arrow's tip, and no taller than leaves 12 at
 * the window's foot. `arrow` is where the tip is, along the panel's own top edge.
 */
export const hungBox = (x: number, bottom: number, width: number, window: Size, rise = ARROW_HEIGHT) => {
	const left = Math.max(8, Math.min(x - width / 2, window.width - width - 8))
	const top = bottom + rise + 3
	return { left, top, maxHeight: Math.max(1, window.height - top - 12), arrow: x - left }
}

/** Where a popover hangs from: the point under its arrow's tip, and whether the arrow shows. */
type Hang = { readonly x: number; readonly bottom: number; readonly detached: boolean }

/**
 * Where a Little Arc's permission prompt hangs (`?view=little-prompt`): centred near the top of its view,
 * which lies over the page under the toolbar, with no arrow, since nothing in a Little Arc says what it
 * asks about.
 */
export const littlePromptHang = (width: number): Hang => ({
	x: width / 2,
	bottom: 8 - ARROW_HEIGHT - 3,
	detached: true,
})

const hangOf = (popover: Node, state: BrowserState, width: number): Hang => {
	const overlay = state.overlay
	if (popover.has("prompt-popover") || overlay?._tag !== "SiteControls") return addressAnchor(state, width)
	const { anchor } = overlay
	return { x: anchor.x + anchor.width / 2, bottom: anchor.y + anchor.height, detached: false }
}

// `input::placeholder` and `input::selection`, which every field of the web shares, and the caret
// in the field's own ink.
export const FIELD_INKS = {
	placeholderInk: "ink-muted",
	caret: "ink-text",
	selection: "ink-accent",
	selectionInk: "ink-palette",
}

type PopoverScope = "popovers" | "macPopovers" | "macSettings"
type RowState = "default" | "invalid" | "checked"

function popoverStyleForClass(
	name: string,
	scope: PopoverScope,
	rowState: RowState,
): BrandedStyle<"bark"> | undefined {
	const mac = scope === "macPopovers" || scope === "macSettings"
	switch (name) {
		case "site-popover":
			return panelStyles.sitePanel
		case "site-actions":
			return popoverStyles.siteActions
		case "site-action":
			return mac ? macPopoverStyles.siteAction : popoverStyles.siteAction
		case "site-scroll":
			return popoverStyles.siteScroll
		case "site-heading":
			return mac ? macPopoverStyles.siteHeading : popoverStyles.siteHeading
		case "site-extensions":
			return popoverStyles.siteExtensions
		case "site-tile":
			return popoverStyles.siteTile
		case "site-pin":
			return popoverStyles.sitePin
		case "site-row":
			return scope === "macSettings" ? macSettingsStyles.siteRow : popoverStyles.siteRow
		case "site-row-icon":
			return mac
				? macPopoverStyles.siteRowIcon({ state: rowState })
				: popoverStyles.siteRowIcon({ state: rowState })
		case "site-row-text":
			return scope === "macSettings" ? macSettingsStyles.siteRowText : popoverStyles.siteRowText
		case "site-row-title":
			return mac ? macPopoverStyles.siteRowTitle : popoverStyles.siteRowTitle
		case "site-row-state":
			return mac
				? macPopoverStyles.siteRowState({ invalid: rowState === "invalid" || undefined })
				: popoverStyles.siteRowState({ invalid: rowState === "invalid" || undefined })
		case "site-zoom":
			return popoverStyles.siteZoom
		case "site-round":
			return popoverStyles.siteRound
		case "site-footer":
			return popoverStyles.siteFooter
		case "site-secure":
			return mac ? macPopoverStyles.siteSecure : popoverStyles.siteSecure
		case "boost-heading":
			return popoverStyles.boostHeading
		case "boost-switch":
			return popoverStyles.boostSwitch
		case "boost-settings":
			return popoverStyles.boostSettings
		case "boost-setting":
			return popoverStyles.boostSetting
		case "boost-setting-label":
			return popoverStyles.boostSettingLabel
		case "boost-chips":
			return popoverStyles.boostChips
		case "boost-chip":
			return popoverStyles.boostChip
		case "boost-font":
			return popoverStyles.boostFont
		case "boost-row-button":
			return popoverStyles.boostRowButton
		case "boost-code":
			return popoverStyles.boostCode
		case "boost-code-header":
			return popoverStyles.boostCodeHeader
		case "boost-code-title":
			return popoverStyles.boostCodeTitle
		case "boost-code-label":
			return popoverStyles.boostCodeLabel
		case "boost-code-note":
			return popoverStyles.boostCodeNote
		case "boost-code-buttons":
			return popoverStyles.boostCodeButtons
		case "boost-text-button":
			return popoverStyles.boostTextButton
		case "boost-code-field":
			return popoverStyles.boostCodeField
		case "bark-menu":
			return panelStyles.menuPanel
		case "bark-menu-row":
			return popoverStyles.barkMenuRow
		case "bark-menu-check":
			return popoverStyles.barkMenuCheck
		case "bark-menu-label":
			return popoverStyles.barkMenuLabel
		case "bark-menu-header":
			return popoverStyles.barkMenuHeader
		case "bark-menu-rule":
			return popoverStyles.barkMenuRule
		default:
			return undefined
	}
}

// Non-Tessera HTML controls inside SiteControls / BarkMenu arrive with `Panels.ts` generic button/field attrs.
const CONTROLS = new Set(["button", "input", "textarea", "hr"])
const BOX = [
	"axis",
	"align",
	"justify",
	"gap",
	"width",
	"height",
	"radius",
	"fill",
	"fillEnd",
	"hover",
	"press",
	"shadow",
	"grow",
	...["padding", "margin"].flatMap((edge) =>
		["top", "right", "bottom", "left"].map((side) => edge + "-" + side),
	),
]

function glyphStyleFor(parent: Node, scope: PopoverScope): BrandedStyle<"bark"> | undefined {
	const mac = scope === "macPopovers" || scope === "macSettings"
	if (parent.has("site-action") || parent.has("site-row-icon")) {
		return mac ? macPopoverStyles.siteGlyph : popoverStyles.siteGlyph
	}
	if (parent.has("site-pin")) return popoverStyles.sitePinGlyph
	if (parent.has("bark-menu-check") || parent.has("bark-menu-row")) return popoverStyles.menuGlyph
	return undefined
}

// The face a font chip shows its sample in (`.font-*`); a text takes its parent's.
const FACES: readonly (readonly [name: string, face: Attrs])[] = [
	["font-serif", { family: "serif" }],
	["font-mono", { family: "mono", size: "13" }],
	["font-rounded", { family: "rounded" }],
	["font-original", { italic: "1", weight: "500" }],
]
const faceOf = (n: Node) => FACES.find(([name]) => n.has(name))?.[1]

const inPopover = (n: Node) => {
	for (let up = n.parent; up; up = up.parent) if (up.has("site-popover")) return true
	return false
}

const within = (n: Node, name: string) => {
	for (let up = n.parent, depth = 0; up && depth < 6; up = up.parent, depth++) if (up.has(name)) return up
	return undefined
}

const tsTag = (n: Node | undefined) => n?.attrs.get("data-ts")
const tsPart = (n: Node | undefined) => n?.attrs.get("data-ts-part")
const tsOption = (n: Node | undefined, name: string) => n?.attrs.get(`data-${name}`)

/** Whether `n` sits inside a Tessera popover (`findBar` or `promptPopover`). */
export const inTesseraPopover = (n: Node): boolean =>
	n.style?.themeName === "findBar" || n.style?.themeName === "promptPopover"

const surface: ShellStyle = { background: "sheet", shadow: "site" }

export function popoverStyle(
	n: Node,
	a: Attrs,
	{ width: w, height: h }: Size,
	state: BrowserState | null,
	/** Where the prompt hangs, when not from the main window's address bar. */
	promptHang?: Hang,
): void {
	const parent = n.parent
	const activeTheme = n.style?.themeName

	if (n.tag === "text") {
		if (parent?.has("boost-font")) Object.assign(a, faceOf(parent))
		if (parent?.has("site-row-state")) a.wrap = "1"
		if (
			parent?.has("prompt-frame") ||
			parent?.tsStyle === popoverStyles.promptFrame ||
			(activeTheme === "promptPopover" &&
				tsTag(parent) === "text" &&
				tsOption(parent, "tone") === "muted")
		)
			Object.assign(a, { wrap: "1", anywhere: "1" })
		return
	}

	const classes = n.style?.classes ?? []
	const has = (name: string) => classes.includes(name)
	const style = (s: ShellStyle) => Object.assign(a, nativeStyle(s, false))
	const disabled = n.attrs.has("disabled")

	// 1. Declarative Tessera Find Bar (`barkThemes.findBar`)
	if (activeTheme === "findBar") {
		const theme = barkThemes.findBar
		if (has("find-bar")) {
			Object.assign(a, resolveStyle(panelStyles.findBarBar, { theme }))
			return
		}
		const t = tsTag(n)
		const p = tsPart(n)
		if (t === "searchField") {
			Object.assign(a, resolveStyle(findBarStyles.searchField, { theme }))
			return
		}
		if (p === "icon" && tsTag(parent) === "searchField") {
			Object.assign(a, resolveStyle(findBarStyles.searchIcon, { theme }))
			return
		}
		if (p === "box" && tsTag(parent) === "searchField") {
			Object.assign(a, resolveStyle(findBarStyles.searchBox, { theme }))
			return
		}
		if (p === "input" && tsPart(parent) === "box") {
			Object.assign(a, resolveStyle(findBarStyles.searchInput, { theme }))
			return
		}
		if (tsOption(n, "ts-slot") === "trailing") {
			Object.assign(a, resolveStyle(findBarStyles.searchTrailing, { theme }))
			return
		}
		if (t === "banner") {
			Object.assign(a, resolveStyle(findBarStyles.banner, { theme }))
			return
		}
		if (p === "description" && tsTag(parent) === "banner") {
			Object.assign(a, resolveStyle(findBarStyles.bannerDescription, { theme }))
			return
		}
		if (t === "button") {
			Object.assign(
				a,
				resolveStyle(findBarStyles.button, { theme, states: disabled ? ["disabled"] : undefined }),
			)
			return
		}
		if (has("icon") && tsTag(parent) === "button") {
			const parentDisabled = parent?.attrs.has("disabled") === true
			Object.assign(
				a,
				resolveStyle(findBarStyles.buttonIcon, {
					theme,
					states: parentDisabled ? ["disabled"] : undefined,
				}),
			)
		}
		return
	}

	// 2. Declarative Tessera Permission & Sign-In Prompts (`barkThemes.promptPopover`)
	if (activeTheme === "promptPopover") {
		const theme = barkThemes.promptPopover
		if (has("site-popover") && state) {
			const hang = promptHang ?? hangOf(n, state, w)
			const box = hungBox(hang.x, hang.bottom, PROMPT_WIDTH, { width: w, height: h })
			style({ ...surface, width: PROMPT_WIDTH, radius: 18, inset: [16, 16, 16, 16] })
			Object.assign(a, {
				absolute: "1",
				left: String(box.left),
				top: String(box.top),
				maxHeight: String(box.maxHeight),
				panel: "1",
				pivot: numberRow("pivot", [box.arrow / PROMPT_WIDTH, 0]),
				rise: String(ARROW_HEIGHT),
			})
			return
		}
		if (has("site-arrow") && parent && state) {
			const hang = promptHang ?? hangOf(parent, state, w)
			if (hang.detached) a.hidden = "1"
			Object.assign(a, {
				absolute: "1",
				left: String(
					hungBox(hang.x, hang.bottom, PROMPT_WIDTH, { width: w, height: h }).arrow -
						ARROW_WIDTH / 2,
				),
				top: String(-ARROW_HEIGHT),
				width: String(ARROW_WIDTH),
				height: String(ARROW_HEIGHT + 1),
				glyph: "site-arrow",
				color: "sheet",
				line: "rule",
				inert: "1",
			})
			return
		}
		if (n.tsStyle !== undefined) {
			Object.assign(a, resolveStyle(n.tsStyle, { theme }))
			if (n.tsStyle === popoverStyles.promptButtons) a.columns = String(Math.max(1, n.children.length))
			return
		}
		const t = tsTag(n)
		const p = tsPart(n)
		if (t === "stack") {
			Object.assign(a, { axis: "column", gap: "0" })
			return
		}
		if (t === "frame" && tsOption(n, "surface") === "tile") {
			Object.assign(a, resolveStyle(promptPopoverStyles.frame, { theme }))
			return
		}
		if (has("icon") && parent?.attrs.has("data-ext") && tsTag(parent?.parent) === "frame") {
			a.width = a.height = "18"
			return
		}
		if (t === "text" && tsOption(n, "strong") !== undefined) {
			a.weight = "700"
			return
		}
		if (t === "button") {
			const variant = tsOption(n, "variant") === "secondary" ? "secondary" : "primary"
			Object.assign(
				a,
				resolveStyle(promptPopoverStyles.button({ variant }), {
					theme,
					states: disabled ? ["disabled"] : undefined,
				}),
			)
			return
		}
		if (t === "textField") {
			Object.assign(a, resolveStyle(promptPopoverStyles.textField, { theme }))
			return
		}
		if (p === "label" && tsTag(parent) === "textField") {
			Object.assign(a, resolveStyle(promptPopoverStyles.textFieldLabel, { theme }))
			return
		}
		if (p === "input" && tsTag(parent) === "textField") {
			Object.assign(a, resolveStyle(promptPopoverStyles.textFieldInput, { theme }))
		}
		return
	}

	// 3. Non-Tessera HTML popovers (SiteControls, Boost, BarkMenu) — backed by `BarkDesign` styles
	if (activeTheme !== undefined) return
	let rowState: RowState = "default"
	if (has("site-row-icon") || has("site-row-state")) {
		const row = within(n, "site-row")
		if (row?.has("blocked")) rowState = "invalid"
		else if (row?.has("on")) rowState = "checked"
	}
	const mac = isMac(state)
	const section = parent?.has("site-settings") || parent?.parent?.has("site-settings")
	const scope: PopoverScope = !mac ? "popovers" : section ? "macSettings" : "macPopovers"
	const scopeTheme = barkThemes[scope]
	let mine = false
	for (const name of classes) {
		const resolved = popoverStyleForClass(name, scope, rowState)
		if (resolved === undefined) continue
		if (!mine && CONTROLS.has(n.tag)) for (const key of BOX) delete a[key]
		mine = true
		Object.assign(
			a,
			resolveStyle(resolved, {
				theme: scopeTheme,
				states: disabled ? ["disabled"] : undefined,
			}),
		)
	}
	if (has("site-actions")) a.columns = String(n.children.length)
	if (n.tag === "button" && !has("site-row") && inPopover(n) && a.focusRing === undefined)
		a.focusRing = numberRow("focusRing", [2, 2], "focus")

	if (has("site-popover") && state) {
		if (has("link-gate-popover")) {
			const width = Math.min(420, Math.max(300, w - 16))
			const left = Math.max(8, Math.round((w - width) / 2))
			const top = Math.max(24, Math.round(h / 4.5))
			const maxHeight = Math.max(1, h - top - 16)
			style({ width, inset: [20, 20, 18, 20], radius: 18 })
			Object.assign(a, {
				absolute: "1",
				left: String(left),
				top: String(top),
				maxHeight: String(maxHeight),
				panel: "1",
			})
		} else {
			const hang = hangOf(n, state, w)
			// A solid SVG arrow cannot join the edge of AppKit glass. Keep the same
			// anchor and bring the panel up to a six-point gap beneath the button.
			const rise = mac ? 3 : ARROW_HEIGHT
			const box = hungBox(hang.x, hang.bottom, SITE_WIDTH, { width: w, height: h }, rise)
			style({ width: SITE_WIDTH, inset: [14, 14, 12, 14] })
			Object.assign(a, {
				absolute: "1",
				left: String(box.left),
				top: String(box.top),
				maxHeight: String(box.maxHeight),
				panel: "1",
				pivot: numberRow("pivot", [box.arrow / SITE_WIDTH, 0]),
				rise: String(rise),
			})
		}
	}
	if (has("link-gate-header")) style({ layout: "row", align: "center", gap: 10 })
	if (has("link-gate-icon"))
		style({
			align: "center",
			justify: "center",
			width: 34,
			height: 34,
			radius: 10,
			background: "tile",
			foreground: "text",
		})
	if (has("link-gate-head-text")) {
		style({ gap: 1 })
		a.grow = "1"
	}
	if (has("link-gate-source")) style({ size: 11.5, weight: 550, foreground: "muted" })
	if (has("link-gate-host")) style({ size: 15, weight: 650, foreground: "text" })
	if (has("link-gate-url"))
		style({
			margin: [10, 0, 14, 0],
			inset: [8, 11, 8, 11],
			radius: 10,
			background: "well",
			foreground: "muted",
			size: 11.5,
			leading: 1.4,
		})
	if (has("link-gate-section")) style({ gap: 7, margin: [0, 0, 14, 0] })
	if (has("link-gate-label")) style({ size: 11.5, weight: 600, foreground: "muted" })
	if (has("link-gate-profiles") || has("link-gate-toggle")) {
		style({ layout: "row", align: "center", gap: 6 })
		a.flexWrap = "1"
	}
	if (has("link-gate-segmented"))
		style({
			layout: "row",
			align: "center",
			gap: 2,
			inset: [3, 3, 3, 3],
			radius: 10,
			background: "well",
		})
	if (has("link-gate-seg")) {
		style({
			layout: "row",
			align: "center",
			justify: "center",
			height: 28,
			radius: 7,
			foreground: "muted",
			hover: "tile-hover",
			size: 12,
			weight: 550,
		})
		a.grow = "1"
		a.pressScale = "0.98"
		if (has("selected")) {
			Object.assign(a, { fill: "tile", color: "text" })
			delete a.hover
		}
	}
	if (has("link-gate-pill")) {
		style({
			layout: "row",
			align: "center",
			justify: "center",
			gap: 6,
			height: 29,
			inset: [0, 11, 0, 11],
			radius: 8,
			background: "tile",
			hover: "tile-hover",
			foreground: "text",
			size: 12,
			weight: 550,
		})
		a.pressScale = "0.97"
		if (has("selected")) {
			Object.assign(a, { fill: "on", color: "on-glyph" })
			delete a.hover
		}
	}
	if (has("link-gate-key")) {
		style({
			align: "center",
			justify: "center",
			width: 16,
			height: 16,
			radius: 4,
			background: "well",
			foreground: "muted",
			size: 10,
			weight: 650,
			numeric: "tabular",
		})
		if (has("selected")) Object.assign(a, { fill: "well", color: "on-glyph" })
	}
	if (has("link-gate-pattern-wrap")) style({ gap: 5, margin: [2, 0, 0, 0] })
	if (has("link-gate-input"))
		style({
			height: 32,
			inset: [0, 10, 0, 10],
			radius: 8,
			background: "well",
			foreground: "text",
			size: 12,
			weight: 500,
		})
	if (has("link-gate-hint"))
		style({ size: 11, foreground: has("invalid") ? "accent" : "muted", inset: [0, 2, 0, 2] })
	if (has("link-gate-divider")) style({ height: 1, background: "well", margin: [2, 0, 12, 0] })
	if (has("link-gate-actions")) style({ layout: "row", align: "center", gap: 8 })
	if (has("link-gate-block")) {
		style({ height: 34, radius: 10 })
		a.grow = "1"
	}
	if (has("link-gate-open")) {
		style({ height: 34, radius: 10 })
		a.grow = "2"
	}
	if (has("site-arrow") && parent && state) {
		const hang = hangOf(parent, state, w)
		if (mac || hang.detached) a.hidden = "1"
		Object.assign(a, {
			absolute: "1",
			left: String(
				hungBox(hang.x, hang.bottom, SITE_WIDTH, { width: w, height: h }).arrow - ARROW_WIDTH / 2,
			),
			top: String(-ARROW_HEIGHT),
			width: String(ARROW_WIDTH),
			height: String(ARROW_HEIGHT + 1),
			glyph: "site-arrow",
			color: "sheet",
			line: "rule",
			inert: "1",
		})
	}
	if (has("site-action")) {
		const tip = n.attrs.get("data-tip")
		if (tip !== undefined) a.title = tip
		if (has("done")) {
			a.color = "ink-accent"
			if (tip !== undefined) a.hint = tip
		}
	}
	if (n.tag === "section" && parent?.has("site-scroll"))
		a.enter = String([25, 50][parent.children.indexOf(n)] ?? 0)
	if (has("site-extension")) a.hoverGroup = "1"
	if (has("site-pin") && !has("pinned")) a.reveal = "0.5"
	if (n.tag === "img" && parent?.has("site-tile")) style({ width: 20, height: 20 })
	if (has("site-row") && n.tag === "button" && !disabled) a.hover = "tile"
	if (has("site-autoplay")) {
		style({ gap: 4, inset: [0, 0, 6, 0] })
		if (has("disabled")) a.opacity = "0.45"
	}
	if (has("site-autoplay-choices")) {
		style({ gap: 3, inset: [3, 3, 3, 3], radius: 11, background: "well" })
		a.columns = has("site-popups-choices") ? "2" : "3"
	}
	if (has("site-blocked-popups")) {
		style({ gap: 6, inset: [8, 8, 8, 8], radius: 12, background: "well" })
		Object.assign(a, { fill: "blocked@0.1", ring: "blocked@0.24", ringWidth: "1" })
	}
	if (has("site-blocked-popups-head")) style({ layout: "row", align: "center", justify: "between", gap: 8 })
	if (has("site-heading") && parent?.has("site-blocked-popups-head"))
		Object.assign(a, { "margin-top": "0", "margin-bottom": "0", color: "blocked" })
	if (has("site-blocked-popups-dismiss"))
		style({
			align: "center",
			justify: "center",
			height: 20,
			inset: [0, 6, 0, 6],
			radius: 6,
			size: 11,
			weight: 550,
			foreground: "muted",
			hover: "tile",
			hoverForeground: "text",
		})
	if (has("site-blocked-popups-list")) {
		style({ gap: 3 })
		Object.assign(a, { maxHeight: "132", scroll: "1" })
	}
	if (has("site-blocked-popup-item"))
		style({
			layout: "row",
			align: "center",
			gap: 6,
			inset: [6, 8, 6, 8],
			radius: 8,
			background: "tile",
			hover: "tile-hover",
			size: 12,
			foreground: "text",
		})
	if (has("site-blocked-popup-url")) {
		style({ expand: true })
		Object.assign(a, { line: "1", shrink: "1" })
	}
	if (has("site-blocked-popup-count")) style({ size: 11, foreground: "muted", numeric: "tabular" })
	if (has("site-blocked-popup-open")) style({ size: 11, weight: 600, foreground: "on" })
	if (has("site-blocked-popups-allow"))
		style({
			align: "center",
			justify: "center",
			inset: [6, 8, 6, 8],
			radius: 8,
			background: "tile",
			hover: "on",
			hoverForeground: "on-glyph",
			size: 12,
			weight: 560,
			foreground: "text",
		})
	if (has("site-autoplay-choice")) {
		style({
			align: "center",
			justify: "center",
			height: 30,
			inset: [0, 6, 0, 6],
			radius: 8.5,
			size: 12,
			weight: 550,
			tracking: -0.12,
			foreground: "muted",
			hover: "tile",
		})
		a.pressScale = "0.96"
		if (disabled) a.opacity = "0.45"
		if (has("inherited"))
			Object.assign(a, { fill: "tile", color: "ink-text", ring: "ink-line", ringWidth: "1" })
		else if (has("chosen")) {
			Object.assign(
				a,
				has("blocked")
					? {
							fill: "blocked@0.18",
							color: "blocked",
							ring: "blocked@0.32",
							ringWidth: "1",
							weight: "620",
						}
					: { fill: "on", color: "on-glyph", weight: "620" },
			)
			delete a.hover
		}
	}
	if (has("site-secure") && has("insecure")) Object.assign(a, { fill: "blocked@0.14", color: "blocked" })

	if (has("boost-switch")) {
		const on = has("on")
		Object.assign(a, {
			switch: on ? "on" : "off",
			switchSize: "36 22 3",
			switchTrack: "well",
			switchOn: "on",
			switchKnob: on ? "on-glyph" : "sheet",
		})
	}
	if (has("boost-settings") && has("off")) a.opacity = "0.5"
	if (has("boost-chip") && has("chosen")) {
		Object.assign(a, { fill: "on", color: "on-glyph" })
		delete a.hover
	}
	if (has("boost-font")) Object.assign(a, faceOf(n))
	if (has("boost-text-button")) {
		if (has("danger")) a.color = "blocked"
		if (has("primary")) {
			Object.assign(a, { fill: "on", color: "on-glyph" })
			delete a.hover
		}
	}

	if (has("bark-menu")) {
		const top = Number(n.attrs.get("data-top"))
		style({
			width: MENU_WIDTH,
			height: Number(n.attrs.get("data-height")),
			padding: 5,
			radius: 12,
		})
		Object.assign(a, {
			absolute: "1",
			left: n.attrs.get("data-left") ?? "0",
			top: String(top),
			maxHeight: String(Math.max(1, h - top - MENU_MARGIN)),
			panel: "1",
			scroll: "1",
			gap: "0",
		})
	}
	if (has("bark-menu-row") && has("highlighted") && !disabled) a.fill = "tile-hover"
	if (has("icon-chevron-right") && parent?.has("bark-menu-row")) a.opacity = "0.6"

	if (has("icon") && parent) {
		if (parent.has("site-tile") && !parent.attrs.has("disabled")) a.hoverColor = "ink-text"
		const glyph = glyphStyleFor(parent, scope)
		if (glyph) Object.assign(a, resolveStyle(glyph, { theme: scopeTheme }))
		if (parent.has("site-pin")) a.turn = "35"
	}
}

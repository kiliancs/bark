/**
 * Settings ▸ Extensions, Privacy and About (`Settings.ts`): the parts those sections add to the ones
 * every section is made of (`rune/Settings.ts`), from the `.mod-*`, `.settings-store*`,
 * `.settings-popular*`, `.settings-about*` and `.settings-clear-foot` rules. They come after the shared
 * recipes, as those rules come after `.settings-*` in the stylesheet.
 */
import type { Node } from "./Host.ts"
import { BOX, CARD, settingsFrame, SIDES } from "./Settings.ts"
import { nativeStyle, type ShellStyle } from "./Styles.ts"

type Size = { width: number; height: number }
type Attributes = Record<string, string>

const part = (style: ShellStyle, extra: Attributes = {}): Attributes => ({
	...nativeStyle(style, false),
	...extra,
})

// `.mod-tabs, .mod-section-line, .mod-companion`: two ends of a line that wraps when they do not fit.
const line: ShellStyle = { layout: "row", justify: "between", gap: 10 }
// `.mod-custom, .mod-back, .mod-source, .mod-access, .mod-command`: a glyph and its words.
const labelled: ShellStyle = { layout: "row", gap: 7 }
// `.mod-access, .mod-command, .mod-site`.
const note: ShellStyle = { foreground: "muted", size: 12, leading: 1.5 }

const recipes = new Map<string, Attributes>(
	Object.entries({
		"mod-tabs": part({ ...line, margin: [0, 0, 14, 0] }, { flexWrap: "1" }),
		"mod-section-line": part(
			{ ...line, margin: [0, 0, 8, 0], foreground: "muted", size: 11.5 },
			{ flexWrap: "1" },
		),
		"mod-companion": part(
			{ ...line, margin: [0, 0, 14, 0], inset: [12, 14, 12, 14], radius: 10, background: "key" },
			{ flexWrap: "1" },
		),
		"mod-custom": part(labelled),
		"mod-source": part(labelled),
		"mod-back": part({ ...labelled, margin: [0, 0, 10, -8] }),
		// `margin: 0 0 17px`, where the field it is has one above it.
		"mod-search": part({ margin: [0, 0, 17, 0], inset: [4, 6, 4, 12] }, { "margin-top": "0" }),
		"mod-catalog": part({ gap: 8 }),
		"mod-listing": part(
			{
				layout: "row",
				gap: 10,
				inset: [10, 11, 9, 13],
				radius: 12,
				background: "key",
				foreground: "text",
			},
			{
				align: "flex-start",
				hoverFill: "ink-hover",
				pressFill: "ink-pressed",
				focusRing: "2 1 ink-accent",
			},
		),
		"mod-copy": part({ gap: 2, expand: true }),
		"mod-name": part({ size: 13, weight: 600, leading: 18 / 13 }),
		"mod-listing-action": part({
			width: 23,
			height: 23,
			radius: 11.5,
			align: "center",
			justify: "center",
			margin: [-2, 0, 0, 0],
			background: "card",
			foreground: "text",
		}),
		// The card's own border is a pixel of its padding.
		"mod-detail": part({ gap: 14, padding: 19 }, { align: "flex-start" }),
		"mod-description": part({ size: 13, weight: 500, leading: 1.55 }, { width: "100%" }),
		"mod-site": part(note, { width: "100%" }),
		"mod-access": part(
			{ ...labelled, ...note, inset: [14, 0, 0, 0] },
			{ ruleTop: "ink-line", width: "100%" },
		),
		"mod-command": part({ ...labelled, ...note }),
		"mod-editor": part({ gap: 10, padding: 13 }),
		"mod-empty": part({ gap: 12, align: "center" }),
		"mod-surfaces": part({ layout: "row", gap: 4, margin: [3, 0, 0, 0] }, { flexWrap: "1" }),
		"mod-surface": part(
			{
				layout: "row",
				gap: 3,
				inset: [2, 6, 2, 6],
				radius: 6,
				background: "key",
				foreground: "muted",
				size: 11,
			},
			{ minHeight: "23", hoverFill: "ink-hover", focusRing: "2 2 ink-muted" },
		),
		"settings-store": part({ margin: [0, 0, 24, 0], padding: 17 }),
		"settings-store-head": part({ layout: "row", gap: 14 }),
		"settings-store-text": part({ gap: 2, expand: true }),
		"settings-store-title": part({ size: 15, weight: 650 }),
		"settings-popular-grid": part({ gap: 8 }),
		"settings-popular": part({ layout: "row", gap: 10, padding: 13 }),
		"settings-clear-foot": part({ layout: "row", gap: 12 }),
		"settings-about": part({ layout: "row", gap: 14, margin: [0, 0, 20, 0] }),
		// `--cedar` under the mark, in the theme's hue.
		"settings-about-mark": part(
			{ width: 48, height: 48, radius: 12, align: "center", justify: "center" },
			{ fill: "cedar", color: "#ffffff" },
		),
		"settings-about-text": part({ gap: 2 }),
		"settings-about-name": part({ size: 16, weight: 650 }),
		"settings-routing-form": part({ gap: 10, padding: 13 }, { ruleTop: "ink-line" }),
		"settings-routing-fields": part({ layout: "row", gap: 8 }),
		"settings-routing-field": part({ expand: true }, { "margin-top": "0" }),
		"settings-routing-controls": part({ layout: "row", gap: 8, align: "center" }, { flexWrap: "1" }),
		"settings-routing-check": part({ layout: "row", gap: 6, align: "center", size: 12 }),
		"settings-routing-tester": part({ gap: 8, padding: 13 }, { ruleTop: "ink-line" }),
		"settings-routing-test-result": part({
			layout: "row",
			gap: 14,
			size: 12,
			foreground: "muted",
		}),
	}),
)

/** `repeat(auto-fill, minmax(<least>px, 1fr))` with an 8px gap: how many columns fit `width`. */
const columnsOf = (width: number, least: number) => Math.max(1, Math.floor((width + 8) / (least + 8)))

const settingsOf = (n: Node) => {
	for (let at: Node | undefined = n; at; at = at.parent) if (at.has("settings-content")) return at
	return undefined
}

/** What a part of these sections looks like. `a` already holds what the shared recipes gave it. */
export function pageStyle(n: Node, a: Attributes, { width: w, height: h }: Size) {
	if (!settingsOf(n)) return
	const classes = n.style?.classes ?? []
	const has = (name: string) => classes.includes(name)
	const inside = (name: string) => n.parent?.has(name) === true
	const within = (name: string) => {
		for (let at = n.parent; at && !at.has("settings-content"); at = at.parent)
			if (at.has(name)) return true
		return false
	}
	const set = (extra: Attributes) => Object.assign(a, extra)
	const style = (s: ShellStyle) => set(nativeStyle(s, false))
	if (n.tag === "text") {
		// `overflow-wrap: anywhere` on what a mod says about itself, which may be one long address.
		if (n.parent?.parent?.has("mod-access") || inside("mod-name")) a.wrap = "1"
		if (n.parent?.parent?.has("mod-access")) a.anywhere = "1"
		// `.mod-description { text-wrap: pretty }`.
		if (inside("mod-description")) a.pretty = "wrap"
		if (inside("mod-empty") || n.parent?.parent?.has("mod-empty")) a.centerText = "1"
		return
	}
	const frame = settingsFrame(w, h)

	const named = classes.filter((name) => recipes.has(name))
	// A part that is a button of its own kind starts from nothing, not from the shared button.
	if (n.tag === "button" && (has("mod-listing") || has("mod-surface"))) {
		for (const key of [...BOX, "shadow", "pressScale"]) delete a[key]
		for (const side of SIDES) delete a["padding-" + side]
	}
	for (const name of named) Object.assign(a, recipes.get(name))

	// `.settings-card, .settings-popular, .settings-store`: the same bordered card.
	if (has("settings-store") || has("settings-popular")) {
		style({ radius: 15 })
		set(CARD)
	}

	// The store's two pages and the installed mods are blocks: nothing between their parts but margins.
	if (has("mod-settings")) {
		delete a.gap
		// A button in a block is as wide as its words. The card under it still fills the line.
		if (n.children.some((child) => child.has("mod-back"))) a.align = "flex-start"
	}
	if (has("mod-detail")) a.width = "100%"
	if (has("settings-store-head") && inside("mod-detail")) a.width = "100%"
	if (has("settings-segment") && n.parent?.parent?.has("mod-tabs"))
		style({ height: 28, inset: [0, 12, 0, 12], numeric: "tabular" })
	if (has("settings-group-title") && inside("mod-section-line")) {
		style({ size: 12, foreground: "text" })
		set({ "margin-bottom": "0", tracking: "-0.18" })
	}
	if (has("mod-catalog")) {
		// `repeat(auto-fit, …)`: empty columns give their room to the listings there are.
		const listings = n.children.filter((child) => child.has("mod-listing")).length
		a.columns = String(Math.max(1, Math.min(columnsOf(frame.content, 224), listings)))
	}
	if (has("settings-tile") && inside("mod-listing")) style({ width: 34, height: 34, radius: 10 })
	if (has("icon") && n.parent?.has("settings-tile") && n.parent.parent?.has("mod-listing"))
		set({ width: "20", height: "20" })
	if (has("mod-copy")) a.shrink = "1"
	if (has("mod-listing-action") && has("installed")) {
		delete a.fill
		a.color = "ink-muted"
	}
	// `.mod-listing:hover .mod-listing-action:not(.installed)`: the palette on the accent, which is light
	// on a dark theme.
	if (has("mod-listing-action") && !has("installed")) a.groupFill = "ink-accent"
	if (has("icon") && inside("mod-listing-action") && !n.parent?.has("installed"))
		a.hoverColor = "ink-palette"
	if (
		has("icon") &&
		!inside("settings-tile") &&
		(inside("mod-custom") || inside("mod-back") || inside("mod-listing-action") || within("mod-detail"))
	)
		set({ width: "15", height: "15" })
	if (n.attrs.get("role") === "status" && inside("mod-access")) set({ grow: "1", shrink: "1" })
	if (has("settings-store-field") && inside("mod-site")) a["margin-top"] = "5"
	if (n.tag === "textarea" && inside("mod-editor")) {
		// `.boost-code-field` has drawn it. Here it is taller, and a card.
		style({ height: 198, background: "card" })
		// A field here is as tall as its text. What does not fit is cut off at its edge.
		a.clip = "1"
	}
	if (has("settings-row-control") && inside("mod-editor")) a.justify = "end"
	if (has("icon") && inside("mod-empty")) set({ width: "30", height: "30" })
	if (has("mod-surface") && n.attrs.get("aria-pressed") === "true")
		style({ background: "card", foreground: "text" })
	if (has("icon") && inside("mod-surface")) {
		set({ width: "12", height: "12" })
		// `visibility: hidden`: a surface that is off keeps the room of its tick.
		if (n.parent?.attrs.get("aria-pressed") !== "true") a.opacity = "0"
	}
	if (has("settings-popular-grid")) a.columns = String(columnsOf(frame.content, 230))
	// `.settings-clear-foot > :last-child { margin-left: auto }`: the button stays at the far end.
	if (has("settings-clear-foot"))
		set({ align: "center", justify: n.children.length > 1 ? "between" : "end" })
	// What it will clear gives way to the two buttons beside it, and wraps.
	if (has("settings-row-detail") && inside("settings-clear-foot")) a.shrink = "1"
	if (has("mark") && inside("settings-about-mark")) set({ width: "34", height: "34", color: "#ffffff" })
}

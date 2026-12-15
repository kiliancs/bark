/**
 * Emulates CSS `:visited` link styling in Electron pages (`media-preload.ts`).
 *
 * Electron embeds Chromium's `content/` module without `chrome/`'s `components/visitedlink`
 * (`VisitedLinkWriter` / `VisitedLinkReader`), so Blink never matches `:visited`. This module:
 *  1. Normalizes and matches `http:`/`https:` URLs against the active profile's browsing history.
 *  2. Marks visited `<a>`/`<area>` elements with `data-bark-visited`.
 *  3. Mirrors `:visited` rules from same-origin and cross-origin stylesheets onto `[data-bark-visited]`
 *     (keeping only the privacy-safe color properties browsers allow on `:visited`), plus a user-origin
 *     fallback (`VisitedText`) that applies only when the page itself does not style links.
 *
 * Uses structural DOM interfaces without `effect` or `electron` imports so the sandboxed preload can
 * bundle it and Vitest can unit-test it directly in Node.
 */

export const VISITED_ATTRIBUTE = "data-bark-visited"

/**
 * User-origin fallback matching Blink's UA `:visited` color (`VisitedText` adapts to light/dark
 * `color-scheme`). Because it is injected with `cssOrigin: "user"`, any author rule on `a` beats it,
 * while on unstyled pages it beats Blink's UA `LinkText`.
 */
export const VISITED_UA_CSS = `a[href][${VISITED_ATTRIBUTE}], area[href][${VISITED_ATTRIBUTE}] { color: VisitedText; }`

/** CSS properties that browsers permit `:visited` rules to alter (MDN Privacy and `:visited`). */
const VISITED_ALLOWED_PROPERTIES = [
	"color",
	"background-color",
	"border-top-color",
	"border-right-color",
	"border-bottom-color",
	"border-left-color",
	"border-block-start-color",
	"border-block-end-color",
	"border-inline-start-color",
	"border-inline-end-color",
	"column-rule-color",
	"outline-color",
	"text-decoration-color",
	"text-emphasis-color",
	"caret-color",
	"fill",
	"stroke",
] as const

const isHttpUrl = (url: string): boolean => /^https?:\/\//i.test(url)

/**
 * Canonical lookup key for a visited web URL, or `null` for non-HTTP(S) / unparseable URLs.
 * Treats `http:` and `https:` equivalently and ignores a trailing slash on non-root paths so links
 * that 301-redirect from `http://` to `https://` or `/post` to `/post/` still render as visited,
 * while keeping query parameters and `#hash` fragments distinct.
 */
export const visitedLinkKey = (raw: string): string | null => {
	if (!isHttpUrl(raw)) return null
	let parsed: URL
	try {
		parsed = new URL(raw)
	} catch {
		return null
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
	const pathname =
		parsed.pathname.length > 1 && parsed.pathname.endsWith("/")
			? parsed.pathname.slice(0, -1)
			: parsed.pathname
	const auth =
		parsed.username !== "" || parsed.password !== ""
			? `${parsed.username}${parsed.password !== "" ? `:${parsed.password}` : ""}@`
			: ""
	const hash = parsed.hash !== "" ? parsed.hash : raw.endsWith("#") ? "#" : ""
	return `https://${auth}${parsed.host}${pathname}${parsed.search}${hash}`
}

/** Builds a lookup set of canonical keys from a profile's history URLs. */
export const visitedKeySet = (urls: ReadonlyArray<string>): ReadonlySet<string> => {
	const keys = new Set<string>()
	for (const url of urls) {
		const key = visitedLinkKey(url)
		if (key !== null) keys.add(key)
	}
	return keys
}

/** Returns the unique candidate URLs whose canonical key is present in `visitedKeys`. */
export const filterVisitedUrls = (
	candidates: ReadonlyArray<string>,
	visitedKeys: ReadonlySet<string>,
): ReadonlyArray<string> => {
	if (candidates.length === 0 || visitedKeys.size === 0) return []
	const matched: Array<string> = []
	const seen = new Set<string>()
	for (const url of candidates) {
		if (seen.has(url)) continue
		seen.add(url)
		const key = visitedLinkKey(url)
		if (key !== null && visitedKeys.has(key)) matched.push(url)
	}
	return matched
}

/** Splits a CSS selector list on top-level commas, respecting `(...)`, `[...]`, and quoted strings. */
const splitSelectorList = (selectorText: string): ReadonlyArray<string> => {
	const parts: Array<string> = []
	let start = 0
	let parenDepth = 0
	let bracketDepth = 0
	let quote: string | null = null
	let escaped = false
	for (let i = 0; i < selectorText.length; i += 1) {
		const ch = selectorText[i]
		if (escaped) {
			escaped = false
			continue
		}
		if (ch === "\\") {
			escaped = true
			continue
		}
		if (quote !== null) {
			if (ch === quote) quote = null
			continue
		}
		if (ch === '"' || ch === "'") {
			quote = ch
		} else if (ch === "(") {
			parenDepth += 1
		} else if (ch === ")") {
			if (parenDepth > 0) parenDepth -= 1
		} else if (ch === "[") {
			bracketDepth += 1
		} else if (ch === "]") {
			if (bracketDepth > 0) bracketDepth -= 1
		} else if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
			parts.push(selectorText.slice(start, i).trim())
			start = i + 1
		}
	}
	parts.push(selectorText.slice(start).trim())
	return parts.filter((part) => part !== "")
}

const isIdentChar = (ch: string | undefined): boolean => ch !== undefined && /[A-Za-z0-9_-]/.test(ch)

/**
 * Replaces `:visited` pseudo-classes in a single selector with `[data-bark-visited]`, ignoring
 * `:visited` inside strings, attribute values, or longer identifiers like `:visited-foo`.
 * Returns `null` if the selector contains no `:visited` pseudo-class.
 */
const rewriteSingleSelector = (selector: string): string | null => {
	let out = ""
	let changed = false
	let bracketDepth = 0
	let quote: string | null = null
	let escaped = false
	let i = 0
	while (i < selector.length) {
		const ch = selector[i]
		if (escaped) {
			out += ch
			escaped = false
			i += 1
			continue
		}
		if (ch === "\\") {
			out += ch
			escaped = true
			i += 1
			continue
		}
		if (quote !== null) {
			out += ch
			if (ch === quote) quote = null
			i += 1
			continue
		}
		if (ch === '"' || ch === "'") {
			quote = ch
			out += ch
			i += 1
			continue
		}
		if (ch === "[") {
			bracketDepth += 1
			out += ch
			i += 1
			continue
		}
		if (ch === "]") {
			if (bracketDepth > 0) bracketDepth -= 1
			out += ch
			i += 1
			continue
		}
		if (
			bracketDepth === 0 &&
			ch === ":" &&
			selector[i - 1] !== ":" &&
			selector.slice(i + 1, i + 8).toLowerCase() === "visited" &&
			!isIdentChar(selector[i + 8])
		) {
			// webFrame.insertCSS author sheets sit earlier in Blink's cascade than the document's own
			// stylesheets; repeating the attribute selector gives mirrored `:visited` rules higher
			// specificity than equal-specificity `:link` rules (e.g. `a:link` + `a:visited`).
			out += `[${VISITED_ATTRIBUTE}][${VISITED_ATTRIBUTE}]`
			changed = true
			i += 8
			continue
		}
		out += ch
		i += 1
	}
	return changed ? out : null
}

/**
 * Keeps only the selectors in a comma-separated list that contain `:visited` and rewrites `:visited`
 * to `[data-bark-visited]`. Returns `null` when no selector in the list uses `:visited`.
 */
export const rewriteVisitedSelector = (selectorText: string): string | null => {
	if (!selectorText.toLowerCase().includes(":visited")) return null
	const rewritten: Array<string> = []
	for (const part of splitSelectorList(selectorText)) {
		const next = rewriteSingleSelector(part)
		if (next !== null) rewritten.push(next)
	}
	return rewritten.length > 0 ? rewritten.join(", ") : null
}

/** Quick pre-check before parsing a stylesheet's text for `:visited` rules. */
export const hasVisitedPseudo = (cssText: string): boolean => /:visited(?![A-Za-z0-9_-])/i.test(cssText)

export interface StyleDeclarationLike {
	readonly getPropertyValue: (property: string) => string
	readonly getPropertyPriority: (property: string) => string
}

export interface StyleRuleLike {
	readonly selectorText?: string
	readonly style?: StyleDeclarationLike
	readonly cssRules?: ArrayLike<StyleRuleLike>
	readonly media?: { readonly mediaText: string }
	readonly conditionText?: string
	readonly name?: string
	readonly styleSheet?: StyleSheetLike | null
	readonly cssText?: string
}

export interface StyleSheetLike {
	readonly href: string | null
	readonly cssRules: ArrayLike<StyleRuleLike>
}

/** Extracts only the color properties browsers allow `:visited` to modify, preserving `!important`. */
export const extractVisitedDeclarations = (style: StyleDeclarationLike): string => {
	const decls: Array<string> = []
	for (const prop of VISITED_ALLOWED_PROPERTIES) {
		const value = style.getPropertyValue(prop).trim()
		if (value === "") continue
		const priority = style.getPropertyPriority(prop)
		decls.push(priority === "important" ? `${prop}: ${value} !important;` : `${prop}: ${value};`)
	}
	return decls.join(" ")
}

const atRuleHeaderOf = (rule: StyleRuleLike): string | null => {
	if (rule.media !== undefined && typeof rule.media.mediaText === "string") {
		return `@media ${rule.media.mediaText}`
	}
	if (typeof rule.conditionText === "string") {
		const cssText = rule.cssText?.trimStart().toLowerCase() ?? ""
		if (cssText.startsWith("@supports")) return `@supports ${rule.conditionText}`
		if (cssText.startsWith("@container")) return `@container ${rule.conditionText}`
	}
	if (typeof rule.name === "string" && rule.cssText?.trimStart().toLowerCase().startsWith("@layer")) {
		return rule.name === "" ? "@layer" : `@layer ${rule.name}`
	}
	return null
}

/**
 * Walks a `CSSRuleList` and extracts mirrored `[data-bark-visited]` rules, preserving `@media`,
 * `@supports`, `@container`, `@layer`, and nested style rules. Any cross-origin `@import` sheet
 * whose `cssRules` cannot be read is pushed into `unreadableHrefs`.
 */
export const extractVisitedCssFromRules = (
	rules: ArrayLike<StyleRuleLike>,
	unreadableHrefs?: Set<string>,
): string => {
	const chunks: Array<string> = []
	for (let i = 0; i < rules.length; i += 1) {
		const rule = rules[i]
		if (rule === undefined) continue
		if (rule.styleSheet !== undefined && rule.styleSheet !== null) {
			try {
				const imported = extractVisitedCssFromRules(rule.styleSheet.cssRules, unreadableHrefs)
				if (imported !== "") chunks.push(imported)
			} catch {
				if (
					unreadableHrefs !== undefined &&
					rule.styleSheet.href !== null &&
					isHttpUrl(rule.styleSheet.href)
				) {
					unreadableHrefs.add(rule.styleSheet.href)
				}
			}
			continue
		}
		if (typeof rule.selectorText === "string") {
			const rewritten = rewriteVisitedSelector(rule.selectorText)
			const decls =
				rewritten !== null && rule.style !== undefined ? extractVisitedDeclarations(rule.style) : ""
			const nested =
				rule.cssRules !== undefined && rule.cssRules.length > 0
					? extractVisitedCssFromRules(rule.cssRules, unreadableHrefs)
					: ""
			if (rewritten !== null && decls !== "") {
				chunks.push(`${rewritten} { ${decls} }`)
			}
			if (nested !== "") {
				chunks.push(`${rewritten ?? rule.selectorText} { ${nested} }`)
			}
			continue
		}
		if (rule.cssRules !== undefined && rule.cssRules.length > 0) {
			const inner = extractVisitedCssFromRules(rule.cssRules, unreadableHrefs)
			if (inner === "") continue
			const header = atRuleHeaderOf(rule)
			chunks.push(header === null ? inner : `${header} { ${inner} }`)
		}
	}
	return chunks.join("\n")
}

export interface VisitedLinkHost {
	readonly insertCSS: (css: string, options: { readonly cssOrigin: "user" | "author" }) => string
	readonly removeInsertedCSS: (key: string) => void
	readonly checkVisited: (urls: ReadonlyArray<string>) => Promise<ReadonlyArray<string>>
	readonly fetchStylesheet: (url: string) => Promise<string>
	readonly onHistoryChanged: (listener: () => void) => () => void
}

/**
 * Installs `:visited` link tracking and stylesheet mirroring on `doc` / `win` inside a frame's
 * isolated preload world. Safe to call at document-start; no-ops on non-HTTP(S) documents.
 */
export const installVisitedLinks = (win: Window, doc: Document, host: VisitedLinkHost): (() => void) => {
	if (!isHttpUrl(win.location.href)) return () => undefined

	let disposed = false
	const uaKey = host.insertCSS(VISITED_UA_CSS, { cssOrigin: "user" })
	let authorKey: string | null = null
	let lastAuthorCss = ""

	/** Cross-origin stylesheet URL -> extracted `:visited` CSS (or `""` if none / failed). */
	const crossOriginCss = new Map<string, string>()
	const crossOriginInFlight = new Set<string>()
	const watchedLinks = new WeakSet<HTMLLinkElement>()

	/** URL -> visited state as last answered by the main process for this profile. */
	const knownVisited = new Map<string, boolean>()
	let linkVersion = 0

	const parseCssText = (cssText: string): string => {
		if (!hasVisitedPseudo(cssText)) return ""
		try {
			const sheet = new CSSStyleSheet()
			sheet.replaceSync(cssText)
			return extractVisitedCssFromRules(sheet.cssRules)
		} catch {
			return ""
		}
	}

	const applyAuthorCss = (css: string) => {
		if (disposed || css === lastAuthorCss) return
		const previous = authorKey
		authorKey = css === "" ? null : host.insertCSS(css, { cssOrigin: "author" })
		if (previous !== null) host.removeInsertedCSS(previous)
		lastAuthorCss = css
	}

	let stylesScheduled = false
	const scanStylesheets = () => {
		stylesScheduled = false
		if (disposed) return
		const parts: Array<string> = []
		const unreadable = new Set<string>()
		const sheets = doc.styleSheets
		for (let i = 0; i < sheets.length; i += 1) {
			const sheet = sheets[i]
			if (sheet === undefined) continue
			try {
				const extracted = extractVisitedCssFromRules(sheet.cssRules, unreadable)
				if (extracted !== "") parts.push(extracted)
			} catch {
				if (sheet.href !== null && isHttpUrl(sheet.href)) unreadable.add(sheet.href)
			}
		}
		for (const href of unreadable) {
			const cached = crossOriginCss.get(href)
			if (cached !== undefined) {
				if (cached !== "") parts.push(cached)
				continue
			}
			if (crossOriginInFlight.has(href)) continue
			crossOriginInFlight.add(href)
			void host
				.fetchStylesheet(href)
				.then((cssText) => {
					crossOriginInFlight.delete(href)
					const extracted = cssText === "" ? "" : parseCssText(cssText)
					crossOriginCss.set(href, extracted)
					if (!disposed && extracted !== "") scheduleStylesheets()
				})
				.catch(() => {
					crossOriginInFlight.delete(href)
					crossOriginCss.set(href, "")
				})
		}
		applyAuthorCss(parts.join("\n"))
	}

	const scheduleStylesheets = () => {
		if (disposed || stylesScheduled) return
		stylesScheduled = true
		queueMicrotask(scanStylesheets)
	}

	const watchLinkSheet = (node: Node) => {
		if (!(node instanceof HTMLLinkElement)) return
		if (
			node.getAttribute("rel")?.toLowerCase().split(/\s+/).includes("stylesheet") === true &&
			!watchedLinks.has(node)
		) {
			watchedLinks.add(node)
			node.addEventListener("load", scheduleStylesheets, { once: true })
		}
	}

	const applyVisitedMarks = () => {
		const anchors = doc.querySelectorAll("a[href], area[href]")
		for (let i = 0; i < anchors.length; i += 1) {
			const el = anchors[i]
			if (el === undefined) continue
			const href = el instanceof HTMLAnchorElement || el instanceof HTMLAreaElement ? el.href : ""
			const isVisited = href !== "" && knownVisited.get(href) === true
			if (isVisited) {
				if (!el.hasAttribute(VISITED_ATTRIBUTE)) el.setAttribute(VISITED_ATTRIBUTE, "")
			} else if (el.hasAttribute(VISITED_ATTRIBUTE)) {
				el.removeAttribute(VISITED_ATTRIBUTE)
			}
		}
	}

	let linksScheduled = false
	const scanLinks = () => {
		linksScheduled = false
		if (disposed) return
		const anchors = doc.querySelectorAll("a[href], area[href]")
		const unchecked: Array<string> = []
		const seenUnchecked = new Set<string>()
		for (let i = 0; i < anchors.length; i += 1) {
			const el = anchors[i]
			if (el === undefined) continue
			const href = el instanceof HTMLAnchorElement || el instanceof HTMLAreaElement ? el.href : ""
			if (href === "" || !isHttpUrl(href)) {
				if (el.hasAttribute(VISITED_ATTRIBUTE)) el.removeAttribute(VISITED_ATTRIBUTE)
				continue
			}
			const known = knownVisited.get(href)
			if (known !== undefined) {
				if (known) {
					if (!el.hasAttribute(VISITED_ATTRIBUTE)) el.setAttribute(VISITED_ATTRIBUTE, "")
				} else if (el.hasAttribute(VISITED_ATTRIBUTE)) {
					el.removeAttribute(VISITED_ATTRIBUTE)
				}
			} else if (!seenUnchecked.has(href)) {
				seenUnchecked.add(href)
				unchecked.push(href)
			}
		}
		if (unchecked.length === 0) return
		const version = linkVersion
		void host
			.checkVisited(unchecked)
			.then((visited) => {
				if (disposed || version !== linkVersion) return
				const visitedSet = new Set(visited)
				for (const url of unchecked) knownVisited.set(url, visitedSet.has(url))
				applyVisitedMarks()
			})
			.catch(() => undefined)
	}

	const scheduleLinks = () => {
		if (disposed || linksScheduled) return
		linksScheduled = true
		queueMicrotask(scanLinks)
	}

	const onHistoryChanged = () => {
		if (disposed) return
		linkVersion += 1
		knownVisited.clear()
		scheduleLinks()
	}

	const observer = new MutationObserver((records) => {
		let needsLinks = false
		let needsStyles = false
		for (const record of records) {
			if (record.type === "attributes") {
				if (record.attributeName === "href") needsLinks = true
				continue
			}
			for (let i = 0; i < record.addedNodes.length; i += 1) {
				const node = record.addedNodes[i]
				if (node === undefined || !(node instanceof Element)) continue
				const tag = node.tagName
				if (tag === "STYLE" || tag === "LINK") {
					needsStyles = true
					watchLinkSheet(node)
				} else {
					if (tag === "A" || tag === "AREA" || node.querySelector("a[href], area[href]") !== null) {
						needsLinks = true
					}
					if (node.querySelector("style, link[rel~='stylesheet']") !== null) {
						needsStyles = true
						for (const link of node.querySelectorAll("link[rel~='stylesheet']")) {
							watchLinkSheet(link)
						}
					}
				}
			}
			if (record.removedNodes.length > 0 && !needsStyles) {
				for (let i = 0; i < record.removedNodes.length; i += 1) {
					const node = record.removedNodes[i]
					if (node instanceof Element && (node.tagName === "STYLE" || node.tagName === "LINK")) {
						needsStyles = true
						break
					}
				}
			}
		}
		if (needsStyles) scheduleStylesheets()
		if (needsLinks) scheduleLinks()
	})

	const start = () => {
		if (disposed) return
		const root = doc.documentElement
		if (root !== null) {
			observer.observe(root, {
				childList: true,
				subtree: true,
				attributes: true,
				attributeFilter: ["href"],
			})
		}
		for (const link of doc.querySelectorAll("link[rel~='stylesheet']")) watchLinkSheet(link)
		scanStylesheets()
		scanLinks()
	}

	const onLoad = () => {
		scheduleStylesheets()
		scheduleLinks()
	}

	// A document restored from the back-forward cache may have missed history updates while frozen.
	const onPageShow = (event: PageTransitionEvent) => {
		if (event.persisted) onHistoryChanged()
	}

	const unsubscribeHistory = host.onHistoryChanged(onHistoryChanged)
	if (doc.readyState === "loading") {
		doc.addEventListener("DOMContentLoaded", start, { once: true })
	} else {
		start()
	}
	win.addEventListener("load", onLoad)
	win.addEventListener("pageshow", onPageShow)

	return () => {
		disposed = true
		observer.disconnect()
		unsubscribeHistory()
		doc.removeEventListener("DOMContentLoaded", start)
		win.removeEventListener("load", onLoad)
		win.removeEventListener("pageshow", onPageShow)
		host.removeInsertedCSS(uaKey)
		if (authorKey !== null) host.removeInsertedCSS(authorKey)
	}
}

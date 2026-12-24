/**
 * Page-side `:visited` link tracker installed into Bark's isolated world (`isolated-page.ts`).
 * Mirrors same-origin `:visited` rules into `adoptedStyleSheets` and posts candidate link URLs,
 * unreadable cross-origin stylesheet URLs, and trusted link clicks to the shell on `visited`.
 */
type VisitedMessage =
	| { readonly _tag: "Check"; readonly urls: ReadonlyArray<string> }
	| { readonly _tag: "Stylesheet"; readonly url: string }
	| { readonly _tag: "Click"; readonly url: string }

/**
 * Self-contained installer for `isolated-page.ts` (`bark-isolated`).
 * Keep every helper inline because `isolated-page.ts` serializes this function with `.toString()`.
 */
export const installVisitedLinks = () => (post: (channel: "visited", payload: VisitedMessage) => void) => {
	const isHttp = (url: string): boolean => /^https?:\/\//i.test(url)
	if (!isHttp(window.location.href)) return

	const ATTR = "data-bark-visited"
	const SEL = `[${ATTR}][${ATTR}]`
	const UA_CSS = `:where(a[href][${ATTR}], area[href][${ATTR}]) { color: VisitedText; }`
	const PROPS = [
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
	]
	// Keep each message safely under the native hosts' 65,536-byte isolated report limit.
	const MAX_BATCH_BYTES = 32768

	const isIdent = (ch: string | undefined): boolean => ch !== undefined && /[A-Za-z0-9_-]/.test(ch)
	const splitSelectorList = (selectorText: string): Array<string> => {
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
			if (ch === '"' || ch === "'") quote = ch
			else if (ch === "(") parenDepth += 1
			else if (ch === ")") {
				if (parenDepth > 0) parenDepth -= 1
			} else if (ch === "[") bracketDepth += 1
			else if (ch === "]") {
				if (bracketDepth > 0) bracketDepth -= 1
			} else if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
				parts.push(selectorText.slice(start, i).trim())
				start = i + 1
			}
		}
		parts.push(selectorText.slice(start).trim())
		return parts.filter((part) => part !== "")
	}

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
				!isIdent(selector[i + 8])
			) {
				out += SEL
				changed = true
				i += 8
				continue
			}
			out += ch
			i += 1
		}
		return changed ? out : null
	}

	const rewriteSelector = (selectorText: string): string | null => {
		if (!selectorText.toLowerCase().includes(":visited")) return null
		const rewritten: Array<string> = []
		for (const part of splitSelectorList(selectorText)) {
			const next = rewriteSingleSelector(part)
			if (next !== null) rewritten.push(next)
		}
		return rewritten.length > 0 ? rewritten.join(", ") : null
	}

	const extractDecls = (style: CSSStyleDeclaration): string => {
		const decls: Array<string> = []
		for (const prop of PROPS) {
			const value = style.getPropertyValue(prop).trim()
			if (value === "") continue
			const priority = style.getPropertyPriority(prop)
			decls.push(priority === "important" ? `${prop}: ${value} !important;` : `${prop}: ${value};`)
		}
		return decls.join(" ")
	}

	const headerOf = (rule: CSSRule): string | null => {
		if ("media" in rule && rule.media && typeof (rule.media as MediaList).mediaText === "string") {
			return `@media ${(rule.media as MediaList).mediaText}`
		}
		if ("conditionText" in rule && typeof rule.conditionText === "string") {
			const cssText = rule.cssText.trimStart().toLowerCase()
			if (cssText.startsWith("@supports")) return `@supports ${rule.conditionText}`
			if (cssText.startsWith("@container")) return `@container ${rule.conditionText}`
		}
		if (
			"name" in rule &&
			typeof rule.name === "string" &&
			rule.cssText.trimStart().toLowerCase().startsWith("@layer")
		) {
			return rule.name === "" ? "@layer" : `@layer ${rule.name}`
		}
		return null
	}

	const walkRules = (rules: CSSRuleList, unreadable: Set<string>): string => {
		const chunks: Array<string> = []
		for (let i = 0; i < rules.length; i += 1) {
			const rule = rules[i]
			if (rule === undefined) continue
			if ("styleSheet" in rule && rule.styleSheet !== null) {
				const imported = rule.styleSheet as CSSStyleSheet
				try {
					const css = walkRules(imported.cssRules, unreadable)
					if (css !== "") chunks.push(css)
				} catch {
					if (imported.href !== null && isHttp(imported.href)) unreadable.add(imported.href)
				}
				continue
			}
			if ("selectorText" in rule && typeof rule.selectorText === "string") {
				const styleRule = rule as CSSStyleRule
				const rewritten = rewriteSelector(styleRule.selectorText)
				const decls = rewritten !== null ? extractDecls(styleRule.style) : ""
				const childRules = "cssRules" in rule ? (rule.cssRules as CSSRuleList | undefined) : undefined
				const nested =
					childRules !== undefined && childRules.length > 0 ? walkRules(childRules, unreadable) : ""
				if (rewritten !== null && decls !== "") chunks.push(`${rewritten} { ${decls} }`)
				if (nested !== "") chunks.push(`${rewritten ?? styleRule.selectorText} { ${nested} }`)
				continue
			}
			if ("cssRules" in rule) {
				const childRules = rule.cssRules as CSSRuleList | undefined
				if (childRules === undefined || childRules.length === 0) continue
				const inner = walkRules(childRules, unreadable)
				if (inner === "") continue
				const header = headerOf(rule)
				chunks.push(header === null ? inner : `${header} { ${inner} }`)
			}
		}
		return chunks.join("\n")
	}

	let uaSheet: CSSStyleSheet | null = null
	let authorSheet: CSSStyleSheet | null = null
	let lastAuthorCss = ""
	const ensureUaSheet = () => {
		if (uaSheet !== null) return
		try {
			const sheet = new CSSStyleSheet()
			sheet.replaceSync(UA_CSS)
			uaSheet = sheet
			document.adoptedStyleSheets = [sheet, ...document.adoptedStyleSheets]
		} catch {
			// Ignore environments without constructable stylesheets.
		}
	}
	const applyAuthorCss = (css: string) => {
		if (css === lastAuthorCss) return
		lastAuthorCss = css
		try {
			if (authorSheet === null) {
				if (css === "") return
				const sheet = new CSSStyleSheet()
				sheet.replaceSync(css)
				authorSheet = sheet
				document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]
			} else {
				authorSheet.replaceSync(css)
			}
		} catch {
			// Ignore environments without constructable stylesheets.
		}
	}

	const requestedSheets = new Set<string>()
	const watchedLinks = new WeakSet<HTMLLinkElement>()
	const sentUrls = new Set<string>()

	let stylesScheduled = false
	const scanStylesheets = () => {
		stylesScheduled = false
		ensureUaSheet()
		const parts: Array<string> = []
		const unreadable = new Set<string>()
		const sheets = document.styleSheets
		for (let i = 0; i < sheets.length; i += 1) {
			const sheet = sheets[i]
			if (sheet === undefined || sheet === uaSheet || sheet === authorSheet) continue
			try {
				const extracted = walkRules(sheet.cssRules, unreadable)
				if (extracted !== "") parts.push(extracted)
			} catch {
				if (sheet.href !== null && isHttp(sheet.href)) unreadable.add(sheet.href)
			}
		}
		applyAuthorCss(parts.join("\n"))
		for (const href of unreadable) {
			if (requestedSheets.has(href)) continue
			requestedSheets.add(href)
			post("visited", { _tag: "Stylesheet", url: href })
		}
	}
	const scheduleStylesheets = () => {
		if (stylesScheduled) return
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

	const postUrlBatches = (urls: ReadonlyArray<string>) => {
		let batch: Array<string> = []
		let bytes = 64
		for (const url of urls) {
			const added = url.length + 3
			if (batch.length > 0 && bytes + added > MAX_BATCH_BYTES) {
				post("visited", { _tag: "Check", urls: batch })
				batch = []
				bytes = 64
			}
			if (bytes + added <= MAX_BATCH_BYTES) {
				batch.push(url)
				bytes += added
			}
		}
		if (batch.length > 0) post("visited", { _tag: "Check", urls: batch })
	}

	let linksScheduled = false
	const scanLinks = (force = false) => {
		linksScheduled = false
		if (force) sentUrls.clear()
		const anchors = document.querySelectorAll("a[href], area[href]")
		const unchecked: Array<string> = []
		for (let i = 0; i < anchors.length; i += 1) {
			const el = anchors[i]
			if (!(el instanceof HTMLAnchorElement || el instanceof HTMLAreaElement)) continue
			const href = el.href
			if (href === "" || !isHttp(href) || sentUrls.has(href)) continue
			sentUrls.add(href)
			unchecked.push(href)
		}
		if (unchecked.length > 0) postUrlBatches(unchecked)
	}
	const scheduleLinks = () => {
		if (linksScheduled) return
		linksScheduled = true
		queueMicrotask(() => scanLinks(false))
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
				if (!(node instanceof Element)) continue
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

	const onClick = (event: MouseEvent) => {
		if (!event.isTrusted) return
		const target = event.target
		if (!(target instanceof Element)) return
		const link = target.closest("a[href], area[href]")
		if (!(link instanceof HTMLAnchorElement || link instanceof HTMLAreaElement)) return
		const href = link.href
		if (href !== "" && isHttp(href)) post("visited", { _tag: "Click", url: href })
	}

	const start = () => {
		const root = document.documentElement
		if (root !== null) {
			observer.observe(root, {
				childList: true,
				subtree: true,
				attributes: true,
				attributeFilter: ["href"],
			})
		}
		for (const link of document.querySelectorAll("link[rel~='stylesheet']")) watchLinkSheet(link)
		scanStylesheets()
		scanLinks(false)
	}

	if (document.readyState === "loading") {
		document.addEventListener("DOMContentLoaded", start, { once: true })
	} else {
		start()
	}
	window.addEventListener("load", () => {
		scheduleStylesheets()
		scheduleLinks()
	})
	// A document restored from the back-forward cache may have missed history updates while frozen.
	window.addEventListener("pageshow", (event) => {
		if (event.persisted) scanLinks(true)
	})
	document.addEventListener("click", onClick, true)
	document.addEventListener("auxclick", onClick, true)
}

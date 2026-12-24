/**
 * Cross-engine CSS `:visited` link styling for Chromium and WebKit pages (`isolated-page.ts`).
 *
 * Neither CEF's Alloy/Bark runtime nor WebKit shares Bark's per-profile browsing history
 * (`history.json` / `visited-links.json`), so links visited in Bark (or across engines within the
 * same profile) would otherwise lose `:visited` styling. This module:
 *  1. Normalizes and matches `http:`/`https:` URLs against the active profile's history.
 *  2. Mirrors `:visited` rules from same-origin and cross-origin stylesheets onto
 *     `[data-bark-visited][data-bark-visited]` (keeping only privacy-safe color properties),
 *     plus a zero-specificity `:where(...)` fallback (`VisitedText`) that yields to every author rule.
 *  3. Marks visited `<a>`/`<area>` elements with `data-bark-visited` from the shell's isolated world.
 *
 * Keeps `installVisitedLinks` completely self-contained so `isolated-page.ts` can install it by source,
 * and avoids `effect` imports so Vitest can unit-test the helpers directly in Node.
 */

export const VISITED_ATTRIBUTE = "data-bark-visited"

/**
 * Repeated attribute selector so mirrored `:visited` rules beat equal-specificity `:link` rules
 * (e.g. `a:link` + `a:visited`) even when injected via `adoptedStyleSheets` before author sheets.
 */
export const VISITED_SELECTOR = `[${VISITED_ATTRIBUTE}][${VISITED_ATTRIBUTE}]`

/**
 * Zero-specificity fallback matching the UA `:visited` color (`VisitedText` adapts to light/dark
 * `color-scheme`). Using `:where(...)` ensures any author rule on `a` beats it while it still beats
 * the UA `LinkText` rule on unstyled pages.
 */
export const VISITED_UA_CSS = `:where(a[href][${VISITED_ATTRIBUTE}], area[href][${VISITED_ATTRIBUTE}]) { color: VisitedText; }`

/** Isolated world ID used by the shell for applying visited marks and cross-origin styles. */
export const VISITED_WORLD = 16206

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
 * while keeping query parameters and `#hash` fragments (including a bare trailing `#`) distinct.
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
 * Replaces `:visited` pseudo-classes in a single selector with `[data-bark-visited][data-bark-visited]`,
 * ignoring `:visited` inside strings, attribute values, or longer identifiers like `:visited-foo`.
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
			out += VISITED_SELECTOR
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
 * to `[data-bark-visited][data-bark-visited]`. Returns `null` when no selector in the list uses `:visited`.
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
 * Walks a `CSSRuleList` and extracts mirrored `[data-bark-visited][data-bark-visited]` rules,
 * preserving `@media`, `@supports`, `@container`, `@layer`, and nested style rules. Any cross-origin
 * `@import` sheet whose `cssRules` cannot be read is pushed into `unreadableHrefs`.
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

/** What the page's isolated world sends to the shell on the `visited` channel. */
export type VisitedMessage =
	| { readonly _tag: "Check"; readonly urls: ReadonlyArray<string> }
	| { readonly _tag: "Stylesheet"; readonly url: string }
	| { readonly _tag: "Click"; readonly url: string }

/** Script run in `VISITED_WORLD` to collect all unique HTTP(S) link hrefs on the document. */
export const collectVisitedLinksScript = (): string =>
	`(() => { const out = []; const seen = new Set(); const els = document.querySelectorAll("a[href], area[href]"); for (let i = 0; i < els.length; i += 1) { const h = els[i].href; if (typeof h === "string" && /^https?:\\/\\//i.test(h) && !seen.has(h)) { seen.add(h); out.push(h); } } return out; })()`

/**
 * Script run in `VISITED_WORLD` to apply `data-bark-visited` for a batch of checked URLs.
 * When `clearMissing` is `true` (full refresh after history change/clear), any link not in
 * `visitedUrls` has the attribute removed.
 */
export const applyVisitedUrlsScript = (
	visitedUrls: ReadonlyArray<string>,
	checkedUrls: ReadonlyArray<string>,
	clearMissing = false,
): string => {
	const visitedJson = JSON.stringify(visitedUrls)
	const checkedJson = clearMissing ? "null" : JSON.stringify(checkedUrls)
	return `(() => { const attr = ${JSON.stringify(VISITED_ATTRIBUTE)}; const visited = new Set(${visitedJson}); const checkedList = ${checkedJson}; const checked = checkedList === null ? null : new Set(checkedList); const els = document.querySelectorAll("a[href], area[href]"); for (let i = 0; i < els.length; i += 1) { const el = els[i]; const h = el.href; if (typeof h !== "string") continue; if (checked !== null && !checked.has(h)) continue; if (visited.has(h)) { if (!el.hasAttribute(attr)) el.setAttribute(attr, ""); } else if (el.hasAttribute(attr)) { el.removeAttribute(attr); } } })()`
}

/**
 * Script run in `VISITED_WORLD` to mirror a fetched cross-origin stylesheet's `:visited` rules into
 * `document.adoptedStyleSheets` (re-using the same sheet parser rules as `installVisitedLinks`).
 */
export const applyCrossOriginVisitedCssScript = (href: string, cssText: string): string => {
	const hrefJson = JSON.stringify(href)
	const cssJson = JSON.stringify(cssText)
	const attrJson = JSON.stringify(VISITED_ATTRIBUTE)
	const selJson = JSON.stringify(VISITED_SELECTOR)
	const propsJson = JSON.stringify(VISITED_ALLOWED_PROPERTIES)
	return `(() => {
		const css = ${cssJson};
		if (!/:visited(?![A-Za-z0-9_-])/i.test(css)) return;
		const attr = ${attrJson};
		const sel = ${selJson};
		const props = ${propsJson};
		const href = ${hrefJson};
		const isIdent = (c) => c !== undefined && /[A-Za-z0-9_-]/.test(c);
		const split = (text) => {
			const parts = []; let start = 0; let pd = 0; let bd = 0; let q = null; let esc = false;
			for (let i = 0; i < text.length; i += 1) {
				const c = text[i];
				if (esc) { esc = false; continue; }
				if (c === "\\\\") { esc = true; continue; }
				if (q !== null) { if (c === q) q = null; continue; }
				if (c === '"' || c === "'") q = c;
				else if (c === "(") pd += 1;
				else if (c === ")") { if (pd > 0) pd -= 1; }
				else if (c === "[") bd += 1;
				else if (c === "]") { if (bd > 0) bd -= 1; }
				else if (c === "," && pd === 0 && bd === 0) { parts.push(text.slice(start, i).trim()); start = i + 1; }
			}
			parts.push(text.slice(start).trim());
			return parts.filter((p) => p !== "");
		};
		const rewriteOne = (s) => {
			let out = ""; let changed = false; let bd = 0; let q = null; let esc = false; let i = 0;
			while (i < s.length) {
				const c = s[i];
				if (esc) { out += c; esc = false; i += 1; continue; }
				if (c === "\\\\") { out += c; esc = true; i += 1; continue; }
				if (q !== null) { out += c; if (c === q) q = null; i += 1; continue; }
				if (c === '"' || c === "'") { q = c; out += c; i += 1; continue; }
				if (c === "[") { bd += 1; out += c; i += 1; continue; }
				if (c === "]") { if (bd > 0) bd -= 1; out += c; i += 1; continue; }
				if (bd === 0 && c === ":" && s[i - 1] !== ":" && s.slice(i + 1, i + 8).toLowerCase() === "visited" && !isIdent(s[i + 8])) {
					out += sel; changed = true; i += 8; continue;
				}
				out += c; i += 1;
			}
			return changed ? out : null;
		};
		const rewrite = (t) => {
			if (!t.toLowerCase().includes(":visited")) return null;
			const out = [];
			for (const p of split(t)) { const n = rewriteOne(p); if (n !== null) out.push(n); }
			return out.length > 0 ? out.join(", ") : null;
		};
		const decls = (style) => {
			const out = [];
			for (const p of props) {
				const v = style.getPropertyValue(p).trim();
				if (v === "") continue;
				out.push(style.getPropertyPriority(p) === "important" ? p + ": " + v + " !important;" : p + ": " + v + ";");
			}
			return out.join(" ");
		};
		const header = (r) => {
			if (r.media && typeof r.media.mediaText === "string") return "@media " + r.media.mediaText;
			if (typeof r.conditionText === "string") {
				const t = (r.cssText || "").trimStart().toLowerCase();
				if (t.startsWith("@supports")) return "@supports " + r.conditionText;
				if (t.startsWith("@container")) return "@container " + r.conditionText;
			}
			if (typeof r.name === "string" && (r.cssText || "").trimStart().toLowerCase().startsWith("@layer")) {
				return r.name === "" ? "@layer" : "@layer " + r.name;
			}
			return null;
		};
		const walk = (rules) => {
			const chunks = [];
			for (let i = 0; i < rules.length; i += 1) {
				const r = rules[i]; if (!r) continue;
				if (typeof r.selectorText === "string") {
					const rw = rewrite(r.selectorText);
					const d = rw !== null && r.style ? decls(r.style) : "";
					const n = r.cssRules && r.cssRules.length > 0 ? walk(r.cssRules) : "";
					if (rw !== null && d !== "") chunks.push(rw + " { " + d + " }");
					if (n !== "") chunks.push((rw ?? r.selectorText) + " { " + n + " }");
				} else if (r.cssRules && r.cssRules.length > 0) {
					const inner = walk(r.cssRules);
					if (inner === "") continue;
					const h = header(r);
					chunks.push(h === null ? inner : h + " { " + inner + " }");
				}
			}
			return chunks.join("\\n");
		};
		let extracted = "";
		try {
			const parsed = new CSSStyleSheet();
			parsed.replaceSync(css);
			extracted = walk(parsed.cssRules);
		} catch { return; }
		if (extracted === "") return;
		const key = "__barkVisitedCrossOrigin";
		const sheets = (globalThis[key] = globalThis[key] || new Map());
		let sheet = sheets.get(href);
		if (!sheet) {
			sheet = new CSSStyleSheet();
			sheets.set(href, sheet);
			document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
		}
		try { sheet.replaceSync(extracted); } catch {}
		void attr;
	})()`
}

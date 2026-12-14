/**
 * Backspace / Shift+Backspace history navigation for web pages (`media-preload.ts`).
 * Fires only on trusted Backspace keydowns when focus and the event target path are not inside an
 * editable control and the page has not called `preventDefault()`.
 *
 * Uses structural DOM interfaces without `effect` or `electron` imports so the sandboxed preload can
 * bundle it and Vitest can unit-test it directly in Node.
 */

export type BackspaceDirection = "Back" | "Forward"

export interface EditableCandidate {
	readonly tagName: string
	readonly type?: string
	readonly isContentEditable?: boolean
	readonly getAttribute: (name: string) => string | null
	readonly shadowRoot: { readonly activeElement: EditableCandidate | null } | null
	readonly parentElement: EditableCandidate | null
}

export interface BackspaceKeyEvent {
	readonly isTrusted: boolean
	readonly defaultPrevented: boolean
	readonly key: string
	readonly shiftKey: boolean
	readonly metaKey: boolean
	readonly ctrlKey: boolean
	readonly altKey: boolean
	readonly isComposing: boolean
	readonly repeat: boolean
	readonly target: EventTarget | EditableCandidate | null
	readonly composedPath?: () => ReadonlyArray<EventTarget | EditableCandidate>
}

export interface BackspaceDocument {
	readonly designMode?: string
	readonly activeElement: EditableCandidate | null
}

export interface BackspaceWindow {
	readonly addEventListener: (
		type: "keydown",
		listener: (event: BackspaceKeyEvent) => void,
		options?: boolean,
	) => void
	readonly removeEventListener: (
		type: "keydown",
		listener: (event: BackspaceKeyEvent) => void,
		options?: boolean,
	) => void
}

const NON_TEXT_INPUT_TYPES = new Set([
	"button",
	"checkbox",
	"color",
	"file",
	"hidden",
	"image",
	"radio",
	"range",
	"reset",
	"submit",
])

const EDITABLE_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton"])

const isCandidate = (node: EventTarget | EditableCandidate | null): node is EditableCandidate =>
	node !== null && "tagName" in node && "getAttribute" in node

/** Whether `element` is an input, textarea, select, contenteditable, or editable ARIA widget. */
const isEditableElement = (element: EditableCandidate): boolean => {
	const tag = element.tagName.toUpperCase()
	if (tag === "TEXTAREA" || tag === "SELECT") return true
	if (tag === "INPUT") {
		const inputType = (element.type ?? element.getAttribute("type") ?? "text").toLowerCase()
		return !NON_TEXT_INPUT_TYPES.has(inputType)
	}
	if (element.isContentEditable === true) return true
	const contentEditable = element.getAttribute("contenteditable")
	if (contentEditable !== null) {
		const lower = contentEditable.toLowerCase()
		if (lower === "" || lower === "true" || lower === "plaintext-only") return true
	}
	const role = element.getAttribute("role")
	return role !== null && EDITABLE_ROLES.has(role.toLowerCase())
}

/** Whether `event` or `doc`'s active element (including open shadow roots) sits in an editable control. */
const isEditableEvent = (event: BackspaceKeyEvent, doc: BackspaceDocument): boolean => {
	if (doc.designMode === "on") return true
	const path = event.composedPath?.() ?? (event.target === null ? [] : [event.target])
	for (const node of path) {
		if (isCandidate(node) && isEditableElement(node)) return true
	}
	const seen = new Set<EditableCandidate>()
	let active = doc.activeElement
	while (active !== null && !seen.has(active)) {
		seen.add(active)
		let ancestor: EditableCandidate | null = active
		while (ancestor !== null) {
			if (isEditableElement(ancestor)) return true
			ancestor = ancestor.parentElement
		}
		active = active.shadowRoot?.activeElement ?? null
	}
	return false
}

/**
 * Registers a bubble-phase `keydown` listener on `win` that triggers `onNavigate("Back")` on
 * `Backspace` and `onNavigate("Forward")` on `Shift+Backspace` when not editing and unconsumed.
 */
export const installBackspaceNavigation = (
	win: BackspaceWindow,
	doc: BackspaceDocument,
	onNavigate: (direction: BackspaceDirection) => void,
): (() => void) => {
	const onKeyDown = (event: BackspaceKeyEvent) => {
		if (
			!event.isTrusted ||
			event.defaultPrevented ||
			event.key !== "Backspace" ||
			event.metaKey ||
			event.ctrlKey ||
			event.altKey ||
			event.isComposing ||
			event.repeat
		)
			return
		// Check synchronously before event.composedPath() is cleared after dispatch.
		if (isEditableEvent(event, doc)) return
		const direction: BackspaceDirection = event.shiftKey ? "Forward" : "Back"
		// Defer to microtask so page bubble listeners added after preload can still preventDefault().
		queueMicrotask(() => {
			if (!event.defaultPrevented) onNavigate(direction)
		})
	}
	win.addEventListener("keydown", onKeyDown, false)
	return () => win.removeEventListener("keydown", onKeyDown, false)
}

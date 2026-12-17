import { runInNewContext } from "node:vm"
import { describe, expect, it } from "vitest"
import {
	type BackspaceDirection,
	type BackspaceDocument,
	type BackspaceKeyEvent,
	type BackspaceWindow,
	type EditableCandidate,
	installBackspaceNavigation,
} from "./backspace-navigation.ts"

const makeElement = (
	tagName: string,
	options: {
		readonly type?: string
		readonly isContentEditable?: boolean
		readonly attrs?: Readonly<Record<string, string>>
		readonly shadowRoot?: { readonly activeElement: EditableCandidate | null } | null
		readonly parentElement?: EditableCandidate | null
	} = {},
): EditableCandidate => ({
	tagName,
	type: options.type,
	isContentEditable: options.isContentEditable,
	getAttribute: (name) => options.attrs?.[name] ?? null,
	shadowRoot: options.shadowRoot ?? null,
	parentElement: options.parentElement ?? null,
})

const makeWindow = () => {
	const listeners: Array<(event: BackspaceKeyEvent) => void> = []
	const win: BackspaceWindow = {
		addEventListener: (_type, listener) => {
			listeners.push(listener)
		},
		removeEventListener: (_type, listener) => {
			const index = listeners.indexOf(listener)
			if (index !== -1) listeners.splice(index, 1)
		},
	}
	const dispatch = (
		overrides: Partial<BackspaceKeyEvent> & {
			readonly path?: ReadonlyArray<EditableCandidate>
		} = {},
	) => {
		let prevented = overrides.defaultPrevented ?? false
		const { path } = overrides
		const event: BackspaceKeyEvent & { readonly preventDefault: () => void } = {
			isTrusted: overrides.isTrusted ?? true,
			get defaultPrevented() {
				return prevented
			},
			key: overrides.key ?? "Backspace",
			shiftKey: overrides.shiftKey ?? false,
			metaKey: overrides.metaKey ?? false,
			ctrlKey: overrides.ctrlKey ?? false,
			altKey: overrides.altKey ?? false,
			isComposing: overrides.isComposing ?? false,
			repeat: overrides.repeat ?? false,
			target: overrides.target ?? null,
			composedPath: path === undefined ? undefined : () => path,
			preventDefault: () => {
				prevented = true
			},
		}
		for (const listener of [...listeners]) listener(event)
		return event
	}
	return { win, dispatch, listeners }
}

const flush = () => Promise.resolve()

describe("installBackspaceNavigation", () => {
	it("navigates Back on Backspace and Forward on Shift+Backspace", async () => {
		const { win, dispatch } = makeWindow()
		const doc: BackspaceDocument = { activeElement: makeElement("BODY") }
		const calls: Array<BackspaceDirection> = []
		const stop = installBackspaceNavigation(win, doc, (dir) => calls.push(dir))

		dispatch({ target: makeElement("DIV") })
		await flush()
		expect(calls).toEqual(["Back"])

		dispatch({ shiftKey: true, target: makeElement("A") })
		await flush()
		expect(calls).toEqual(["Back", "Forward"])

		stop()
		dispatch({ target: makeElement("BUTTON") })
		await flush()
		expect(calls).toEqual(["Back", "Forward"])
	})

	it("ignores untrusted, repeated, composing, modified, non-Backspace, and prevented events", async () => {
		const { win, dispatch } = makeWindow()
		const doc: BackspaceDocument = { activeElement: makeElement("BODY") }
		const calls: Array<BackspaceDirection> = []
		installBackspaceNavigation(win, doc, (dir) => calls.push(dir))

		// Late bubble listener registered after preload still cancels navigation via preventDefault().
		let cancelNext = false
		win.addEventListener("keydown", (event) => {
			if (cancelNext && "preventDefault" in event && typeof event.preventDefault === "function") {
				event.preventDefault()
			}
		})

		dispatch({ isTrusted: false })
		dispatch({ defaultPrevented: true })
		dispatch({ key: "Enter" })
		dispatch({ repeat: true })
		dispatch({ isComposing: true })
		dispatch({ metaKey: true })
		dispatch({ ctrlKey: true })
		dispatch({ altKey: true })
		cancelNext = true
		dispatch({})
		await flush()
		expect(calls).toEqual([])
	})

	it("does not navigate when focus or event path is inside an editable element", async () => {
		const { win, dispatch } = makeWindow()
		const calls: Array<BackspaceDirection> = []
		let active: EditableCandidate | null = makeElement("BODY")
		let designMode = "off"
		const doc: BackspaceDocument = {
			get activeElement() {
				return active
			},
			get designMode() {
				return designMode
			},
		}
		installBackspaceNavigation(win, doc, (dir) => calls.push(dir))

		const editableControls: ReadonlyArray<EditableCandidate> = [
			makeElement("INPUT"),
			makeElement("INPUT", { type: "text" }),
			makeElement("INPUT", { type: "search" }),
			makeElement("TEXTAREA"),
			makeElement("SELECT"),
			makeElement("DIV", { isContentEditable: true }),
			makeElement("DIV", { attrs: { contenteditable: "" } }),
			makeElement("DIV", { attrs: { contenteditable: "plaintext-only" } }),
			makeElement("DIV", { attrs: { role: "textbox" } }),
			makeElement("DIV", { attrs: { role: "combobox" } }),
		]
		for (const control of editableControls) {
			active = control
			dispatch({ target: control })
		}

		// Shadow DOM editable input inside a non-editable host element.
		const shadowHost = makeElement("MY-WIDGET", {
			shadowRoot: { activeElement: makeElement("INPUT", { type: "text" }) },
		})
		active = shadowHost
		dispatch({ target: shadowHost, path: [makeElement("INPUT", { type: "text" }), shadowHost] })

		// Editable ancestor of activeElement.
		const editableWrapper = makeElement("DIV", { isContentEditable: true })
		active = makeElement("SPAN", { parentElement: editableWrapper })
		dispatch({ target: active })

		// designMode = "on".
		active = makeElement("BODY")
		designMode = "on"
		dispatch({ target: active })

		await flush()
		expect(calls).toEqual([])
	})

	it("navigates when focus is on non-text inputs or non-editable elements", async () => {
		const { win, dispatch } = makeWindow()
		const calls: Array<BackspaceDirection> = []
		let active: EditableCandidate | null = null
		const doc: BackspaceDocument = {
			get activeElement() {
				return active
			},
		}
		installBackspaceNavigation(win, doc, (dir) => calls.push(dir))

		for (const nonText of [
			makeElement("INPUT", { type: "checkbox" }),
			makeElement("INPUT", { type: "radio" }),
			makeElement("INPUT", { type: "button" }),
			makeElement("DIV", { attrs: { contenteditable: "false" } }),
			makeElement("A"),
		]) {
			active = nonText
			dispatch({ target: nonText })
		}
		await flush()
		expect(calls).toHaveLength(5)
	})

	it("evaluates self-contained in an isolated VM context via toString()", async () => {
		const { win, dispatch } = makeWindow()
		const doc: BackspaceDocument = { activeElement: makeElement("BODY") }
		const calls: Array<BackspaceDirection> = []
		runInNewContext(`(${installBackspaceNavigation.toString()})(win, doc, onNavigate)`, {
			win,
			doc,
			onNavigate: (dir: BackspaceDirection) => calls.push(dir),
			queueMicrotask,
		})
		dispatch({ target: makeElement("DIV") })
		await flush()
		expect(calls).toEqual(["Back"])
	})
})

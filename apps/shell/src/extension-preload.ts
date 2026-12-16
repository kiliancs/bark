/**
 * The extensions' preload. In an extension's service worker and its pages it mends what Electron and
 * `electron-chrome-extensions` leave different from Chrome. It runs sandboxed, bundled to one CommonJS file,
 * and imports only `electron` and the channel names. It is registered after the library's preload, so it finds the `chrome.tabs`
 * the library puts in.
 *
 * - `browser` becomes the same object as `chrome`. Chromium gives extensions a `browser` namespace of its
 *   own, but the library adds what Electron lacks (`windows`, `tabs`, `runtime.connectNative`, …) to
 *   `chrome` alone. An extension built with `webextension-polyfill`, as 1Password is, takes the native
 *   `browser` as it finds it, so its background reads `browser.windows.WINDOW_ID_NONE`, throws, and never
 *   starts.
 * - The tab a message comes from says whether it is active, and its window. Electron describes a content
 *   script's tab in `sender.tab` with `active` and `highlighted` always false and `windowId` 0, and nothing
 *   fires `tabs.onHighlighted`.
 *   Dashlane analyses a page's fields only in a tab it was told is active, by one or the other, so it never
 *   offered to fill anything.
 * - `chrome.tabs.TAB_ID_NONE` is `-1`, as in Chrome. Neither Electron nor `electron-chrome-extensions`
 *   defines it, so extensions such as Okta Browser Plugin pass `tabIds: [undefined]` to
 *   `declarativeNetRequest.updateSessionRules` and throw during initialization.
 * - `chrome.privacy.*` settings settle their callbacks / Promises. `electron-chrome-extensions` stubs
 *   `ChromeSetting.get`/`set`/`clear` as empty no-ops that never invoke their callback or return a Promise,
 *   which leaves extensions like Okta Browser Plugin hanging forever on startup and in its popup.
 * - `chrome.webNavigation.on*` honors its `UrlFilter` argument (`{ url: [...] }`). `electron-chrome-extensions`
 *   ignores the second argument to `addListener`, so Okta Browser Plugin's Personal IDP-init listener fires on
 *   every navigation whose URL contains a UUID and hijacks unrelated tabs to `SigningInError.html`.
 */
import { Channel, isTabActivity, type TabActivity } from "@bark/protocol/channels"
import { contextBridge, ipcRenderer } from "electron"

/**
 * Runs in the extension's world. Electron sends it there as its source, so it refers to nothing outside
 * itself. A getter, so `browser` is whatever `chrome` is; and a setter, since 1Password's pages assign
 * `globalThis.browser` in strict code, where assigning to a getter alone throws and the page stays blank.
 * What an extension assigns is what it reads back from then on.
 */
const aliasBrowser = () => {
	Object.defineProperty(globalThis, "browser", {
		get: () => (globalThis as typeof globalThis & { readonly chrome: object }).chrome,
		set: (value: unknown) => {
			Object.defineProperty(globalThis, "browser", {
				value,
				writable: true,
				configurable: true,
				enumerable: true,
			})
		},
		configurable: true,
		enumerable: true,
	})
}

/**
 * Runs in the extension's world, like `aliasBrowser`, with `activityOf`, which asks the shell about a tab.
 * Each `runtime.onMessage` and `runtime.onConnect` listener finds `sender.tab` saying whether the tab is
 * the active one of its window and which window that is (Electron says window 0): asked once, the first
 * time the listener reads one of them, so a message nobody reads them of costs nothing. It listens to no
 * tab event itself, since each event the library delivers starts the worker it is for. Chrome fires
 * `tabs.onHighlighted` with `tabs.onActivated` when a tab is selected, so a listener of `tabs.onHighlighted`
 * listens to the library's `tabs.onActivated`, given its details as Chrome gives them.
 */
const reportActiveTabs = (activityOf: (tabId: number) => TabActivity) => {
	if (typeof chrome === "undefined" || chrome.tabs?.onActivated === undefined) return
	const { onActivated, onHighlighted } = chrome.tabs

	const mend = (sender: chrome.runtime.MessageSender | undefined) => {
		const tab = sender?.tab
		if (tab?.id === undefined) return
		const { id } = tab
		let asked: TabActivity | undefined
		const activity = () => {
			asked ??= activityOf(id)
			return asked
		}
		for (const key of ["active", "highlighted", "selected"])
			Object.defineProperty(tab, key, {
				get: () => activity().active,
				configurable: true,
				enumerable: true,
			})
		Object.defineProperty(tab, "windowId", {
			get: () => activity().windowId,
			configurable: true,
			enumerable: true,
		})
	}

	/** Has `event` call each listener through what `wrap` makes of it, and know it by the listener. */
	const wrapListeners = <L extends Function>(event: chrome.events.Event<L>, wrap: (listener: L) => L) => {
		const wrapped = new WeakMap<L, L>()
		const add = event.addListener.bind(event)
		const remove = event.removeListener.bind(event)
		const has = event.hasListener.bind(event)
		event.addListener = (listener) => {
			const wrapper = wrapped.get(listener) ?? wrap(listener)
			wrapped.set(listener, wrapper)
			add(wrapper)
		}
		event.removeListener = (listener) => remove(wrapped.get(listener) ?? listener)
		event.hasListener = (listener) => has(wrapped.get(listener) ?? listener)
	}

	wrapListeners(chrome.runtime.onMessage, (listener) => (message, sender, respond) => {
		mend(sender)
		return listener(message, sender, respond)
	})
	wrapListeners(chrome.runtime.onConnect, (listener) => (port) => {
		mend(port.sender)
		listener(port)
	})

	type Highlighted = (highlightInfo: chrome.tabs.TabHighlightInfo) => void
	type Activated = (activeInfo: chrome.tabs.TabActiveInfo) => void
	const forwards = new WeakMap<Highlighted, Activated>()
	onHighlighted.addListener = (listener: Highlighted) => {
		const forward: Activated =
			forwards.get(listener) ?? (({ tabId, windowId }) => listener({ tabIds: [tabId], windowId }))
		forwards.set(listener, forward)
		onActivated.addListener(forward)
	}
	onHighlighted.removeListener = (listener: Highlighted) => {
		const forward = forwards.get(listener)
		if (forward !== undefined) onActivated.removeListener(forward)
		forwards.delete(listener)
	}
	onHighlighted.hasListener = (listener: Highlighted) => forwards.has(listener)
}

/**
 * Runs in the extension's world, like `aliasBrowser`. Electron and `electron-chrome-extensions` omit
 * `chrome.tabs.TAB_ID_NONE`, which Chrome defines as `-1`.
 */
const defineTabConstants = () => {
	if (typeof chrome === "undefined" || chrome.tabs === undefined) return
	if (typeof chrome.tabs.TAB_ID_NONE !== "number")
		Object.defineProperty(chrome.tabs, "TAB_ID_NONE", {
			value: -1,
			enumerable: true,
			configurable: true,
		})
}

/**
 * Runs in the extension's world, like `aliasBrowser`. `electron-chrome-extensions` stubs each
 * `chrome.privacy.*` setting with empty `get`/`set`/`clear` functions that never invoke their callback or
 * return a Promise, causing callers such as Okta Browser Plugin's popover to hang on its skeleton loader.
 */
const resolvePrivacySettings = () => {
	if (typeof chrome === "undefined" || chrome.privacy === undefined) return
	const result = { value: false, levelOfControl: "not_controllable" }
	const get = (
		detailsOrCallback?: chrome.types.ChromeSettingGetDetails | ((details: typeof result) => void),
		maybeCallback?: (details: typeof result) => void,
	) => {
		const callback = typeof detailsOrCallback === "function" ? detailsOrCallback : maybeCallback
		if (typeof callback === "function") {
			callback(result)
			return
		}
		return Promise.resolve(result)
	}
	const settle = (
		detailsOrCallback?:
			| chrome.types.ChromeSettingSetDetails
			| chrome.types.ChromeSettingClearDetails
			| (() => void),
		maybeCallback?: () => void,
	) => {
		const callback = typeof detailsOrCallback === "function" ? detailsOrCallback : maybeCallback
		if (typeof callback === "function") {
			callback()
			return
		}
		return Promise.resolve()
	}
	const groups = [chrome.privacy.network, chrome.privacy.services, chrome.privacy.websites]
	for (const group of groups) {
		if (group === undefined) continue
		for (const setting of Object.values(group)) {
			if (setting === null || typeof setting !== "object") continue
			if (!("get" in setting) || typeof setting.get !== "function") continue
			Object.defineProperty(setting, "get", { value: get, writable: true, configurable: true })
			Object.defineProperty(setting, "set", { value: settle, writable: true, configurable: true })
			Object.defineProperty(setting, "clear", { value: settle, writable: true, configurable: true })
			if ("onChange" in setting && setting.onChange !== null && typeof setting.onChange === "object") {
				if (!("removeListener" in setting.onChange))
					Object.defineProperty(setting.onChange, "removeListener", {
						value: () => {},
						writable: true,
						configurable: true,
					})
				if (!("hasListener" in setting.onChange))
					Object.defineProperty(setting.onChange, "hasListener", {
						value: () => false,
						writable: true,
						configurable: true,
					})
			}
		}
	}
}

/**
 * Runs in the extension's world, like `aliasBrowser`. `electron-chrome-extensions` drops the optional
 * `{ url: UrlFilter[] }` second argument to `chrome.webNavigation.on*.addListener`, firing filtered
 * listeners on every navigation in the browser.
 */
const filterWebNavigation = () => {
	if (typeof chrome === "undefined" || chrome.webNavigation === undefined) return

	const matchesPort = (parsed: URL, ports: ReadonlyArray<number | ReadonlyArray<number>>): boolean => {
		const port =
			parsed.port !== ""
				? Number(parsed.port)
				: parsed.protocol === "https:"
					? 443
					: parsed.protocol === "http:"
						? 80
						: -1
		return ports.some((entry) => {
			if (typeof entry === "number") return port === entry
			const [min, max] = entry
			return min !== undefined && max !== undefined && port >= min && port <= max
		})
	}

	const matchesRegex = (value: string, pattern: string): boolean => {
		try {
			return new RegExp(pattern).test(value)
		} catch {
			return false
		}
	}

	const matchesRule = (rawUrl: string, rule: chrome.events.UrlFilter): boolean => {
		let parsed: URL
		try {
			parsed = new URL(rawUrl)
		} catch {
			return false
		}
		const withoutHash = rawUrl.split("#", 1)[0] ?? rawUrl
		const host = parsed.hostname
		const path = parsed.pathname
		const query = parsed.search.slice(1)
		const scheme = parsed.protocol.slice(0, -1)

		if (
			rule.hostContains !== undefined &&
			!host.includes(rule.hostContains) &&
			!`.${host}`.includes(rule.hostContains)
		)
			return false
		if (rule.hostEquals !== undefined && host !== rule.hostEquals) return false
		if (rule.hostPrefix !== undefined && !host.startsWith(rule.hostPrefix)) return false
		if (rule.hostSuffix !== undefined && !host.endsWith(rule.hostSuffix)) return false

		if (rule.pathContains !== undefined && !path.includes(rule.pathContains)) return false
		if (rule.pathEquals !== undefined && path !== rule.pathEquals) return false
		if (rule.pathPrefix !== undefined && !path.startsWith(rule.pathPrefix)) return false
		if (rule.pathSuffix !== undefined && !path.endsWith(rule.pathSuffix)) return false

		if (rule.queryContains !== undefined && !query.includes(rule.queryContains)) return false
		if (rule.queryEquals !== undefined && query !== rule.queryEquals) return false
		if (rule.queryPrefix !== undefined && !query.startsWith(rule.queryPrefix)) return false
		if (rule.querySuffix !== undefined && !query.endsWith(rule.querySuffix)) return false

		if (rule.urlContains !== undefined && !withoutHash.includes(rule.urlContains)) return false
		if (rule.urlEquals !== undefined && withoutHash !== rule.urlEquals) return false
		if (rule.urlPrefix !== undefined && !withoutHash.startsWith(rule.urlPrefix)) return false
		if (rule.urlSuffix !== undefined && !withoutHash.endsWith(rule.urlSuffix)) return false
		if (rule.urlMatches !== undefined && !matchesRegex(withoutHash, rule.urlMatches)) return false
		if (
			rule.originAndPathMatches !== undefined &&
			!matchesRegex(`${parsed.origin}${path}`, rule.originAndPathMatches)
		)
			return false

		if (rule.schemes !== undefined && !rule.schemes.includes(scheme)) return false
		if (rule.ports !== undefined && !matchesPort(parsed, rule.ports)) return false

		return true
	}

	const wrapEvent = <D extends { readonly url?: string }>(event: {
		addListener: (
			callback: (details: D) => void,
			filters?: chrome.webNavigation.WebNavigationEventFilter,
		) => void
		removeListener: (callback: (details: D) => void) => void
		hasListener: (callback: (details: D) => void) => boolean
	}) => {
		const wrapped = new WeakMap<(details: D) => void, (details: D) => void>()
		const registered = new WeakSet<(details: D) => void>()
		const add = event.addListener.bind(event)
		const remove = event.removeListener.bind(event)
		event.addListener = (callback, filters) => {
			registered.add(callback)
			const rules = filters?.url
			if (rules === undefined || rules.length === 0) {
				add(callback)
				return
			}
			const listener = (details: D) => {
				const { url } = details
				if (typeof url === "string" && rules.some((rule) => matchesRule(url, rule))) callback(details)
			}
			wrapped.set(callback, listener)
			add(listener)
		}
		event.removeListener = (callback) => {
			registered.delete(callback)
			remove(wrapped.get(callback) ?? callback)
			wrapped.delete(callback)
		}
		event.hasListener = (callback) => registered.has(callback)
	}

	wrapEvent(chrome.webNavigation.onBeforeNavigate)
	wrapEvent(chrome.webNavigation.onCommitted)
	wrapEvent(chrome.webNavigation.onCompleted)
	wrapEvent(chrome.webNavigation.onCreatedNavigationTarget)
	wrapEvent(chrome.webNavigation.onDOMContentLoaded)
	wrapEvent(chrome.webNavigation.onErrorOccurred)
	wrapEvent(chrome.webNavigation.onHistoryStateUpdated)
	wrapEvent(chrome.webNavigation.onReferenceFragmentUpdated)
}

if (process.type === "service-worker" || location.href.startsWith("chrome-extension://")) {
	contextBridge.executeInMainWorld({ func: aliasBrowser })
	contextBridge.executeInMainWorld({ func: defineTabConstants })
	contextBridge.executeInMainWorld({ func: resolvePrivacySettings })
	contextBridge.executeInMainWorld({ func: filterWebNavigation })
	contextBridge.executeInMainWorld({
		func: reportActiveTabs,
		args: [
			// BOUNDARY: the shell answers with a `TabActivity`; anything else is a tab it does not know.
			(tabId: number): TabActivity => {
				const answer: unknown = ipcRenderer.sendSync(Channel.tabActivity, tabId)
				return isTabActivity(answer)
					? { active: answer.active, windowId: answer.windowId }
					: { active: false, windowId: -1 }
			},
		],
	})
}

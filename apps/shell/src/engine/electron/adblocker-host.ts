/**
 * Bridges Electron's `session-created` and `web-contents-created` events to the portable Effect
 * `AdBlocker` service. Lives under `engine/electron/` so the rest of the shell stays Electron-free.
 */
import { Channel } from "@bark/protocol/channels"
import { Request, type RequestType } from "@ghostery/adblocker"
import { Match } from "effect"
import { app, ipcMain, type Session, type WebContents } from "electron"
import { startAdBlockerRedirectServer } from "../../adblocker-redirect-server.ts"
import type { AdBlockerAdapter, AdBlockerHostInbox } from "../../adblocker.ts"

const resourceTypeOf = (type: string): RequestType =>
	Match.value(type).pipe(
		Match.when("mainFrame", () => "main_frame" as const),
		Match.when("subFrame", () => "sub_frame" as const),
		Match.when("stylesheet", () => "stylesheet" as const),
		Match.when("script", () => "script" as const),
		Match.when("image", () => "image" as const),
		Match.when("font", () => "font" as const),
		Match.when("object", () => "object" as const),
		Match.when("xhr", () => "xmlhttprequest" as const),
		Match.when("ping", () => "ping" as const),
		Match.when("cspReport", () => "csp_report" as const),
		Match.when("media", () => "media" as const),
		Match.when("webSocket", () => "websocket" as const),
		Match.orElse(() => "other" as const),
	)

const requestFromElectron = (
	details: Electron.OnBeforeRequestListenerDetails | Electron.OnHeadersReceivedListenerDetails,
	pageUrl: string,
) => {
	const request = Request.fromRawDetails({
		url: details.url,
		sourceUrl: details.referrer || pageUrl || details.url,
		type: resourceTypeOf(details.resourceType),
	})
	if (request.type === "other") request.guessTypeOfRequest()
	return request
}

const pageUrlOf = (
	details: Electron.OnBeforeRequestListenerDetails | Electron.OnHeadersReceivedListenerDetails,
): string =>
	details.webContents !== undefined && !details.webContents.isDestroyed()
		? details.webContents.getURL()
		: details.referrer || details.url

export const listenForAdBlockerSessions = (): AdBlockerHostInbox => {
	const sessions = new Set<Session>()
	const contentsSet = new Set<WebContents>()
	const redirectServer = startAdBlockerRedirectServer()
	let currentAdapter: AdBlockerAdapter | null = null
	const cleanups: Array<() => void> = []

	// Always answer synchronous document-start scriptlet queries from `media-preload.ts` so a frame
	// never blocks before `bind` runs or after unbind.
	ipcMain.on(Channel.adBlockerScriptlets, (event, frameUrl: unknown) => {
		// BOUNDARY: the frame's `window.location.href` from the sandboxed preload.
		const url = typeof frameUrl === "string" && frameUrl !== "" ? frameUrl : event.sender.getURL()
		event.returnValue = currentAdapter === null ? [] : currentAdapter.scriptletsFor(url)
	})

	const wireSession = (session: Session, adapter: AdBlockerAdapter) => {
		session.webRequest.onBeforeRequest((details, callback) => {
			if (details.resourceType === "mainFrame" || redirectServer.isOwnUrl(details.url)) {
				return callback({ cancel: false })
			}
			const pageUrl = pageUrlOf(details)
			const verdict = adapter.evaluate(
				pageUrl,
				requestFromElectron(details, pageUrl),
				details.webContentsId,
			)
			Match.value(verdict).pipe(
				Match.tags({
					Allow: () => callback({ cancel: false }),
					Block: () => callback({ cancel: true }),
					Redirect: ({ resource }) =>
						callback({ redirectURL: redirectServer.urlFor(resource) ?? resource.dataUrl }),
				}),
				Match.exhaustive,
			)
		})
		session.webRequest.onHeadersReceived((details, callback) => {
			if (details.resourceType !== "mainFrame" && details.resourceType !== "subFrame") {
				return callback({})
			}
			const pageUrl = pageUrlOf(details)
			const rawCsp = adapter.cspFor(pageUrl, requestFromElectron(details, pageUrl))
			if (rawCsp === undefined) return callback({})
			const responseHeaders = { ...(details.responseHeaders ?? {}) }
			const policies = rawCsp
				.split(";")
				.map((part) => part.trim())
				.filter((part) => part !== "")
			for (const [name, values] of Object.entries(responseHeaders)) {
				if (name.toLowerCase() === "content-security-policy") {
					policies.push(...values)
					delete responseHeaders[name]
				}
			}
			responseHeaders["content-security-policy"] = [policies.join("; ")]
			callback({ responseHeaders })
		})
		cleanups.push(() => {
			session.webRequest.onBeforeRequest(null)
			session.webRequest.onHeadersReceived(null)
		})
	}

	const wireContents = (contents: WebContents, adapter: AdBlockerAdapter) => {
		const onStartNav = (
			_event: Electron.Event,
			_url: string,
			isInPlace: boolean,
			isMainFrame: boolean,
		) => {
			if (isMainFrame && !isInPlace) adapter.resetPage(contents.id)
		}
		const onDomReady = () => {
			if (contents.isDestroyed()) return
			const styles = adapter.cosmeticsFor(contents.getURL())
			if (styles.length > 0) {
				void contents.insertCSS(styles, { cssOrigin: "user" }).catch(() => undefined)
			}
		}
		const onDestroyed = () => {
			adapter.forgetPage(contents.id)
		}
		contents.on("did-start-navigation", onStartNav)
		contents.on("dom-ready", onDomReady)
		contents.once("destroyed", onDestroyed)
		cleanups.push(() => {
			if (!contents.isDestroyed()) {
				contents.off("did-start-navigation", onStartNav)
				contents.off("dom-ready", onDomReady)
				contents.off("destroyed", onDestroyed)
			}
		})
	}

	app.on("session-created", (session) => {
		sessions.add(session)
		if (currentAdapter !== null) wireSession(session, currentAdapter)
	})

	app.on("web-contents-created", (_event, contents) => {
		contentsSet.add(contents)
		contents.once("destroyed", () => {
			contentsSet.delete(contents)
		})
		if (currentAdapter !== null) wireContents(contents, currentAdapter)
	})

	return {
		bind: (adapter) => {
			currentAdapter = adapter
			for (const session of sessions) wireSession(session, adapter)
			for (const contents of contentsSet) {
				if (!contents.isDestroyed()) wireContents(contents, adapter)
			}
			return () => {
				currentAdapter = null
				for (const cleanup of cleanups.splice(0)) cleanup()
				void redirectServer.close()
			}
		},
	}
}

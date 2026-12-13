/**
 * Bridges Electron's `session-created` and `web-contents-created` events to the portable Effect
 * `AdBlocker` service. Lives under `engine/electron/` so the rest of the shell stays Electron-free.
 */
import { Request, type RequestType } from "@ghostery/adblocker"
import { Match } from "effect"
import { app, type Session, type WebContents } from "electron"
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

const requestFromElectron = (details: Electron.OnBeforeRequestListenerDetails, pageUrl: string) =>
	Request.fromRawDetails({
		url: details.url,
		sourceUrl: details.referrer || pageUrl || details.url,
		type: resourceTypeOf(details.resourceType),
	})

export const listenForAdBlockerSessions = (): AdBlockerHostInbox => {
	const sessions = new Set<Session>()
	const contentsSet = new Set<WebContents>()
	let currentAdapter: AdBlockerAdapter | null = null
	const cleanups: Array<() => void> = []

	const wireSession = (session: Session, adapter: AdBlockerAdapter) => {
		session.webRequest.onBeforeRequest((details, callback) => {
			if (details.resourceType === "mainFrame") return callback({ cancel: false })
			const pageUrl =
				details.webContents !== undefined && !details.webContents.isDestroyed()
					? details.webContents.getURL()
					: details.referrer || details.url
			const verdict = adapter.evaluate(
				pageUrl,
				requestFromElectron(details, pageUrl),
				details.webContentsId,
			)
			Match.value(verdict).pipe(
				Match.tags({
					Allow: () => callback({ cancel: false }),
					Block: () => callback({ cancel: true }),
					Redirect: ({ url }) => callback({ redirectURL: url }),
				}),
				Match.exhaustive,
			)
		})
		cleanups.push(() => {
			session.webRequest.onBeforeRequest(null)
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
			}
		},
	}
}

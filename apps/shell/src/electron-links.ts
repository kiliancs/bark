/**
 * Links from outside Bark: another app opening a link while Bark is the default browser (`open-url` on
 * macOS), a web page on disk macOS opens with Bark (`open-file`: an HTML file, which it hands to the default
 * browser, whether it is opened by path or by its `file:` URL), a link on the command line at launch, or one
 * passed to a second launch, which hands it to the running Bark (`second-instance`).
 *
 * macOS sends `open-url` and `open-file` for what launched Bark before the app is ready, long before the
 * browser exists, so the listening starts as the main process starts (`listenForLinks`), and the links wait
 * until the browser takes them.
 */
import type { ExternalLink, LinkInbox } from "./links.ts"
import { app } from "electron"
import { pathToFileURL } from "node:url"
import { isWebLink, linksIn } from "./link-sites.ts"

/**
 * Starts listening for links from outside. Call it as the main process starts, before the app is
 * ready, so the link that launched Bark is not missed.
 */
export const listenForLinks = (argv: ReadonlyArray<string>): LinkInbox => {
	const waiting: Array<ExternalLink> = linksIn(argv).map((url) => ({ url, source: "Cli" }))
	let handler: ((link: ExternalLink) => void) | null = null
	const deliver = (link: ExternalLink) => {
		if (handler === null) waiting.push(link)
		else handler(link)
	}
	const arrive = (url: string, source: ExternalLink["source"]) => {
		if (isWebLink(url)) deliver({ url, source })
	}
	app.on("open-url", (event, url) => {
		event.preventDefault()
		arrive(url, "OpenUrl")
	})
	// A file is not a web link, but macOS only hands Bark the files it opens as a browser: web pages.
	app.on("open-file", (event, path) => {
		event.preventDefault()
		deliver({ url: pathToFileURL(path).href, source: "OpenFile" })
	})
	app.on("second-instance", (_event, secondArgv) => {
		for (const url of linksIn(secondArgv)) arrive(url, "SecondInstance")
	})
	return {
		take: (handle) => {
			handler = handle
			for (const link of waiting.splice(0)) handle(link)
		},
	}
}

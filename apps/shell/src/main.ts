import * as NodeServices from "@effect/platform-node/NodeServices"
import { Cause, Effect, Layer } from "effect"
import { app, crashReporter, dialog, nativeImage, safeStorage } from "electron"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { release } from "node:os"
import { join } from "node:path"
import { serveControl } from "./control/Control.ts"
import { ElectronDesktop } from "./engine/electron/ElectronDesktop.ts"
import { ElectronEngine } from "./engine/electron/ElectronEngine.ts"
import { connectWebKit } from "./engine/electron/hybrid.ts"
import { makeGate, MAX_STRAYS, STARTUP_LOG, startupFailureMessage } from "./failures.ts"
import { quitWithoutAsking } from "./engine/electron/quitting.ts"
import { SyncHost } from "./sync/vault.ts"
import { BrowserRuntime } from "./runtime.ts"
import { AdBlockerHost } from "./adblocker.ts"
import { listenForAdBlockerSessions } from "./engine/electron/adblocker-host.ts"
import { IncomingLinks } from "./links.ts"
import { listenForLinks } from "./electron-links.ts"
import { installMenu } from "./menu.ts"
import shell from "../package.json" with { type: "json" }
import { versionLabel } from "./updates.ts"
import { ElectronUpdater } from "./electron-updater.ts"
import { chromeUserAgent } from "./user-agent.ts"

app.setName("Kark")
// The session's user agent reaches the main frame's `navigator.userAgent` only: a cross-site frame, such as
// Cloudflare's Turnstile, runs in its own process with the app's, and turns away a user agent other than the one
// its requests send.
app.userAgentFallback = chromeUserAgent(app.userAgentFallback)

/**
 * Logs a failure that escaped everything else (`failures.ts`). Until the browser is up it goes to the
 * console; then through the browser's logger, which reports it when the user shares usage.
 */
let logStray = (what: string, cause: Cause.Cause<never>) => Effect.runSync(Effect.logError(what, cause))
const strays = makeGate(MAX_STRAYS)
/** BOUNDARY: whatever was thrown or rejected with. */
const stray = (what: string, error: unknown) => {
	if (!strays()) return
	try {
		logStray(what, Cause.die(error))
	} catch {
		// Logging it failed too: there is nothing left to tell, and throwing here would end the process.
	}
}
process.on("uncaughtException", (error) => stray("Uncaught exception", error))
process.on("unhandledRejection", (reason) => stray("Unhandled rejection", reason))
const logStrays = Effect.gen(function* () {
	const runFork = Effect.runForkWith(yield* Effect.context<never>())
	logStray = (what, cause) => void runFork(Effect.logError(what, cause))
})

/**
 * Bark could not start: says so in a dialog, with where the details were written, and exits, rather than
 * running on with no window.
 */
const failToStart = (details: string) => {
	let log: string | undefined = join(app.getPath("logs"), STARTUP_LOG)
	try {
		mkdirSync(app.getPath("logs"), { recursive: true })
		writeFileSync(log, `${new Date().toISOString()}\n${details}\n`)
	} catch {
		log = undefined
	}
	dialog.showErrorBox("Kark could not start", startupFailureMessage(log))
	app.exit(1)
}

/**
 * Bark's icon in the Dock and the About panel. Run as `electron .`, the app is Electron's own bundle,
 * whose icon macOS shows until this replaces it; a packaged app would carry it in its bundle instead.
 */
const ICON_PATH = join(import.meta.dirname, "../../../assets/brand/app-icon.png")
const ICON = nativeImage.createFromPath(ICON_PATH)
void app
	.whenReady()
	.then(() => {
		// Bark's own version (from `package.json`) rather than Electron's, which the panel shows otherwise.
		const about: Electron.AboutPanelOptionsOptions = {
			applicationName: "Kark",
			applicationVersion: versionLabel(app.getVersion(), shell.beta),
			version: `Chromium ${process.versions.chrome}`,
			copyright: `© ${new Date().getFullYear()} Kark`,
		}
		if (!ICON.isEmpty()) {
			app.dock?.setIcon(ICON)
			about.iconPath = ICON_PATH
		}
		app.setAboutPanelOptions(about)
	})
	.catch((error: unknown) => stray("Setting Bark's icon and About panel", error))
// A separate profile (cookies, extensions, history) for development and tests.
if (process.env.BARK_PROFILE_DIR !== undefined) app.setPath("userData", process.env.BARK_PROFILE_DIR)

// A native crash, Bark's own or one of its processes', leaves a minidump in the profile's `Crashpad` folder
// to look at; nothing is uploaded. That a process went is reported, without the dump (`processGoneUsage`).
crashReporter.start({ uploadToServer: false })

// Before anything else: the link another app launched Bark to open arrives before the app is ready.
const links = listenForLinks(process.argv)
const adBlockerHost = listenForAdBlockerSessions()

// One browser per profile: a second launch would fight the first over its storage.
if (!app.requestSingleInstanceLock()) app.exit(0)

/**
 * Asked to stop (`kill`, Ctrl+C), quit as the menu's Quit does, without asking about downloads in progress:
 * nobody may be there to answer. A quit that has not finished in a few seconds exits anyway: a half-quit
 * Bark would keep its profile while another one starts in it.
 */
const QUIT_DEADLINE_MS = 5_000
let quitting = false
/** Starts the deadline, once; gives whether this call started it. */
const startQuitDeadline = () => {
	if (quitting) return false
	quitting = true
	setTimeout(() => app.exit(0), QUIT_DEADLINE_MS)
	return true
}
for (const signal of ["SIGTERM", "SIGINT"] as const)
	process.on(signal, () => {
		if (startQuitDeadline()) quitWithoutAsking()
	})
// A quit from the app starts the deadline once its windows have closed, after any `beforeunload` Stay.
app.on("will-quit", startQuitDeadline)

const requireKeyStore = async () => {
	if (
		!(await safeStorage.isAsyncEncryptionAvailable()) ||
		(process.platform === "linux" &&
			["unknown", "basic_text"].includes(safeStorage.getSelectedStorageBackend()))
	)
		throw new Error("Secure storage unavailable")
}

/**
 * Whether sites can open in WebKit beside Chromium, in the same window (`engine/electron/hybrid.ts`): in
 * beta builds on macOS 14 and later, where WebKit keeps a profile's website data on disk, when the build has
 * the WebKit addon. `BARK_HYBRID=1` or `0` turns it on or off in any build.
 */
const hybridEngine =
	process.platform === "darwin" &&
	Number.parseInt(release(), 10) >= 23 &&
	(process.env.BARK_HYBRID ?? (shell.beta ? "1" : "0")) === "1" &&
	existsSync(join(import.meta.dirname, "embedded-webkit.node"))

/**
 * The web engine the browser runs on, and the desktop it runs in: Chromium and macOS, by way of Electron,
 * with WebKit for the sites that open in it when `hybridEngine`. BrowserRuntime consumes the page, window,
 * UI and desktop services from @bark/engine.
 */
/**
 * The engine with WebKit beside it, or Chromium alone when the addon will not load (a damaged install): the
 * browser must still start, so it can update out of it.
 */
const engine = () => {
	if (!hybridEngine) return ElectronEngine
	try {
		return connectWebKit(app.getPath("userData"), true).platform
	} catch (error) {
		console.error("Could not load WebKit; every site opens in Chromium", error)
		return ElectronEngine
	}
}

const Platform = Layer.mergeAll(
	engine(),
	ElectronDesktop,
	Layer.succeed(SyncHost, {
		choose: async (create) => {
			const title = create
				? "Create Bark Sync inside this folder"
				: "Choose the folder containing Bark Sync"
			const picked = await dialog.showOpenDialog({
				title,
				message: title,
				buttonLabel: create ? "Create Bark Sync" : "Join Bark Sync",
				properties: create ? ["openDirectory", "createDirectory"] : ["openDirectory"],
			})
			return picked.canceled ? undefined : picked.filePaths[0]
		},
		protect: async (text) => {
			await requireKeyStore()
			return safeStorage.encryptStringAsync(text)
		},
		unlock: async (wrapped) => {
			await requireKeyStore()
			return (await safeStorage.decryptStringAsync(wrapped)).result
		},
	}),
)

const Main = Layer.mergeAll(
	Layer.effectDiscard(installMenu),
	Layer.effectDiscard(serveControl),
	Layer.effectDiscard(logStrays),
).pipe(
	Layer.provide(BrowserRuntime),
	Layer.provide(
		Layer.mergeAll(
			Platform,
			ElectronUpdater,
			IncomingLinks.layer(links),
			AdBlockerHost.layer(adBlockerHost),
			NodeServices.layer,
		),
	),
)

// Building the layers is starting Bark: a failure there (not a quit, which interrupts) is one to start.
Layer.launch(Main).pipe(
	Effect.tapCause((cause) =>
		Cause.hasInterruptsOnly(cause)
			? Effect.void
			: Effect.logError("Bark could not start", cause).pipe(
					Effect.andThen(Effect.sync(() => failToStart(Cause.pretty(cause)))),
				),
	),
	Effect.runFork,
)

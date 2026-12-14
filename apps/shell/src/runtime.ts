import * as NodeServices from "@effect/platform-node/NodeServices"
import { Arc } from "./arc-import.ts"
import { Chromium } from "./chromium-import.ts"
import { AdBlocker, AdBlockerHost } from "./adblocker.ts"
import { ArchiveStore } from "./archive.ts"
import { LinkGate } from "./link-gate.ts"
import { LinkRouter } from "./link-router.ts"
import { IncomingLinks } from "./links.ts"
import { PopupBlocker } from "./popups.ts"
import { Updater } from "./updater.ts"
import { Browser, StartUrl } from "./browser.ts"
import { CommandLineTool } from "./cli-install.ts"
import { Feedback } from "./feedback.ts"
import { GitHub } from "./github.ts"
import { Haptics } from "./haptics.ts"
import { Storage } from "./storage.ts"
import { Telemetry, TelemetryExport } from "./telemetry.ts"
import { Layer } from "effect"

/** The same application graph runs in the packaged app and the engine tests. */
const browserRuntime = ({
	feedback = Feedback.layer,
	arc = Arc.layer,
	chromium = Chromium.layer,
	commandLineTool = CommandLineTool.layer,
	gitHub = GitHub.layer,
	haptics = Haptics.layer,
} = {}) =>
	Browser.layer.pipe(
		Layer.provide(
			Layer.mergeAll(
				ArchiveStore.layer,
				LinkRouter.layer,
				LinkGate.layer,
				AdBlocker.layer,
				PopupBlocker.layer,
			),
		),
		Layer.provideMerge(
			Layer.mergeAll(
				arc,
				chromium.pipe(Layer.provide(arc)),
				commandLineTool,
				feedback,
				gitHub,
				haptics,
			),
		),
		Layer.provide(TelemetryExport),
		Layer.provideMerge(Telemetry.layer),
		Layer.provideMerge(Storage.layer),
		Layer.provideMerge(NodeServices.layer),
	)

export const BrowserRuntime = browserRuntime()

/** A host under test supplies only Engine, WindowHost, UiHost and Desktop. */
export const developmentBrowser = (url = "about:blank", services?: Parameters<typeof browserRuntime>[0]) =>
	browserRuntime(services).pipe(
		Layer.provide(
			Layer.mergeAll(
				Layer.succeed(StartUrl, url),
				Updater.development,
				IncomingLinks.empty,
				AdBlockerHost.noop,
			),
		),
	)

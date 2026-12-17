/**
 * Bark's updates on the Mac, as Arc's, without a framework: it reads the static feed every release
 * publishes (`updates.ts`), quietly a little after launch and every few hours, downloads the zip of the
 * app it names when that is newer, and checks it as Squirrel.Mac did: the new app's code signature must
 * meet the running app's designated requirement (Bark's identifier, signed by the same team's Developer
 * ID), and say the version the feed promised. Then the sidebar offers Restart to Update; ignored, the
 * update installs when Bark quits. Installing waits for Bark to exit, puts the new app where the old one
 * was (the old one back if that fails) and, for Restart to Update, opens it.
 *
 * Only an installed Bark updates (`Desktop.isPackaged`), and only from where it can replace itself.
 * `BARK_UPDATE_URL` reads a feed on this machine instead (to try an update) and `BARK_UPDATES=0` turns
 * updates off.
 */
import { resolveUpdateFeed, Updater } from "../updater.ts"
import { spawn } from "node:child_process"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { Desktop } from "@bark/engine/desktop"
import { updateBusy, type UpdateState } from "@bark/protocol"
import { Data, Effect, FiberSet, FileSystem, Layer, Schedule, Stream } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { makeTimer } from "../timers.ts"
import {
	designatedRequirementOf,
	feedUrlOf,
	installProblem,
	offeredUpdate,
	stepUpdate,
	UpdateFeed,
	versionLabel,
	type UpdateEvent,
} from "../updates.ts"

/** How long after launch the first quiet check waits, so it does not slow the window opening. */
const FIRST_CHECK_AFTER = "30 seconds"
/** How often Bark looks again while it runs, as Arc does. */
const CHECK_EVERY = "4 hours"
/** How long a finished check's message stays at the sidebar's foot. */
const UP_TO_DATE_SHOWN = "6 seconds"
const FAILURE_SHOWN = "12 seconds"
/** The longest a feed may take to read; the download itself is not timed. */
const FEED_TIMEOUT = "30 seconds"
/** Where updates are downloaded and unpacked before they install. */
const UPDATES_DIR = join(homedir(), "Library", "Caches", "dev.bark.browser", "Updates")

/** How long, in tenths of a second, the installer waits for what Bark started once Bark has gone. */
const CHILDREN_WAIT = 100

/** Why an update did not go through, in words for the user. */
class UpdateFailed extends Data.TaggedError("UpdateFailed")<{ readonly message: string }> {}

/**
 * Installs the update once Bark has gone: `$1` is Bark's process, `$2` the new app, `$3` the app to
 * replace, `$4` `1` to open it after. Bark is more than that process: what it started from the app (its
 * window's, `bark-rune`) is asked first, while Bark is still there to be its parent, and waited for too,
 * though no longer than `CHILDREN_WAIT` tenths of a second; one still running from the old app would be
 * what `open` brings to the front, in place of the new one. Bark opened again meanwhile runs from the old
 * app, which is then left as it is: the update installs at the next quit. The new app is copied beside the
 * old first, so the swap is two renames on one volume, and the old one goes back if the second fails (and
 * if that fails too, the copy of it is left where it is). Its
 * arguments are never part of the script, so no path can change what it runs.
 */
export const INSTALL_SCRIPT = `
children="$(pgrep -P "$1" | grep -vx "$$")"
while kill -0 "$1" 2>/dev/null; do sleep 0.2; done
waited=0
for child in $children; do
  while kill -0 "$child" 2>/dev/null && [ "$waited" -lt ${CHILDREN_WAIT} ]; do sleep 0.1; waited=$((waited + 1)); done
done
if pgrep -f "$3/Contents/" >/dev/null; then exit 1; fi
stage="$(dirname "$3")/.Kark-update-$$"
mkdir "$stage" || exit 1
if ! ditto "$2" "$stage/Kark.app" || ! mv "$3" "$stage/old.app"; then rm -rf "$stage"; exit 1; fi
mv "$stage/Kark.app" "$3" || mv "$stage/old.app" "$3" || exit 1
rm -rf "$stage" "$(dirname "$2")"
if [ "$4" = 1 ]; then open "$3"; fi
`

export const MacUpdater = Layer.effect(
	Updater,
	Effect.gen(function* () {
		const desktop = yield* Desktop
		const fs = yield* FileSystem.FileSystem
		const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
		const http = yield* HttpClient.HttpClient
		const dismissal = yield* makeTimer
		const runFork = yield* FiberSet.makeRuntime()
		let betaUpdates = false
		/** The downloaded update, checked and ready to install. */
		let ready: string | undefined
		/** The installer has been started, by Restart to Update: quitting starts no other. */
		let installing = false
		const listeners = new Set<() => void>()
		let state: UpdateState = {
			version: versionLabel(desktop.version, process.env.BARK_BETA === "true"),
			status: { _tag: "Idle" },
			manual: false,
		}

		const apply = (event: UpdateEvent) => {
			const next = stepUpdate(state, event)
			if (next === state) return
			state = next
			const tag = state.status._tag
			if (tag === "UpToDate" || tag === "Failed")
				dismissal.restart(
					tag === "UpToDate" ? UP_TO_DATE_SHOWN : FAILURE_SHOWN,
					Effect.sync(() => apply({ _tag: "Dismissed" })),
				)
			else dismissal.cancel()
			for (const listener of listeners) listener()
		}

		/** The running app: `Bark.app`, two folders above its resources. */
		const app = dirname(dirname(desktop.resourcesPath))
		const feed = desktop.isPackaged ? feedUrlOf(process.env) : undefined
		const writable = yield* fs.access(dirname(app), { writable: true }).pipe(
			Effect.as(true),
			Effect.orElseSucceed(() => false),
		)
		/** Why this Bark cannot update, said when the user checks; quiet checks do not run at all. */
		const cannot = !desktop.isPackaged
			? "Updates only work in a released Bark, not one run from its source."
			: feed === undefined
				? "Updates are turned off (BARK_UPDATES=0)."
				: (installProblem(app) ??
					(writable ? undefined : `Bark cannot replace itself in ${dirname(app)}.`))

		/** Runs a tool and gives back what it printed, failing with `message` unless it exits with 0. */
		const run = (message: string, command: string, args: ReadonlyArray<string>) =>
			Effect.scoped(
				Effect.gen(function* () {
					const handle = yield* spawner.spawn(ChildProcess.make(command, [...args]))
					const [printed, code] = yield* Effect.all(
						[handle.all.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode],
						{ concurrency: "unbounded" },
					)
					if (code !== 0)
						return yield* new UpdateFailed({ message: `${message}: ${printed.trim()}` })
					return printed
				}),
			).pipe(
				Effect.catchTag("PlatformError", (error) =>
					Effect.fail(new UpdateFailed({ message: `${message}: ${error.message}` })),
				),
			)

		/** Downloads the update, unpacks it, and checks it is Bark, from Bark's team, at `version`. */
		const download = (url: string, version: string) =>
			Effect.gen(function* () {
				const requirement = designatedRequirementOf(
					yield* run("Bark could not read its own signature", "/usr/bin/codesign", [
						"-d",
						"-r-",
						app,
					]),
				)
				if (requirement === undefined)
					return yield* new UpdateFailed({
						message: "This Bark is not signed, so it cannot update.",
					})
				yield* fs.remove(UPDATES_DIR, { recursive: true, force: true })
				yield* fs.makeDirectory(UPDATES_DIR, { recursive: true })
				const zip = join(UPDATES_DIR, "Bark.zip")
				yield* HttpClientResponse.stream(
					http.get(url).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk)),
				).pipe(Stream.run(fs.sink(zip)))
				const unpacked = join(UPDATES_DIR, `Bark-${version}`)
				yield* run("The update could not be unpacked", "/usr/bin/ditto", ["-x", "-k", zip, unpacked])
				yield* fs.remove(zip)
				const next = join(unpacked, "Kark.app")
				yield* run("The update is not signed by Bark's developer", "/usr/bin/codesign", [
					"--verify",
					"--deep",
					"--strict",
					"-R",
					`=${requirement}`,
					next,
				])
				const said = yield* run("The update has no version", "/usr/bin/plutil", [
					"-extract",
					"CFBundleShortVersionString",
					"raw",
					"-o",
					"-",
					join(next, "Contents", "Info.plist"),
				])
				if (said.trim() !== version)
					return yield* new UpdateFailed({
						message: `The update says it is ${said.trim()}, not ${version}.`,
					})
				return next
			})

		/** Reads the feed at `url` and downloads what it offers, saying how it goes. */
		const lookFor = (url: string, beta: boolean) =>
			Effect.gen(function* () {
				const read = yield* http.get(url).pipe(
					Effect.flatMap(HttpClientResponse.filterStatusOk),
					Effect.flatMap(HttpClientResponse.schemaBodyJson(UpdateFeed)),
					Effect.timeout(FEED_TIMEOUT),
					Effect.mapError(() => new UpdateFailed({ message: "Bark could not check for updates." })),
				)
				const offered = offeredUpdate(read, desktop.version, url)
				if (offered === undefined) return apply({ _tag: "NotAvailable" })
				apply({ _tag: "Available" })
				ready = yield* download(offered.url, offered.version)
				apply({ _tag: "Downloaded", version: versionLabel(offered.version, beta) })
			})

		/** Looks for an update now. The user's check says how it goes; a quiet one only shows a ready one. */
		const check = (manual: boolean) => {
			if (state.status._tag === "Ready") return
			const running = updateBusy(state.status)
			apply({ _tag: "CheckStarted", manual })
			if (running) return
			if (cannot !== undefined || feed === undefined) {
				apply({ _tag: "Failed", message: cannot ?? "Bark cannot update itself." })
				return
			}
			void runFork(
				resolveUpdateFeed(feed, betaUpdates).pipe(
					Effect.provideService(HttpClient.HttpClient, http),
					Effect.catch((error) =>
						// A temporary GitHub API outage must not block stable updates in the background.
						state.manual ? Effect.fail(error) : Effect.succeed({ url: feed, beta: false }),
					),
					Effect.mapError(() => new UpdateFailed({ message: "Bark could not check for updates." })),
					Effect.flatMap((target) => lookFor(target.url, target.beta)),
					Effect.catch((error) =>
						Effect.logWarning("The update did not go through", error.message).pipe(
							Effect.andThen(
								Effect.sync(() =>
									apply({
										_tag: "Failed",
										message: error.message.endsWith(".")
											? error.message
											: `Bark could not update: ${error.message}`,
									}),
								),
							),
						),
					),
				),
			)
		}

		/**
		 * Starts the installer, which outlives Bark. Node's own spawn, not Effect's: a scoped Effect child
		 * process is killed when its scope closes, and this one must wait for Bark to exit.
		 */
		const install = (relaunch: boolean) => {
			if (ready === undefined || installing) return
			installing = true
			spawn(
				"/bin/sh",
				["-c", INSTALL_SCRIPT, "bark-update", String(process.pid), ready, app, relaunch ? "1" : "0"],
				{
					detached: true,
					stdio: "ignore",
				},
			).unref()
		}
		// Ignored, the update installs as Bark quits.
		desktop.willQuit(() => install(false))

		if (cannot === undefined)
			yield* Effect.sync(() => check(false)).pipe(
				Effect.repeat(Schedule.spaced(CHECK_EVERY)),
				Effect.delay(FIRST_CHECK_AFTER),
				Effect.forkScoped,
			)

		return {
			state: () => state,
			setBetaUpdates: (enabled: boolean) => {
				betaUpdates = enabled
			},
			/** Looks for an update now, as Check for Updates… does. */
			check: () => check(true),
			/** Quits and opens the downloaded update. */
			restart: () => {
				if (state.status._tag !== "Ready") return
				install(true)
				desktop.quit()
			},
			/** Calls `listener` after every change to the state; gives back how to stop. */
			onChange: (listener: () => void) => {
				listeners.add(listener)
				return () => listeners.delete(listener)
			},
		}
	}),
)

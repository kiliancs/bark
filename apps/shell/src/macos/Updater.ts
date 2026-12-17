/**
 * Bark's updates on the Mac, as Arc's, without a framework: it reads the static feed every release
 * publishes (`updates.ts`), quietly a little after launch and every few hours, downloads the zip of the
 * app it names when that is newer, and checks it as Squirrel.Mac did: the new app's code signature must
 * meet the running app's designated requirement (Bark's identifier, signed by the same team's Developer
 * ID), and say the version the feed promised. Then the sidebar offers Restart to Update; ignored, the
 * update installs when Bark quits. Installing waits for Bark to exit, puts the new app where the old one
 * was (the old one back if that fails) and, for Restart to Update, opens it. Restart to Update keeps the
 * window's last frame on screen meanwhile, with an updating indicator until the new shell has drawn
 * (`Handoff.swift`): no window goes, and none jumps.
 *
 * Only an installed Bark updates (`Desktop.isPackaged`), and only from where it can replace itself.
 * `BARK_UPDATE_URL` reads a feed on this machine instead (to try an update) and `BARK_UPDATES=0` turns
 * updates off.
 */
import { resolveUpdateFeed, Updater } from "../updater.ts"
import { spawn } from "node:child_process"
import { existsSync, rmSync, statSync } from "node:fs"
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
/**
 * Where Restart to Update keeps the window's last frame (`Handoff.swift`), for the stand-in that shows it
 * as the apps swap and the new Bark that opens behind it (`RuneHandoff`).
 */
export const HANDOFF_DIR = join(homedir(), "Library", "Caches", "dev.bark.browser", "Handoff")
/** What the stand-in writes in `HANDOFF_DIR` once it is on screen, and goes once its file does. */
const HELD_FILE = "held"

/** How long, in tenths of a second, the installer waits for what Bark started once Bark has gone. */
const CHILDREN_WAIT = 100
/** The longest Restart to Update waits for the stand-in's window before it quits anyway. */
const STAND_IN_WAIT = "1200 millis"

/** Both versions support the same staging check. Version 2 requires an app launch after the swap. */
export const supportsPreflight = (value: string) => ["1", "2"].includes(value.trim())

/** Why an update did not go through, in words for the user. */
class UpdateFailed extends Data.TaggedError("UpdateFailed")<{ readonly message: string }> {}

/**
 * Installs the update once Bark has gone: `$1` is Bark's process, `$2` the new app, `$3` the app to
 * replace, `$4` `1` to open it after, and, for a restart that keeps the window's last frame, `$5` the
 * folder it is in and `$6` the stand-in's process: the old app's native executable (`--hold`), which shows
 * the frame until the new Bark takes its `held` file. Nothing waits for it, and it is the one process of the
 * old app that may still run as the apps swap. Should the install not go ahead, the folder goes, and the
 * stand-in with it. As it is an app of the old bundle's still running, the new one is opened as a new
 * instance (`open -n`), not taken for it.
 * On restart, the shell has already awaited Rune's exit. Wait for processes using the bundle, including
 * Chromium helpers and a reopened Bark, without waiting on unrelated tools the shell started. On a
 * normal quit we can also give every direct child time to finish. Move the verified bundle into place
 * on the same volume; only a different volume needs a staged copy. Keep the old bundle for rollback.
 * All paths are positional arguments.
 */
export const INSTALL_SCRIPT = String.raw`
hold=0
if [ -n "$5" ] && [ -n "$6" ]; then hold="$6"; fi
stage="$(dirname "$3")/.Kark-update-$$"
trap 'if [ "$hold" != 0 ]; then rm -rf "$5"; fi' EXIT
children=""
if [ "$4" != 1 ]; then children="$(pgrep -P "$1" | grep -vx "$$" | grep -vx "$hold")"; fi
while kill -0 "$1" 2>/dev/null; do sleep 0.05; done
waited=0
for child in $children; do
  while kill -0 "$child" 2>/dev/null && [ "$waited" -lt ${CHILDREN_WAIT} ]; do sleep 0.1; waited=$((waited + 1)); done
done
mkdir "$stage" || exit 1
next="$2"
volume="$(stat -f %d "$stage")"
if [ -z "$volume" ] || [ "$(stat -f %d "$2")" != "$volume" ]; then
  next="$stage/Kark.app"
  ditto "$2" "$next" || { rm -rf "$stage"; exit 1; }
fi
helpers=0
bundle="$(printf '%s\n' "$3/Contents/" | sed 's/[][\\.^$*+?{}()|]/\\&/g')"
while pgrep -f "$bundle" | grep -vx "$hold" | grep -q .; do
  if [ "$helpers" -ge 20 ]; then rm -rf "$stage"; exit 1; fi
  sleep 0.1
  helpers=$((helpers + 1))
done
if ! mv "$3" "$stage/old.app"; then rm -rf "$stage"; exit 1; fi
mv "$next" "$3" || mv "$stage/old.app" "$3" || exit 1
if [ "$4" = 1 ] && [ "$hold" = 0 ]; then open "$3"; fi
if [ "$4" = 1 ] && [ "$hold" != 0 ]; then
  trap - EXIT
  touch "$5/opening"
  open -n "$3" || rm -rf "$5"
fi
rm -rf "$stage" "$(dirname "$2")"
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
		/**
		 * Restart to Update was pressed: the quit, whenever it goes ahead (it may wait on a question, or be
		 * called off and come later, as the installer it started waited before), opens the update.
		 */
		let restartAsked = false
		/** Restart to Update is keeping the window's frame, and quits once it is on screen. */
		let keeping = false
		/** The stand-in's process, showing the window's frame from `HANDOFF_DIR` over it as Bark quits. */
		let standIn: number | undefined
		let prepared = false
		let restartPipe: NodeJS.WritableStream | undefined
		/**
		 * Removes the kept frame, and with it the stand-in (`--hold`). Never throws: it runs as Bark quits and
		 * as it asks, and the stand-in may be writing in the folder as it goes, so it is tried again then.
		 */
		const removeFrame = () => {
			try {
				rmSync(HANDOFF_DIR, { recursive: true, force: true, maxRetries: 3 })
			} catch {
				// Left: the new Bark opens behind no frame without a stand-in holding it (`RuneHandoff`).
			}
		}
		/** Ends the stand-in, so the window under it is seen again. */
		const dropStandIn = () => {
			restartPipe?.end()
			restartPipe = undefined
			if (standIn === undefined) return
			standIn = undefined
			removeFrame()
		}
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
				// Only after checking both the signature and the version. Older releases do not
				// understand this flag. Their normal launch must never run from the staging folder.
				const preflight = yield* run("Checking update capabilities", "/usr/bin/plutil", [
					"-extract",
					"BarkUpdatePreflight",
					"raw",
					"-o",
					"-",
					join(next, "Contents", "Info.plist"),
				]).pipe(Effect.orElseSucceed(() => ""))
				if (supportsPreflight(preflight))
					prepared = yield* run(
						"Preparing the update",
						join(next, "Contents", "Resources", "app", "bark-shell"),
						["--update-preflight"],
					).pipe(
						Effect.timeout("15 seconds"),
						Effect.as(true),
						Effect.orElseSucceed(() => false),
					)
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
		const install = (relaunch: boolean, held?: { readonly dir: string; readonly pid: number }) => {
			if (ready === undefined || installing) return
			installing = true
			spawn(
				"/bin/sh",
				[
					"-c",
					INSTALL_SCRIPT,
					"bark-update",
					String(process.pid),
					ready,
					app,
					relaunch ? "1" : "0",
					...(held === undefined ? [] : [held.dir, String(held.pid)]),
				],
				{
					detached: true,
					stdio: "ignore",
				},
			).unref()
		}
		// Ignored, the update installs as Bark quits. A restart's opens it, behind the stand-in should it still
		// be on screen; one not yet there by now is not waited for.
		desktop.willQuit(() => {
			if (!restartAsked) return install(false)
			const pid = standIn
			if (pid === undefined || !existsSync(join(HANDOFF_DIR, HELD_FILE))) {
				dropStandIn()
				removeFrame()
				return install(true)
			}
			if (restartPipe && ready && !installing) {
				installing = true
				restartPipe.end(JSON.stringify(ready) + "\n")
				restartPipe = undefined
				return
			}
			install(true, { dir: HANDOFF_DIR, pid })
		})
		// A quit's question (downloads, "Leave site?") shows on the window, and may call the restart off.
		desktop.asking(dropStandIn)

		// Start the helper while the old window captures its frame. The pipe releases it
		// only after the image and placement are complete. EOF alone cancels the helper.
		const keepFrame = Effect.gen(function* () {
			if (!desktop.holdFrame || desktop.isAsking()) return
			yield* fs.remove(HANDOFF_DIR, { recursive: true, force: true })
			yield* fs.makeDirectory(HANDOFF_DIR, { recursive: true })
			const holding = spawn(join(app, "Contents", "MacOS", "Bark"), ["--hold", HANDOFF_DIR, "--wait"], {
				detached: true,
				stdio: ["pipe", "ignore", "ignore"],
			})
			const stopped = () =>
				standIn !== holding.pid || holding.exitCode !== null || holding.signalCode !== null
			const failed = () => {
				if (standIn === holding.pid) dropStandIn()
			}
			holding.on("error", failed)
			holding.stdin.on("error", failed)
			holding.unref()
			standIn = holding.pid
			try {
				if (
					holding.pid === undefined ||
					!(yield* desktop.holdFrame(HANDOFF_DIR)) ||
					installing ||
					desktop.isAsking() ||
					stopped()
				)
					return
				// Only the same-volume, preflighted build can swap and restart in the helper.
				const destination = statSync(app, { throwIfNoEntry: false })
				if (
					prepared &&
					ready &&
					destination &&
					statSync(ready, { throwIfNoEntry: false })?.dev === destination.dev
				) {
					restartPipe = holding.stdin
					holding.stdin.write("restart\n")
				} else holding.stdin.end("show\n")
				yield* standInShown(stopped)
			} finally {
				if (restartPipe !== holding.stdin && !holding.stdin.writableEnded) {
					holding.stdin.end()
					failed()
				}
			}
		}).pipe(Effect.ignore)
		/** Done once the stand-in is on screen, or has taken too long to be: Bark's window may go then. */
		const standInShown = (stopped: () => boolean) =>
			fs.exists(join(HANDOFF_DIR, HELD_FILE)).pipe(
				Effect.orElseSucceed(() => false),
				Effect.repeat({
					schedule: Schedule.spaced("20 millis"),
					until: (shown) => shown || stopped(),
				}),
				Effect.timeoutOrElse({ duration: STAND_IN_WAIT, orElse: () => Effect.succeed(false) }),
				Effect.asVoid,
			)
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
			/** Quits and opens the downloaded update, its last frame on screen until the new Bark has drawn. */
			restart: () => {
				if (state.status._tag !== "Ready" || keeping) return
				restartAsked = true
				keeping = true
				void runFork(
					Effect.gen(function* () {
						dropStandIn()
						yield* keepFrame
						desktop.quit()
						// The quit waits on a question that was showing already (a tab closing asks "Leave
						// site?"), or was refused for it: none asks anew to take the stand-in down.
						if (!installing && desktop.isAsking()) dropStandIn()
					}).pipe(Effect.ignore, Effect.ensuring(Effect.sync(() => (keeping = false)))),
				)
			},
			/** Calls `listener` after every change to the state; gives back how to stop. */
			onChange: (listener: () => void) => {
				listeners.add(listener)
				return () => listeners.delete(listener)
			},
		}
	}),
)

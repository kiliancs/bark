/** One close negotiation per tab. Quit joins a close already in progress, and a
 * beforeunload question suspends the deadline until the user answers. */
import type { HostWindow, Page } from "@bark/engine"
import { Desktop } from "@bark/engine/desktop"
import type { TabId } from "@bark/protocol"
import { Deferred, Effect, Exit, type Fiber, Semaphore } from "effect"
import { historyOf, live, type OpenTab, type Profile, thaw, titleOf, urlOf } from "../browser-model.ts"

const UNLOAD_DEADLINE_MS = 3_000

interface ClosingOptions {
	readonly tabs: ReadonlyMap<TabId, OpenTab>
	readonly departing: Set<TabId>
	readonly window: HostWindow
	readonly tearingDown: () => boolean
	readonly runFork: <A, E>(effect: Effect.Effect<A, E>) => Fiber.Fiber<A, E>
	readonly publish: () => void
	readonly isShown: (id: TabId) => boolean
	readonly select: (id: TabId) => void
	readonly keepsPlace: (id: TabId) => boolean
	readonly changed: (owner: Profile) => void
	readonly closePage: (open: OpenTab) => void
	readonly closeFloatingVideo: (open: OpenTab, contents: Page) => void
	readonly rest: (open: OpenTab) => void
	readonly leaveClosing: (open: OpenTab, keeps: boolean) => void
	readonly close: (id: TabId, reopenable: boolean) => void
	readonly stayed: (id: TabId) => void
}

export const makePageClosing = Effect.fn("Browser.makePageClosing")(function* ({
	tabs,
	departing,
	window,
	tearingDown,
	runFork,
	publish,
	isShown,
	select,
	keepsPlace,
	changed,
	closePage,
	closeFloatingVideo,
	rest,
	leaveClosing,
	close,
	stayed,
}: ClosingOptions) {
	const desktop = yield* Desktop
	const unloading = new Map<TabId, Fiber.Fiber<void>>()
	const resting = new Set<TabId>()
	const closingWaits = new Map<TabId, Deferred.Deferred<boolean>>()
	const leavingForQuit = new Map<
		TabId,
		{ readonly went: Deferred.Deferred<boolean>; deadline: Fiber.Fiber<void> | undefined }
	>()
	let quitCalledOff = false
	let askingToLeave = false
	const leaveQuestions = Semaphore.makeUnsafe(1)

	yield* Effect.addFinalizer(() =>
		Effect.sync(() => {
			for (const deadline of unloading.values()) deadline.interruptUnsafe()
			unloading.clear()
			for (const { deadline, went } of leavingForQuit.values()) {
				deadline?.interruptUnsafe()
				Deferred.doneUnsafe(went, Exit.succeed(false))
			}
			leavingForQuit.clear()
			for (const wait of closingWaits.values()) Deferred.doneUnsafe(wait, Exit.succeed(false))
			closingWaits.clear()
			resting.clear()
			departing.clear()
		}),
	)

	const settleClosing = (id: TabId, went: boolean) => {
		const wait = closingWaits.get(id)
		if (wait === undefined) return
		closingWaits.delete(id)
		Deferred.doneUnsafe(wait, Exit.succeed(went))
	}

	const finishClosing = (id: TabId) => {
		settleClosing(id, true)
		unloading.get(id)?.interruptUnsafe()
		unloading.delete(id)
		const keep = resting.delete(id)
		const open = tabs.get(id)
		const resume = open?.switching
		if (open && resume) {
			open.switching = null
			return resume()
		}
		if (open !== undefined && keep) rest(open)
		else close(id, true)
	}

	const unloadDeadline = (id: TabId) =>
		runFork(
			Effect.sleep(UNLOAD_DEADLINE_MS).pipe(
				Effect.map(() => {
					unloading.delete(id)
					finishClosing(id)
				}),
			),
		)

	const closeAsking = (id: TabId, reopenable: boolean) => {
		const open = tabs.get(id)
		if (open === undefined || unloading.has(id) || leavingForQuit.has(id)) return
		const keeps = open.switching === null && keepsPlace(id)
		const contents = live(open)
		if (contents === undefined) return keeps ? rest(open) : close(id, reopenable)
		thaw(contents)
		if (keeps) {
			open.url = urlOf(open)
			open.title = titleOf(open)
			open.history = historyOf(open)
			changed(open.profile)
			resting.add(id)
		}
		unloading.set(id, unloadDeadline(id))
		if (open.switching === null) leaveClosing(open, keeps)
		closeFloatingVideo(open, contents)
		contents.close("Ask")
	}

	const askToLeave = (open: OpenTab) =>
		leaveQuestions.withPermits(1)(
			Effect.gen(function* () {
				if (tabs.get(open.id) !== open || live(open) === undefined) return true
				if (quitCalledOff && (leavingForQuit.has(open.id) || closingWaits.has(open.id))) return false
				if (!isShown(open.id) && !tearingDown()) select(open.id)
				window.show()
				askingToLeave = true
				desktop.releaseQuit()
				const button = yield* desktop
					.ask(window, {
						kind: "Question",
						message: "Leave this site?",
						detail: "Changes you made may not be saved.",
						buttons: ["Leave", "Stay"],
						defaultButton: 0,
						cancelButton: 1,
					})
					.pipe(Effect.ensuring(Effect.sync(() => (askingToLeave = false))))
				return button === 0
			}),
		)

	const wentForQuit = (open: OpenTab) => {
		const leaving = leavingForQuit.get(open.id)
		if (leaving === undefined) return
		leavingForQuit.delete(open.id)
		leaving.deadline?.interruptUnsafe()
		open.switching = null
		closePage(open)
		changed(open.profile)
		Deferred.doneUnsafe(leaving.went, Exit.succeed(true))
		publish()
	}

	const quitDeadline = (open: OpenTab) =>
		runFork(Effect.sleep(UNLOAD_DEADLINE_MS).pipe(Effect.map(() => wentForQuit(open))))

	const letPagesGoForQuit: Effect.Effect<boolean> = Effect.suspend(() => {
		quitCalledOff = false
		if (askingToLeave) desktop.releaseQuit()
		const pages = [...tabs.values()].filter(
			(open) => live(open) !== undefined && !leavingForQuit.has(open.id),
		)
		return Effect.forEach(
			pages,
			(open) =>
				Effect.suspend(() => {
					const contents = live(open)
					if (contents === undefined) return Effect.succeed(true)
					if (unloading.has(open.id)) {
						const wait = closingWaits.get(open.id) ?? Deferred.makeUnsafe<boolean>()
						closingWaits.set(open.id, wait)
						return Deferred.await(wait)
					}
					const went = Deferred.makeUnsafe<boolean>()
					open.url = urlOf(open)
					open.title = titleOf(open)
					open.history = historyOf(open)
					leavingForQuit.set(open.id, { went, deadline: quitDeadline(open) })
					thaw(contents)
					contents.close("Ask")
					return Deferred.await(went)
				}),
			{ concurrency: "unbounded" },
		).pipe(
			Effect.map((went) => went.every(Boolean)),
			Effect.withSpan("Browser.letPagesGoForQuit"),
		)
	})

	const beforeUnload = (open: OpenTab) =>
		Effect.gen(function* () {
			unloading.get(open.id)?.interruptUnsafe()
			if (departing.delete(open.id)) publish()
			const quitting = leavingForQuit.get(open.id)
			quitting?.deadline?.interruptUnsafe()
			if (yield* askToLeave(open)) {
				if (unloading.has(open.id)) unloading.set(open.id, unloadDeadline(open.id))
				if (quitting && leavingForQuit.get(open.id) === quitting)
					quitting.deadline = quitDeadline(open)
				return true
			}
			if (quitting !== undefined && leavingForQuit.get(open.id) !== quitting) return false
			if (closingWaits.has(open.id)) {
				quitCalledOff = true
				settleClosing(open.id, false)
			}
			unloading.delete(open.id)
			resting.delete(open.id)
			open.switching = null
			stayed(open.id)
			if (quitting !== undefined) {
				quitCalledOff = true
				leavingForQuit.delete(open.id)
				Deferred.doneUnsafe(quitting.went, Exit.succeed(false))
			}
			return false
		})
	return {
		closeAsking,
		letPagesGoForQuit,
		beforeUnload,
		isUnloading: (id: TabId) => unloading.has(id),
		isClosing: (id: TabId) => unloading.has(id) || leavingForQuit.has(id),
		askingToLeave: () => askingToLeave,
		detached: (id: TabId) => {
			const leaving = leavingForQuit.get(id)
			if (leaving !== undefined) {
				leavingForQuit.delete(id)
				leaving.deadline?.interruptUnsafe()
				Deferred.doneUnsafe(leaving.went, Exit.succeed(true))
			}
		},
		pageGone: (open: OpenTab) => {
			if (leavingForQuit.has(open.id)) wentForQuit(open)
			else finishClosing(open.id)
		},
		removeTab: (id: TabId) => {
			if (unloading.has(id)) finishClosing(id)
			else close(id, true)
		},
		onTabClosing: (id: TabId) => {
			settleClosing(id, true)
			unloading.get(id)?.interruptUnsafe()
			unloading.delete(id)
			resting.delete(id)
		},
	}
})

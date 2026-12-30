/**
 * Videos that float on their own (Picture in Picture, `picture-in-picture.ts`): the video playing with
 * sound in a tab left for another, or in the tabs on screen as Bark is left, floats on, and comes back as
 * its tab is seen again; one floating player at a time, whichever engine plays it.
 */
import type { EngineName, HostWindow, Page } from "@bark/engine"
import type { TabId } from "@bark/protocol"
import { Effect, type Fiber, Option } from "effect"
import { live, type OpenTab } from "../browser-model.ts"
import { autoPictureInPicture, exitPictureInPicture } from "../media.ts"
import {
	floatsOnLeaving,
	floatsOnLook,
	type Leaving,
	LOOK_AGAIN_MS,
	LOOKS_MS,
	othersToLand,
} from "../picture-in-picture.ts"

export interface FloatingVideosOptions {
	/** Whether the engine can float a page's video. */
	readonly pictureInPicture: boolean
	readonly window: () => HostWindow
	/** Whether a window of Bark's has the focus. */
	readonly hasFocus: () => boolean
	readonly tabs: ReadonlyMap<TabId, OpenTab>
	readonly shownTabs: () => ReadonlyArray<OpenTab>
	readonly isShown: (id: TabId) => boolean
	readonly isClosing: (id: TabId) => boolean
	readonly engineOfTab: (open: OpenTab) => EngineName
	readonly tearingDown: () => boolean
	readonly runFork: <A, E>(effect: Effect.Effect<A, E>) => Fiber.Fiber<A, E>
}

export const makeFloatingVideos = (options: FloatingVideosOptions) => {
	const { tabs, shownTabs, tearingDown, runFork } = options
	/** The tabs whose video went into Picture in Picture on its own as they were left. */
	const autoPictured = new Set<TabId>()
	/** Whether Bark was left (another app, minimized, hidden) and its window has not had the focus since. */
	let appLeft = false
	/** Why tabs leave the screen now: another tab was selected, or another profile (`floatsOnLeaving`). */
	let leaving: Leaving = "Tab"
	/** The looks at the window after Bark stopped being the active app (`lookAfterResigning`). */
	let looks: Fiber.Fiber<void> | undefined

	/**
	 * Floats the tab's video playing with sound in Picture in Picture, to come back when it is seen again.
	 * The page answers a moment later: when the tab is back in sight by then (a quick ⌘-Tab there and
	 * back, a tab left and selected again), or was closed in the meantime, the video comes straight back
	 * rather than floating over it or outliving its tab.
	 */
	const float = (id: TabId, contents: Page) => {
		if (!options.pictureInPicture || options.isClosing(id) || !tabs.has(id) || contents.isDestroyed())
			return
		void runFork(
			autoPictureInPicture(contents).pipe(
				Effect.flatMap((result) => {
					if (result !== "Entered") return Effect.void
					if (options.isClosing(id) || !tabs.has(id) || contents.isDestroyed()) {
						autoPictured.delete(id)
						return contents.isDestroyed()
							? Effect.void
							: Effect.asVoid(exitPictureInPicture(contents))
					}
					if (!appLeft && options.isShown(id) && !tearingDown())
						return Effect.asVoid(exitPictureInPicture(contents))
					autoPictured.add(id)
					const open = tabs.get(id)
					if (open !== undefined) landOthers(open)
					return Effect.void
				}),
			),
		)
	}

	/**
	 * Bark left for another app, minimized or hidden: the video playing in a tab on screen floats on, as
	 * it does when the tab is left for another.
	 */
	const floatShown = () => {
		if (tearingDown()) return
		appLeft = true
		for (const each of shownTabs()) {
			if (options.isClosing(each.id)) continue
			const contents = live(each)
			if (contents !== undefined) float(each.id, contents)
		}
	}

	/**
	 * Bark stopped being the active app: its video floats only once the window is out of sight
	 * (`floatsOnLook`). Clicking the Finder on another display, ⌘F's find bar or a small window over Bark
	 * leaves it in sight, and hiding Bark (⌘H) is not leaving it. The app taking over may order its window
	 * in front a moment later, so the window is looked at again (`LOOKS_MS`), and then every
	 * `LOOK_AGAIN_MS` while a tab on screen plays, until it is key again, out of sight, or Bark is hidden:
	 * an app shown late, or one gone to later over Bark, covers it then. The host says `Resigned` again
	 * when another app becomes the active one or the Space changes, which starts the looks afresh. A host
	 * that cannot be asked floats it as soon as Bark is left.
	 */
	const lookAfterResigning = () => {
		const window = options.window()
		if (Option.isNone(window.sight)) return floatShown()
		const sight = window.sight.value
		looks?.interruptUnsafe()
		looks = runFork(
			Effect.gen(function* () {
				let waited = 0
				let unanswered = false
				for (let look = 0; ; look++) {
					const at = LOOKS_MS[look]
					yield* Effect.sleep(at === undefined ? LOOK_AGAIN_MS : at - waited)
					if (at !== undefined) waited = at
					if (tearingDown() || options.hasFocus()) return
					// Past the first looks, only while a tab on screen plays: nothing would float otherwise.
					if (at === undefined && !shownTabs().some((each) => live(each)?.isAudible() === true))
						continue
					const answer = yield* sight()
					// Back in a window of Bark's while the window server answered: nothing was left.
					if (tearingDown() || options.hasFocus()) return
					const seen = Option.getOrNull(answer)
					if (floatsOnLook(seen, unanswered)) return floatShown()
					if (seen?.hidden === true) return
					unanswered = seen === null
				}
			}),
		)
	}

	/** Back in the window, the videos that floated as Bark was left come back to their tabs on screen. */
	const landShown = () => {
		looks?.interruptUnsafe()
		looks = undefined
		if (tearingDown()) return
		appLeft = false
		for (const each of shownTabs()) {
			const contents = live(each)
			if (contents !== undefined && autoPictured.delete(each.id))
				void runFork(exitPictureInPicture(contents))
		}
	}

	/** Whether the tab's video is in Picture in Picture, as its page or a frame of it last said. */
	const floatingNow = (open: OpenTab) =>
		open.media?.pictureInPicture === true ||
		[...open.frameMedia.values()].some((each) => each.pictureInPicture)

	/**
	 * Lands every other tab's floating or auto-pictured video that `othersToLand` says goes when
	 * `open`'s floats: one floating player at a time, whichever engine plays it; Chromium replaces its own.
	 */
	const landOthers = (open: OpenTab) => {
		const floating = [...tabs.values()]
			.filter((each) => floatingNow(each) || autoPictured.has(each.id))
			.map((each) => ({ id: each.id, engine: options.engineOfTab(each) }))
		for (const id of othersToLand(floating, { id: open.id, engine: options.engineOfTab(open) })) {
			const other = tabs.get(id)
			const contents = other === undefined ? undefined : live(other)
			autoPictured.delete(id)
			if (contents === undefined || contents.isDestroyed()) continue
			void runFork(exitPictureInPicture(contents))
		}
	}

	/**
	 * The tab's video just went into Picture in Picture: one floating player at a time, whichever engine
	 * plays it. The others' videos go back into their pages; Chromium replaces its own.
	 */
	const keepOne = (open: OpenTab, floatedBefore: boolean) => {
		if (floatedBefore || !floatingNow(open)) return
		landOthers(open)
	}

	return {
		/** Whether the tab's video floated on its own as it was left. */
		pictured: (id: TabId) => autoPictured.has(id),
		/** The tab's video was floated or landed by hand, or the tab is gone: it no longer comes back on its own. */
		forget: (id: TabId) => autoPictured.delete(id),
		/** The tab's page is closing: forget it and ask any floating video on it to leave Picture in Picture. */
		closing: (open: OpenTab, contents: Page) => {
			const wasFloating = autoPictured.delete(open.id) || floatingNow(open)
			if (options.pictureInPicture && wasFloating && !contents.isDestroyed())
				void runFork(exitPictureInPicture(contents))
		},
		/** The tab is seen again: its video that floated on its own comes back into its page. */
		land: (id: TabId, contents: Page) => {
			if (autoPictured.delete(id)) void runFork(exitPictureInPicture(contents))
		},
		/** The tab left the screen: its video floats on, unless it is closing or another profile was chosen (`floatsOnLeaving`). */
		left: (id: TabId, contents: Page) => {
			if (floatsOnLeaving(leaving) && !options.isClosing(id)) float(id, contents)
		},
		/** Runs `change`, another profile coming on screen: its tabs leave still playing, no video floats. */
		leavingProfile: (change: () => void) => {
			leaving = "Profile"
			try {
				change()
			} finally {
				leaving = "Tab"
			}
		},
		floatShown,
		lookAfterResigning,
		landShown,
		floatingNow,
		keepOne,
	}
}

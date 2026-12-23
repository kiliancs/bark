/**
 * The sidebar's place in the window: shown or hidden (⌘S), its width as its edge is dragged (a drag under
 * 82 hides it, as Arc's does), and the active tab's left edge, which slides between the two. The layout
 * prefs it changes are a cell, so a change sends the UI the state; the edge moves on every frame of a slide,
 * so it is not one, and the views follow it themselves (`slide`). Where the address bar goes is here too.
 */
import type { LayoutPrefs } from "@bark/browser-state/layout-prefs"
import {
	type AddressBarPlace,
	clampSidebarWidth,
	nextAddressBar,
	normalizeAddressBar,
	SIDEBAR_ANIMATION_MS,
	sidebarLeftOf,
	type SidebarMode,
} from "@bark/protocol"
import type { Effect, Fiber } from "effect"
import { hiddenLeft, sidebarEasing } from "../layout.ts"
import { hostFrames } from "./animation.ts"
import type { Cell } from "./cell.ts"

export interface SidebarOptions {
	readonly prefs: Cell<LayoutPrefs>
	/** Applies `patch` to the layout and saves it; whether it changed anything. */
	readonly changeLayout: (patch: Partial<LayoutPrefs>) => boolean
	readonly saveLayout: () => void
	/** Whether `Unified`, the address in the window's title bar, is offered: macOS only. */
	readonly allowUnified: boolean
	readonly isFullScreen: () => boolean
	/** Shows or hides the window's buttons for the layout now. */
	readonly placeButtons: () => void
	/** Lays the views out again, square corners and all. */
	readonly layout: () => void
	/** Moves the pages to the edge mid-slide, and nothing else. */
	readonly slide: () => void
	/** The slide is over: what sits in the page's corner (the link preview) follows. */
	readonly settled: () => void
	readonly prefersReducedMotion: () => boolean
	/** Drives the slide on the host's display clock (`Desktop.animateSidebar`). */
	readonly animate: (durationMs: number, move: (progress: number) => number) => () => void
	readonly runFork: (effect: Effect.Effect<void>) => Fiber.Fiber<void>
	/** A folder's preview stands by its folder in the sidebar, and goes with it. */
	readonly closeFolderPreview: () => void
	/** Keeps the floating sidebar, beside the page, as Arc does. */
	readonly dockFloating: () => void
	/** Whether an overlay is open, which holds the toast back. */
	readonly overlayOpen: () => boolean
	/** Says how to get the sidebar back, the first time a drag hides it. */
	readonly showTip: () => void
	/** The top bar takes the page's colour: the pages on screen are looked at again. */
	readonly sampleShown: () => void
	readonly tearingDown: () => boolean
}

export const makeSidebar = ({
	prefs,
	changeLayout,
	saveLayout,
	allowUnified,
	isFullScreen,
	placeButtons,
	layout,
	slide,
	settled,
	prefersReducedMotion,
	animate,
	runFork,
	closeFolderPreview,
	dockFloating,
	overlayOpen,
	showTip,
	sampleShown,
	tearingDown,
}: SidebarOptions) => {
	const restTabLeft = () => {
		const { sidebarMode, sidebarWidth } = prefs.get()
		return sidebarMode === "Hidden"
			? hiddenLeft(isFullScreen())
			: sidebarLeftOf(sidebarMode, sidebarWidth)
	}
	/** The active tab's left edge: the sidebar's width, Minimal rail, or the inset. */
	let tabLeft = restTabLeft()
	/** The slide under way, as a fiber: interrupting it stops it where it is. */
	let sliding: Fiber.Fiber<void> | undefined
	/** Ends the slide under way at once, where it was going. */
	let finish: (() => void) | undefined
	/** Whether this drag of the sidebar's edge hid the sidebar, which a drag back out shows again. */
	let hiddenByDrag = false

	/** Preferred collapsed mode for ⌘S (`ToggleSidebar`): remembers `Minimal` when chosen, else `Hidden`. */
	let collapsedMode: Exclude<SidebarMode, "Visible"> =
		prefs.get().sidebarMode === "Minimal" ? "Minimal" : "Hidden"

	const stop = () => {
		finish = undefined
		const slid = sliding
		sliding = undefined
		slid?.interruptUnsafe()
	}

	/** A reversal starts at the last displayed position, even between display ticks. */
	const slideTo = (target: number) => {
		stop()
		const from = tabLeft
		const move = (progress: number) => {
			if (tearingDown()) {
				stop()
				return tabLeft
			}
			tabLeft = progress === 1 ? target : from + (target - from) * sidebarEasing(progress)
			if (progress === 1) {
				stop()
				// Settled, the pages take their corners too: square in full screen with the sidebar hidden.
				layout()
				settled()
			} else slide()
			return tabLeft
		}
		if (prefersReducedMotion() || from === target) {
			move(1)
			return
		}
		finish = () => move(1)
		sliding = runFork(hostFrames(animate, SIDEBAR_ANIMATION_MS, move))
	}

	const setMode = (mode: SidebarMode) => {
		if (mode !== "Visible") collapsedMode = mode
		closeFolderPreview()
		// ⌘S over the floating sidebar keeps it, beside the page, as Arc does.
		dockFloating()
		if (!changeLayout({ sidebarMode: mode, sidebarVisible: mode === "Visible" })) return
		placeButtons()
		slideTo(restTabLeft())
	}

	const toggle = () => setMode(prefs.get().sidebarMode === "Visible" ? collapsedMode : "Visible")

	const setWidth = (width: number) =>
		prefs.update((was) => ({ ...was, sidebarWidth: clampSidebarWidth(width) }))

	/** Moves navigation and the address to `place`, clamping `Unified` off macOS. */
	const setAddressBar = (place: AddressBarPlace) => {
		if (!changeLayout({ addressBar: normalizeAddressBar(place, allowUnified) })) return
		placeButtons()
		layout()
		if (prefs.get().addressBar === "TopBar") sampleShown()
	}

	return {
		/** The active tab's left edge now. */
		left: () => tabLeft,
		stop,
		/** The sidebar's own slide away, still under way, ends first: it shares the display's clock. */
		finish: () => finish?.(),
		setMode,
		toggle,
		/**
		 * Into or out of full screen with the sidebar hidden, the page goes square or back within the inset
		 * (`squarePage`), at once: the window's own transition is the motion.
		 */
		squareChanged: () => {
			if (tearingDown()) return
			if (prefs.get().sidebarMode === "Hidden") {
				stop()
				tabLeft = hiddenLeft(isFullScreen())
			}
			layout()
		},
		/**
		 * A drag of the sidebar's edge stops a show or hide in progress. The page stays where it is in the
		 * window's views: macOS sends the whole drag to the view it started in, the UI's, even over the page.
		 * It starts afresh, though the last drag's end never came.
		 */
		beginResize: () => {
			hiddenByDrag = false
			stop()
		},
		resize: (width: number) => {
			if (prefs.get().sidebarMode !== "Visible" && hiddenByDrag) {
				hiddenByDrag = false
				setWidth(width)
				setMode("Visible")
				return
			}
			if (prefs.get().sidebarMode !== "Visible") return
			// The edge goes where the pointer is, not where a show it brought back would take it.
			stop()
			// Saved once the drag ends (`endResize`).
			setWidth(width)
			tabLeft = prefs.get().sidebarWidth
			layout()
		},
		/** A drag under 82 hides the sidebar, keeping the width it had when the drag began, as Arc's does. */
		hideByDrag: (width: number) => {
			if (prefs.get().sidebarMode !== "Visible") return
			hiddenByDrag = true
			setWidth(width)
			setMode("Hidden")
		},
		endResize: () => {
			// The first time a drag hides the sidebar, a tip says how to get it back; an overlay holds the
			// toast back, and the tip with it till a drag it can show for.
			const { sidebarMode, sidebarTipShown } = prefs.get()
			if (hiddenByDrag && sidebarMode === "Hidden" && !sidebarTipShown && !overlayOpen()) {
				showTip()
				prefs.update((was) => ({ ...was, sidebarTipShown: true }))
			}
			hiddenByDrag = false
			saveLayout()
		},
		setAddressBar,
		/** Cycles through the available address bar layouts for this platform. */
		switchAddressBar: () => setAddressBar(nextAddressBar(prefs.get().addressBar, allowUnified)),
	}
}

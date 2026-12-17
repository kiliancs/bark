/**
 * Main-world media autoplay guard matching Firefox's desktop defaults:
 * - `Allow`: audio and video play automatically once a tab is visible (background tabs wait).
 * - `BlockAudio`: blocks unmuted autoplay until sticky user activation; muted clips play once visible;
 *   unmuting without activation pauses playback.
 * - `BlockAll`: blocks both audible and muted autoplay until sticky user activation.
 * - Exposes `navigator.getAutoplayPolicy()` (`dom.media.autoplay-policy-detection.enabled`).
 *
 * `installAutoplayGuard` is completely self-contained so native engines can serialize its source directly
 * into every frame's page world at document start without outer bindings, and Vitest can import and
 * exercise the exact same function directly.
 */
export type GuardAutoplayPolicy = "Allow" | "BlockAudio" | "BlockAll"

export interface AutoplayGuardController {
	readonly setPolicy: (policy: GuardAutoplayPolicy) => void
	readonly markActivated: () => void
}

/**
 * Installs the autoplay policy guard in the current window/document realm. Must have no external value
 * references because engines serialize its source into each frame's main world (`mediaScript`).
 */
export const installAutoplayGuard = (initialPolicy: GuardAutoplayPolicy): AutoplayGuardController => {
	let policy: GuardAutoplayPolicy = initialPolicy
	let activated = false
	let hasBeenVisible = document.visibilityState === "visible"

	const nativePlay = HTMLMediaElement.prototype.play
	const nativePause = HTMLMediaElement.prototype.pause
	const playingElements = new Set<HTMLMediaElement>()
	const pausingInternally = new WeakSet<HTMLMediaElement>()
	const deferredAutoplayElements = new Set<HTMLMediaElement>()
	const deferredPlays = new Map<
		HTMLMediaElement,
		Array<{ readonly resolve: () => void; readonly reject: (reason: DOMException | Error) => void }>
	>()

	const MODIFIER_KEYS = new Set([
		"Alt",
		"AltGraph",
		"CapsLock",
		"Control",
		"Escape",
		"Fn",
		"FnLock",
		"Meta",
		"NumLock",
		"ScrollLock",
		"Shift",
		"Symbol",
		"SymbolLock",
		"Tab",
	])

	const isActivated = () => activated || navigator.userActivation?.hasBeenActive === true
	const isMuted = (element: HTMLMediaElement) => element.muted || element.volume === 0

	const evaluate = (muted: boolean): "Allow" | "Defer" | "Block" => {
		if (isActivated()) return "Allow"
		if (policy === "BlockAll") return "Block"
		if (policy === "BlockAudio" && !muted) return "Block"
		if (!hasBeenVisible && document.visibilityState !== "visible") return "Defer"
		return "Allow"
	}

	const blockedError = () =>
		new DOMException(
			"play() failed because the user didn't interact with the document first.",
			"NotAllowedError",
		)

	const abortedError = () =>
		new DOMException("The play() request was interrupted by a call to pause().", "AbortError")

	const pauseQuietly = (element: HTMLMediaElement) => {
		pausingInternally.add(element)
		try {
			nativePause.call(element)
		} finally {
			pausingInternally.delete(element)
		}
	}

	const cancelDeferred = (element: HTMLMediaElement) => {
		deferredAutoplayElements.delete(element)
		const waiting = deferredPlays.get(element)
		if (waiting === undefined) return
		deferredPlays.delete(element)
		const error = abortedError()
		for (const entry of waiting) entry.reject(error)
	}

	const flushDeferred = () => {
		for (const [element, waiting] of [...deferredPlays.entries()]) {
			const verdict = evaluate(isMuted(element))
			if (verdict === "Defer") continue
			deferredPlays.delete(element)
			if (verdict === "Block") {
				const error = blockedError()
				for (const entry of waiting) entry.reject(error)
				continue
			}
			playingElements.add(element)
			nativePlay.call(element).then(
				() => {
					for (const entry of waiting) entry.resolve()
				},
				(error: unknown) => {
					const reason =
						error instanceof DOMException || error instanceof Error
							? error
							: new DOMException(String(error), "AbortError")
					for (const entry of waiting) entry.reject(reason)
				},
			)
		}
		for (const element of [...deferredAutoplayElements]) {
			const verdict = evaluate(isMuted(element))
			if (verdict === "Defer") continue
			deferredAutoplayElements.delete(element)
			if (verdict === "Allow" && element.isConnected) {
				playingElements.add(element)
				void nativePlay.call(element).catch(() => undefined)
			}
		}
	}

	const activate = () => {
		if (activated) return
		activated = true
		flushDeferred()
	}

	const onPointerOrTouch = (event: Event) => {
		if (event.isTrusted) activate()
	}
	const onKeyDown = (event: KeyboardEvent) => {
		if (event.isTrusted && !MODIFIER_KEYS.has(event.key)) activate()
	}
	window.addEventListener("pointerdown", onPointerOrTouch, true)
	window.addEventListener("mousedown", onPointerOrTouch, true)
	window.addEventListener("touchstart", onPointerOrTouch, true)
	window.addEventListener("keydown", onKeyDown, true)

	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState === "visible") {
			hasBeenVisible = true
			flushDeferred()
		}
	})

	HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
		const verdict = evaluate(isMuted(this))
		if (verdict === "Block") return Promise.reject(blockedError())
		if (verdict === "Defer") {
			return new Promise<void>((resolve, reject) => {
				const list = deferredPlays.get(this)
				if (list === undefined) deferredPlays.set(this, [{ resolve, reject }])
				else list.push({ resolve, reject })
			})
		}
		playingElements.add(this)
		return nativePlay.call(this)
	}

	HTMLMediaElement.prototype.pause = function (this: HTMLMediaElement) {
		if (!pausingInternally.has(this)) cancelDeferred(this)
		playingElements.delete(this)
		return nativePause.call(this)
	}

	// Declarative `<video autoplay>` / `<audio autoplay>` starts without invoking JS `.play()`.
	document.addEventListener(
		"play",
		(event) => {
			const target = event.target
			if (!(target instanceof HTMLMediaElement)) return
			const verdict = evaluate(isMuted(target))
			if (verdict === "Allow") {
				playingElements.add(target)
				return
			}
			pauseQuietly(target)
			if (verdict === "Defer") deferredAutoplayElements.add(target)
			event.stopImmediatePropagation()
		},
		true,
	)

	// Unmuting an already-playing muted clip without sticky activation pauses it (matching Firefox).
	document.addEventListener(
		"volumechange",
		(event) => {
			const target = event.target
			if (!(target instanceof HTMLMediaElement)) return
			if (target.paused || target.ended) return
			if (!isActivated() && policy !== "Allow" && !isMuted(target)) {
				pauseQuietly(target)
				playingElements.delete(target)
			}
		},
		true,
	)

	document.addEventListener(
		"emptied",
		(event) => {
			const target = event.target
			if (!(target instanceof HTMLMediaElement)) return
			cancelDeferred(target)
			playingElements.delete(target)
		},
		true,
	)

	const setPolicy = (next: GuardAutoplayPolicy) => {
		policy = next
		if (next === "Allow") {
			flushDeferred()
			return
		}
		// Switching to a stricter policy immediately stops unactivated playing media that now violates it.
		if (!isActivated()) {
			for (const element of [...playingElements]) {
				if (element.paused || element.ended) {
					playingElements.delete(element)
					continue
				}
				if (next === "BlockAll" || !isMuted(element)) {
					pauseQuietly(element)
					playingElements.delete(element)
				}
			}
		}
		flushDeferred()
	}

	// Isolated-world updates dispatched by `browser.ts` via `runInFrames` push live policy changes.
	document.addEventListener("bark:autoplay-policy", (event) => {
		const next = "detail" in event ? event.detail : undefined
		if (next === "Allow" || next === "BlockAudio" || next === "BlockAll") setPolicy(next)
	})

	const getAutoplayPolicy = (typeOrElement?: unknown): "allowed" | "allowed-muted" | "disallowed" => {
		if (isActivated() || policy === "Allow") return "allowed"
		if (typeOrElement instanceof HTMLMediaElement) {
			if (policy === "BlockAll") return "disallowed"
			return isMuted(typeOrElement) ? "allowed" : "allowed-muted"
		}
		return policy === "BlockAudio" ? "allowed-muted" : "disallowed"
	}
	try {
		Object.defineProperty(Navigator.prototype, "getAutoplayPolicy", {
			configurable: true,
			writable: true,
			value: getAutoplayPolicy,
		})
	} catch {
		// Some environments freeze Navigator.prototype; skip detection polyfill.
	}

	return {
		setPolicy,
		markActivated: activate,
	}
}

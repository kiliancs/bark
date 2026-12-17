import { afterEach, describe, expect, it } from "vitest"
import { installAutoplayGuard } from "./autoplay-guard.ts"

/** Minimal browser-like media & document realm for exercising `installAutoplayGuard` without a browser. */
class FakeMediaElement {
	muted: boolean
	volume: number
	paused = true
	ended = false
	isConnected = true
	playCalls = 0
	pauseCalls = 0

	constructor(muted = false, volume = 1) {
		this.muted = muted
		this.volume = volume
	}

	play(): Promise<void> {
		this.playCalls += 1
		this.paused = false
		return Promise.resolve()
	}

	pause(): void {
		this.pauseCalls += 1
		this.paused = true
	}
}

interface FakeRealm {
	readonly setVisibility: (state: "visible" | "hidden") => void
	readonly fireWindow: (type: string, event: Record<string, unknown>) => void
	readonly fireDocument: (type: string, event: Record<string, unknown>) => void
	readonly getAutoplayPolicy: (arg?: string | FakeMediaElement) => string
	readonly restore: () => void
}

const createFakeRealm = (initialVisibility: "visible" | "hidden" = "visible"): FakeRealm => {
	let visibility: "visible" | "hidden" = initialVisibility
	const windowListeners = new Map<string, Array<(event: Record<string, unknown>) => void>>()
	const documentListeners = new Map<string, Array<(event: Record<string, unknown>) => void>>()
	const navProto: Record<string, unknown> = {}

	const keys = ["window", "document", "navigator", "Navigator", "HTMLMediaElement"] as const
	const saved = new Map<string, PropertyDescriptor | undefined>(
		keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
	)

	const fakeWindow = {
		addEventListener: (type: string, listener: (event: Record<string, unknown>) => void) => {
			const list = windowListeners.get(type) ?? []
			list.push(listener)
			windowListeners.set(type, list)
		},
	}
	const fakeDocument = {
		get visibilityState() {
			return visibility
		},
		addEventListener: (type: string, listener: (event: Record<string, unknown>) => void) => {
			const list = documentListeners.get(type) ?? []
			list.push(listener)
			documentListeners.set(type, list)
		},
	}
	const fakeNavigator = Object.create(navProto) as Record<string, unknown>
	fakeNavigator.userActivation = { hasBeenActive: false }

	const originalPlay = FakeMediaElement.prototype.play
	const originalPause = FakeMediaElement.prototype.pause

	const globals = {
		window: fakeWindow,
		document: fakeDocument,
		navigator: fakeNavigator,
		Navigator: { prototype: navProto },
		HTMLMediaElement: FakeMediaElement,
	}
	for (const [key, value] of Object.entries(globals)) {
		Object.defineProperty(globalThis, key, {
			configurable: true,
			writable: true,
			value,
		})
	}

	const fireDocument = (type: string, event: Record<string, unknown>) => {
		for (const listener of documentListeners.get(type) ?? []) listener(event)
	}

	return {
		setVisibility: (state) => {
			visibility = state
			fireDocument("visibilitychange", {})
		},
		fireWindow: (type, event) => {
			for (const listener of windowListeners.get(type) ?? []) listener(event)
		},
		fireDocument,
		getAutoplayPolicy: (arg?: string | FakeMediaElement) => {
			// SAFETY: `installAutoplayGuard` installs `getAutoplayPolicy` on `Navigator.prototype`.
			const fn = navProto.getAutoplayPolicy as
				| ((input?: string | FakeMediaElement) => string)
				| undefined
			if (fn === undefined) throw new Error("getAutoplayPolicy not installed")
			return fn(arg)
		},
		restore: () => {
			FakeMediaElement.prototype.play = originalPlay
			FakeMediaElement.prototype.pause = originalPause
			for (const [key, descriptor] of saved) {
				if (descriptor === undefined) Reflect.deleteProperty(globalThis, key)
				else Object.defineProperty(globalThis, key, descriptor)
			}
		},
	}
}

let activeRealm: FakeRealm | null = null
afterEach(() => {
	activeRealm?.restore()
	activeRealm = null
})

describe("installAutoplayGuard", () => {
	it("BlockAudio blocks unmuted autoplay, allows muted autoplay, and unlocks on sticky activation", async () => {
		activeRealm = createFakeRealm("visible")
		installAutoplayGuard("BlockAudio")

		const audible = new FakeMediaElement(false, 1)
		const muted = new FakeMediaElement(true, 1)

		await expect(audible.play()).rejects.toMatchObject({ name: "NotAllowedError" })
		expect(audible.playCalls).toBe(0)
		expect(audible.paused).toBe(true)

		await expect(muted.play()).resolves.toBeUndefined()
		expect(muted.playCalls).toBe(1)
		expect(muted.paused).toBe(false)

		expect(activeRealm.getAutoplayPolicy("mediaelement")).toBe("allowed-muted")
		expect(activeRealm.getAutoplayPolicy(muted)).toBe("allowed")
		expect(activeRealm.getAutoplayPolicy(audible)).toBe("allowed-muted")

		// Unmuting a muted clip without user activation pauses it.
		muted.muted = false
		activeRealm.fireDocument("volumechange", { target: muted })
		expect(muted.paused).toBe(true)

		// Untrusted clicks and modifier keys do not activate.
		activeRealm.fireWindow("pointerdown", { isTrusted: false })
		activeRealm.fireWindow("keydown", { isTrusted: true, key: "Shift" })
		await expect(audible.play()).rejects.toMatchObject({ name: "NotAllowedError" })

		// Trusted click grants sticky activation for the document.
		activeRealm.fireWindow("pointerdown", { isTrusted: true })
		await expect(audible.play()).resolves.toBeUndefined()
		expect(audible.playCalls).toBe(1)
		expect(activeRealm.getAutoplayPolicy("mediaelement")).toBe("allowed")
	})

	it("BlockAll blocks both audible and muted autoplay until user interaction", async () => {
		activeRealm = createFakeRealm("visible")
		installAutoplayGuard("BlockAll")

		const muted = new FakeMediaElement(true, 1)
		await expect(muted.play()).rejects.toMatchObject({ name: "NotAllowedError" })
		expect(activeRealm.getAutoplayPolicy("mediaelement")).toBe("disallowed")
		expect(activeRealm.getAutoplayPolicy(muted)).toBe("disallowed")

		// Declarative `<video autoplay>` is paused in capture phase.
		let stopped = false
		muted.paused = false
		activeRealm.fireDocument("play", {
			target: muted,
			stopImmediatePropagation: () => {
				stopped = true
			},
		})
		expect(muted.paused).toBe(true)
		expect(stopped).toBe(true)

		activeRealm.fireWindow("keydown", { isTrusted: true, key: " " })
		await expect(muted.play()).resolves.toBeUndefined()
		expect(muted.playCalls).toBe(1)
	})

	it("defers allowed playback in background tabs until shown and cancels if paused first", async () => {
		activeRealm = createFakeRealm("hidden")
		installAutoplayGuard("Allow")

		const kept = new FakeMediaElement(false, 1)
		const cancelled = new FakeMediaElement(false, 1)

		let keptResolved = false
		const keptPromise = kept.play().then(() => {
			keptResolved = true
		})
		const cancelledPromise = cancelled.play()

		expect(kept.playCalls).toBe(0)
		expect(keptResolved).toBe(false)

		cancelled.pause()
		await expect(cancelledPromise).rejects.toMatchObject({ name: "AbortError" })

		activeRealm.setVisibility("visible")
		await keptPromise
		expect(keptResolved).toBe(true)
		expect(kept.playCalls).toBe(1)
	})

	it("applies live policy updates via method and document event, plus markActivated", async () => {
		activeRealm = createFakeRealm("visible")
		const guard = installAutoplayGuard("Allow")

		const video = new FakeMediaElement(false, 1)
		await expect(video.play()).resolves.toBeUndefined()
		expect(video.paused).toBe(false)

		// Live update via isolated-world event immediately pauses unactivated audible playback.
		activeRealm.fireDocument("bark:autoplay-policy", { detail: "BlockAudio" })
		expect(video.paused).toBe(true)
		await expect(video.play()).rejects.toMatchObject({ name: "NotAllowedError" })

		// Clicking Play activates and unlocks playback.
		guard.markActivated()
		await expect(video.play()).resolves.toBeUndefined()
		expect(video.paused).toBe(false)
	})
})

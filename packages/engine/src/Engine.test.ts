import { describe, expect, it } from "vitest"
import { OpenActivation, openWindowAnswer, userActivation } from "./Engine.ts"

const POST = "https://x.com/user/status/123"
const OTHER = "https://ads.example.com/pop"

describe("openWindowAnswer", () => {
	it("opens the window for a page whose owner never said, as a site's own popup asks", () => {
		expect(openWindowAnswer({}, "https://example.com/", "NewWindow")).toBe("Allow")
		expect(openWindowAnswer({ keyDown: () => false }, "https://example.com/", "ForegroundTab")).toBe(
			"Allow",
		)
	})

	it("answers as the page's owner says", () => {
		const onlyWindows = {
			openWindow: (_url: string, disposition: string) =>
				disposition === "NewWindow" ? "Allow" : "Deny",
		} as const
		expect(openWindowAnswer(onlyWindows, "https://example.com/", "NewWindow")).toBe("Allow")
		expect(openWindowAnswer(onlyWindows, "https://example.com/", "BackgroundTab")).toBe("Deny")
	})
})

describe("userActivation", () => {
	it("returns Inactive before any user gesture", () => {
		const activation = userActivation(() => 1000)
		expect(activation.consume(POST)).toEqual(OpenActivation.Inactive())
	})

	it("grants a single Active open per user click and flags same-URL repeats as DuplicateInGesture", () => {
		let now = 1000
		const activation = userActivation(() => now)
		activation.recordMouseDown()
		now += 10
		expect(activation.consume(POST)).toEqual(OpenActivation.Active())
		now += 50
		expect(activation.consume(POST)).toEqual(OpenActivation.DuplicateInGesture())
	})

	it("marks a second distinct URL from the same click as Inactive", () => {
		let now = 1000
		const activation = userActivation(() => now)
		activation.recordMouseDown()
		activation.recordMouseUp()
		expect(activation.consume(POST)).toEqual(OpenActivation.Active())
		now += 20
		expect(activation.consume(OTHER)).toEqual(OpenActivation.Inactive())
	})

	it("expires transient activation after the activation lifetime", () => {
		let now = 1000
		const activation = userActivation(() => now)
		activation.recordMouseDown()
		now += 5_000
		expect(activation.consume(POST)).toEqual(OpenActivation.Inactive())
	})

	it("refreshes an unconsumed long press on mouseUp without re-granting an already-consumed press", () => {
		let now = 1000
		const activation = userActivation(() => now)
		activation.recordMouseDown()
		now += 5_500
		// Still held down and unconsumed: releasing refreshes activation.
		activation.recordMouseUp()
		expect(activation.consume(POST)).toEqual(OpenActivation.Active())

		// Attack: page opens a popup during mousedown, then tries another on mouseup/click.
		activation.recordMouseDown()
		expect(activation.consume(POST)).toEqual(OpenActivation.Active())
		activation.recordMouseUp()
		expect(activation.consume(OTHER)).toEqual(OpenActivation.Inactive())
	})

	it("ignores modifier-only keys and grants activation on regular keys", () => {
		const activation = userActivation(() => 1000)
		activation.recordKeyDown("Meta")
		activation.recordKeyDown("Shift")
		activation.recordKeyDown("Control")
		activation.recordKeyDown("Escape")
		expect(activation.consume(POST)).toEqual(OpenActivation.Inactive())

		activation.recordKeyDown("Enter")
		expect(activation.consume(POST)).toEqual(OpenActivation.Active())
	})

	it("rejects opens during beforeunload and clears state on navigation", () => {
		let now = 1000
		const activation = userActivation(() => now)
		activation.recordMouseDown()
		activation.markUnloading()
		expect(activation.consume(POST)).toEqual(OpenActivation.Unloading())

		activation.resetNavigation()
		expect(activation.consume(POST)).toEqual(OpenActivation.Inactive())

		// Duplicate window also expires after the duplicate cooldown window.
		activation.recordMouseDown()
		expect(activation.consume(POST)).toEqual(OpenActivation.Active())
		now += 1_000
		expect(activation.consume(POST)).toEqual(OpenActivation.Inactive())
	})
})

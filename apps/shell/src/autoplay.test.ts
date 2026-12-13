import { describe, expect, it } from "vitest"
import {
	autoplayOverrideFor,
	autoplayOverridesReadable,
	decodeAutoplayOverrides,
	effectiveAutoplayPolicy,
	encodeAutoplayOverrides,
	sortedAutoplayOverrides,
	withAutoplayOverride,
	withoutAutoplayOrigin,
} from "./autoplay.ts"

describe("autoplay overrides", () => {
	it("round-trips saved overrides and skips corrupt entries without losing the rest", () => {
		const saved = [
			{ origin: "https://www.youtube.com", policy: "BlockAll" as const },
			{ origin: "https://open.spotify.com", policy: "Allow" as const },
		]
		expect(decodeAutoplayOverrides(encodeAutoplayOverrides(saved))).toEqual(saved)

		const mixed = JSON.stringify([
			{ origin: "https://www.youtube.com", policy: "Allow" },
			{ origin: "https://bad.example", policy: "Strict" },
			{ origin: "https://vimeo.com", policy: "BlockAll" },
		])
		expect(decodeAutoplayOverrides(mixed)).toEqual([
			{ origin: "https://www.youtube.com", policy: "Allow" },
			{ origin: "https://vimeo.com", policy: "BlockAll" },
		])
		expect(autoplayOverridesReadable(mixed)).toBe("Partial")
		expect(decodeAutoplayOverrides(undefined)).toEqual([])
		expect(decodeAutoplayOverrides("not-json")).toEqual([])
	})

	it("resolves effective policy per origin, falling back to global and always allowing extensions", () => {
		const overrides = [
			{ origin: "https://www.youtube.com", policy: "BlockAll" as const },
			{ origin: "https://open.spotify.com", policy: "Allow" as const },
		]
		expect(autoplayOverrideFor(overrides, "https://www.youtube.com")).toBe("BlockAll")
		expect(autoplayOverrideFor(overrides, "https://example.com")).toBeNull()
		expect(autoplayOverrideFor(overrides, null)).toBeNull()

		expect(effectiveAutoplayPolicy("BlockAudio", overrides, "https://www.youtube.com/watch?v=1")).toBe(
			"BlockAll",
		)
		expect(effectiveAutoplayPolicy("BlockAudio", overrides, "https://open.spotify.com/track/1")).toBe(
			"Allow",
		)
		expect(effectiveAutoplayPolicy("BlockAudio", overrides, "https://example.com/page")).toBe(
			"BlockAudio",
		)
		expect(effectiveAutoplayPolicy("BlockAll", overrides, "chrome-extension://abc123/bg.html")).toBe(
			"Allow",
		)
	})

	it("updates, clears, and sorts overrides by readable host label", () => {
		let overrides = withAutoplayOverride([], "https://www.youtube.com", "BlockAll")
		overrides = withAutoplayOverride(overrides, "https://music.apple.com", "Allow")
		overrides = withAutoplayOverride(overrides, "https://www.youtube.com", "Allow")
		expect(overrides).toEqual([
			{ origin: "https://music.apple.com", policy: "Allow" },
			{ origin: "https://www.youtube.com", policy: "Allow" },
		])
		expect(
			sortedAutoplayOverrides([
				{ origin: "https://www.youtube.com", policy: "BlockAll" },
				{ origin: "https://music.apple.com", policy: "Allow" },
			]).map((each) => each.origin),
		).toEqual(["https://music.apple.com", "https://www.youtube.com"])

		expect(withAutoplayOverride(overrides, "https://www.youtube.com", null)).toEqual([
			{ origin: "https://music.apple.com", policy: "Allow" },
		])
		expect(withoutAutoplayOrigin(overrides, "https://music.apple.com")).toEqual([
			{ origin: "https://www.youtube.com", policy: "Allow" },
		])
	})
})

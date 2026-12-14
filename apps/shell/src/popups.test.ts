import { OpenActivation } from "@bark/engine"
import { TabId } from "@bark/protocol"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import {
	decodePopupOverrides,
	effectivePopupPolicy,
	encodePopupOverrides,
	evaluatePopup,
	makeBlockedPopups,
	MAX_BLOCKED_PER_TAB,
	PopupBlocker,
	PopupVerdict,
	sortedPopupOverrides,
	withoutPopupOrigin,
	withPopupOverride,
} from "./popups.ts"

describe("popup overrides persistence", () => {
	it("round-trips valid overrides and drops unknown entries without losing the rest", () => {
		const saved = encodePopupOverrides([
			{ origin: "https://example.com", policy: "Allow" },
			{ origin: "https://noisy.example", policy: "Block" },
		])
		expect(decodePopupOverrides(saved)).toEqual([
			{ origin: "https://example.com", policy: "Allow" },
			{ origin: "https://noisy.example", policy: "Block" },
		])
		expect(
			decodePopupOverrides(
				JSON.stringify([
					{ origin: "https://good.example", policy: "Allow" },
					{ origin: "https://future.example", policy: "FutureMode" },
				]),
			),
		).toEqual([{ origin: "https://good.example", policy: "Allow" }])
		expect(decodePopupOverrides(undefined)).toEqual([])
		expect(decodePopupOverrides("{")).toEqual([])
	})

	it("applies per-origin overrides and exempts browser/extension pages", () => {
		const overrides = withPopupOverride([], "https://docs.example.com", "Allow")
		expect(effectivePopupPolicy("Block", overrides, "https://docs.example.com/doc/1")).toBe("Allow")
		expect(effectivePopupPolicy("Block", overrides, "https://other.example.com/")).toBe("Block")
		expect(effectivePopupPolicy("Block", [], "chrome-extension://abcdef/popup.html")).toBe("Allow")
		expect(effectivePopupPolicy("Block", [], "bark://settings")).toBe("Allow")
		expect(withoutPopupOrigin(overrides, "https://docs.example.com")).toEqual([])
		expect(
			sortedPopupOverrides([
				{ origin: "https://www.zeta.example", policy: "Allow" },
				{ origin: "https://alpha.example", policy: "Allow" },
			]).map((each) => each.origin),
		).toEqual(["https://alpha.example", "https://www.zeta.example"])
	})
})

describe("evaluatePopup", () => {
	it("allows active visible opens and blocks inactive, background, unloading, and duplicate opens", () => {
		const base = {
			globalPolicy: "Block" as const,
			overrides: [],
			pageUrl: "https://www.vilaweb.cat/noticies/example",
			isVisible: true,
		}
		expect(evaluatePopup({ ...base, activation: OpenActivation.Active() })).toEqual(PopupVerdict.Allow())
		expect(evaluatePopup({ ...base, activation: OpenActivation.Active(), isVisible: false })).toEqual(
			PopupVerdict.Block({ reason: "BackgroundTab", record: true }),
		)
		expect(evaluatePopup({ ...base, activation: OpenActivation.DuplicateInGesture() })).toEqual(
			PopupVerdict.Block({ reason: "Duplicate", record: false }),
		)
		expect(evaluatePopup({ ...base, activation: OpenActivation.Unloading() })).toEqual(
			PopupVerdict.Block({ reason: "Unloading", record: true }),
		)
		expect(evaluatePopup({ ...base, activation: OpenActivation.Inactive() })).toEqual(
			PopupVerdict.Block({ reason: "NoActivation", record: true }),
		)
	})

	it("allows unactivated opens when the site or global policy is Allow", () => {
		expect(
			evaluatePopup({
				globalPolicy: "Allow",
				overrides: [],
				pageUrl: "https://example.com/",
				activation: OpenActivation.Inactive(),
				isVisible: true,
			}),
		).toEqual(PopupVerdict.Allow())
		expect(
			evaluatePopup({
				globalPolicy: "Block",
				overrides: [{ origin: "https://example.com", policy: "Allow" }],
				pageUrl: "https://example.com/checkout",
				activation: OpenActivation.Inactive(),
				isVisible: true,
			}),
		).toEqual(PopupVerdict.Allow())
	})
})

describe("makeBlockedPopups and PopupBlocker service", () => {
	const tab = TabId.make("tab-1")

	it("deduplicates repeated URLs with counts, caps at MAX_BLOCKED_PER_TAB, and supports take/clear", () => {
		let now = 5000
		const queue = makeBlockedPopups(() => now)
		expect(queue.record(tab, "https://popup.example/a", "NewWindow")).toBe(true)
		now += 100
		expect(queue.record(tab, "https://popup.example/a", "NewWindow")).toBe(true)
		expect(queue.list(tab)).toHaveLength(1)
		expect(queue.list(tab)[0]?.count).toBe(2)

		for (let i = 1; i < MAX_BLOCKED_PER_TAB; i += 1) {
			expect(queue.record(tab, `https://popup.example/${i}`, "ForegroundTab")).toBe(true)
		}
		expect(queue.list(tab)).toHaveLength(MAX_BLOCKED_PER_TAB)
		expect(queue.record(tab, "https://popup.example/overflow", "ForegroundTab")).toBe(false)

		const first = queue.list(tab)[0]
		expect(first).toBeDefined()
		if (first !== undefined) {
			expect(queue.take(tab, first.id)?.url).toBe("https://popup.example/a")
		}
		expect(queue.list(tab)).toHaveLength(MAX_BLOCKED_PER_TAB - 1)
		expect(queue.takeAll(tab)).toHaveLength(MAX_BLOCKED_PER_TAB - 1)
		expect(queue.list(tab)).toEqual([])
		expect(queue.clear(tab)).toBe(false)
	})

	it("runs as an Effect Context.Service layer", async () => {
		const count = await Effect.gen(function* () {
			const blocker = yield* PopupBlocker
			const verdict = blocker.evaluate({
				globalPolicy: "Block",
				overrides: [],
				pageUrl: "https://example.com/",
				activation: OpenActivation.Inactive(),
				isVisible: true,
			})
			if (verdict._tag === "Block" && verdict.record) {
				blocker.record(tab, "https://spam.example/", "NewWindow")
			}
			return blocker.list(tab).length
		}).pipe(Effect.provide(PopupBlocker.layer), Effect.runPromise)
		expect(count).toBe(1)
	})
})

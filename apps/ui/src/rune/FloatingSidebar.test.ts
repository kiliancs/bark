import {
	FLOATING_HIDE_CURVE,
	FLOATING_HIDE_MS,
	FLOATING_REVEAL_MS,
	floatingOffset,
	floatingSpringAt,
} from "@bark/protocol"
import { Effect } from "effect"
import { expect, it } from "vitest"
import { cubicBezier } from "../../../shell/src/layout.ts"
import { runeFlow, waitForPatch } from "./flow.ts"

/** A frame at 120 Hz, so the captures show the slide as ProMotion draws it. */
const FRAME_MS = 1000 / 120
const hide = cubicBezier(...FLOATING_HIDE_CURVE)

it(
	"brings the hidden sidebar out from the edge zones Rune hears, and slides it away past its slack",
	() =>
		runeFlow(({ browser, action, shell, captureShell }) =>
			Effect.gen(function* () {
				const address = () =>
					[...shell.nodes.values()].find((n) => n.attrs.class?.split(" ").includes("address"))
				const docked = yield* waitForPatch(() => {
					const item = address()
					if (!item) throw new Error("Missing address field")
					expect(item.attrs).not.toHaveProperty("material")
					return item.attrs
				})
				action("ToggleSidebar")
				yield* waitForPatch(() => expect(browser.state().sidebarVisible).toBe(false))
				const zone = (name: string) =>
					waitForPatch(() => {
						const item = [...shell.nodes.values()].find((n) =>
							String(n.attrs.class ?? "")
								.split(" ")
								.includes(name),
						)
						if (!item) throw new Error("Missing edge zone " + name)
						return item.id
					})
				const strip = yield* zone("edge-strip")
				expect(shell.input({ id: strip, kind: "pointerenter", x: 2, y: 300 })).toBe(true)
				yield* waitForPatch(() => expect(browser.state().sidebarFloating).toBe(true))
				const floating = yield* waitForPatch(() => {
					const sidebar = [...shell.nodes.values()].find((n) => n.attrs.floating !== undefined)
					if (!sidebar) throw new Error("The sidebar is not floating")
					return sidebar
				})
				expect(floating.attrs).toMatchObject({
					floating: "5",
					radius: "12",
					clip: "1",
					material: "glass",
				})
				expect(address()?.attrs).toEqual(docked)
				const width = browser.state().sidebarWidth
				for (let t = 0, frame = 0; t <= FLOATING_REVEAL_MS; t += FRAME_MS, frame++)
					captureShell("floating-in-" + String(frame).padStart(3, "0"), [
						"floating " + floatingOffset(width, floatingSpringAt(t / 1000)),
					])

				expect(shell.input({ id: strip, kind: "pointerleave", x: 120, y: 300 })).toBe(true)
				expect(shell.input({ id: floating.id, kind: "pointerenter", x: 120, y: 300 })).toBe(true)
				expect(shell.input({ id: floating.id, kind: "pointerleave", x: 300, y: 300 })).toBe(true)
				const slack = yield* zone("edge-slack")
				expect(shell.input({ id: slack, kind: "pointerenter", x: 300, y: 300 })).toBe(true)
				expect(shell.input({ id: slack, kind: "pointerleave", x: 700, y: 300 })).toBe(true)
				for (let t = 0, frame = 0; t <= FLOATING_HIDE_MS + FRAME_MS; t += FRAME_MS, frame++)
					captureShell("floating-out-" + String(frame).padStart(3, "0"), [
						"floating " + floatingOffset(width, 1 - hide(Math.min(1, t / FLOATING_HIDE_MS))),
					])
				yield* waitForPatch(() => expect(browser.state().sidebarFloating).toBe(false))
				yield* waitForPatch(() =>
					expect([...shell.nodes.values()].some((n) => n.attrs.floating !== undefined)).toBe(false),
				)
			}),
		),
	// Each capture renders a frame with the Rune binary, when `BARK_RUNE_CAPTURE` asks for them.
	120_000,
)

it("leaves the sidebar hidden while the drag that hid it rests at the window's edge, and after it ends", () =>
	runeFlow(({ browser, shell }) =>
		Effect.gen(function* () {
			const named = (name: string) =>
				waitForPatch(() => {
					const item = [...shell.nodes.values()].find((n) =>
						String(n.attrs.class ?? "")
							.split(" ")
							.includes(name),
					)
					if (!item) throw new Error("Missing " + name)
					return item.id
				})
			const edge = yield* named("sidebar-edge")
			// The sidebar is drawn once its state is in, and the edge takes a drag from then.
			yield* waitForPatch(() =>
				expect([...shell.nodes.values()].some((n) => n.attrs.label === "Hide Sidebar")).toBe(true),
			)
			shell.input({ id: edge, kind: "resizeStart", at: 0 })
			shell.input({ id: edge, kind: "resize", x: -400, at: 1000 })
			yield* waitForPatch(() => expect(browser.state().sidebarVisible).toBe(false))
			// The pointer, still pressed, comes to rest in the strip at the window's edge.
			const strip = yield* named("edge-strip")
			shell.input({ id: strip, kind: "pointerenter", x: 2, y: 300 })
			yield* Effect.sleep("400 millis")
			expect(browser.state().sidebarFloating).toBe(false)
			shell.input({ id: edge, kind: "resizeEnd" })
			yield* Effect.sleep("400 millis")
			expect(browser.state().sidebarFloating).toBe(false)
			// Leaving the edge and coming back to it brings the sidebar out as ever.
			shell.input({ id: strip, kind: "pointerleave", x: 300, y: 300 })
			shell.input({ id: strip, kind: "pointerenter", x: 2, y: 300 })
			yield* waitForPatch(() => expect(browser.state().sidebarFloating).toBe(true))
		}),
	))

it("keeps the Minimal rail visible with open tabs, expands on hover, and collapses back to Minimal", () =>
	runeFlow(({ browser, shell }) =>
		Effect.gen(function* () {
			browser.openTab("https://example.com/", true, "Today")
			browser.openTab("https://pinned.example/", false, "Pinned")
			yield* waitForPatch(() => expect(browser.state().tabs.length).toBeGreaterThanOrEqual(2))

			browser.run({ _tag: "SetSidebarMode", mode: "Minimal" })
			yield* waitForPatch(() => expect(browser.state().sidebarMode).toBe("Minimal"))

			const sidebar = () =>
				[...shell.nodes.values()].find((n) =>
					String(n.attrs.class ?? "")
						.split(" ")
						.includes("sidebar"),
				)
			const rail = yield* waitForPatch(() => {
				const node = sidebar()
				if (!node || !String(node.attrs.class ?? "").includes("minimal"))
					throw new Error("Missing minimal sidebar")
				return node
			})
			expect(rail.attrs.width).toBe("56")
			expect(rail.attrs.hidden).toBeUndefined()
			expect(rail.attrs.floating).toBeUndefined()

			// The Minimal rail must render the active profile's open tabs as buttons inside a full-width list.
			const tabList = yield* waitForPatch(() => {
				const list = [...shell.nodes.values()].find((n) =>
					String(n.attrs.class ?? "")
						.split(" ")
						.includes("minimal-rail-tabs"),
				)
				if (!list) throw new Error("Missing minimal-rail-tabs")
				return list
			})
			expect(tabList.attrs).toMatchObject({ scroll: "1", grow: "1", width: "100%" })
			yield* waitForPatch(() => {
				const tabBtn = [...shell.nodes.values()].find(
					(n) =>
						String(n.attrs.class ?? "").includes("minimal-tab") &&
						n.attrs.label === "example.com",
				)
				if (!tabBtn) throw new Error("Missing minimal-tab button for example.com")
				return tabBtn
			})
			const pinnedBtn = yield* waitForPatch(() => {
				const tabBtn = [...shell.nodes.values()].find(
					(n) =>
						String(n.attrs.class ?? "").includes("minimal-tab") &&
						n.attrs.label === "pinned.example",
				)
				if (!tabBtn) throw new Error("Missing minimal-tab button for pinned.example")
				return tabBtn
			})
			expect(shell.input({ id: pinnedBtn.id, kind: "click" })).toBe(true)
			yield* waitForPatch(() =>
				expect(browser.state().tabs.find((t) => t.id === browser.state().activeTabId)?.url).toBe(
					"https://pinned.example/",
				),
			)

			// Hovering over the Minimal rail expands the full floating sidebar.
			expect(shell.input({ id: rail.id, kind: "pointerenter", x: 20, y: 200 })).toBe(true)
			yield* waitForPatch(() => expect(browser.state().sidebarFloating).toBe(true))
			const floating = yield* waitForPatch(() => {
				const node = sidebar()
				if (!node || node.attrs.floating === undefined) throw new Error("Not floating")
				return node
			})
			expect(floating.attrs.width).toBe(String(browser.state().sidebarWidth))

			// Leaving the floating sidebar and slack collapses back to the 56px Minimal rail.
			expect(shell.input({ id: floating.id, kind: "pointerenter", x: 120, y: 200 })).toBe(true)
			expect(shell.input({ id: floating.id, kind: "pointerleave", x: 300, y: 200 })).toBe(true)
			const slack = yield* waitForPatch(() => {
				const item = [...shell.nodes.values()].find((n) =>
					String(n.attrs.class ?? "")
						.split(" ")
						.includes("edge-slack"),
				)
				if (!item) throw new Error("Missing edge-slack")
				return item.id
			})
			expect(shell.input({ id: slack, kind: "pointerenter", x: 300, y: 200 })).toBe(true)
			expect(shell.input({ id: slack, kind: "pointerleave", x: 700, y: 200 })).toBe(true)

			yield* waitForPatch(() => expect(browser.state().sidebarFloating).toBe(false))
			const restored = yield* waitForPatch(() => {
				const node = sidebar()
				if (!node || !String(node.attrs.class ?? "").includes("minimal"))
					throw new Error("Minimal sidebar did not return after floating closed")
				return node
			})
			expect(restored.attrs.width).toBe("56")
			expect(restored.attrs.hidden).toBeUndefined()
			expect(restored.attrs.floating).toBeUndefined()
			expect(restored.attrs.inert).toBeUndefined()
			yield* waitForPatch(() => {
				const tabBtn = [...shell.nodes.values()].find(
					(n) =>
						String(n.attrs.class ?? "").includes("minimal-tab") &&
						n.attrs.label === "example.com",
				)
				if (!tabBtn) throw new Error("Missing minimal-tab button after collapse")
				return tabBtn
			})

			// Hovering the restored Minimal rail expands the floating sidebar again.
			expect(shell.input({ id: restored.id, kind: "pointerenter", x: 20, y: 200 })).toBe(true)
			yield* waitForPatch(() => expect(browser.state().sidebarFloating).toBe(true))
		}),
	))

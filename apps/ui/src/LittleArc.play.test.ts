import { LittleArcId } from "@bark/protocol"
import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing"
import { Locator, TestHost } from "@effect/ui/testing"
import { Effect, Layer } from "effect"
import { expect, it } from "vitest"
import { LittleArc } from "./LittleArc.ts"
import { TestHtmlHost, TestShell, testBrowser, testShell } from "./test-shell.ts"

it("replays the latest state to a new toolbar and targets only its own window", () =>
	Effect.gen(function* () {
		const shell = yield* TestShell
		const id = LittleArcId.make("second")
		const page = {
			profile: testBrowser.activeProfileId,
			url: "https://example.org/",
			favicon: null,
			loading: false,
			canGoBack: true,
			canGoForward: false,
			toast: null,
		}
		yield* shell.state({
			...testBrowser,
			littleArcs: [
				{ ...page, id: LittleArcId.make("first"), title: "First page" },
				{ ...page, id, title: "Second page" },
			],
		})
		const play = yield* HtmlPlay.make(LittleArc, { id })
		yield* play.expect(Locator.text("Second page")).toExist()
		yield* play.expect(Locator.text("First page")).toBeAbsent()
		yield* play.click(HtmlLocator.role("button", { name: "Back" }))
		yield* play.click(HtmlLocator.role("button", { name: "Open in Kark" }))
		expect(shell.sent).toEqual([
			{ _tag: "NavigateLittleArc", id, navigation: "Back" },
			{ _tag: "OpenLittleArcInWindow", id },
		])
	}).pipe(
		Effect.scoped,
		Effect.provide(Layer.mergeAll(TestHost.layer(), TestHtmlHost, testShell())),
		Effect.runPromise,
	))

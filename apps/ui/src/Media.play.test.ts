import { DEFAULT_PROFILE_ID, type NowPlaying, ProfileId, TabId } from "@bark/protocol"
import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { expect, it } from "vitest"
import { App } from "./App.ts"
import { overlayHost } from "./test-overlay.ts"
import { TestShell, testBrowser, testShell } from "./test-shell.ts"

const workProfile = ProfileId.make("work")

const player = (id: string, profileId: ProfileId, title: string): NowPlaying => ({
	tabId: TabId.make(id),
	profileId,
	title,
	artist: "Artist",
	site: "music.example",
	artwork: "https://cdn.example/art.jpg",
	favicon: "https://music.example/favicon.ico",
	playing: true,
	muted: false,
	canPrevious: true,
	canNext: true,
})

const mount = Effect.gen(function* () {
	const shell = yield* TestShell
	const play = yield* HtmlPlay.make(App, {})
	return { play, shell }
})

const run = <E>(program: Effect.Effect<void, E, Effect.Services<typeof mount>>) =>
	program.pipe(
		Effect.scoped,
		Effect.provide(Layer.mergeAll(overlayHost, testShell(), TestClock.layer())),
		Effect.runPromise,
	)

it("marks cross-profile media stacks while keeping controls and card details for hover expansion", () =>
	run(
		Effect.gen(function* () {
			const { play, shell } = yield* mount
			const workTrack = player("t1", workProfile, "Private Track")
			yield* shell.state({
				...testBrowser,
				nowPlaying: [workTrack],
			})

			const singleGroup = HtmlLocator.role("group", { name: "Now Playing" })
			yield* play.expect(singleGroup).toHaveAttribute("data-cross-profile", "true")
			yield* play.expect(HtmlLocator.role("button", { name: "Pause" })).toExist()
			yield* play.expect(HtmlLocator.role("button", { name: "Mute" })).toExist()
			yield* play.expect(Locator.text("Private Track")).toExist()

			// Clicking Play/Pause still dispatches the media control command.
			yield* play.click(HtmlLocator.role("button", { name: "Pause" }))
			expect(shell.sent).toEqual([{ _tag: "ControlMedia", id: workTrack.tabId, action: "Pause" }])

			// Multiple stacked cards starting with another profile keep data-cross-profile and reveal all cards.
			const personalTrack = player("t2", DEFAULT_PROFILE_ID, "Local Track")
			yield* shell.state({
				...testBrowser,
				nowPlaying: [workTrack, personalTrack],
			})
			const stackedGroup = HtmlLocator.role("group", { name: "Now Playing, 2 tabs" })
			yield* play.expect(stackedGroup).toHaveAttribute("data-cross-profile", "true")
			yield* play.expect(Locator.text("Private Track")).toExist()
			yield* play.expect(Locator.text("Local Track")).toExist()
		}),
	))

it("does not mark the media stack when the front player belongs to the active profile", () =>
	run(
		Effect.gen(function* () {
			const { play, shell } = yield* mount
			const personalTrack = player("t1", DEFAULT_PROFILE_ID, "Active Profile Track")
			const workTrack = player("t2", workProfile, "Other Profile Track")
			yield* shell.state({
				...testBrowser,
				nowPlaying: [personalTrack, workTrack],
			})

			const stackedGroup = HtmlLocator.role("group", { name: "Now Playing, 2 tabs" })
			yield* play.expect(stackedGroup).toExist()
			yield* play.expect(Locator.attr("data-cross-profile", "true")).toBeAbsent()
		}),
	))

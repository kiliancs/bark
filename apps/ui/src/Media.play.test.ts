import type { MediaReport, TabId } from "@bark/protocol"
import { Channel } from "@bark/protocol/channels"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { expect, it } from "vitest"
import type { Browser } from "../../shell/src/browser.ts"
import { NO_ANSWER } from "../../shell/src/engine/portable/memory.ts"
import { PAUSE_IN_FRAME, PLAY_IN_FRAME } from "../../shell/src/media.ts"
import { PALETTE_EXIT_MS } from "./overlay-exit.ts"
import { publish, publishUntil, withBrowserPlay } from "./test-browser-play.ts"

/** A page's report of its media, as `media-page.ts` sends it: a song unless said otherwise. */
const report = (title: string, rest: Partial<MediaReport> = {}): MediaReport => ({
	title,
	artist: "",
	album: "",
	artwork: null,
	playing: true,
	canPlay: false,
	canPause: false,
	canPrevious: false,
	canNext: false,
	position: 0,
	duration: 180,
	rate: 1,
	video: false,
	lasting: true,
	pictureInPicture: false,
	...rest,
})

const player = (title: string) => HtmlLocator.role("group", { name: title })

/** The tab's page, as the host's events name it. */
const pageOf = (browser: Browser["Service"], id: TabId) => {
	const page = browser.contentsOf(id)
	if (page === undefined) throw new Error("The tab has no page")
	return page.id
}

/** Whether the shell ran the pause in each frame of the page, as the host does (`Page.runInFrames`). */
const pausedInFrames = (
	scripts: ReadonlyArray<{ readonly id: number; readonly code: string; readonly frames?: boolean }>,
	id: number,
) => scripts.some((each) => each.id === id && each.frames === true && each.code === PAUSE_IN_FRAME)

// A Slack or Calendar chime made a paused card that stayed.
it("makes no player for a chat's chime or Web Audio, and one for a song left playing", () =>
	withBrowserPlay(({ app, memory }, browser) =>
		Effect.gen(function* () {
			const chat = browser.openTab("https://chat.example/", false, "Today")
			const game = browser.openTab("https://game.example/", false, "Today")
			const music = browser.openTab("https://music.example/", false, "Today")
			browser.openTab("https://work.example/", true, "Today")
			yield* publish
			// The chime: a short media element that plays once, and stops.
			const chatPage = pageOf(browser, chat)
			memory.emit({ _tag: "Audio", id: chatPage, audible: true })
			memory.emit({
				_tag: "Message",
				id: chatPage,
				channel: Channel.media,
				payload: report("", { duration: 1.2, lasting: false }),
			})
			memory.emit({ _tag: "Audio", id: chatPage, audible: false })
			// A game's Web Audio: sound, and nothing the page reports.
			memory.emit({ _tag: "Audio", id: pageOf(browser, game), audible: true })
			yield* publish
			expect(browser.state().nowPlaying).toEqual([])
			yield* app.expect(player("chat.example")).toBeAbsent()
			yield* app.expect(player("game.example")).toBeAbsent()

			const musicPage = pageOf(browser, music)
			memory.emit({ _tag: "Audio", id: musicPage, audible: true })
			memory.emit({ _tag: "Message", id: musicPage, channel: Channel.media, payload: report("Song") })
			yield* publish
			expect(browser.state().nowPlaying.map((each) => each.tabId)).toEqual([music])
			yield* app.expect(player("Song")).toExist()
		}),
	))

it("keeps a player embedded from another site, and leaves it out while its video floats", () =>
	withBrowserPlay(({ app, memory }, browser) =>
		Effect.gen(function* () {
			const article = browser.openTab("https://news.example/", false, "Today")
			browser.openTab("https://work.example/", true, "Today")
			yield* publish
			const page = pageOf(browser, article)
			const frame = (pictureInPicture: boolean) =>
				memory.emit({
					_tag: "Message",
					id: page,
					channel: Channel.frameMedia,
					payload: { frame: "player", lasting: true, pictureInPicture },
				})
			memory.emit({ _tag: "Audio", id: page, audible: true })
			frame(false)
			yield* publish
			yield* app.expect(player("news.example")).toExist()
			frame(true)
			yield* publish
			yield* app.expect(player("news.example")).toBeAbsent()
			frame(false)
			yield* publish
			yield* app.expect(player("news.example")).toExist()
			// An ad's frame on the same page, with no player of its own, takes nothing from the player's.
			memory.emit({
				_tag: "Message",
				id: page,
				channel: Channel.frameMedia,
				payload: { frame: "ad", lasting: false, pictureInPicture: false },
			})
			yield* publish
			yield* app.expect(player("news.example")).toExist()
		}),
	))

it("drops the player of a page whose renderer crashed", () =>
	withBrowserPlay(({ app, memory }, browser) =>
		Effect.gen(function* () {
			const music = browser.openTab("https://music.example/", false, "Today")
			browser.openTab("https://work.example/", true, "Today")
			yield* publish
			const page = pageOf(browser, music)
			memory.emit({ _tag: "Audio", id: page, audible: true })
			memory.emit({ _tag: "Message", id: page, channel: Channel.media, payload: report("Song") })
			yield* publish
			yield* app.expect(player("Song")).toExist()
			memory.emit({ _tag: "Crash", id: page })
			yield* publish
			expect(browser.state().nowPlaying).toEqual([])
			yield* app.expect(player("Song")).toBeAbsent()
		}),
	))

// Pause All Media: every page that plays, in every profile, and a toast.
it("pauses every page that plays from the command bar, a Little Arc's too, and counts what it paused", () =>
	withBrowserPlay(({ app, play, memory }, browser) =>
		Effect.gen(function* () {
			const radio = browser.openTab("https://radio.example/", false, "Today")
			const film = browser.openTab("https://film.example/", false, "Today")
			const article = browser.openTab("https://news.example/", false, "Today")
			const game = browser.openTab("https://game.example/", false, "Today")
			const arcade = browser.openTab("https://arcade.example/", false, "Today")
			const quiet = browser.openTab("https://quiet.example/", false, "Today")
			browser.openTab("https://work.example/", true, "Today")
			yield* publish
			browser.run({ _tag: "ShowPrivacyPolicy" })
			yield* publish
			const little = memory.commands.findLast((each) => each.op === "navigate")?.id
			if (little === undefined) throw new Error("No Little Arc page")
			const radioPage = pageOf(browser, radio)
			const filmPage = pageOf(browser, film)
			const articlePage = pageOf(browser, article)
			const gamePage = pageOf(browser, game)
			// What each page's frames answer the pause, one word a frame as the host gives them: the article's
			// player plays in the frame inside it, beside a silent ad's frame inside that one; the Little Arc's
			// video is in its own document, which the page's own pause stops first if it comes first; a game's
			// Web Audio has no media element a pause reaches.
			const pausedByPage = (id: number) =>
				memory.commands.some((each) => each.op === "mediaAction" && each.id === id)
			memory.answerScripts(({ id, code, frames }) => {
				if (frames !== true || code !== PAUSE_IN_FRAME) return null
				if (id === little) return pausedByPage(little) ? ["None"] : ["Paused"]
				if (id === articlePage) return ["None", "Paused", "None"]
				return ["None", "None"]
			})
			memory.emit({ _tag: "Audio", id: radioPage, audible: true })
			memory.emit({
				_tag: "Message",
				id: radioPage,
				channel: Channel.media,
				payload: report("Live", { canPause: true }),
			})
			// A page with no pause handler of its own: its script pauses its media elements.
			memory.emit({ _tag: "Audio", id: filmPage, audible: true })
			memory.emit({ _tag: "Message", id: filmPage, channel: Channel.media, payload: report("Film") })
			memory.emit({ _tag: "Audio", id: articlePage, audible: true })
			memory.emit({
				_tag: "Message",
				id: articlePage,
				channel: Channel.frameMedia,
				payload: { frame: "player", lasting: true, pictureInPicture: false },
			})
			memory.emit({ _tag: "Audio", id: gamePage, audible: true })
			memory.emit({ _tag: "Audio", id: pageOf(browser, arcade), audible: true })
			memory.emit({ _tag: "Audio", id: little, audible: true })
			yield* publish
			yield* app.click(HtmlLocator.role("button", { name: "New Tab" }))
			yield* publish
			const field = HtmlLocator.role("combobox", { name: "Search or enter URL" })
			yield* play.type(field, "Pause All Media")
			yield* publish
			yield* play.keydown(field, "Enter")
			yield* publish
			const paused = memory.commands.flatMap((each) => (each.op === "mediaAction" ? [each.id] : []))
			expect(paused).toEqual([
				radioPage,
				filmPage,
				articlePage,
				gamePage,
				pageOf(browser, arcade),
				little,
			])
			expect(paused).not.toContain(pageOf(browser, quiet))
			// Frames are paused too, even where the page has its own pause.
			expect(pausedInFrames(memory.scripts, radioPage)).toBe(true)
			// The toast rises once the command bar has gone, counting what had something to pause.
			yield* TestClock.adjust(PALETTE_EXIT_MS)
			yield* publish
			yield* play.expect(Locator.text("Paused 4 Tabs")).toExist()
		}),
	))

it("pauses and mutes the page in Peek too", () =>
	withBrowserPlay(({ memory }, browser) =>
		Effect.gen(function* () {
			const home = browser.openTab("https://home.example/", true, "Pinned")
			yield* publish
			memory.emit({
				_tag: "Open",
				id: pageOf(browser, home),
				url: "https://video.example/",
				disposition: "ForegroundTab",
			})
			yield* publish
			expect(browser.state().overlay?._tag).toBe("Peek")
			const peek = memory.commands.findLast(
				(each) => each.op === "navigate" && each.url === "https://video.example/",
			)?.id
			if (peek === undefined) throw new Error("No page in Peek")
			memory.emit({ _tag: "Audio", id: peek, audible: true })
			yield* publish
			browser.runUserAction("PauseAllMedia", "Ui")
			yield* publish
			expect(memory.commands).toContainEqual({ op: "mediaAction", id: peek, value: "pause" })
			expect(pausedInFrames(memory.scripts, peek)).toBe(true)
			// Mute Tab is for the page in front, not the tab under it.
			browser.runUserAction("ToggleMute", "Menu")
			expect(memory.commands.filter((each) => each.op === "mute")).toEqual([
				{ op: "mute", id: peek, value: true },
			])
		}),
	))

// Fable's review of #89: each page answers once, as the host counts its frames, so a frame that answers
// twice or a page that answers for its frames counts no more than one tab; and a page that never answers
// holds the toast back no longer than `PAUSE_ALL_WAIT`.
it("counts a page once however many of its frames paused, and waits two seconds at most for one", () =>
	withBrowserPlay(({ play, memory }, browser) =>
		Effect.gen(function* () {
			const ads = browser.openTab("https://ads.example/", false, "Today")
			const stuck = browser.openTab("https://stuck.example/", false, "Today")
			browser.openTab("https://work.example/", true, "Today")
			yield* publish
			const adsPage = pageOf(browser, ads)
			const stuckPage = pageOf(browser, stuck)
			memory.answerScripts(({ id, frames }) => {
				if (frames !== true) return null
				if (id === stuckPage) return NO_ANSWER
				return ["Paused", "Paused", "Paused"]
			})
			memory.emit({ _tag: "Audio", id: adsPage, audible: true })
			memory.emit({ _tag: "Audio", id: stuckPage, audible: true })
			yield* publish
			browser.runUserAction("PauseAllMedia", "Ui")
			yield* publish
			yield* TestClock.adjust("1900 millis")
			yield* publish
			yield* play.expect(Locator.text("Paused 1 Tab")).toBeAbsent()
			yield* TestClock.adjust("100 millis")
			yield* publish
			yield* play.expect(Locator.text("Paused 1 Tab")).toExist()
		}),
	))

// Fable's review of #89: the player's play guessed at a video to start while a frame was still playing again
// what the pause had paused.
it("plays again what the pause paused in a page's frames, and guesses only when it paused nothing", () =>
	withBrowserPlay(({ app, memory }, browser) =>
		Effect.gen(function* () {
			const article = browser.openTab("https://news.example/", false, "Today")
			browser.openTab("https://work.example/", true, "Today")
			yield* publish
			const page = pageOf(browser, article)
			let kept = true
			memory.answerScripts(({ frames, code }) => {
				if (frames !== true) return "None"
				if (code === PAUSE_IN_FRAME) return ["None", "Paused"]
				if (code === PLAY_IN_FRAME) return ["None", kept ? "Played" : "None"]
				return []
			})
			memory.emit({ _tag: "Audio", id: page, audible: true })
			memory.emit({
				_tag: "Message",
				id: page,
				channel: Channel.frameMedia,
				payload: { frame: "player", lasting: true, pictureInPicture: false },
			})
			yield* publish
			const control = (name: string) =>
				Locator.inside(player("news.example"), HtmlLocator.role("button", { name }))
			const guesses = () => memory.scripts.filter((each) => each.id === page && each.frames !== true)
			yield* app.click(control("Pause"))
			yield* publish
			expect(pausedInFrames(memory.scripts, page)).toBe(true)
			memory.emit({ _tag: "Audio", id: page, audible: false })
			yield* publish
			yield* app.click(control("Play"))
			yield* publish
			expect(
				memory.scripts.filter((each) => each.id === page && each.code === PLAY_IN_FRAME),
			).toHaveLength(1)
			// Only the play runs as a click: a pause gives no ad's frame the activation a popup needs.
			expect(
				memory.scripts.flatMap((each) =>
					each.id === page && each.frames === true
						? [[each.code === PLAY_IN_FRAME, each.gesture]]
						: [],
				),
			).toEqual([
				[false, false],
				[true, true],
			])
			expect(guesses()).toEqual([])
			// Nothing the pause kept: the largest media that had started, in the page itself.
			kept = false
			memory.emit({ _tag: "Audio", id: page, audible: true })
			yield* publish
			memory.emit({ _tag: "Audio", id: page, audible: false })
			yield* publish
			yield* app.click(control("Play"))
			yield* publish
			expect(guesses()).toHaveLength(1)
		}),
	))

it("mutes and unmutes the tab on screen from the palette", () =>
	withBrowserPlay(({ play, memory }, browser) =>
		Effect.gen(function* () {
			const page = pageOf(browser, browser.openTab("https://loud.example/", true, "Today"))
			const pick = Effect.fnUntraced(function* (typed: string, name: RegExp) {
				browser.runUserAction("NewTab", "Ui")
				yield* publish
				yield* play.type(HtmlLocator.role("combobox", { name: "Search or enter URL" }), typed)
				yield* play.click(HtmlLocator.role("option", { name }))
				yield* publish
				yield* TestClock.adjust(PALETTE_EXIT_MS)
			})
			yield* publish
			yield* pick("mute", /^Mute Tab/)
			expect(memory.commands).toContainEqual({ op: "mute", id: page, value: true })
			yield* pick("unmute", /^Unmute Tab/)
			expect(memory.commands.findLast((each) => each.op === "mute")).toMatchObject({ value: false })
			expect(browser.state().tabs.some((tab) => tab.muted)).toBe(false)
		}),
	))

it("marks cross-profile media players at rest while keeping playback controls functional", () =>
	withBrowserPlay(({ play, memory }, browser) =>
		Effect.gen(function* () {
			const song = browser.openTab("https://music.example/", false, "Today")
			browser.openTab("https://work.example/", true, "Today")
			yield* publish
			const songPage = pageOf(browser, song)
			memory.emit({ _tag: "Audio", id: songPage, audible: true })
			memory.emit({
				_tag: "Message",
				id: songPage,
				channel: Channel.media,
				payload: report("Private Track", {
					artist: "Secret Artist",
					artwork: "https://cdn.example.com/art.jpg",
				}),
			})
			yield* publish

			const first = browser.state().activeProfileId
			const stack = HtmlLocator.role("group", { name: "Now Playing" })
			yield* play.expect(stack).toExist()
			yield* play.expect(Locator.attr("data-cross-profile", "true")).toBeAbsent()

			// Switch to another profile: the player still plays and is controllable, marked cross-profile.
			browser.runUserAction("NewProfile", "Ui")
			yield* publishUntil("second profile", () => browser.state().profiles.length === 2)
			browser.run({ _tag: "CloseOverlay" })
			const second = browser.state().profiles.find((each) => each.id !== first)!
			if (browser.state().activeProfileId !== second.id) {
				browser.run({ _tag: "SelectProfile", id: second.id })
			}
			yield* publish

			expect(browser.state().nowPlaying[0]?.profileId).toBe(first)
			yield* play.expect(stack).toHaveAttribute("data-cross-profile", "true")
			yield* play.expect(player("Private Track")).toHaveAttribute("data-cross-profile", "true")
			yield* play.click(HtmlLocator.role("button", { name: "Pause" }))
			yield* publish
			expect(pausedInFrames(memory.scripts, songPage)).toBe(true)

			// Returning to the profile that owns the media clears the cross-profile marker.
			browser.run({ _tag: "SelectProfile", id: first })
			yield* publish
			yield* play.expect(Locator.attr("data-cross-profile", "true")).toBeAbsent()
		}),
	))

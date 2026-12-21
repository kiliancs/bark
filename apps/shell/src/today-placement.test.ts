import { Desktop, type MenuItem } from "@bark/engine/desktop"
import { Engine, OpenActivation, type PageEvent, type PageHandlers } from "@bark/engine"
import { ShellCommand } from "@bark/protocol"
import { Effect, Layer, Stream } from "effect"
import { expect, it } from "vitest"
import { memoryBrowser, withBrowser } from "./engine/portable/test-browser.ts"
import { events } from "./engine/portable/transport.ts"

const until = (ready: () => boolean) =>
	Effect.gen(function* () {
		while (!ready()) yield* Effect.sleep(1)
	})

it("opens link tabs directly below a Today tab (after its split or group) and at top of Today from pins", () => {
	const menus: Array<ReadonlyArray<MenuItem>> = []
	const handlersByPage = new Map<number, PageHandlers>()
	const extraEvents = new Map<number, ReturnType<typeof events<PageEvent>>>()
	const runtime = memoryBrowser().pipe(
		Layer.updateService(Desktop, (desktop) => ({
			...desktop,
			popup: (items) => {
				menus.push(items)
			},
		})),
		Layer.updateService(Engine, (engine) => ({
			...engine,
			createPageView: (session) => {
				const view = engine.createPageView(session)
				const extra = events<PageEvent>()
				extraEvents.set(view.page.id, extra)
				return {
					...view,
					page: {
						...view.page,
						events: Stream.merge(view.page.events, extra.stream),
						handle: (handlers) => {
							handlersByPage.set(view.page.id, handlers)
							view.page.handle(handlers)
						},
					},
				}
			},
		})),
	)
	return withBrowser(
		(browser, memory) =>
			Effect.gen(function* () {
				const todayUrls = () =>
					browser
						.state()
						.tabs.filter((tab) => tab.zone === "Today")
						.map((tab) => tab.url)
				const bottom = browser.openTab("https://bottom.example/", true, "Today")
				const middle = browser.openTab("https://middle.example/", true, "Today")
				const top = browser.openTab("https://top.example/", true, "Today")
				yield* Effect.yieldNow
				expect(todayUrls().slice(0, 3)).toEqual([
					"https://top.example/",
					"https://middle.example/",
					"https://bottom.example/",
				])

				// Foreground link from a Today tab opens directly below it.
				browser.select(middle)
				const middlePage = browser.contentsOf(middle)!
				memory.emit({ _tag: "Open", id: middlePage.id, url: "https://fg.example/" })
				yield* Effect.yieldNow
				const fg = browser.activeTabId()!
				expect(todayUrls().slice(0, 4)).toEqual([
					"https://top.example/",
					"https://middle.example/",
					"https://fg.example/",
					"https://bottom.example/",
				])

				// Background link from a Today tab also opens directly below it without taking focus.
				browser.select(middle)
				handlersByPage
					.get(middlePage.id)
					?.openWindow?.("https://bg.example/", "BackgroundTab", OpenActivation.Active())
				yield* Effect.yieldNow
				expect(browser.activeTabId()).toBe(middle)
				expect(todayUrls().slice(0, 5)).toEqual([
					"https://top.example/",
					"https://middle.example/",
					"https://bg.example/",
					"https://fg.example/",
					"https://bottom.example/",
				])

				// Right-click "Open Link in New Tab" opens directly below the Today tab in the background.
				extraEvents.get(middlePage.id)?.emit({
					_tag: "ContextMenu",
					request: {
						x: 0,
						y: 0,
						linkUrl: "https://ctx.example/",
						sourceUrl: "",
						image: false,
						editable: false,
						misspelledWord: "",
						suggestions: [],
						selection: "",
					},
				})
				yield* until(() => menus.length > 0)
				const openLink = menus
					.at(-1)
					?.find((item) => item._tag === "Action" && item.label === "Open Link in New Tab")
				expect(openLink?._tag).toBe("Action")
				if (openLink?._tag === "Action") openLink.run()
				yield* Effect.yieldNow
				expect(browser.activeTabId()).toBe(middle)
				expect(todayUrls().slice(0, 6)).toEqual([
					"https://top.example/",
					"https://middle.example/",
					"https://ctx.example/",
					"https://bg.example/",
					"https://fg.example/",
					"https://bottom.example/",
				])

				// Link from the first pane of a Today split lands after the whole split, not between its panes.
				browser.select(top)
				browser.run(ShellCommand.cases.SplitWithTab.make({ id: middle, side: "Right" }))
				const topPage = browser.contentsOf(top)!
				handlersByPage
					.get(topPage.id)
					?.openWindow?.("https://after-split.example/", "BackgroundTab", OpenActivation.Active())
				yield* Effect.yieldNow
				expect(todayUrls().slice(0, 4)).toEqual([
					"https://top.example/",
					"https://middle.example/",
					"https://after-split.example/",
					"https://ctx.example/",
				])

				// Link from a tab in a Today group lands after the whole group, not between its members.
				browser.createGroup("Reading", "Blue", [fg, bottom])
				browser.select(fg)
				const fgPage = browser.contentsOf(fg)!
				handlersByPage
					.get(fgPage.id)
					?.openWindow?.("https://after-group.example/", "BackgroundTab", OpenActivation.Active())
				yield* Effect.yieldNow
				const afterGroup = todayUrls()
				expect(afterGroup.indexOf("https://after-group.example/")).toBe(
					afterGroup.indexOf("https://bottom.example/") + 1,
				)

				// Links from Pinned and Favorite tabs keep opening at the top of Today and still clear with ClearToday.
				const pinned = browser.openTab("https://pin.example/", true, "Pinned")
				const favorite = browser.openTab("https://fav.example/", true, "Favorite")
				yield* Effect.yieldNow
				const pinnedPage = browser.contentsOf(pinned)!
				const favoritePage = browser.contentsOf(favorite)!
				browser.select(pinned)
				handlersByPage
					.get(pinnedPage.id)
					?.openWindow?.("https://pin.example/article", "BackgroundTab", OpenActivation.Active())
				yield* Effect.yieldNow
				expect(todayUrls()[0]).toBe("https://pin.example/article")
				browser.select(favorite)
				handlersByPage
					.get(favoritePage.id)
					?.openWindow?.("https://from-fav.example/", "BackgroundTab", OpenActivation.Active())
				yield* Effect.yieldNow
				expect(todayUrls()[0]).toBe("https://from-fav.example/")

				browser.select(pinned)
				browser.runUserAction("ClearToday", "Ui")
				yield* Effect.yieldNow
				expect(todayUrls()).toEqual([])
			}),
		{ runtime },
	)
})

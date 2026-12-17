import { BlockedPopupId, type Site } from "@bark/protocol"
import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing"
import { Locator, TestHost } from "@effect/ui/testing"
import { Effect } from "effect"
import { expect, it } from "vitest"
import { App } from "./App.ts"
import { selected, sidebar } from "./rune/fixture.ts"
import { mountOverlay as mount, runPlay as run } from "./test-play.ts"
import { TestShell, testBrowser } from "./test-shell.ts"

const button = (name: string) => HtmlLocator.role("button", { name })
const radio = (name: string) => HtmlLocator.role("radio", { name })

const baseSite: Site = {
	origin: "https://shop.example.com",
	permissions: {
		Camera: "Ask",
		Microphone: "Ask",
		Location: "Ask",
		Notifications: "Ask",
		Apps: "Ask",
		LocalNetwork: "Ask",
	},
	autoplay: null,
	popups: null,
	blockedPopups: [],
	muted: false,
	darkMode: false,
	darkModeSetting: "Auto",
	zoom: 100,
	boostHost: "shop.example.com",
	boost: null,
}

it("changes the global pop-up default and resets site overrides in Settings ▸ Privacy", () =>
	run(
		Effect.gen(function* () {
			const { play, shell } = yield* mount
			yield* shell.state({
				...testBrowser,
				overlay: { _tag: "Settings", section: "Privacy" },
				popupOverrides: [{ origin: "https://www.shop.example.com", policy: "Allow" }],
			})

			yield* play.click(
				Locator.inside(
					HtmlLocator.role("radiogroup", { name: "Default pop-up policy" }),
					radio("Allow"),
				),
			)
			expect(shell.sent).toContainEqual({ _tag: "SetPopupPolicy", policy: "Allow" })

			yield* play.expect(Locator.text("shop.example.com")).toExist()
			yield* play.click(button("Reset"))
			expect(shell.sent).toContainEqual({
				_tag: "SetSitePopups",
				origin: "https://www.shop.example.com",
				policy: null,
			})
		}),
	))

it("manages blocked pop-ups and per-site policy in Site Controls", () =>
	run(
		Effect.gen(function* () {
			const { play, shell } = yield* mount
			const withBlocked: Site = {
				...baseSite,
				blockedPopups: [
					{
						id: BlockedPopupId.make("pop-1"),
						url: "https://checkout.example.com/pay",
						disposition: "NewWindow",
						count: 2,
						blockedAt: 1000,
					},
				],
			}
			const anchor = { x: 120, y: 40, width: 32, height: 32 } as const
			const base = {
				...sidebar(1),
				overlay: { _tag: "SiteControls", anchor } as const,
				site: withBlocked,
			}
			yield* shell.state(base)
			yield* play.expect(Locator.text("Pop-up Blocked")).toExist()
			yield* play.expect(Locator.text("×2")).toExist()

			yield* play.click(button("checkout.example.com/pay ×2 Open"))
			expect(shell.sent).toContainEqual({ _tag: "OpenBlockedPopup", id: "pop-1" })

			yield* play.click(button("Always allow pop-ups from this site"))
			expect(shell.sent).toContainEqual({ _tag: "AllowBlockedPopups" })

			yield* play.click(button("Clear"))
			expect(shell.sent).toContainEqual({ _tag: "DismissBlockedPopups" })

			yield* shell.state({
				...base,
				site: { ...baseSite, popups: "Allow", blockedPopups: [] },
			})
			yield* play.expect(Locator.text("Allow on this site")).toExist()
			yield* play.click(button("Use Default Pop-ups Setting"))
			expect(shell.sent).toContainEqual({
				_tag: "SetSitePopups",
				origin: "https://shop.example.com",
				policy: null,
			})
		}),
	))

it("opens Site Controls when clicking the address bar blocked pop-up badge", () =>
	run(
		Effect.gen(function* () {
			const shell = yield* TestShell
			const play = yield* HtmlPlay.make(App, {})
			const base = sidebar(1)
			const tab = base.tabs[0]!
			yield* shell.state(
				selected(
					{
						...base,
						site: {
							...baseSite,
							blockedPopups: [
								{
									id: BlockedPopupId.make("pop-1"),
									url: "https://checkout.example.com/pay",
									disposition: "NewWindow",
									count: 1,
									blockedAt: 1000,
								},
							],
						},
					},
					tab.id,
				),
			)
			yield* TestHost.settle
			yield* play.click(button("1 pop-up blocked"))
			expect(shell.sent.at(-1)?._tag).toBe("OpenSiteControls")
		}),
	))

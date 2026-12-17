import { HtmlLocator } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect } from "effect"
import { expect, it } from "vitest"
import { sidebar } from "./rune/fixture.ts"
import { mountOverlay as mount, runPlay as run } from "./test-play.ts"
import { testBrowser } from "./test-shell.ts"

const button = (name: string) => HtmlLocator.role("button", { name })

it("changes the global autoplay default and manages site overrides in Settings ▸ Privacy", () =>
	run(
		Effect.gen(function* () {
			const { play, shell } = yield* mount
			const state = {
				...testBrowser,
				overlay: { _tag: "Settings", section: "Privacy" } as const,
				autoplayOverrides: [{ origin: "https://www.youtube.com", policy: "BlockAll" as const }],
			}
			yield* shell.state(state)
			yield* play.click(HtmlLocator.role("radio", { name: "Block All" }))
			expect(shell.sent).toEqual([{ _tag: "SetAutoplayPolicy", policy: "BlockAll" }])

			yield* play.expect(Locator.text("youtube.com")).toExist()
			yield* play.click(button("Reset"))
			expect(shell.sent[1]).toEqual({
				_tag: "SetSiteAutoplay",
				origin: "https://www.youtube.com",
				policy: null,
			})
		}),
	))

it("overrides and resets per-site autoplay from Site Controls", () =>
	run(
		Effect.gen(function* () {
			const { play, shell } = yield* mount
			const baseSite = {
				origin: "https://www.youtube.com",
				permissions: {
					Camera: "Ask" as const,
					Microphone: "Ask" as const,
					Location: "Ask" as const,
					Notifications: "Ask" as const,
					Apps: "Ask" as const,
					LocalNetwork: "Ask" as const,
				},
				autoplay: null,
				muted: false,
				darkMode: false,
				darkModeSetting: "Auto" as const,
				zoom: 100,
				boostHost: "youtube.com",
				boost: null,
			}
			const base = {
				...sidebar(1),
				overlay: { _tag: "SiteControls", anchor: { x: 120, y: 40, width: 32, height: 32 } } as const,
				site: baseSite,
			}
			yield* shell.state(base)
			yield* play.expect(Locator.text("Default · Block Audio")).toExist()

			yield* play.click(HtmlLocator.role("radio", { name: "Block All" }))
			expect(shell.sent).toEqual([
				{ _tag: "SetSiteAutoplay", origin: "https://www.youtube.com", policy: "BlockAll" },
			])

			yield* shell.state({ ...base, site: { ...baseSite, autoplay: "BlockAll" as const } })
			yield* play.expect(Locator.text("Block All on this site")).toExist()
			yield* play.click(button("Use Default Autoplay Setting"))
			expect(shell.sent[1]).toEqual({
				_tag: "SetSiteAutoplay",
				origin: "https://www.youtube.com",
				policy: null,
			})
		}),
	))

import { ShellCommand } from "@bark/protocol"
import { Channel } from "@bark/protocol/channels"
import { Effect } from "effect"
import { expect, it } from "vitest"
import { withBrowser } from "./engine/portable/test-browser.ts"

const until = (ready: () => boolean) =>
	Effect.gen(function* () {
		while (!ready()) yield* Effect.sleep(1)
	})

it("switches profiles and opens the New Tab palette via openNewTabInProfileAt and ⌃⌥ shortcuts", () =>
	withBrowser((browser, memory) =>
		Effect.gen(function* () {
			const first = browser.state().activeProfileId
			browser.runUserAction("NewProfile", "Ui")
			yield* until(() => browser.state().activeProfileId !== first)
			const second = browser.state().activeProfileId
			browser.run(ShellCommand.cases.CloseOverlay.make({}))
			browser.selectProfileAt(0)
			expect(browser.state().activeProfileId).toBe(first)
			expect(browser.state().overlay).toBeNull()

			// Shortcut ⌃⌥2 switches to the second profile and opens New Tab palette without clashing with splits.
			const win = memory.commands.find((cmd) => cmd.op === "window")
			if (win !== undefined && "id" in win) memory.emit({ _tag: "Shortcut", id: win.id, key: "⌃⌥2" })
			expect(browser.state().activeProfileId).toBe(second)
			expect(browser.state().overlay).toMatchObject({ _tag: "Palette", mode: "NewTab" })

			// Switching profiles while the New Tab palette is already open keeps it open on the target profile.
			browser.openNewTabInProfileAt(0)
			expect(browser.state().activeProfileId).toBe(first)
			expect(browser.state().overlay).toMatchObject({ _tag: "Palette", mode: "NewTab" })

			// Calling again on the active profile toggles the New Tab palette closed.
			browser.openNewTabInProfileAt(0)
			expect(browser.state().overlay).toBeNull()

			// Out-of-range profile indices do nothing.
			browser.openNewTabInProfileAt(8)
			expect(browser.state().activeProfileId).toBe(first)
			expect(browser.state().overlay).toBeNull()
		}),
	))

it("navigates shown tab history from Channel.link NavigateHistory and ignores overlays or bad payloads", () =>
	withBrowser((browser, memory) =>
		Effect.gen(function* () {
			const id = browser.openTab("https://first.example/", true, "Today")
			const page = browser.contentsOf(id)
			if (page === undefined) throw new Error("Expected opened tab page")
			yield* Effect.yieldNow
			yield* page.loadAndWait("https://second.example/")
			expect(page.url()).toBe("https://second.example/")

			const sendHistory = (direction: string) =>
				memory.emit({
					_tag: "Message",
					id: page.id,
					channel: Channel.link,
					payload: { _tag: "NavigateHistory", direction },
				})

			sendHistory("Back")
			yield* until(() => page.url() === "https://first.example/")
			expect(page.url()).toBe("https://first.example/")

			sendHistory("Forward")
			yield* until(() => page.url() === "https://second.example/")
			expect(page.url()).toBe("https://second.example/")

			sendHistory("Sideways")
			yield* Effect.sleep(5)
			expect(page.url()).toBe("https://second.example/")

			browser.runUserAction("NewTab", "Ui")
			expect(browser.state().overlay).toMatchObject({ _tag: "Palette", mode: "NewTab" })
			sendHistory("Back")
			yield* Effect.sleep(5)
			expect(page.url()).toBe("https://second.example/")
		}),
	))

import { Engine, OpenActivation, type PageHandlers } from "@bark/engine"
import { ShellCommand } from "@bark/protocol"
import { Effect, Layer } from "effect"
import { expect, it } from "vitest"
import { memoryBrowser, withBrowser } from "./engine/portable/test-browser.ts"

const hookedBrowser = () => {
	const handlersByPage = new Map<number, PageHandlers>()
	const runtime = memoryBrowser().pipe(
		Layer.updateService(Engine, (engine) => ({
			...engine,
			createPageView: (session) => {
				const view = engine.createPageView(session)
				return {
					...view,
					page: {
						...view.page,
						handle: (handlers) => {
							handlersByPage.set(view.page.id, handlers)
							view.page.handle(handlers)
						},
					},
				}
			},
		})),
	)
	return { handlersByPage, runtime }
}

it("blocks unactivated pop-ups, drops duplicates, and persists site/global policies", () => {
	const { handlersByPage, runtime } = hookedBrowser()
	return withBrowser(
		(browser) =>
			Effect.gen(function* () {
				expect(browser.state().popupPolicy).toBe("Block")
				expect(browser.state().popupOverrides).toEqual([])

				const host = browser.openTab("https://app.example/dashboard", true, "Today")
				yield* Effect.yieldNow
				const page = browser.contentsOf(host)!
				const handlers = handlersByPage.get(page.id)

				// Activated link open succeeds.
				const report = "https://app.example/report"
				expect(handlers?.openWindow?.(report, "ForegroundTab", OpenActivation.Active())).toBe(
					"Deny",
				)
				yield* Effect.yieldNow
				expect(browser.state().tabs.some((tab) => tab.url === report)).toBe(true)

				// Focus back on host tab so its blocked queue updates the active site state.
				browser.select(host)
				yield* Effect.yieldNow

				// Duplicate open within the same gesture is dropped without adding to blockedPopups.
				expect(
					handlers?.openWindow?.(report, "BackgroundTab", OpenActivation.DuplicateInGesture()),
				).toBe("Deny")
				yield* Effect.yieldNow
				expect(browser.state().site?.blockedPopups ?? []).toEqual([])

				// Unactivated pop-up is blocked and recorded once per distinct URL (counting repeats).
				expect(
					handlers?.openWindow?.(
						"https://promo.example/offer",
						"ForegroundTab",
						OpenActivation.Inactive(),
					),
				).toBe("Deny")
				expect(
					handlers?.openWindow?.(
						"https://promo.example/offer",
						"ForegroundTab",
						OpenActivation.Inactive(),
					),
				).toBe("Deny")
				expect(
					handlers?.openWindow?.(
						"https://ads.example/second",
						"BackgroundTab",
						OpenActivation.Inactive(),
					),
				).toBe("Deny")
				yield* Effect.yieldNow

				const blocked = browser.state().site?.blockedPopups ?? []
				expect(blocked).toHaveLength(2)
				expect(blocked[0]?.url).toBe("https://promo.example/offer")
				expect(blocked[0]?.count).toBe(2)

				// Open the first blocked pop-up explicitly.
				browser.run(ShellCommand.cases.OpenBlockedPopup.make({ id: blocked[0]!.id }))
				yield* Effect.yieldNow
				const promo = "https://promo.example/offer"
				expect(browser.state().tabs.some((tab) => tab.url === promo)).toBe(true)
				browser.select(host)
				yield* Effect.yieldNow
				expect(browser.state().site?.blockedPopups).toHaveLength(1)

				// Dismiss remaining blocked pop-ups clears the active tab's queue.
				browser.run(ShellCommand.cases.DismissBlockedPopups.make({}))
				yield* Effect.yieldNow
				expect(browser.state().site?.blockedPopups).toEqual([])

				// Another blocked pop-up followed by AllowBlockedPopups opens it and saves the override.
				const sso = "https://auth.example/sso"
				handlers?.openWindow?.(sso, "ForegroundTab", OpenActivation.Inactive())
				yield* Effect.yieldNow
				expect(browser.state().site?.blockedPopups).toHaveLength(1)
				browser.run(ShellCommand.cases.AllowBlockedPopups.make({}))
				yield* Effect.yieldNow
				expect(browser.state().tabs.some((tab) => tab.url === sso)).toBe(true)
				expect(browser.state().popupOverrides).toEqual([
					{ origin: "https://app.example", policy: "Allow" },
				])

				// Switching global policy persists too.
				browser.run(ShellCommand.cases.SetPopupPolicy.make({ policy: "Allow" }))
				yield* Effect.sleep("50 millis")
				expect(browser.state().popupPolicy).toBe("Allow")
			}),
		{
			runtime,
			afterRestart: (browser) =>
				Effect.sync(() => {
					expect(browser.state().popupPolicy).toBe("Allow")
					expect(browser.state().popupOverrides).toEqual([
						{ origin: "https://app.example", policy: "Allow" },
					])
				}),
		},
	)
})

import { LinkDecision, RouteAction, RoutingRuleId, ShellCommand } from "@bark/protocol"
import { Effect } from "effect"
import { expect, it } from "vitest"
import { memoryBrowser, withBrowser } from "./engine/portable/test-browser.ts"
import { linkInbox } from "./links.ts"

const waitUntil = (check: () => boolean) =>
	Effect.gen(function* () {
		for (let i = 0; i < 40; i++) {
			if (check()) return
			yield* Effect.sleep("10 millis")
		}
	})

it("prompts via LinkGate for external links and routes OpenTab by saved rule", () => {
	const inbox = linkInbox()
	return withBrowser(
		(browser) =>
			Effect.gen(function* () {
				expect(browser.state().externalLinkPolicy).toBe("LittleArcActiveProfile")
				expect(browser.state().routingRules?.map((rule) => rule.id)).toEqual(["google-meet"])

				// Add a second public profile ("Work").
				browser.runUserAction("NewProfile", "Ui")
				yield* waitUntil(() => browser.state().profiles.filter((each) => !each.private).length >= 2)
				browser.run(ShellCommand.cases.CloseOverlay.make({}))
				const profiles = browser.state().profiles.filter((each) => !each.private)
				expect(profiles.length).toBeGreaterThanOrEqual(2)
				const personal = profiles[0]!
				const work = profiles[1]!
				browser.run(ShellCommand.cases.SelectProfile.make({ id: personal.id }))
				yield* Effect.yieldNow

				// Require LinkGate prompt for unmatched external links.
				browser.run(ShellCommand.cases.SetExternalLinkPolicy.make({ policy: "Prompt" }))
				yield* Effect.yieldNow
				expect(browser.state().externalLinkPolicy).toBe("Prompt")

				// Deliver an external link from another app -> LinkGate opens cleanly.
				inbox.deliver("https://github.com/opengov/bark")
				yield* Effect.yieldNow
				expect(browser.state().overlay?._tag).toBe("LinkGate")
				const pending = browser.state().pendingLink
				expect(pending?.url).toBe("https://github.com/opengov/bark")

				// Approve in Work tab and remember host + /opengov path segment.
				browser.run(
					ShellCommand.cases.AnswerPendingLink.make({
						id: pending!.id,
						decision: LinkDecision.cases.Approve.make({
							profileId: work.id,
							target: "Tab",
							rememberPattern: {
								host: "github.com",
								includeSubdomains: false,
								pathPrefix: "/opengov",
							},
						}),
					}),
				)
				yield* waitUntil(() => browser.state().activeProfileId === work.id)
				expect(browser.state().pendingLink).toBeNull()
				expect(browser.state().activeProfileId).toBe(work.id)
				const initialUrl = "https://github.com/opengov/bark"
				expect(browser.state().tabs.some((tab) => tab.url === initialUrl)).toBe(true)
				expect(browser.state().routingRules).toHaveLength(2)

				// Switch back to personal profile and open a matching URL -> routes to Work.
				browser.run(ShellCommand.cases.SelectProfile.make({ id: personal.id }))
				yield* Effect.yieldNow
				browser.run(ShellCommand.cases.OpenTab.make({ input: "https://github.com/opengov/issues" }))
				yield* Effect.yieldNow
				expect(browser.state().activeProfileId).toBe(work.id)
				expect(
					browser.state().tabs.some((tab) => tab.url === "https://github.com/opengov/issues"),
				).toBe(true)

				// Explicit Block rule silently drops external links.
				browser.run(
					ShellCommand.cases.UpsertRoutingRule.make({
						rule: {
							id: RoutingRuleId.make("block-ads"),
							enabled: true,
							name: "Block spam",
							scope: "External",
							pattern: { host: "spam.example", includeSubdomains: false, pathPrefix: null },
							action: RouteAction.cases.Block.make({}),
						},
					}),
				)
				yield* waitUntil(
					() =>
						browser.state().routingRules?.some((rule) => rule.pattern.host === "spam.example") ===
						true,
				)
				inbox.deliver("https://spam.example/track")
				yield* Effect.yieldNow
				expect(browser.state().pendingLink).toBeNull()
			}),
		{
			runtime: memoryBrowser(undefined, inbox),
			afterRestart: (browser) =>
				Effect.sync(() => {
					expect(browser.state().externalLinkPolicy).toBe("Prompt")
					expect(browser.state().routingRules?.map((rule) => rule.pattern.host)).toEqual([
						"meet.google.com",
						"github.com",
						"spam.example",
					])
				}),
		},
	)
})

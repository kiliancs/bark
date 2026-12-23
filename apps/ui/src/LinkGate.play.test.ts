import { DEFAULT_PROFILE_ID, PendingLinkId, ProfileId, RouteAction, RoutingRuleId } from "@bark/protocol"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { expect, it } from "vitest"
import { mountOverlay as mount, runPlay as run } from "./test-play.ts"
import { testBrowser } from "./test-shell.ts"

const button = (name: string) => HtmlLocator.role("button", { name })
const field = (label: string) => Locator.attr("aria-label", label)
const workId = ProfileId.make("work")

const twoProfiles = {
	...testBrowser,
	profiles: [
		{ ...testBrowser.profiles[0]!, name: "Personal" },
		{
			...testBrowser.profiles[0]!,
			id: workId,
			name: "Work",
			private: false,
			tabs: [],
			activeTabId: null,
		},
	],
}

it("edits external link policy, adds rules, and previews matches in Settings ▸ Profiles", () =>
	run(
		Effect.gen(function* () {
			const { play, shell } = yield* mount
			const ruleId = RoutingRuleId.make("rule-1")
			yield* shell.state({
				...twoProfiles,
				overlay: { _tag: "Settings", section: "Profiles" },
				routingRules: [
					{
						id: ruleId,
						enabled: true,
						name: "Work GitHub",
						scope: "All",
						pattern: { host: "github.com", includeSubdomains: false, pathPrefix: "/opengov" },
						action: RouteAction.cases.OpenInProfile.make({ profileId: workId, target: "Tab" }),
					},
				],
			})

			yield* play.expect(Locator.text("github.com/opengov")).toExist()
			yield* play.change(field("Default external link behavior"), "Prompt")
			expect(shell.sent).toContainEqual({ _tag: "SetExternalLinkPolicy", policy: "Prompt" })

			yield* play.type(field("Test URL against routing rules"), "https://github.com/opengov/bark")
			yield* play.expect(Locator.text("In-app: Open in Work (Tab)")).toExist()

			yield* play.type(field("Routing rule host"), "linear.app")
			yield* play.click(HtmlLocator.role("switch", { name: "Include subdomains" }))
			yield* play.click(button("Add rule"))
			const upsert = shell.sent.find((cmd) => cmd._tag === "UpsertRoutingRule")
			expect(upsert).toMatchObject({
				_tag: "UpsertRoutingRule",
				rule: {
					pattern: { host: "linear.app", includeSubdomains: true, pathPrefix: null },
				},
			})

			yield* play.click(button("Delete rule for github.com/opengov"))
			expect(shell.sent).toContainEqual({ _tag: "DeleteRoutingRule", id: ruleId })
		}),
	))

it("arms and submits LinkGate approval with remembered rule or denies on Block", () =>
	run(
		Effect.gen(function* () {
			const { play, shell } = yield* mount
			const pendingId = PendingLinkId.make("link-1")
			yield* shell.state({
				...twoProfiles,
				overlay: { _tag: "LinkGate" },
				pendingLink: {
					id: pendingId,
					url: "https://github.com/opengov/bark",
					source: "OpenUrl",
					matchedRuleId: null,
					suggestedProfileId: DEFAULT_PROFILE_ID,
					defaultTarget: "LittleArc",
				},
			})

			// Guard delay prevents accidental immediate activation.
			yield* play.expect(button("Open in Personal")).toHaveAttribute("disabled")
			yield* TestClock.adjust("500 millis")

			yield* play.click(button("2 Work"))
			yield* play.click(button("New Tab"))
			yield* play.expect(button("*.github.com")).toExist()
			yield* play.click(button("github.com/opengov"))
			yield* play.expect(field("Remember URL pattern")).toExist()
			yield* play.click(button("Open in Work"))

			expect(shell.sent).toEqual([
				{
					_tag: "AnswerPendingLink",
					id: pendingId,
					decision: {
						_tag: "Approve",
						profileId: workId,
						target: "Tab",
						rememberPattern: {
							host: "github.com",
							includeSubdomains: false,
							pathPrefix: "/opengov",
						},
					},
				},
			])

			yield* play.click(button("Block"))
			expect(shell.sent.at(-1)).toEqual({
				_tag: "AnswerPendingLink",
				id: pendingId,
				decision: { _tag: "Deny" },
			})
		}),
	))

it("allows picking *.example.com wildcard or editing the custom pattern in LinkGate", () =>
	run(
		Effect.gen(function* () {
			const { play, shell } = yield* mount
			const pendingId = PendingLinkId.make("link-2")
			yield* shell.state({
				...twoProfiles,
				overlay: { _tag: "LinkGate" },
				pendingLink: {
					id: pendingId,
					url: "https://app.example.com/some-company/dashboard",
					source: "OpenUrl",
					matchedRuleId: null,
					suggestedProfileId: workId,
					defaultTarget: "LittleArc",
				},
			})

			yield* TestClock.adjust("500 millis")
			yield* play.click(button("*.example.com"))
			yield* play
				.expect(Locator.text("Matches example.com and all subdomains (*.example.com)"))
				.toExist()
			yield* play.type(field("Remember URL pattern"), "*.example.com/some-company")
			yield* play
				.expect(Locator.text("Matches *.example.com paths starting with /some-company"))
				.toExist()
			yield* play.click(button("Open in Work"))

			expect(shell.sent.at(-1)).toEqual({
				_tag: "AnswerPendingLink",
				id: pendingId,
				decision: {
					_tag: "Approve",
					profileId: workId,
					target: "LittleArc",
					rememberPattern: {
						host: "example.com",
						includeSubdomains: true,
						pathPrefix: "/some-company",
					},
				},
			})
		}),
	))

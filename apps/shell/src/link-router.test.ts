import { ProfileId, RouteAction, RoutingRuleId } from "@bark/protocol"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effect, Layer } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { encodeSavedRouting, LinkRouter, readableRouting, readRouting } from "./link-router.ts"
import { Storage } from "./storage.ts"

const testLayer = LinkRouter.layer.pipe(Layer.provide(Storage.layer), Layer.provide(NodeServices.layer))

const dirs: Array<string> = []
const makeTempDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "bark-routing-"))
	dirs.push(dir)
	return dir
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const work = ProfileId.make("work")
const personal = ProfileId.make("personal")

describe("LinkRouter", () => {
	it("persists rules and external policy via Storage and reloads them", async () => {
		const dir = makeTempDir()
		const rule = {
			id: RoutingRuleId.make("r1"),
			enabled: true,
			name: "OpenGov",
			scope: "All" as const,
			pattern: { host: "GitHub.com", includeSubdomains: false, pathPrefix: "opengov/" },
			action: RouteAction.cases.OpenInProfile.make({ profileId: work, target: "Tab" }),
		}

		await Effect.runPromise(
			Effect.gen(function* () {
				const router = yield* LinkRouter
				yield* router.load(dir)
				yield* router.upsert(rule)
				yield* router.setExternalPolicy("Prompt")
			}).pipe(Effect.provide(testLayer)),
		)

		const reloaded = await Effect.runPromise(
			Effect.gen(function* () {
				const router = yield* LinkRouter
				yield* router.load(dir)
				return {
					snapshot: router.snapshot(),
					inApp: router.decideInApp("https://github.com/opengov/repo", personal, false),
					inPrivate: router.decideInApp("https://github.com/opengov/repo", personal, true),
					sameProfile: router.decideInApp("https://github.com/opengov/repo", work, false),
					extMatch: yield* router.decideExternal("https://github.com/opengov/repo"),
					extFallback: yield* router.decideExternal("https://example.com"),
				}
			}).pipe(Effect.provide(testLayer)),
		)

		expect(reloaded.snapshot.externalPolicy).toBe("Prompt")
		expect(reloaded.snapshot.rules[0]?.pattern).toEqual({
			host: "github.com",
			includeSubdomains: false,
			pathPrefix: "/opengov",
		})
		expect(reloaded.inApp).toEqual({ _tag: "RouteToProfile", profileId: work })
		expect(reloaded.inPrivate).toEqual({ _tag: "Stay" })
		expect(reloaded.sameProfile).toEqual({ _tag: "Stay" })
		expect(reloaded.extMatch).toEqual({ _tag: "OpenInProfile", profileId: work, target: "Tab" })
		expect(reloaded.extFallback).toEqual({
			_tag: "Prompt",
			matchedRuleId: null,
			suggestedProfileId: null,
			defaultTarget: "LittleArc",
		})
	})

	it("prunes rules targeting a deleted profile", async () => {
		const dir = makeTempDir()
		const result = await Effect.runPromise(
			Effect.gen(function* () {
				const router = yield* LinkRouter
				yield* router.load(dir)
				yield* router.upsert({
					id: RoutingRuleId.make("open-work"),
					enabled: true,
					name: "Work",
					scope: "All",
					pattern: { host: "github.com", includeSubdomains: false, pathPrefix: "/opengov" },
					action: RouteAction.cases.OpenInProfile.make({ profileId: work, target: "Tab" }),
				})
				yield* router.upsert({
					id: RoutingRuleId.make("prompt-work"),
					enabled: true,
					name: "Ask",
					scope: "External",
					pattern: { host: "slack.com", includeSubdomains: true, pathPrefix: null },
					action: RouteAction.cases.Prompt.make({
						suggestedProfileId: work,
						defaultTarget: "LittleArc",
					}),
				})
				yield* router.pruneProfile(work)
				return router.snapshot().rules
			}).pipe(Effect.provide(testLayer)),
		)

		expect(result).toHaveLength(1)
		expect(result[0]?.id).toBe(RoutingRuleId.make("prompt-work"))
		expect(result[0]?.action).toEqual({
			_tag: "Prompt",
			suggestedProfileId: null,
			defaultTarget: "LittleArc",
		})
	})

	it("recovers valid rules from partially unreadable JSON", () => {
		const valid = {
			id: RoutingRuleId.make("ok"),
			enabled: true,
			name: "Ok",
			scope: "All" as const,
			pattern: { host: "example.com", includeSubdomains: false, pathPrefix: null },
			action: RouteAction.cases.Block.make({}),
		}
		const whole = encodeSavedRouting({ rules: [valid], externalPolicy: "Prompt" })
		expect(readableRouting(whole)).toBe("Whole")

		const partial = JSON.stringify({
			rules: [valid, { bad: true }],
			externalPolicy: "Prompt",
		})
		expect(readableRouting(partial)).toBe("Partial")
		expect(readRouting(partial).rules).toHaveLength(1)
		expect(readableRouting("{not json")).toBe("Unreadable")
	})
})

import { LinkDecision, ProfileId } from "@bark/protocol"
import { Effect, Fiber } from "effect"
import { describe, expect, it } from "vitest"
import { LinkGate } from "./link-gate.ts"

const work = ProfileId.make("work")

describe("LinkGate", () => {
	it("queues concurrent external links in FIFO order and resolves each via Deferred", async () => {
		const outcome = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const gate = yield* LinkGate

					const firstFiber = yield* Effect.forkChild(
						gate.request({
							url: "https://github.com/opengov/one",
							source: "OpenUrl",
							matchedRuleId: null,
							suggestedProfileId: work,
							defaultTarget: "LittleArc",
						}),
					)
					const secondFiber = yield* Effect.forkChild(
						gate.request({
							url: "https://github.com/opengov/two",
							source: "OpenUrl",
							matchedRuleId: null,
							suggestedProfileId: null,
							defaultTarget: "Tab",
						}),
					)

					// Yield so both forked requests enqueue.
					yield* Effect.yieldNow
					yield* Effect.yieldNow

					const firstHead = gate.current()
					expect(firstHead?.url).toBe("https://github.com/opengov/one")

					yield* gate.answer(
						firstHead!.id,
						LinkDecision.cases.Approve.make({
							profileId: work,
							target: "Tab",
							rememberPattern: null,
						}),
					)

					const secondHead = gate.current()
					expect(secondHead?.url).toBe("https://github.com/opengov/two")

					yield* gate.answer(secondHead!.id, LinkDecision.cases.Deny.make({}))
					expect(gate.current()).toBeNull()

					const firstDecision = yield* Fiber.join(firstFiber)
					const secondDecision = yield* Fiber.join(secondFiber)
					return { firstDecision, secondDecision }
				}).pipe(Effect.provide(LinkGate.layer)),
			),
		)

		expect(outcome.firstDecision).toEqual({
			_tag: "Approve",
			profileId: work,
			target: "Tab",
			rememberPattern: null,
		})
		expect(outcome.secondDecision).toEqual({ _tag: "Deny" })
	})
})

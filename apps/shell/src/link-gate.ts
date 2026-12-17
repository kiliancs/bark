/**
 * The gate holding incoming external links that need user approval or a profile choice.
 * Each pending link is backed by an Effect `Deferred<LinkDecision>` and queued in arrival order,
 * with `SubscriptionRef` publishing the current head to the browser UI.
 */
import { LinkDecision, type PendingExternalLink, PendingLinkId } from "@bark/protocol"
import { Context, Deferred, Effect, Layer, Ref, Stream, SubscriptionRef } from "effect"

interface HeldLink {
	readonly link: PendingExternalLink
	readonly deferred: Deferred.Deferred<LinkDecision>
}

export class LinkGate extends Context.Service<LinkGate>()("bark/LinkGate", {
	make: Effect.gen(function* () {
		const runSync = Effect.runSyncWith(yield* Effect.context<never>())
		const heldRef = yield* Ref.make<ReadonlyArray<HeldLink>>([])
		const headRef = yield* SubscriptionRef.make<PendingExternalLink | null>(null)
		let lastId = 0

		const syncHead = Effect.gen(function* () {
			const held = yield* Ref.get(heldRef)
			yield* SubscriptionRef.set(headRef, held[0]?.link ?? null)
		})

		// On teardown, deny any waiting links so no fibers hang.
		yield* Effect.addFinalizer(() =>
			Effect.gen(function* () {
				const remaining = yield* Ref.getAndSet(heldRef, [])
				yield* SubscriptionRef.set(headRef, null)
				for (const item of remaining) {
					yield* Deferred.succeed(item.deferred, LinkDecision.cases.Deny.make({}))
				}
			}),
		)

		const request = (incoming: Omit<PendingExternalLink, "id">): Effect.Effect<LinkDecision> =>
			Effect.gen(function* () {
				lastId += 1
				const id = PendingLinkId.make(String(lastId))
				const link: PendingExternalLink = { ...incoming, id }
				const deferred = yield* Deferred.make<LinkDecision>()
				yield* Ref.update(heldRef, (held) => [...held, { link, deferred }])
				yield* syncHead
				return yield* Deferred.await(deferred).pipe(
					Effect.onInterrupt(() =>
						Ref.update(heldRef, (held) => held.filter((item) => item.link.id !== id)).pipe(
							Effect.andThen(syncHead),
						),
					),
				)
			})

		const answer = (id: PendingLinkId, decision: LinkDecision): Effect.Effect<void> =>
			Effect.gen(function* () {
				const found = yield* Ref.modify(heldRef, (held) => {
					const target = held.find((item) => item.link.id === id)
					if (target === undefined) return [undefined, held] as const
					return [target, held.filter((item) => item.link.id !== id)] as const
				})
				if (found === undefined) return
				yield* syncHead
				yield* Deferred.succeed(found.deferred, decision)
			})

		const current = (): PendingExternalLink | null => runSync(SubscriptionRef.get(headRef))

		const changes: Stream.Stream<PendingExternalLink | null> = SubscriptionRef.changes(headRef)

		return {
			request,
			answer,
			current,
			changes,
		}
	}),
}) {
	static readonly layer = Layer.effect(this, this.make)
}

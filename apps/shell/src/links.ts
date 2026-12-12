import type { ExternalLinkSource } from "@bark/protocol"
import { Context, Effect, Layer, Queue, Stream } from "effect"

/** A link arriving from outside Bark, tagged with how it arrived. */
export interface ExternalLink {
	readonly url: string
	readonly source: ExternalLinkSource
}

/** The links from outside, kept until the browser takes them, then handed to it as they come. */
export interface LinkInbox {
	/** Gives every link that came so far to `handle`, and each one after it. */
	readonly take: (handle: (link: ExternalLink) => void) => void
}

/** The links from outside, as an Effect Stream for the browser. */
export class IncomingLinks extends Context.Service<
	IncomingLinks,
	{ readonly stream: Stream.Stream<ExternalLink> }
>()("bark/IncomingLinks") {
	static readonly layer = (inbox: LinkInbox) =>
		Layer.effect(
			this,
			Effect.succeed({
				stream: Stream.callback<ExternalLink>((queue) =>
					Effect.sync(() => {
						inbox.take((link) => {
							Queue.offerUnsafe(queue, link)
						})
					}),
				),
			}),
		)

	static readonly empty = Layer.succeed(this, { stream: Stream.empty })
}

/**
 * The hovered link's destination, after Firefox and Chrome: a small pill at the bottom left of the page
 * (or bottom right when the pointer is near the bottom left). The shell sets `BrowserState.linkPreview`
 * and fits the overlay's view just around it (`linkPreviewBounds` in `apps/shell/src/layout.ts`), so the
 * rest of the page keeps the pointer.
 *
 * When the pointer leaves the link, it fades away while the shell keeps its view in place a moment longer.
 * An overlay, sidebar hover, or toast that takes the view takes the link preview with it at once.
 */
import { BrowserState, type LinkPreview as LinkPreviewState } from "@bark/protocol"
import { Component, Subscription, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema, Stream } from "effect"
import { LINK_PREVIEW_EXIT_MS, WaitForExit, waitForExit } from "./overlay-exit.ts"
import { ShellBridge } from "./ShellBridge.ts"
import { shownTheme, themeStyle } from "./theme.ts"

const LinkPreviewMessage = UiSchema.TaggedEnum({
	ChangedBrowserState: { state: BrowserState },
	CompletedWaitForExit: {},
})

const LinkPreviewModel = Schema.Struct({
	browser: Schema.NullOr(BrowserState),
	/** What showed when the pointer left the link, which it keeps showing while it fades. */
	leaving: Schema.NullOr(BrowserState),
})

const LinkPreviewDef = Html.component({
	name: "LinkPreview",
	model: LinkPreviewModel,
	message: LinkPreviewMessage,
})

const changedBrowserState = LinkPreviewDef.update("ChangedBrowserState", ($, { state }) => {
	const before = $.model.browser?.linkPreview ?? null
	// Another overlay, sidebar hover, or toast took the view, so the preview goes without its exit.
	if (
		state.linkPreview === null &&
		(state.overlay !== null || state.toast !== null || state.sidebarHovered)
	)
		return $.evolve({ browser: state, leaving: null })
	if (state.linkPreview === null && before !== null)
		return $.evolve({ browser: state, leaving: $.model.browser }).run(
			waitForExit(LINK_PREVIEW_EXIT_MS, LinkPreviewMessage.CompletedWaitForExit()),
		)
	if (state.linkPreview !== null) return $.evolve({ browser: state, leaving: null })
	return $.evolve({ browser: state })
})

const LinkPreviewNoDeps = LinkPreviewDef.make({
	init: () => ({ browser: null, leaving: null }),
	update: {
		ChangedBrowserState: changedBrowserState,
		CompletedWaitForExit: ($) => $.evolve({ leaving: null }),
	},
	subscriptions: () => [
		Subscription.make(
			"browserState",
			Stream.unwrap(ShellBridge.useSync((bridge) => bridge.states)).pipe(
				Stream.map((state) => LinkPreviewMessage.ChangedBrowserState({ state })),
			),
		),
	],
	view: (h, model) => {
		const open = model.browser?.linkPreview != null
		const browser = open ? model.browser : model.leaving
		const preview: LinkPreviewState | null = browser?.linkPreview ?? null
		if (browser === null || preview === null) return h.div.class("link-preview-layer")
		return h.div
			.class("link-preview-layer", !open && "leaving")
			.style(themeStyle(shownTheme(browser).backdrop))
			.children(
				h.div
					.class("link-preview", preview.side === "Right" && "right")
					.attrs({ role: "status", "aria-live": "off" })
					.children(
						h.div
							.class("link-preview-pill")
							.children(h.span.class("link-preview-url").children(preview.url)),
					),
			)
	},
})

export const LinkPreview = LinkPreviewNoDeps.pipe(Component.provide(WaitForExit.layer))

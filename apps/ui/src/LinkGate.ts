/**
 * The external link gate overlay: when a link arrives from another app and a rule or the external link
 * policy asks first, this card lets the user approve, block, pick a profile, choose Tab vs Little Arc,
 * and optionally save a routing rule for the domain or path.
 */
import {
	BrowserState,
	LinkDecision,
	OpenTarget,
	patternFromUrl,
	type PendingExternalLink,
	PendingLinkId,
	type Profile,
	ProfileId,
	ShellCommand,
} from "@bark/protocol"
import { Command, Component, Subscription, UiSchema } from "@effect/ui"
import { Html, HtmlSubscription } from "@effect/ui/html"
import { Effect, Layer, Match, Schema, Stream } from "effect"
import { finishExit, SITE_EXIT_MS, waitForExit, WaitForExit } from "./overlay-exit.ts"
import { send, SendShellCommand } from "./SendShellCommand.ts"
import { ShellBridge } from "./ShellBridge.ts"
import { shownTheme, themeStyle } from "./theme.ts"

const RememberChoice = Schema.Literals(["None", "Host", "HostAndPath"])
type RememberChoice = typeof RememberChoice.Type

const LinkGateMessage = UiSchema.TaggedEnum({
	ChangedBrowserState: { state: BrowserState },
	SelectedProfile: { id: ProfileId },
	SelectedTarget: { target: OpenTarget },
	SelectedRemember: { remember: RememberChoice },
	ClickedOpen: {},
	ClickedBlock: {},
	PressedOutside: {},
	PressedKey: { key: Schema.String },
	CompletedWaitForExit: {},
	CompletedWaitBeforeArming: { id: PendingLinkId },
})

const LinkGateModel = Schema.Struct({
	browser: Schema.NullOr(BrowserState),
	leaving: Schema.NullOr(BrowserState),
	armed: Schema.NullOr(PendingLinkId),
	selectedProfileId: Schema.NullOr(ProfileId),
	target: OpenTarget,
	remember: RememberChoice,
})
type LinkGateModel = typeof LinkGateModel.Type

const LinkGateDef = Html.component({
	name: "LinkGate",
	model: LinkGateModel,
	message: LinkGateMessage,
})

type H = Component.Helper<typeof LinkGateDef>

class WaitBeforeArming extends Command.Service<WaitBeforeArming>()("linkGate/WaitBeforeArming", {
	args: { id: PendingLinkId },
	success: LinkGateMessage,
	mode: "switch",
}) {
	static readonly layer = this.toLayer(
		Effect.succeed(({ id }) =>
			Effect.sleep("500 millis").pipe(Effect.as(LinkGateMessage.CompletedWaitBeforeArming({ id }))),
		),
	)
}

const pendingOf = (browser: BrowserState | null): PendingExternalLink | null =>
	browser?.overlay?._tag === "LinkGate" ? browser.pendingLink : null

const publicProfiles = (browser: BrowserState): ReadonlyArray<Profile> =>
	browser.profiles.filter((each) => !each.private)

const defaultProfileId = (browser: BrowserState, pending: PendingExternalLink): ProfileId | null => {
	const available = publicProfiles(browser)
	if (
		pending.suggestedProfileId !== null &&
		available.some((each) => each.id === pending.suggestedProfileId)
	) {
		return pending.suggestedProfileId
	}
	const activePublic = available.find((each) => each.id === browser.activeProfileId)
	return activePublic?.id ?? available[0]?.id ?? null
}

const sourceLabel = (source: PendingExternalLink["source"]): string =>
	Match.value(source).pipe(
		Match.when("OpenUrl", () => "Link from another app"),
		Match.when("OpenFile", () => "File opened with Bark"),
		Match.when("Cli", () => "Command line link"),
		Match.when("SecondInstance", () => "External link"),
		Match.exhaustive,
	)

const describeRememberPattern = (url: string, choice: RememberChoice) =>
	Match.value(choice).pipe(
		Match.when("None", () => null),
		Match.when("Host", () => patternFromUrl(url, false)),
		Match.when("HostAndPath", () => patternFromUrl(url, true)),
		Match.exhaustive,
	)

const sendDeny = (model: LinkGateModel) => {
	const pending = pendingOf(model.browser)
	if (pending === null) return null
	return send(
		ShellCommand.cases.AnswerPendingLink.make({
			id: pending.id,
			decision: LinkDecision.cases.Deny.make({}),
		}),
	)
}

const sendApprove = (model: LinkGateModel) => {
	const browser = model.browser
	const pending = pendingOf(browser)
	if (browser === null || pending === null || model.armed !== pending.id) return null
	const profileId = model.selectedProfileId ?? defaultProfileId(browser, pending)
	if (profileId === null) return null
	const rememberPattern = describeRememberPattern(pending.url, model.remember)
	return send(
		ShellCommand.cases.AnswerPendingLink.make({
			id: pending.id,
			decision: LinkDecision.cases.Approve.make({
				profileId,
				target: model.target,
				rememberPattern,
			}),
		}),
	)
}

const Card = (h: H, browser: BrowserState, pending: PendingExternalLink, model: LinkGateModel) => {
	const profiles = publicProfiles(browser)
	const selectedId = model.selectedProfileId ?? defaultProfileId(browser, pending)
	const selectedProfile = profiles.find((each) => each.id === selectedId)
	const armed = model.armed === pending.id
	const hostPattern = patternFromUrl(pending.url, false)
	const pathPattern = patternFromUrl(pending.url, true)
	const hasPathSegment = pathPattern !== null && pathPattern.pathPrefix !== null

	return h.div.class("prompt-card", "link-gate-card").children(
		h.div.class("link-gate-source").children(sourceLabel(pending.source)),
		h.p.class("link-gate-url").attr("title", pending.url).children(pending.url),
		h.div.class("link-gate-section").children(
			h.span.class("link-gate-label").children("Profile"),
			h.div.class("link-gate-profiles").children(
				profiles.map((profile, index) =>
					h.button
						.class("link-gate-pill", profile.id === selectedId && "selected")
						.on("click", LinkGateMessage.SelectedProfile({ id: profile.id }))
						.children(
							index < 9 && h.span.class("link-gate-key").children(String(index + 1)),
							h.span.children(profile.name),
						),
				),
			),
		),
		h.div.class("link-gate-section").children(
			h.span.class("link-gate-label").children("Open in"),
			h.div.class("link-gate-toggle").children(
				h.button
					.class("link-gate-pill", model.target === "LittleArc" && "selected")
					.on("click", LinkGateMessage.SelectedTarget({ target: "LittleArc" }))
					.children("Little Arc"),
				h.button
					.class("link-gate-pill", model.target === "Tab" && "selected")
					.on("click", LinkGateMessage.SelectedTarget({ target: "Tab" }))
					.children("New Tab"),
			),
		),
		hostPattern !== null &&
			h.div.class("link-gate-section").children(
				h.span.class("link-gate-label").children("Remember"),
				h.div.class("link-gate-toggle").children(
					h.button
						.class("link-gate-pill", model.remember === "None" && "selected")
						.on("click", LinkGateMessage.SelectedRemember({ remember: "None" }))
						.children("Just once"),
					h.button
						.class("link-gate-pill", model.remember === "Host" && "selected")
						.on("click", LinkGateMessage.SelectedRemember({ remember: "Host" }))
						.children(hostPattern.host),
					hasPathSegment &&
						h.button
							.class("link-gate-pill", model.remember === "HostAndPath" && "selected")
							.on("click", LinkGateMessage.SelectedRemember({ remember: "HostAndPath" }))
							.children(`${pathPattern.host}${pathPattern.pathPrefix}`),
				),
			),
		h.div.class("prompt-buttons", "two").children(
			h.button.class("prompt-button").on("click", LinkGateMessage.ClickedBlock()).children("Block"),
			h.button
				.class("prompt-button", "primary")
				.disabled(!armed || selectedProfile === undefined)
				.on("click", LinkGateMessage.ClickedOpen())
				.children(selectedProfile === undefined ? "Open" : `Open in ${selectedProfile.name}`),
		),
	)
}

const LinkGateNoDeps = LinkGateDef.make({
	init: () => ({
		browser: null,
		leaving: null,
		armed: null,
		selectedProfileId: null,
		target: "LittleArc" as const,
		remember: "None" as const,
	}),
	update: {
		ChangedBrowserState: ($, { state }) => {
			const pending = pendingOf(state)
			if (pending !== null) {
				const same = pending.id === pendingOf($.model.browser)?.id
				const opened = $.evolve({ browser: state, leaving: null })
				if (same) return opened
				return opened
					.evolve({
						armed: null,
						selectedProfileId: defaultProfileId(state, pending),
						target: pending.defaultTarget,
						remember: "None",
					})
					.run(WaitBeforeArming.make({ id: pending.id }))
			}
			return pendingOf($.model.browser) === null
				? $.evolve({ browser: state })
				: $.evolve({ browser: state, leaving: $.model.browser }).run(
						waitForExit(SITE_EXIT_MS, LinkGateMessage.CompletedWaitForExit()),
					)
		},
		SelectedProfile: ($, { id }) => $.evolve({ selectedProfileId: id }),
		SelectedTarget: ($, { target }) => $.evolve({ target }),
		SelectedRemember: ($, { remember }) => $.evolve({ remember }),
		ClickedOpen: ($) => {
			const approve = sendApprove($.model)
			return approve === null ? $.model : $.run(approve)
		},
		ClickedBlock: ($) => {
			const deny = sendDeny($.model)
			return deny === null ? $.model : $.run(deny)
		},
		PressedOutside: ($) => {
			const deny = sendDeny($.model)
			if (deny !== null) return $.run(deny)
			return $.model.leaving === null ? $.model : $.evolve({ leaving: null }).run(finishExit)
		},
		PressedKey: ($, { key }) => {
			if (key === "Escape") {
				const deny = sendDeny($.model)
				return deny === null ? $.model : $.run(deny)
			}
			if (key === "Enter") {
				const approve = sendApprove($.model)
				return approve === null ? $.model : $.run(approve)
			}
			const digit = Number(key)
			if (Number.isInteger(digit) && digit >= 1 && digit <= 9 && $.model.browser !== null) {
				const picked = publicProfiles($.model.browser)[digit - 1]
				if (picked !== undefined) return $.evolve({ selectedProfileId: picked.id })
			}
			return $.model
		},
		CompletedWaitBeforeArming: ($, { id }) =>
			pendingOf($.model.browser)?.id === id ? $.evolve({ armed: id }) : $.model,
		CompletedWaitForExit: ($) =>
			$.model.leaving === null ? $.model : $.evolve({ leaving: null }).run(finishExit),
	},
	subscriptions: ({ model }) => [
		Subscription.make(
			"browserState",
			Stream.unwrap(ShellBridge.useSync((bridge) => bridge.states)).pipe(
				Stream.map((state) => LinkGateMessage.ChangedBrowserState({ state })),
			),
		),
		pendingOf(model.browser) !== null &&
			HtmlSubscription.onDocument("keydown", ({ key }) => LinkGateMessage.PressedKey({ key })),
	],
	view: (h, model) => {
		const leaving = pendingOf(model.browser) === null
		const browser = leaving ? model.leaving : model.browser
		const pending = pendingOf(browser)
		if (browser === null || pending === null) return h.div.class("site-layer")
		return h.div
			.class("site-layer", "link-gate-layer", leaving && "leaving")
			.style(themeStyle(shownTheme(browser).backdrop))
			.children(
				h.div.class("site-backdrop").on("pointerdown", LinkGateMessage.PressedOutside()),
				h.div
					.class("site-popover", "link-gate-popover")
					.attrs({ role: "alertdialog", "aria-label": "External Link" })
					.children(Card(h, browser, pending, model)),
			)
	},
})

export const LinkGate = LinkGateNoDeps.pipe(
	Component.provide(
		Layer.mergeAll(WaitForExit.layer, WaitBeforeArming.layer, SendShellCommand.layer).pipe(
			Layer.provideMerge(ShellBridge.layer),
		),
	),
)

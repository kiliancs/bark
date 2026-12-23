/**
 * The external link gate overlay: when a link arrives from another app and a rule or the external link
 * policy asks first, this card lets the user approve, block, pick a profile, choose Tab vs Little Arc,
 * and optionally save a routing rule for the domain or path.
 */
import {
	BrowserState,
	formatPattern,
	hasOverlay,
	LinkDecision,
	OpenTarget,
	parsePatternText,
	patternFromUrl,
	type PendingExternalLink,
	PendingLinkId,
	type Profile,
	ProfileId,
	ShellCommand,
	type UrlPattern,
	wildcardPatternFromUrl,
} from "@bark/protocol"
import { Command, Component, Subscription, UiSchema } from "@effect/ui"
import { HtmlSubscription } from "@effect/ui/html"
import { Effect, Layer, Match, Schema, Stream } from "effect"
import { finishExit, SITE_EXIT_MS, waitForExit, WaitForExit } from "./overlay-exit.ts"
import { send, SendShellCommand } from "./SendShellCommand.ts"
import { ShellBridge } from "./ShellBridge.ts"
import { LinkGateOverlay } from "./tessera/panels.ts"
import { barkScreen } from "./tessera/screen.ts"

const RememberChoice = Schema.Literals(["None", "Host", "Subdomains", "HostAndPath", "Custom"])
type RememberChoice = typeof RememberChoice.Type

const LinkGateMessage = UiSchema.TaggedEnum({
	ChangedBrowserState: { state: BrowserState },
	SelectedProfile: { id: ProfileId },
	SelectedTarget: { target: OpenTarget },
	SelectedRemember: { remember: RememberChoice },
	UpdatedRememberPattern: { value: Schema.String },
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
	customPattern: Schema.String,
})
type LinkGateModel = typeof LinkGateModel.Type

const LinkGateDef = barkScreen({
	name: "LinkGate",
	model: LinkGateModel,
	message: LinkGateMessage,
})

/** Brief click-jacking guard before a newly shown LinkGate card accepts Approve. */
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
	hasOverlay(browser, "LinkGate") ? (browser.pendingLink ?? null) : null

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

const urlPartsOf = (raw: string): { readonly host: string; readonly pathPreview: string } => {
	if (URL.canParse(raw)) {
		const parsed = new URL(raw)
		const rest = `${parsed.pathname}${parsed.search}${parsed.hash}`
		return {
			host: parsed.hostname.replace(/^www\./i, ""),
			pathPreview: rest === "" || rest === "/" ? raw : rest,
		}
	}
	return { host: raw, pathPreview: raw }
}

const presetPatternFor = (url: string, choice: RememberChoice): UrlPattern | null =>
	Match.value(choice).pipe(
		Match.when("None", () => null),
		Match.when("Host", () => patternFromUrl(url, false)),
		Match.when("Subdomains", () => wildcardPatternFromUrl(url)),
		Match.when("HostAndPath", () => patternFromUrl(url, true)),
		Match.when("Custom", () => null),
		Match.exhaustive,
	)

const resolveRememberPattern = (
	url: string,
	remember: RememberChoice,
	customPattern: string,
): UrlPattern | null => {
	if (remember === "None") return null
	if (remember === "Custom") return parsePatternText(customPattern)
	return parsePatternText(customPattern) ?? presetPatternFor(url, remember)
}

const rememberHintOf = (remember: RememberChoice, parsed: UrlPattern | null): string => {
	if (remember === "None") return ""
	if (parsed === null) return "Enter a domain like *.example.com or example.com/team"
	if (parsed.includeSubdomains && parsed.pathPrefix !== null) {
		return `Matches *.${parsed.host} paths starting with ${parsed.pathPrefix}`
	}
	if (parsed.includeSubdomains) {
		return `Matches ${parsed.host} and all subdomains (*.${parsed.host})`
	}
	if (parsed.pathPrefix !== null) {
		return `Matches ${parsed.host} paths starting with ${parsed.pathPrefix}`
	}
	return `Matches any page on ${parsed.host}`
}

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
	const rememberPattern = resolveRememberPattern(pending.url, model.remember, model.customPattern)
	if (model.remember !== "None" && rememberPattern === null) return null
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

const viewProps = (model: LinkGateModel) => {
	const leaving = pendingOf(model.browser) === null
	const browser = leaving ? model.leaving : model.browser
	const pending = pendingOf(browser)
	if (browser === null || pending === null) {
		return {
			open: false,
			leaving: false,
			sourceLabel: "",
			host: "",
			pathPreview: "",
			url: "",
			profiles: [],
			target: "LittleArc" as const,
			rememberOptions: [],
			showPatternInput: false,
			rememberPatternText: "",
			rememberHint: "",
			rememberValid: true,
			canOpen: false,
			openLabel: "Open",
		}
	}
	const profiles = publicProfiles(browser)
	const selectedId = model.selectedProfileId ?? defaultProfileId(browser, pending)
	const selectedProfile = profiles.find((each) => each.id === selectedId)
	const armed = model.armed === pending.id
	const { host, pathPreview } = urlPartsOf(pending.url)
	const hostPattern = patternFromUrl(pending.url, false)
	const wildcardPattern = wildcardPatternFromUrl(pending.url)
	const pathPattern = patternFromUrl(pending.url, true)
	const hasPathSegment = pathPattern !== null && pathPattern.pathPrefix !== null
	const parsedRemember = resolveRememberPattern(pending.url, model.remember, model.customPattern)
	const rememberValid = model.remember === "None" || parsedRemember !== null
	const rememberOptions =
		hostPattern === null
			? []
			: [
					{ value: "None" as const, label: "Just once", selected: model.remember === "None" },
					{
						value: "Host" as const,
						label: hostPattern.host,
						selected: model.remember === "Host",
					},
					...(wildcardPattern !== null
						? [
								{
									value: "Subdomains" as const,
									label: formatPattern(wildcardPattern),
									selected: model.remember === "Subdomains",
								},
							]
						: []),
					...(hasPathSegment
						? [
								{
									value: "HostAndPath" as const,
									label: formatPattern(pathPattern),
									selected: model.remember === "HostAndPath",
								},
							]
						: []),
				]
	return {
		open: true,
		leaving,
		sourceLabel: sourceLabel(pending.source),
		host,
		pathPreview,
		url: pending.url,
		profiles: profiles.map((profile, index) => ({
			id: profile.id,
			name: profile.name,
			key: index < 9 ? String(index + 1) : null,
			selected: profile.id === selectedId,
		})),
		target: model.target,
		rememberOptions,
		showPatternInput: model.remember !== "None" && hostPattern !== null,
		rememberPatternText: model.customPattern,
		rememberHint: rememberHintOf(model.remember, parsedRemember),
		rememberValid,
		canOpen: armed && selectedProfile !== undefined && rememberValid,
		openLabel: selectedProfile === undefined ? "Open" : `Open in ${selectedProfile.name}`,
	}
}

const LinkGateNoDeps = LinkGateDef.make({
	init: () => ({
		browser: null,
		leaving: null,
		armed: null,
		selectedProfileId: null,
		target: "LittleArc" as const,
		remember: "None" as const,
		customPattern: "",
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
						customPattern: "",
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
		SelectedRemember: ($, { remember }) => {
			const pending = pendingOf($.model.browser)
			const preset = pending === null ? null : presetPatternFor(pending.url, remember)
			return $.evolve({
				remember,
				customPattern: preset === null ? "" : formatPattern(preset),
			})
		},
		UpdatedRememberPattern: ($, { value }) => $.evolve({ remember: "Custom", customPattern: value }),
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
			if (
				$.model.remember === "None" &&
				Number.isInteger(digit) &&
				digit >= 1 &&
				digit <= 9 &&
				$.model.browser !== null
			) {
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
	view: (h, model) =>
		h
			.extension(LinkGateOverlay, viewProps(model))
			.on("dismiss", () => LinkGateMessage.PressedOutside())
			.on("selectProfile", ({ id }) => LinkGateMessage.SelectedProfile({ id: ProfileId.make(id) }))
			.on("selectTarget", ({ target }) => LinkGateMessage.SelectedTarget({ target }))
			.on("selectRemember", ({ remember }) => LinkGateMessage.SelectedRemember({ remember }))
			.on("updateRememberPattern", ({ value }) => LinkGateMessage.UpdatedRememberPattern({ value }))
			.on("open", () => LinkGateMessage.ClickedOpen())
			.on("block", () => LinkGateMessage.ClickedBlock()),
})

export const LinkGate = LinkGateNoDeps.pipe(
	Component.provide(Layer.mergeAll(WaitForExit.layer, WaitBeforeArming.layer, SendShellCommand.layer)),
)

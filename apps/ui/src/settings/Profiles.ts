/**
 * Settings ▸ Profiles: each profile's name, to type over, its theme and a switch to it, a profile to add, and
 * sync. A name being typed is this page's own draft: saved on Enter, when its field is left or the sheet
 * closes, and put back by Escape or the sheet opening (`signals.ts`).
 */
import {
	ActionId,
	BrowserState,
	DEFAULT_EXTERNAL_LINK_POLICY,
	DEFAULT_PROFILE_ID,
	ExternalLinkPolicy,
	matchRoutingRule,
	normalizeHost,
	normalizePathPrefix,
	OpenTarget,
	type Profile,
	ProfileId,
	RouteAction,
	type RoutingRule,
	RoutingRuleId,
	RuleScope,
	ShellCommand,
} from "@bark/protocol"
import { Component, Renderer, UiSchema } from "@effect/ui"
import { TesseraCommand, TextField } from "@mapletechlabs/tessera/ui"
import { Match, Option, Result, Schema } from "effect"
import { barkScreen } from "../tessera/screen.ts"
import { isMac, shortcutText } from "../keys.ts"
import { runAction, send, SendShellCommand } from "../SendShellCommand.ts"
import { SyncSettings } from "../SyncSettings.ts"
import { ProfileMarkExt } from "../tessera/extensions.ts"
import { TsActionButton, TsGroup, TsPage, TsRow, TsSwitch } from "./ts-parts.ts"
import { settingsStyles } from "../design/index.ts"
import { DraftEvents, type PutBack, SheetSignal, sheetSignals } from "./signals.ts"

const RuleActionKind = Schema.Literals(["OpenInProfile", "Prompt", "Block"])
type RuleActionKind = typeof RuleActionKind.Type

const RuleDraft = Schema.Struct({
	host: TextField.State,
	includeSubdomains: Schema.Boolean,
	pathPrefix: TextField.State,
	scope: RuleScope,
	actionKind: RuleActionKind,
	profileId: Schema.NullOr(ProfileId),
	target: OpenTarget,
})
type RuleDraft = typeof RuleDraft.Type

const EMPTY_RULE_DRAFT: RuleDraft = {
	host: TextField.empty,
	includeSubdomains: false,
	pathPrefix: TextField.empty,
	scope: "All",
	actionKind: "OpenInProfile",
	profileId: null,
	target: "Tab",
}

const isRuleScope = Schema.is(RuleScope)
const isRuleActionKind = Schema.is(RuleActionKind)
const isOpenTarget = Schema.is(OpenTarget)
const isExternalLinkPolicy = Schema.is(ExternalLinkPolicy)

const ProfilesMessage = UiSchema.TaggedEnum({
	Signaled: { signal: SheetSignal },
	ClickedAction: { id: ActionId },
	ClickedProfile: { id: ProfileId },
	ClickedProfileMore: { id: ProfileId },
	CompletedMeasureMore: { id: ProfileId, x: Schema.Finite, y: Schema.Finite },
	ChangedProfileName: { ...TextField.ChangePayload.fields, id: ProfileId },
	PressedProfileNameEnter: {},
	BlurredProfileName: {},
	ChangedExternalLinkPolicy: { policy: Schema.String },
	ChangedRuleDraftHost: TextField.ChangePayload.fields,
	ChangedRuleDraftPath: TextField.ChangePayload.fields,
	ToggledRuleDraftSubdomains: {},
	ChangedRuleDraftScope: { scope: Schema.String },
	ChangedRuleDraftAction: { action: Schema.String },
	ChangedRuleDraftProfile: { profileId: Schema.String },
	ChangedRuleDraftTarget: { target: Schema.String },
	ClickedAddRoutingRule: {},
	ToggledRoutingRule: { id: RoutingRuleId },
	DeletedRoutingRule: { id: RoutingRuleId },
	ChangedRuleTestUrl: TextField.ChangePayload.fields,
})

const ProfilesModel = Schema.Struct({
	/** A profile's name as it is being typed, saved on Enter or when the field is left. */
	nameDraft: Schema.NullOr(Schema.Struct({ id: ProfileId, field: TextField.State })),
	/** Highest seen field revision and edit counter so Escape/save resets the field cleanly. */
	resetRev: Schema.Finite,
	resetEdit: Schema.Finite,
	/** Draft fields for adding a new domain/path routing rule. */
	ruleDraft: RuleDraft,
	/** URL typed into the live routing rule tester. */
	ruleTestUrl: TextField.State,
})
type ProfilesModel = typeof ProfilesModel.Type

const ProfilesDef = barkScreen({
	name: "ProfilesSettings",
	props: BrowserState,
	model: ProfilesModel,
	message: ProfilesMessage,
	events: DraftEvents,
})
type H = Component.Helper<typeof ProfilesDef>
type Up = Component.Update<ProfilesModel, typeof ProfilesMessage.Type, typeof DraftEvents.Type, BrowserState>

const MoreButton = Renderer.ref("Profiles.more")

/** A button that runs one of the browser's actions, dimmed while the action can do nothing. */
const ActionButton = (h: H, browser: BrowserState, id: ActionId, label?: string, primary = false) =>
	TsActionButton(h, browser, id, (id) => ProfilesMessage.ClickedAction({ id }), label, primary)

/** Escape puts a name being typed back. */
const putBackOf = (model: ProfilesModel): PutBack => (model.nameDraft === null ? "Nothing" : "Always")

/** `$.evolve(patch)`, telling the sheet when it changes what Escape would put back. */
const evolve = ($: Up, patch: Partial<ProfilesModel>) => {
	const putBack = putBackOf({ ...$.model, ...patch })
	return putBack === putBackOf($.model)
		? $.evolve(patch)
		: $.evolve(patch).emit(DraftEvents.ChangedPutBack({ putBack }))
}

/** The command that saves the typed name, if one was typed; the shell ignores a blank one. */
const saveName = (model: ProfilesModel) =>
	model.nameDraft === null
		? null
		: send(
				ShellCommand.cases.RenameProfile.make({
					id: model.nameDraft.id,
					name: model.nameDraft.field.text,
				}),
			)

/** The typed name saved, if one was typed, and the draft let go. */
const saved = ($: Up) => {
	const save = saveName($.model)
	return save === null
		? $.model
		: evolve($, {
				nameDraft: null,
				resetRev: Math.max($.model.resetRev, $.model.nameDraft?.field.rev ?? 0),
				resetEdit: $.model.resetEdit + 1,
			}).run(save)
}

const ProfileRow = (h: H, profile: Profile, browser: BrowserState, model: ProfilesModel) => {
	const active = profile.id === browser.activeProfileId
	const theme = browser.themes.find((each) => each.id === profile.themeId)
	const fieldState: TextField.State =
		model.nameDraft !== null && model.nameDraft.id === profile.id
			? model.nameDraft.field
			: { text: profile.name, rev: model.resetRev, edit: model.resetEdit }
	const detail = (
		profile.private
			? ["Cleared when you close this profile or quit Bark"]
			: [theme?.name ?? "", profile.id === DEFAULT_PROFILE_ID ? "Default profile" : ""]
	)
		.filter((part) => part !== "")
		.join(" · ")
	return h.stack
		.style(settingsStyles.cardRow())
		.key(profile.id)
		.axis("horizontal")
		.align("center")
		.children(
			h.extension(ProfileMarkExt, {
				icon: profile.icon,
				private: profile.private,
				themeId: profile.themeId,
			}),
			h.stack.density("tight").children(
				h.textField
					.label(`Name of ${profile.name}`)
					.readOnly(profile.private)
					.value(fieldState)
					.on("change", (edit) => ProfilesMessage.ChangedProfileName({ ...edit, id: profile.id }))
					.on("submit", () => ProfilesMessage.PressedProfileNameEnter())
					.on("blur", () => ProfilesMessage.BlurredProfileName()),
				h.text.tone("muted").children(detail),
			),
			h.stack
				.axis("horizontal")
				.align("center")
				.children(
					active
						? h.badge.icon("check").label("Active")
						: h.button
								.variant("secondary")
								.label("Switch")
								.on("press", () => ProfilesMessage.ClickedProfile({ id: profile.id })),
					h.button
						.ref(MoreButton.at(profile.id))
						.variant("ghost")
						.icon("dots")
						.iconOnly()
						.label(`More for ${profile.name}`)
						.on("press", () => ProfilesMessage.ClickedProfileMore({ id: profile.id })),
				),
		)
}

const describeRuleAction = (rule: RoutingRule, browser: BrowserState): string =>
	Match.value(rule.action).pipe(
		Match.tags({
			OpenInProfile: ({ profileId, target }) => {
				const name = browser.profiles.find((each) => each.id === profileId)?.name ?? "Profile"
				return `Open in ${name} (${target === "LittleArc" ? "Little Arc" : "Tab"})`
			},
			OpenInMostRecent: ({ target }) =>
				`Open in most recent profile (${target === "LittleArc" ? "Little Arc" : "Tab"})`,
			Prompt: ({ suggestedProfileId }) => {
				const name =
					suggestedProfileId === null
						? null
						: (browser.profiles.find((each) => each.id === suggestedProfileId)?.name ?? null)
				return name === null ? "Ask every time" : `Ask (suggest ${name})`
			},
			Block: () => "Block",
		}),
		Match.exhaustive,
	)

const describeRulePattern = (rule: RoutingRule): string => {
	if (rule.match === "Contains" || rule.match === "Equals") {
		const prefix = rule.match === "Contains" ? "Contains" : "Is equal to"
		return `${prefix} “${rule.text ?? rule.pattern.host}”`
	}
	const host = rule.pattern.includeSubdomains ? `*.${rule.pattern.host}` : rule.pattern.host
	return rule.pattern.pathPrefix === null ? host : `${host}${rule.pattern.pathPrefix}`
}

const RoutingGroup = (h: H, browser: BrowserState, model: ProfilesModel) => {
	const publicProfiles = browser.profiles.filter((each) => !each.private)
	const rules = browser.routingRules ?? []
	const policy = browser.externalLinkPolicy ?? DEFAULT_EXTERNAL_LINK_POLICY
	const draft = model.ruleDraft
	const chosenProfile = draft.profileId ?? publicProfiles[0]?.id ?? DEFAULT_PROFILE_ID
	const testText = model.ruleTestUrl.text.trim()
	const normalizedTestUrl =
		testText === "" ? "" : /^https?:\/\//i.test(testText) ? testText : `https://${testText}`
	const inAppMatch =
		normalizedTestUrl === "" ? Option.none() : matchRoutingRule(rules, normalizedTestUrl, "InApp")
	const externalMatch =
		normalizedTestUrl === "" ? Option.none() : matchRoutingRule(rules, normalizedTestUrl, "External")

	return TsGroup(h, "Profile routing", [
		TsRow(
			h,
			"External links",
			"What happens when another app opens a link that does not match a rule.",
			h.select
				.label("Default external link behavior")
				.options([
					{ value: "LittleArcActiveProfile", label: "Little Arc in active profile" },
					{ value: "TabActiveProfile", label: "New tab in active profile" },
					{ value: "Prompt", label: "Ask every time" },
				])
				.value(policy)
				.on("change", ({ value }) => ProfilesMessage.ChangedExternalLinkPolicy({ policy: value })),
		),
		...rules.map((rule) =>
			TsRow(
				h,
				describeRulePattern(rule),
				`${rule.scope} · ${describeRuleAction(rule, browser)}`,
				h.stack
					.axis("horizontal")
					.align("center")
					.density("tight")
					.children(
						TsSwitch(h, `Enable rule for ${describeRulePattern(rule)}`, rule.enabled, () =>
							ProfilesMessage.ToggledRoutingRule({ id: rule.id }),
						),
						h.button
							.variant("ghost")
							.icon("close")
							.iconOnly()
							.label(`Delete rule for ${describeRulePattern(rule)}`)
							.on("press", () => ProfilesMessage.DeletedRoutingRule({ id: rule.id })),
					),
			),
		),
		TsRow(
			h,
			"Add routing rule",
			"Match a host and optional path prefix to route links into a profile.",
			h.stack.density("tight").children(
				h.stack
					.axis("horizontal")
					.density("tight")
					.children(
						h.textField
							.label("Routing rule host")
							.placeholder("github.com")
							.value(draft.host)
							.on("change", ProfilesMessage.ChangedRuleDraftHost),
						h.textField
							.label("Routing rule path prefix")
							.placeholder("/org (optional)")
							.value(draft.pathPrefix)
							.on("change", ProfilesMessage.ChangedRuleDraftPath),
					),
				h.stack
					.axis("horizontal")
					.align("center")
					.density("tight")
					.children(
						TsSwitch(h, "Include subdomains", draft.includeSubdomains, () =>
							ProfilesMessage.ToggledRuleDraftSubdomains(),
						),
						h.text.tone("muted").children("Include subdomains"),
					),
				h.stack
					.axis("horizontal")
					.density("tight")
					.children(
						h.select
							.label("Routing rule scope")
							.options([
								{ value: "All", label: "All links" },
								{ value: "External", label: "External only" },
								{ value: "InApp", label: "In-app only" },
							])
							.value(draft.scope)
							.on("change", ({ value }) =>
								ProfilesMessage.ChangedRuleDraftScope({ scope: value }),
							),
						h.select
							.label("Routing rule action")
							.options([
								{ value: "OpenInProfile", label: "Open in profile" },
								{ value: "Prompt", label: "Ask every time" },
								{ value: "Block", label: "Block" },
							])
							.value(draft.actionKind)
							.on("change", ({ value }) =>
								ProfilesMessage.ChangedRuleDraftAction({ action: value }),
							),
						draft.actionKind !== "Block" &&
							h.select
								.label("Routing rule profile")
								.options(publicProfiles.map((p) => ({ value: p.id, label: p.name })))
								.value(chosenProfile)
								.on("change", ({ value }) =>
									ProfilesMessage.ChangedRuleDraftProfile({ profileId: value }),
								),
						draft.actionKind === "OpenInProfile" &&
							h.select
								.label("Routing rule target")
								.options([
									{ value: "Tab", label: "New Tab" },
									{ value: "LittleArc", label: "Little Arc" },
								])
								.value(draft.target)
								.on("change", ({ value }) =>
									ProfilesMessage.ChangedRuleDraftTarget({ target: value }),
								),
						h.button
							.variant("secondary")
							.label("Add rule")
							.on("press", () => ProfilesMessage.ClickedAddRoutingRule()),
					),
			),
		),
		TsRow(
			h,
			"Test a URL",
			"Check which rule matches an address.",
			h.stack
				.density("tight")
				.children(
					h.textField
						.label("Test URL against routing rules")
						.placeholder("https://github.com/org/repo")
						.value(model.ruleTestUrl)
						.on("change", ProfilesMessage.ChangedRuleTestUrl),
					normalizedTestUrl !== "" &&
						h.text
							.tone("muted")
							.children(
								Option.isSome(inAppMatch)
									? `In-app: ${describeRuleAction(inAppMatch.value, browser)}`
									: "In-app: Stay in current profile",
							),
					normalizedTestUrl !== "" &&
						h.text
							.tone("muted")
							.children(
								Option.isSome(externalMatch)
									? `External: ${describeRuleAction(externalMatch.value, browser)}`
									: `External: ${policy}`,
							),
				),
		),
	])
}

const Profiles = (h: H, browser: BrowserState, model: ProfilesModel) => {
	const mac = isMac(browser)
	return [
		h.text
			.style(settingsStyles.intro())
			.tone("muted")
			.children(
				`Each profile keeps its own tabs, history, sign-ins and extensions. Swipe the sidebar or press ${shortcutText("⌃1", mac)}–${shortcutText("⌃9", mac)} to switch.`,
			),
		TsGroup(
			h,
			null,
			browser.profiles.map((profile) => ProfileRow(h, profile, browser, model)),
		),
		h.stack
			.style(settingsStyles.groupFoot())
			.axis("horizontal")
			.align("end")
			.children(h.spacer, ActionButton(h, browser, "NewProfile", "New profile", true)),
		RoutingGroup(h, browser, model),
		browser.sync != null && SyncSettings(h, { key: browser.activeProfileId, props: browser.sync }),
	]
}

export const ProfilesSettings = ProfilesDef.make({
	init: () => ({
		nameDraft: null,
		resetRev: 0,
		resetEdit: 0,
		ruleDraft: EMPTY_RULE_DRAFT,
		ruleTestUrl: TextField.empty,
	}),
	update: {
		Signaled: ($, { signal }) =>
			SheetSignal.match(signal, {
				OpenedSheet: () =>
					evolve($, {
						nameDraft: null,
						resetRev: Math.max($.model.resetRev, $.model.nameDraft?.field.rev ?? 0),
						resetEdit: $.model.resetEdit + 1,
					}),
				// A name still being typed is kept, as leaving its field would.
				ClosedSheet: () => saved($),
				SwitchedProfile: () => $.model,
				ReceivedExtensions: () => $.model,
				// Escape in a name being typed puts the name back first; a second one closes the sheet.
				PressedEscape: ({ page }) =>
					page === "Profiles"
						? evolve($, {
								nameDraft: null,
								resetRev: Math.max($.model.resetRev, $.model.nameDraft?.field.rev ?? 0),
								resetEdit: $.model.resetEdit + 1,
							})
						: $.model,
			}),
		ClickedAction: ($, { id }) => $.run(runAction(id)),
		ClickedProfile: ($, { id }) => $.run(send(ShellCommand.cases.SelectProfile.make({ id }))),
		ClickedProfileMore: ($, { id }) =>
			$.run(
				TesseraCommand.measure(MoreButton.at(id), (rect) =>
					ProfilesMessage.CompletedMeasureMore({
						id,
						...Result.match(rect, {
							onFailure: () => ({ x: 0, y: 0 }),
							onSuccess: ({ x, y, width, height }) => ({
								x: Math.round(x + width / 2),
								y: Math.round(y + height / 2),
							}),
						}),
					}),
				),
			),
		CompletedMeasureMore: ($, { id, x, y }) =>
			$.run(send(ShellCommand.cases.ShowProfileMenu.make({ id, x, y }))),
		ChangedProfileName: ($, { id, ...edit }) => {
			// Typing in another profile's field first keeps what was typed in the last one.
			const save = $.model.nameDraft !== null && $.model.nameDraft.id !== id ? saveName($.model) : null
			const current: TextField.State =
				$.model.nameDraft !== null && $.model.nameDraft.id === id
					? $.model.nameDraft.field
					: { text: "", rev: $.model.resetRev, edit: $.model.resetEdit }
			const field = TextField.changed(current, edit)
			const next = evolve($, { nameDraft: { id, field } })
			return save === null ? next : next.run(save)
		},
		PressedProfileNameEnter: saved,
		BlurredProfileName: saved,
		ChangedExternalLinkPolicy: ($, { policy }) =>
			isExternalLinkPolicy(policy)
				? $.run(send(ShellCommand.cases.SetExternalLinkPolicy.make({ policy })))
				: $.model,
		ChangedRuleDraftHost: ($, edit) =>
			$.evolve({
				ruleDraft: { ...$.model.ruleDraft, host: TextField.changed($.model.ruleDraft.host, edit) },
			}),
		ChangedRuleDraftPath: ($, edit) =>
			$.evolve({
				ruleDraft: {
					...$.model.ruleDraft,
					pathPrefix: TextField.changed($.model.ruleDraft.pathPrefix, edit),
				},
			}),
		ToggledRuleDraftSubdomains: ($) =>
			$.evolve({
				ruleDraft: {
					...$.model.ruleDraft,
					includeSubdomains: !$.model.ruleDraft.includeSubdomains,
				},
			}),
		ChangedRuleDraftScope: ($, { scope }) =>
			isRuleScope(scope) ? $.evolve({ ruleDraft: { ...$.model.ruleDraft, scope } }) : $.model,
		ChangedRuleDraftAction: ($, { action }) =>
			isRuleActionKind(action)
				? $.evolve({ ruleDraft: { ...$.model.ruleDraft, actionKind: action } })
				: $.model,
		ChangedRuleDraftProfile: ($, { profileId }) =>
			$.evolve({
				ruleDraft: { ...$.model.ruleDraft, profileId: ProfileId.make(profileId) },
			}),
		ChangedRuleDraftTarget: ($, { target }) =>
			isOpenTarget(target) ? $.evolve({ ruleDraft: { ...$.model.ruleDraft, target } }) : $.model,
		ClickedAddRoutingRule: ($) => {
			const draft = $.model.ruleDraft
			const host = normalizeHost(draft.host.text)
			if (host === null) return $.model
			const pathPrefix = normalizePathPrefix(draft.pathPrefix.text)
			const publicProfiles = $.props.profiles.filter((each) => !each.private)
			const profileId = draft.profileId ?? publicProfiles[0]?.id ?? DEFAULT_PROFILE_ID
			const action = Match.value(draft.actionKind).pipe(
				Match.when("OpenInProfile", () =>
					RouteAction.cases.OpenInProfile.make({ profileId, target: draft.target }),
				),
				Match.when("Prompt", () =>
					RouteAction.cases.Prompt.make({
						suggestedProfileId: profileId,
						defaultTarget: draft.target,
					}),
				),
				Match.when("Block", () => RouteAction.cases.Block.make({})),
				Match.exhaustive,
			)
			const rule: RoutingRule = {
				id: RoutingRuleId.make(`rule-${Date.now()}`),
				enabled: true,
				name: pathPrefix === null ? host : `${host}${pathPrefix}`,
				scope: draft.scope,
				pattern: { host, includeSubdomains: draft.includeSubdomains, pathPrefix },
				action,
			}
			return $.evolve({
				ruleDraft: {
					...EMPTY_RULE_DRAFT,
					host: TextField.set(draft.host, ""),
					pathPrefix: TextField.set(draft.pathPrefix, ""),
				},
			}).run(send(ShellCommand.cases.UpsertRoutingRule.make({ rule })))
		},
		ToggledRoutingRule: ($, { id }) => {
			const existing = ($.props.routingRules ?? []).find((each) => each.id === id)
			return existing === undefined
				? $.model
				: $.run(
						send(
							ShellCommand.cases.UpsertRoutingRule.make({
								rule: { ...existing, enabled: !existing.enabled },
							}),
						),
					)
		},
		DeletedRoutingRule: ($, { id }) => $.run(send(ShellCommand.cases.DeleteRoutingRule.make({ id }))),
		ChangedRuleTestUrl: ($, edit) =>
			$.evolve({ ruleTestUrl: TextField.changed($.model.ruleTestUrl, edit) }),
	},
	subscriptions: () => [sheetSignals((signal) => ProfilesMessage.Signaled({ signal }))],
	view: (h, model) => TsPage(h).children(Profiles(h, h.props, model)),
}).pipe(Component.provide(SendShellCommand.layer))

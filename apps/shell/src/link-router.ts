/**
 * Domain and path-based profile routing rules and external link policy (`routing-rules.json` in `userData`).
 * Persisted atomically via `Storage` with per-entry recovery, and evaluated synchronously for in-app
 * navigation hooks or via Effect for external links and UI commands.
 */
import {
	DEFAULT_EXTERNAL_LINK_POLICY,
	ExternalLinkPolicy,
	fromLinkRoute,
	type LinkRouting,
	matchRoutingRule,
	normalizeHost,
	normalizePathPrefix,
	type OpenTarget,
	type ProfileId,
	RoutingRule,
	type RoutingRuleId,
	toLinkRoute,
} from "@bark/protocol"
import { Context, Data, Effect, Layer, Match, Option, Ref, Schema } from "effect"
import { join } from "node:path"
import type { Readable } from "./recovery.ts"
import { Storage } from "./storage.ts"

const ROUTING_FILE = "routing-rules.json"

export interface RoutingState {
	readonly rules: ReadonlyArray<RoutingRule>
	readonly externalPolicy: ExternalLinkPolicy
}

const DEFAULT_STATE: RoutingState = {
	rules: [],
	externalPolicy: DEFAULT_EXTERNAL_LINK_POLICY,
}

const SavedRoutingSchema = Schema.fromJsonString(
	Schema.Struct({
		rules: Schema.Array(RoutingRule),
		externalPolicy: ExternalLinkPolicy,
	}),
)

export const encodeSavedRouting = Schema.encodeSync(SavedRoutingSchema)

/**
 * BOUNDARY: `routing-rules.json` read entry by entry so an unknown rule from a newer Bark is skipped
 * rather than discarding the rest of the user's rules.
 */
const decodeLooseRouting = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			rules: Schema.Array(Schema.Unknown),
			externalPolicy: Schema.Unknown,
		}),
	),
)
const decodeRule = Schema.decodeUnknownOption(RoutingRule)
const decodeExternalPolicy = Schema.decodeUnknownOption(ExternalLinkPolicy)

/** How much of `routing-rules.json` can be read (`recovery.ts`). */
export const readableRouting = (text: string): Readable =>
	Option.match(decodeLooseRouting(text), {
		onNone: (): Readable => "Unreadable",
		onSome: ({ rules, externalPolicy }) =>
			Option.isSome(decodeExternalPolicy(externalPolicy)) &&
			rules.every((each) => Option.isSome(decodeRule(each)))
				? "Whole"
				: "Partial",
	})

/** Decodes saved routing rules and external link policy, falling back to defaults on missing/corrupt data. */
export const readRouting = (text: string | undefined): RoutingState => {
	const loose = Option.getOrUndefined(decodeLooseRouting(text))
	if (loose === undefined) return DEFAULT_STATE
	const rules = loose.rules.flatMap((each) => Option.toArray(decodeRule(each)))
	const externalPolicy = Option.getOrElse(
		decodeExternalPolicy(loose.externalPolicy),
		() => DEFAULT_EXTERNAL_LINK_POLICY,
	)
	return { rules, externalPolicy }
}

/** Converts legacy Air Traffic Control `LinkRouting` into unified `RoutingState`. */
export const migrateLinkRouting = (legacy: LinkRouting): RoutingState => ({
	rules: legacy.routes.map(fromLinkRoute),
	externalPolicy: legacy.fallback._tag === "LittleArc" ? "LittleArcActiveProfile" : "TabActiveProfile",
})

/** Projects unified `RoutingState` back to legacy `LinkRouting` shape for `BrowserState` compatibility. */
export const toLegacyLinkRouting = (state: RoutingState): LinkRouting => ({
	routes: state.rules.flatMap((rule) => {
		const converted = toLinkRoute(rule)
		return converted === null ? [] : [converted]
	}),
	fallback:
		state.externalPolicy === "LittleArcActiveProfile" ? { _tag: "LittleArc" } : { _tag: "MostRecent" },
})

/** Result of evaluating in-app routing rules for a URL in a given profile. */
export type InAppDecision = Data.TaggedEnum<{
	readonly Stay: {}
	readonly RouteToProfile: { readonly profileId: ProfileId }
}>
export const InAppDecision = Data.taggedEnum<InAppDecision>()

/** Result of evaluating external link routing rules and fallback policy. */
export type ExternalDecision = Data.TaggedEnum<{
	readonly OpenInProfile: { readonly profileId: ProfileId; readonly target: OpenTarget }
	readonly OpenActive: { readonly target: OpenTarget }
	readonly Prompt: {
		readonly matchedRuleId: RoutingRuleId | null
		readonly suggestedProfileId: ProfileId | null
		readonly defaultTarget: OpenTarget
	}
	readonly Block: { readonly matchedRuleId: RoutingRuleId }
}>
export const ExternalDecision = Data.taggedEnum<ExternalDecision>()

const sanitizeRule = (rule: RoutingRule): RoutingRule => ({
	...rule,
	name: rule.name.trim(),
	pattern: {
		host: normalizeHost(rule.pattern.host),
		includeSubdomains: rule.pattern.includeSubdomains,
		pathPrefix: normalizePathPrefix(rule.pattern.pathPrefix),
	},
})

export type InAppContext = "Navigation" | "OpenTab" | "Redirect"

export const evaluateInApp = (
	state: RoutingState,
	url: string,
	currentProfileId: ProfileId,
	isPrivate: boolean,
	kind: InAppContext = "Navigation",
): InAppDecision => {
	// Never silently route out of a Private profile into a persistent profile.
	if (isPrivate) return InAppDecision.Stay()
	const rules =
		kind === "Navigation"
			? state.rules.filter((rule) => rule.match !== "Contains" && rule.match !== "Equals")
			: state.rules
	const matched = matchRoutingRule(rules, url, "InApp")
	if (Option.isNone(matched)) return InAppDecision.Stay()
	return Match.value(matched.value.action).pipe(
		Match.tags({
			OpenInProfile: ({ profileId }) =>
				profileId === currentProfileId
					? InAppDecision.Stay()
					: InAppDecision.RouteToProfile({ profileId }),
			OpenInMostRecent: () => InAppDecision.Stay(),
			Prompt: () => InAppDecision.Stay(),
			Block: () => InAppDecision.Stay(),
		}),
		Match.exhaustive,
	)
}

export const evaluateExternal = (state: RoutingState, url: string): ExternalDecision => {
	const matched = matchRoutingRule(state.rules, url, "External")
	if (Option.isSome(matched)) {
		const rule = matched.value
		return Match.value(rule.action).pipe(
			Match.tags({
				OpenInProfile: ({ profileId, target }) =>
					ExternalDecision.OpenInProfile({ profileId, target }),
				OpenInMostRecent: ({ target }) => ExternalDecision.OpenActive({ target }),
				Prompt: ({ suggestedProfileId, defaultTarget }) =>
					ExternalDecision.Prompt({
						matchedRuleId: rule.id,
						suggestedProfileId,
						defaultTarget,
					}),
				Block: () => ExternalDecision.Block({ matchedRuleId: rule.id }),
			}),
			Match.exhaustive,
		)
	}
	return Match.value(state.externalPolicy).pipe(
		Match.when("LittleArcActiveProfile", () => ExternalDecision.OpenActive({ target: "LittleArc" })),
		Match.when("TabActiveProfile", () => ExternalDecision.OpenActive({ target: "Tab" })),
		Match.when("Prompt", () =>
			ExternalDecision.Prompt({
				matchedRuleId: null,
				suggestedProfileId: null,
				defaultTarget: "LittleArc",
			}),
		),
		Match.exhaustive,
	)
}

export class LinkRouter extends Context.Service<LinkRouter>()("bark/LinkRouter", {
	make: Effect.gen(function* () {
		const storage = yield* Storage
		const runSync = Effect.runSyncWith(yield* Effect.context<never>())
		const stateRef = yield* Ref.make<RoutingState>(DEFAULT_STATE)
		const fileRef = yield* Ref.make<string | null>(null)

		const persist = (next: RoutingState) =>
			Effect.uninterruptible(
				Effect.gen(function* () {
					const file = yield* Ref.get(fileRef)
					if (file === null) return
					yield* storage.save(file, encodeSavedRouting(next))
				}),
			)

		const load = (userData: string, legacy?: LinkRouting) =>
			Effect.gen(function* () {
				const file = join(userData, ROUTING_FILE)
				yield* Ref.set(fileRef, file)
				const text = yield* storage.load(file, readableRouting)
				const loaded =
					text === undefined && legacy !== undefined
						? migrateLinkRouting(legacy)
						: readRouting(text)
				yield* Ref.set(stateRef, loaded)
				if (text === undefined && legacy !== undefined) {
					yield* persist(loaded)
				}
				return loaded
			})

		const snapshot = (): RoutingState => runSync(Ref.get(stateRef))

		const decideInApp = (
			url: string,
			currentProfileId: ProfileId,
			isPrivate: boolean,
			kind: InAppContext = "Navigation",
		): InAppDecision => evaluateInApp(snapshot(), url, currentProfileId, isPrivate, kind)

		const decideExternal = (url: string): Effect.Effect<ExternalDecision> =>
			Ref.get(stateRef).pipe(Effect.map((state) => evaluateExternal(state, url)))

		const upsert = (rawRule: RoutingRule) =>
			Effect.gen(function* () {
				const rule = sanitizeRule(rawRule)
				if (rule.pattern.host === "" && (rule.text === undefined || rule.text.trim() === "")) return
				const state = yield* Ref.get(stateRef)
				const exists = state.rules.some((each) => each.id === rule.id)
				const rules = exists
					? state.rules.map((each) => (each.id === rule.id ? rule : each))
					: [...state.rules, rule]
				const next: RoutingState = { ...state, rules }
				yield* Ref.set(stateRef, next)
				yield* persist(next)
			})

		const remove = (id: RoutingRuleId) =>
			Effect.gen(function* () {
				const next = yield* Ref.updateAndGet(stateRef, (state) => ({
					...state,
					rules: state.rules.filter((each) => each.id !== id),
				}))
				yield* persist(next)
			})

		const move = (id: RoutingRuleId, up: boolean) =>
			Effect.gen(function* () {
				const next = yield* Ref.updateAndGet(stateRef, (state) => {
					const rules = [...state.rules]
					const from = rules.findIndex((rule) => rule.id === id)
					const to = from + (up ? -1 : 1)
					if (from === -1 || to < 0 || to >= rules.length) return state
					const [moved] = rules.splice(from, 1)
					if (moved !== undefined) rules.splice(to, 0, moved)
					return { ...state, rules }
				})
				yield* persist(next)
			})

		const reorder = (ids: ReadonlyArray<RoutingRuleId>) =>
			Effect.gen(function* () {
				const next = yield* Ref.updateAndGet(stateRef, (state) => {
					const byId = new Map(state.rules.map((rule) => [rule.id, rule]))
					const ordered = ids.flatMap((id) => {
						const found = byId.get(id)
						if (found === undefined) return []
						byId.delete(id)
						return [found]
					})
					return { ...state, rules: [...ordered, ...byId.values()] }
				})
				yield* persist(next)
			})

		const setExternalPolicy = (externalPolicy: ExternalLinkPolicy) =>
			Effect.gen(function* () {
				const next = yield* Ref.updateAndGet(stateRef, (state) => ({ ...state, externalPolicy }))
				yield* persist(next)
			})

		/** Removes or clears references to a deleted profile so no rule points at a missing profile. */
		const pruneProfile = (profileId: ProfileId) =>
			Effect.gen(function* () {
				const before = yield* Ref.get(stateRef)
				const rules: Array<RoutingRule> = []
				let changed = false
				for (const rule of before.rules) {
					const updated = Match.value(rule.action).pipe(
						Match.tags({
							OpenInProfile: (action) => (action.profileId === profileId ? null : rule),
							OpenInMostRecent: () => rule,
							Prompt: (action) =>
								action.suggestedProfileId === profileId
									? {
											...rule,
											action: { ...action, suggestedProfileId: null },
										}
									: rule,
							Block: () => rule,
						}),
						Match.exhaustive,
					)
					if (updated === null) {
						changed = true
					} else {
						if (updated !== rule) changed = true
						rules.push(updated)
					}
				}
				if (!changed) return
				const next: RoutingState = { ...before, rules }
				yield* Ref.set(stateRef, next)
				yield* persist(next)
			})

		const derivedLinkRouting = (): LinkRouting => toLegacyLinkRouting(snapshot())

		return {
			load,
			snapshot,
			derivedLinkRouting,
			decideInApp,
			decideExternal,
			upsert,
			remove,
			move,
			reorder,
			setExternalPolicy,
			pruneProfile,
		}
	}),
}) {
	static readonly layer = Layer.effect(this, this.make)
}

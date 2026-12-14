/**
 * Native ad & tracker blocking powered by `@ghostery/adblocker-electron` (EasyList, EasyPrivacy,
 * uBlock Origin filter lists), wrapped as a portable Effect `Context.Service`.
 *
 * Persists user settings (`adblocker.json`) atomically via `Storage`, caches the compiled filter
 * engine binary (`adblocker-engine.bin`) on disk for instant startup, and delegates Electron session
 * wiring to `AdBlockerHost` (`engine/electron/adblocker-host.ts`).
 */
import { FiltersEngine, Request } from "@ghostery/adblocker"
import { Context, Effect, FileSystem, Layer, Option, Ref, Schema } from "effect"
import { join } from "node:path"
import type { RedirectResource } from "./adblocker-redirect-server.ts"
import { wholly } from "./recovery.ts"
import { Storage } from "./storage.ts"

const CONFIG_FILE = "adblocker.json"
const ENGINE_CACHE_FILE = "adblocker-engine.bin"
const ENGINE_MAX_AGE_MS = 24 * 60 * 60 * 1000

export interface AdBlockerConfig {
	readonly enabled: boolean
	readonly disabledHosts: ReadonlyArray<string>
}

const DEFAULT_CONFIG: AdBlockerConfig = {
	enabled: true,
	disabledHosts: [],
}

const AdBlockerConfigJson = Schema.fromJsonString(
	Schema.Struct({
		enabled: Schema.Boolean,
		disabledHosts: Schema.Array(Schema.String),
	}),
)

const decodeConfig = Schema.decodeUnknownOption(AdBlockerConfigJson)
export const encodeAdBlockerConfig = Schema.encodeSync(AdBlockerConfigJson)
export const readableAdBlockerConfig = wholly(decodeConfig)

/** Normalizes a host for allowlist comparison (lowercase, strips leading `www.`). */
export const normalizeAdBlockerHost = (raw: string): string => {
	const trimmed = raw.trim().toLowerCase()
	if (trimmed === "") return ""
	const host = URL.canParse(trimmed) ? new URL(trimmed).hostname.toLowerCase() : trimmed
	return host.startsWith("www.") ? host.slice(4) : host
}

/** Extracts the normalized host from an http(s) URL, or `null` for non-web pages. */
export const adBlockerHostOf = (url: string): string | null => {
	if (!URL.canParse(url)) return null
	const parsed = new URL(url)
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
	const host = normalizeAdBlockerHost(parsed.hostname)
	return host === "" ? null : host
}

export const readAdBlockerConfig = (text: string | undefined): AdBlockerConfig =>
	Option.match(decodeConfig(text), {
		onNone: () => DEFAULT_CONFIG,
		onSome: (config) => ({
			enabled: config.enabled,
			disabledHosts: [
				...new Set(config.disabledHosts.map(normalizeAdBlockerHost).filter((each) => each !== "")),
			],
		}),
	})

export interface AdBlockerRedirect extends RedirectResource {
	readonly dataUrl: string
}

export type BlockVerdict =
	| { readonly _tag: "Allow" }
	| { readonly _tag: "Block" }
	| { readonly _tag: "Redirect"; readonly resource: AdBlockerRedirect }

export interface AdBlockerAdapter {
	readonly evaluate: (pageUrl: string, request: Request, pageId: number | undefined) => BlockVerdict
	readonly cosmeticsFor: (url: string) => string
	readonly scriptletsFor: (url: string) => ReadonlyArray<string>
	readonly cspFor: (pageUrl: string, request: Request) => string | undefined
	readonly resetPage: (pageId: number) => void
	readonly forgetPage: (pageId: number) => void
}

export interface AdBlockerHostInbox {
	readonly bind: (adapter: AdBlockerAdapter) => () => void
}

export class AdBlockerHost extends Context.Service<AdBlockerHost, AdBlockerHostInbox>()(
	"bark/AdBlockerHost",
) {
	static readonly layer = (inbox: AdBlockerHostInbox) => Layer.succeed(this, inbox)
	static readonly noop = Layer.succeed(this, { bind: () => () => {} })
}

export class AdBlocker extends Context.Service<AdBlocker>()("bark/AdBlocker", {
	make: Effect.gen(function* () {
		const serviceScope = yield* Effect.scope
		const storage = yield* Storage
		const fs = yield* FileSystem.FileSystem
		const host = yield* AdBlockerHost
		const runSync = Effect.runSyncWith(yield* Effect.context<never>())
		const configRef = yield* Ref.make<AdBlockerConfig>(DEFAULT_CONFIG)
		const configFileRef = yield* Ref.make<string | null>(null)
		const engineRef = yield* Ref.make<FiltersEngine | null>(null)
		const counts = new Map<number, number>()
		const listeners = new Set<() => void>()

		const notify = () => {
			for (const listener of listeners) listener()
		}

		const persist = (next: AdBlockerConfig) =>
			Effect.gen(function* () {
				const file = yield* Ref.get(configFileRef)
				if (file === null) return
				yield* storage.save(file, encodeAdBlockerConfig(next))
			})

		const refreshEngine = (cachePath: string) =>
			Effect.gen(function* () {
				const cached = yield* fs.readFile(cachePath).pipe(
					Effect.flatMap((bytes) =>
						Effect.try(() => FiltersEngine.deserialize(bytes)).pipe(Effect.asSome),
					),
					Effect.orElseSucceed(() => Option.none<FiltersEngine>()),
				)
				if (Option.isSome(cached)) {
					yield* Ref.set(engineRef, cached.value)
					const info = yield* fs.stat(cachePath).pipe(Effect.option)
					const mtime =
						Option.isSome(info) && Option.isSome(info.value.mtime)
							? info.value.mtime.value.getTime()
							: 0
					if (Date.now() - mtime < ENGINE_MAX_AGE_MS) return
				}
				const fetched = yield* Effect.tryPromise((signal) =>
					FiltersEngine.fromPrebuiltAdsAndTracking((url) => fetch(url, { signal })),
				).pipe(
					Effect.tapError((error) =>
						Effect.logWarning("AdBlocker could not fetch filter lists", error),
					),
					Effect.option,
				)
				if (Option.isNone(fetched)) return
				yield* Ref.set(engineRef, fetched.value)
				yield* fs.writeFile(cachePath, fetched.value.serialize()).pipe(Effect.ignore)
			})

		const load = (userData: string) =>
			Effect.gen(function* () {
				const configFile = join(userData, CONFIG_FILE)
				yield* Ref.set(configFileRef, configFile)
				const text = yield* storage.load(configFile, readableAdBlockerConfig)
				const loaded = readAdBlockerConfig(text)
				yield* Ref.set(configRef, loaded)
				yield* refreshEngine(join(userData, ENGINE_CACHE_FILE)).pipe(Effect.forkIn(serviceScope))
			})

		const snapshot = (): AdBlockerConfig => runSync(Ref.get(configRef))

		const isEnabledForHost = (targetHost: string | null): boolean => {
			const config = snapshot()
			if (!config.enabled) return false
			if (targetHost === null) return true
			const normalized = normalizeAdBlockerHost(targetHost)
			return normalized === "" || !config.disabledHosts.includes(normalized)
		}

		const setEnabled = (enabled: boolean) =>
			Effect.gen(function* () {
				const next = yield* Ref.updateAndGet(configRef, (config) => ({ ...config, enabled }))
				yield* persist(next)
				notify()
			})

		const setHostEnabled = (rawHost: string, enabled: boolean) =>
			Effect.gen(function* () {
				const targetHost = normalizeAdBlockerHost(rawHost)
				if (targetHost === "") return
				const next = yield* Ref.updateAndGet(configRef, (config) => {
					const without = config.disabledHosts.filter((each) => each !== targetHost)
					return {
						...config,
						disabledHosts: enabled ? without : [...without, targetHost],
					}
				})
				yield* persist(next)
				notify()
			})

		const blockedCountFor = (pageId: number): number => counts.get(pageId) ?? 0

		const resetCount = (pageId: number) => {
			if (counts.delete(pageId)) notify()
		}

		const onChange = (listener: () => void): (() => void) => {
			listeners.add(listener)
			return () => {
				listeners.delete(listener)
			}
		}

		const evaluate = (pageUrl: string, request: Request, pageId: number | undefined): BlockVerdict => {
			const engine = runSync(Ref.get(engineRef))
			if (engine === null) return { _tag: "Allow" }
			const pageHost = adBlockerHostOf(pageUrl) ?? adBlockerHostOf(request.url)
			if (!isEnabledForHost(pageHost)) return { _tag: "Allow" }
			const { match, redirect } = engine.match(request)
			if (redirect !== undefined) {
				if (pageId !== undefined) {
					counts.set(pageId, (counts.get(pageId) ?? 0) + 1)
					notify()
				}
				return {
					_tag: "Redirect",
					resource: {
						filename: redirect.filename,
						body: redirect.body,
						contentType: redirect.contentType,
						dataUrl: redirect.dataUrl,
					},
				}
			}
			if (match) {
				if (pageId !== undefined) {
					counts.set(pageId, (counts.get(pageId) ?? 0) + 1)
					notify()
				}
				return { _tag: "Block" }
			}
			return { _tag: "Allow" }
		}

		const cosmeticsTargetOf = (
			url: string,
		): { readonly hostname: string; readonly domain: string } | null => {
			const host = adBlockerHostOf(url)
			if (host === null || !isEnabledForHost(host)) return null
			const parsed = Request.fromRawDetails({ url, type: "main_frame" })
			const hostname = parsed.hostname || host
			const domain = parsed.domain || hostname
			return { hostname, domain }
		}

		const cosmeticsFor = (url: string): string => {
			const engine = runSync(Ref.get(engineRef))
			if (engine === null) return ""
			const target = cosmeticsTargetOf(url)
			if (target === null) return ""
			return engine.getCosmeticsFilters({
				url,
				hostname: target.hostname,
				domain: target.domain,
				getBaseRules: true,
				getInjectionRules: false,
				getExtendedRules: false,
				getRulesFromHostname: true,
				getRulesFromDOM: false,
			}).styles
		}

		const scriptletsFor = (url: string): ReadonlyArray<string> => {
			const engine = runSync(Ref.get(engineRef))
			if (engine === null) return []
			const target = cosmeticsTargetOf(url)
			if (target === null) return []
			return engine.getCosmeticsFilters({
				url,
				hostname: target.hostname,
				domain: target.domain,
				getBaseRules: false,
				getInjectionRules: true,
				getExtendedRules: false,
				getRulesFromHostname: true,
				getRulesFromDOM: false,
			}).scripts
		}

		const cspFor = (pageUrl: string, request: Request): string | undefined => {
			const engine = runSync(Ref.get(engineRef))
			if (engine === null) return undefined
			const pageHost = adBlockerHostOf(pageUrl) ?? adBlockerHostOf(request.url)
			if (!isEnabledForHost(pageHost)) return undefined
			return engine.getCSPDirectives(request)
		}

		const unbindHost = host.bind({
			evaluate,
			cosmeticsFor,
			scriptletsFor,
			cspFor,
			resetPage: resetCount,
			forgetPage: (pageId) => {
				counts.delete(pageId)
			},
		})
		yield* Effect.addFinalizer(() => Effect.sync(unbindHost))

		return {
			load,
			snapshot,
			isEnabledForHost,
			setEnabled,
			setHostEnabled,
			blockedCountFor,
			resetCount,
			onChange,
		}
	}),
}) {
	static readonly layer = Layer.effect(this, this.make)
}

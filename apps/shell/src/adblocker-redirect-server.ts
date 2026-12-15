/**
 * Loopback HTTP server for `@ghostery/adblocker` redirect resources (e.g. `noop-1s.mp4`, `noop.js`).
 *
 * Chromium rejects `http(s):` -> `data:` redirects in `webRequest.onBeforeRequest` with
 * `net::ERR_UNSAFE_REDIRECT` (breaking `<audio>`/`<video>` ad stubs like Spotify's `noop-1s.mp4`,
 * where the ad stays paused forever instead of playing 1s of silence and advancing).
 *
 * Serving those same redirect payloads from an ephemeral `127.0.0.1` HTTP server avoids
 * `ERR_UNSAFE_REDIRECT`, stays a potentially trustworthy origin (no mixed-content block), and
 * supports HTTP `Range` (`206 Partial Content`) plus CORS/CORP headers required by media elements.
 */
import { createHash, randomBytes } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"

export interface RedirectResource {
	readonly filename: string
	readonly body: string
	readonly contentType: string
}

interface DecodedResource {
	readonly bytes: Buffer
	readonly mimeType: string
}

export interface AdBlockerRedirectServer {
	/** Returns the loopback URL for `resource`, or `null` if the server is not yet listening. */
	readonly urlFor: (resource: RedirectResource) => string | null
	/** Whether `url` points at this redirect server (must bypass adblocking to avoid loops). */
	readonly isOwnUrl: (url: string) => boolean
	/** Current origin (`http://127.0.0.1:<port>`), or `null` before listening / after close. */
	readonly origin: () => string | null
	/** Resolves once the server is bound and ready (or `null` if binding failed). */
	readonly ready: Promise<string | null>
	readonly close: () => Promise<void>
}

const BASE64_SUFFIX = ";base64"

/** Decodes a `@ghostery/adblocker` redirect payload into raw bytes and a clean MIME type. */
export const decodeRedirectResource = (resource: RedirectResource): DecodedResource => {
	const rawType = resource.contentType.trim()
	const isBase64 = rawType.toLowerCase().endsWith(BASE64_SUFFIX)
	const mimeType =
		(isBase64 ? rawType.slice(0, -BASE64_SUFFIX.length) : rawType) || "application/octet-stream"
	const bytes = isBase64 ? Buffer.from(resource.body, "base64") : Buffer.from(resource.body, "utf8")
	return { bytes, mimeType }
}

const safeExtensionOf = (filename: string): string => {
	const dot = filename.lastIndexOf(".")
	if (dot <= 0 || dot === filename.length - 1) return ""
	const ext = filename.slice(dot + 1).toLowerCase()
	return /^[a-z0-9]{1,8}$/.test(ext) ? `.${ext}` : ""
}

const resourceKeyOf = (resource: RedirectResource): string => {
	const digest = createHash("sha256")
		.update(resource.contentType)
		.update("\0")
		.update(resource.body)
		.digest("hex")
		.slice(0, 24)
	return `${digest}${safeExtensionOf(resource.filename)}`
}

type ParsedRange =
	| { readonly _tag: "None" }
	| { readonly _tag: "Invalid" }
	| { readonly _tag: "Satisfiable"; readonly start: number; readonly end: number }

const parseByteRange = (header: string | undefined, total: number): ParsedRange => {
	if (header === undefined || header.trim() === "") return { _tag: "None" }
	if (total <= 0) return { _tag: "None" }
	const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim())
	if (match === null) return { _tag: "Invalid" }
	const rawStart = match[1] ?? ""
	const rawEnd = match[2] ?? ""
	if (rawStart === "" && rawEnd === "") return { _tag: "Invalid" }
	if (rawStart === "") {
		const suffix = Number(rawEnd)
		if (!Number.isInteger(suffix) || suffix <= 0) return { _tag: "Invalid" }
		return { _tag: "Satisfiable", start: Math.max(0, total - suffix), end: total - 1 }
	}
	const start = Number(rawStart)
	const end = rawEnd === "" ? total - 1 : Math.min(Number(rawEnd), total - 1)
	if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= total || start > end) {
		return { _tag: "Invalid" }
	}
	return { _tag: "Satisfiable", start, end }
}

const corsHeaders = (req: IncomingMessage): Record<string, string> => {
	const origin =
		typeof req.headers.origin === "string" && req.headers.origin !== "" ? req.headers.origin : "*"
	const base = {
		"Access-Control-Allow-Origin": origin,
		"Access-Control-Allow-Private-Network": "true",
		"Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
		"Access-Control-Allow-Headers": "Range",
		"Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges",
		"Cross-Origin-Resource-Policy": "cross-origin",
	}
	if (origin === "*") return base
	return {
		...base,
		"Access-Control-Allow-Credentials": "true",
		Vary: "Origin",
	}
}

const commonHeaders = (req: IncomingMessage, mimeType: string): Record<string, string> => ({
	"Content-Type": mimeType,
	"Accept-Ranges": "bytes",
	...corsHeaders(req),
	"Cache-Control": "public, max-age=31536000, immutable",
})

export const startAdBlockerRedirectServer = (): AdBlockerRedirectServer => {
	const token = randomBytes(16).toString("hex")
	const prefix = `/${token}/`
	const resources = new Map<string, DecodedResource>()
	let boundOrigin: string | null = null
	let closed = false

	const handleRequest = (req: IncomingMessage, res: ServerResponse) => {
		const method = req.method ?? "GET"
		if (method === "OPTIONS") {
			res.writeHead(204, corsHeaders(req))
			res.end()
			return
		}
		if (method !== "GET" && method !== "HEAD") {
			res.writeHead(405)
			res.end()
			return
		}
		const rawPath = (req.url ?? "").split("?")[0] ?? ""
		if (!rawPath.startsWith(prefix)) {
			res.writeHead(404)
			res.end()
			return
		}
		const key = rawPath.slice(prefix.length)
		const entry = resources.get(key)
		if (entry === undefined) {
			res.writeHead(404)
			res.end()
			return
		}

		const total = entry.bytes.byteLength
		const headers = commonHeaders(req, entry.mimeType)
		const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : undefined
		const range = parseByteRange(rangeHeader, total)

		if (range._tag === "Invalid") {
			res.writeHead(416, {
				...headers,
				"Content-Range": `bytes */${total}`,
			})
			res.end()
			return
		}

		if (range._tag === "Satisfiable") {
			const slice = entry.bytes.subarray(range.start, range.end + 1)
			res.writeHead(206, {
				...headers,
				"Content-Range": `bytes ${range.start}-${range.end}/${total}`,
				"Content-Length": String(slice.byteLength),
			})
			res.end(method === "HEAD" ? undefined : slice)
			return
		}

		res.writeHead(200, {
			...headers,
			"Content-Length": String(total),
		})
		res.end(method === "HEAD" ? undefined : entry.bytes)
	}

	const server: Server = createServer(handleRequest)
	server.unref()

	const ready = new Promise<string | null>((resolve) => {
		server.once("error", () => {
			boundOrigin = null
			resolve(null)
		})
		server.listen(0, "127.0.0.1", () => {
			if (closed) {
				resolve(null)
				return
			}
			const address = server.address()
			if (address !== null && typeof address === "object") {
				const info: AddressInfo = address
				boundOrigin = `http://127.0.0.1:${info.port}`
			}
			resolve(boundOrigin)
		})
	})

	const urlFor = (resource: RedirectResource): string | null => {
		if (boundOrigin === null) return null
		const key = resourceKeyOf(resource)
		if (!resources.has(key)) resources.set(key, decodeRedirectResource(resource))
		return `${boundOrigin}${prefix}${key}`
	}

	const isOwnUrl = (url: string): boolean => boundOrigin !== null && url.startsWith(`${boundOrigin}/`)

	const close = () => {
		closed = true
		boundOrigin = null
		return new Promise<void>((resolve) => {
			if (!server.listening) {
				resolve()
				return
			}
			server.close(() => resolve())
		})
	}

	return {
		urlFor,
		isOwnUrl,
		origin: () => boundOrigin,
		ready,
		close,
	}
}

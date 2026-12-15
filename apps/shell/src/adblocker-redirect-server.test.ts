import { afterEach, describe, expect, it } from "vitest"
import {
	decodeRedirectResource,
	startAdBlockerRedirectServer,
	type AdBlockerRedirectServer,
} from "./adblocker-redirect-server.ts"

const servers: Array<AdBlockerRedirectServer> = []

const startServer = async () => {
	const server = startAdBlockerRedirectServer()
	servers.push(server)
	const origin = await server.ready
	expect(origin).not.toBeNull()
	return server
}

afterEach(async () => {
	for (const server of servers.splice(0)) await server.close()
})

describe("AdBlockerRedirectServer", () => {
	it("decodes base64 and plain text redirect resources", () => {
		const binary = decodeRedirectResource({
			filename: "noop-1s.mp4",
			contentType: "video/mp4;base64",
			body: Buffer.from("ftypM4V ").toString("base64"),
		})
		expect(binary.mimeType).toBe("video/mp4")
		expect(binary.bytes.toString("ascii")).toBe("ftypM4V ")

		const script = decodeRedirectResource({
			filename: "noop.js",
			contentType: "application/javascript",
			body: "(()=>{})();",
		})
		expect(script.mimeType).toBe("application/javascript")
		expect(script.bytes.toString("utf8")).toBe("(()=>{})();")
	})

	it("serves full responses, byte ranges (206), CORS headers, and rejects unknown tokens", async () => {
		const server = await startServer()
		const payload = Buffer.from("0123456789abcdef")
		const url = server.urlFor({
			filename: "noop-1s.mp4",
			contentType: "video/mp4;base64",
			body: payload.toString("base64"),
		})
		expect(url).not.toBeNull()
		if (url === null) return

		expect(url.endsWith(".mp4")).toBe(true)
		expect(server.isOwnUrl(url)).toBe(true)
		expect(server.isOwnUrl("https://open.spotify.com/")).toBe(false)

		const full = await fetch(url)
		expect(full.status).toBe(200)
		expect(full.headers.get("content-type")).toBe("video/mp4")
		expect(full.headers.get("accept-ranges")).toBe("bytes")
		expect(full.headers.get("access-control-allow-origin")).toBe("*")
		expect(full.headers.get("cross-origin-resource-policy")).toBe("cross-origin")
		expect(Buffer.from(await full.arrayBuffer())).toEqual(payload)

		const partial = await fetch(url, { headers: { Range: "bytes=4-9" } })
		expect(partial.status).toBe(206)
		expect(partial.headers.get("content-range")).toBe("bytes 4-9/16")
		expect(partial.headers.get("content-length")).toBe("6")
		expect(Buffer.from(await partial.arrayBuffer()).toString("ascii")).toBe("456789")

		const openEnded = await fetch(url, { headers: { Range: "bytes=10-" } })
		expect(openEnded.status).toBe(206)
		expect(openEnded.headers.get("content-range")).toBe("bytes 10-15/16")
		expect(Buffer.from(await openEnded.arrayBuffer()).toString("ascii")).toBe("abcdef")

		const invalidRange = await fetch(url, { headers: { Range: "bytes=99-100" } })
		expect(invalidRange.status).toBe(416)

		const badToken = await fetch(`${server.origin()}/wrong-token/noop.mp4`)
		expect(badToken.status).toBe(404)

		const cors = await fetch(url, { headers: { Origin: "https://www.youtube.com" } })
		expect(cors.status).toBe(200)
		expect(cors.headers.get("access-control-allow-origin")).toBe("https://www.youtube.com")
		expect(cors.headers.get("access-control-allow-credentials")).toBe("true")
		expect(cors.headers.get("access-control-allow-private-network")).toBe("true")
	})
})

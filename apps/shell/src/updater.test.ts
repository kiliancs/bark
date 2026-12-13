import { Effect } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { describe, expect, it } from "vitest"
import { resolveUpdateFeed } from "./updater.ts"
import { DEFAULT_FEED_URL, feedFolderOf, feedUrlOf, versionLabel } from "./updates.ts"

const release = (tag_name: string, prerelease: boolean, draft = false) => ({ tag_name, prerelease, draft })

const lookup = (releases: ReadonlyArray<ReturnType<typeof release>>, feed = DEFAULT_FEED_URL) =>
	resolveUpdateFeed(feed, true).pipe(
		Effect.provideService(
			HttpClient.HttpClient,
			HttpClient.make((request) =>
				Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(releases))),
			),
		),
		Effect.runPromise,
	)

describe("beta updates", () => {
	it("skips discovery on stable and with a local test feed", async () => {
		const requests: Array<string> = []
		const http = HttpClient.make((request) => {
			requests.push(request.url)
			return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json([])))
		})
		const local = "http://localhost:8000/RELEASES.json"
		const feeds = await Effect.all([
			resolveUpdateFeed(DEFAULT_FEED_URL, false),
			resolveUpdateFeed(local, true),
		]).pipe(Effect.provideService(HttpClient.HttpClient, http), Effect.runPromise)
		expect(requests).toEqual([])
		expect(feeds).toEqual([
			{ url: DEFAULT_FEED_URL, beta: false },
			{ url: local, beta: false },
		])
	})

	it("uses the highest published beta tag and preserves each platform's feed", async () => {
		const releases = [
			release("v0.1.11", true, true),
			release("v0.1.9", false),
			release("v0.1.10", true),
			release("v0.2.0/../../other", true),
		]
		const folder = "https://github.com/kiliancs/bark/releases/download/v0.1.10/"
		expect(await lookup(releases)).toEqual({ url: folder + "RELEASES.json", beta: true })
		const intel = await lookup(releases, feedUrlOf({}, "x64"))
		expect(intel.url).toBe(folder + "RELEASES-x64.json")
		expect(feedFolderOf(intel.url)).toBe(folder)
	})

	it("keeps beta users on stable when it is newer or there is no beta", async () => {
		const stable = { url: DEFAULT_FEED_URL, beta: false }
		expect(await lookup([release("v0.1.99", true), release("v0.2.0", false)])).toEqual(stable)
		expect(await lookup([])).toEqual(stable)
	})

	it("labels a beta independently of the user's channel preference", () => {
		expect(versionLabel("0.1.32", true)).toBe("0.1.32 Beta")
		expect(versionLabel("0.1.33", false)).toBe("0.1.33")
	})
})

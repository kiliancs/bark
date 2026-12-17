import { BlockedPopupId, type BrowserState } from "@bark/protocol"
import { expect, it } from "vitest"
import { documentFixture, sidebar } from "./fixture.ts"
import type { Patch } from "./Host.ts"
import { waitFor } from "./wait-for.ts"

const itemsOf = (patches: readonly string[]) => {
	const items = new Map<number, Patch["put"][number]>()
	for (const line of patches) {
		// SAFETY: every patch line emitted by the Rune host fixture is an encoded Patch JSON object.
		const patch = JSON.parse(line) as Patch
		for (const id of patch.drop) items.delete(id)
		for (const item of patch.put) items.set(item.id, item)
	}
	return items
}

const blockedSite: NonNullable<BrowserState["site"]> = {
	origin: "https://shop.example.org",
	permissions: {
		Camera: "Ask",
		Microphone: "Ask",
		Location: "Ask",
		Notifications: "Ask",
		Apps: "Ask",
		LocalNetwork: "Ask",
	},
	popups: null,
	blockedPopups: [
		{
			id: BlockedPopupId.make("pop-1"),
			url: "https://ads.example.org/banner",
			disposition: "NewWindow",
			count: 1,
			blockedAt: 1000,
		},
	],
	muted: false,
	darkMode: false,
	darkModeSetting: "Auto",
	zoom: 100,
	boostHost: "shop.example.org",
	boost: null,
}

it("styles the blocked pop-ups card and 2-column pop-ups radio grid inside Site Controls", async () => {
	const { doc, patches } = documentFixture("view=overlay", {
		...sidebar(1),
		overlay: { _tag: "SiteControls", anchor: { x: 140, y: 40, width: 28, height: 28 } },
		site: blockedSite,
	})
	try {
		await waitFor(() => expect(doc.find("site-blocked-popups")).toBeDefined())
		const items = itemsOf(patches)
		const card = items.get(doc.find("site-blocked-popups")!)!.attrs
		expect(card.fill).toBe("blocked@0.1")
		expect(card.ring).toBe("blocked@0.24")
		expect(items.get(doc.find("site-blocked-popups-list")!)!.attrs).toMatchObject({
			maxHeight: "132",
			scroll: "1",
		})
		expect(items.get(doc.find("site-popups-choices")!)!.attrs.columns).toBe("2")
	} finally {
		doc.dispose()
	}
})

it("sizes the address bar blocked pop-up badge flexibly with warning ink", async () => {
	const { doc, patches } = documentFixture("view=app", {
		...sidebar(1),
		site: blockedSite,
	})
	try {
		await waitFor(() => expect(doc.find("address-popup-badge")).toBeDefined())
		const badge = itemsOf(patches).get(doc.find("address-popup-badge")!)!.attrs
		expect(badge.width).toBeUndefined()
		expect(badge.color).toBe("ink-warning")
	} finally {
		doc.dispose()
	}
})

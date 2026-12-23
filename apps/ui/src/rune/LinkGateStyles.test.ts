import { PendingLinkId } from "@bark/protocol"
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

it("centers the LinkGate popover and styles selected pills", async () => {
	const base = sidebar(1)
	const { doc, patches } = documentFixture("view=overlay", {
		...base,
		overlay: { _tag: "LinkGate" },
		pendingLink: {
			id: PendingLinkId.make("gate-1"),
			url: "https://github.com/opengov/very-long-url-segment/pull/42",
			source: "OpenUrl",
			matchedRuleId: null,
			suggestedProfileId: base.activeProfileId,
			defaultTarget: "LittleArc",
		},
	})
	try {
		await waitFor(() => expect(doc.find("link-gate-popover")).toBeDefined())
		const items = itemsOf(patches)
		const popover = items.get(doc.find("link-gate-popover")!)!.attrs
		expect(popover.width).toBe("420")
		expect(popover.left).toBe("510")
		expect(doc.find("link-gate-header")).toBeDefined()
		expect(doc.find("link-gate-segmented")).toBeDefined()
		expect(items.get(doc.find("link-gate-pill selected")!)!.attrs).toMatchObject({
			fill: "on",
			color: "on-glyph",
		})
	} finally {
		doc.dispose()
	}
})

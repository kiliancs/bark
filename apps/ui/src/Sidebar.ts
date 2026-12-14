/**
 * The browser's sidebar, shared across all three presentations:
 * - `Docked`: full-width sidebar in `App.ts` (`sidebarMode === "Visible"`, or slid away when `"Hidden"`).
 * - `Minimal`: compact 56px icon rail in `App.ts` (`sidebarMode === "Minimal"`), keeping every tab at the
 *   exact same vertical coordinate as its expanded counterpart.
 * - `Floating`: full-width sidebar hovering over the page in `SidebarHover.ts` (the overlay view) while
 *   the `Minimal` rail is hovered.
 */
import {
	BrowserState,
	clearedToday,
	DEFAULT_PROFILE_ID,
	FolderId,
	hasOverlay,
	isActive,
	downloadProgress,
	type MediaAction,
	paletteModeOf,
	type PinnedFolder,
	type Profile,
	Rect,
	SIDEBAR_WIDTH,
	ShellCommand,
	splitOf,
	type Tab,
	TabId,
	TabZone,
	UNIFIED_BAR_HEIGHT,
	type UpdateState,
	updateShown,
} from "@bark/protocol"
import { Command, Component, Subscription } from "@effect/ui"
import { HtmlCommand } from "@effect/ui/html"
import { Effect, Layer, Match, Option, Stream } from "effect"
import { AgentOrb } from "./AgentOrb.ts"
import {
	SidebarAddress,
	SidebarCaptionButtons,
	SidebarNavButtons,
	SidebarReloadButton,
	WindowButtons,
} from "./app/Bars.ts"
import { LiveFolderView, PinnedRows } from "./app/Folders.ts"
import { MediaStack } from "./app/Media.ts"
import { SidebarMods } from "./app/Mods.ts"
import { SelectAtOnce, SwipeProfiles, TrackOffScreenTabs } from "./app/mounts.ts"
import {
	BucketButton,
	FOLDER_DRAG,
	FolderNameInput,
	NewMenuButton,
	SidebarDef,
	type SidebarH as H,
	SidebarMessage,
	SidebarModel,
	SidebarProps,
	SidebarSiteControlsButton,
	TabNameInput,
} from "./app/sidebar-def.ts"
import {
	droppedOn,
	DropZone,
	FavoriteTile,
	orbLookOf,
	type Pane,
	TabNameField,
	TodayRows,
} from "./app/TabRows.ts"
import { Favicon, type Glyph, Icon, ProfileMark } from "./Icon.ts"
import { CHECK_MS } from "./motion.ts"
import { silent } from "./overlay-exit.ts"
import { Dragged, DropSlot, pinnedIndex, type PinnedRow, pinnedTree, sameSlot } from "./pinned.ts"
import { SELECTING_MS, selectsAhead, stillSelecting, withActive } from "./selection.ts"
import { runAction, send, SendShellCommand } from "./SendShellCommand.ts"
import { ShellBridge } from "./ShellBridge.ts"
import { TAB_DRAG } from "./SplitDrop.ts"
import { activeTab, titleOf } from "./tabs.ts"

/** How long the copy button shows its check after copying (`CHECK_MS`). */
class WaitAfterCopy extends Command.Service<WaitAfterCopy>()("sidebar/WaitAfterCopy", {
	args: {},
	success: SidebarMessage,
	// A second copy restarts the wait, so the check stays for the whole time after the last one.
	mode: "switch",
}) {
	static readonly layer = this.toLayer(
		Effect.succeed(() => Effect.sleep(CHECK_MS).pipe(Effect.as(SidebarMessage.CompletedWaitAfterCopy()))),
	)
}

/** How long a tab clicked ahead of the shell is drawn selected without the shell saying so. */
class ExpireSelecting extends Command.Service<ExpireSelecting>()("tabs/ExpireSelecting", {
	args: {},
	success: SidebarMessage,
	// Each click starts the wait again: it is the last one the shell has to answer.
	mode: "switch",
}) {
	static readonly layer = this.toLayer(
		Effect.succeed(() =>
			Effect.sleep(`${SELECTING_MS} millis`).pipe(Effect.as(SidebarMessage.ExpiredSelecting())),
		),
	)
}

/**
 * How long the pointer rests on the bucket before the downloads peek out, so passing over it on the way to
 * somewhere else shows nothing.
 */
const HOVER_INTENT_MS = 140

/** Waits out the pointer's rest on the bucket (`HOVER_INTENT_MS`). */
class WaitForHoverIntent extends Command.Service<WaitForHoverIntent>()("bucket/WaitForHoverIntent", {
	args: {},
	success: SidebarMessage,
	mode: "switch",
}) {
	static readonly layer = this.toLayer(
		Effect.succeed(() =>
			Effect.sleep(HOVER_INTENT_MS).pipe(Effect.as(SidebarMessage.CompletedHoverIntent())),
		),
	)
}

/**
 * How long the floating hover sidebar stays open after the pointer exits, so brief slips off the edge
 * don't immediately hide it.
 */
export const HOVER_LEAVE_GRACE_MS = 220

/** Waits out the floating sidebar's leave grace period (`HOVER_LEAVE_GRACE_MS`). */
class WaitBeforeCollapse extends Command.Service<WaitBeforeCollapse>()("sidebar/WaitBeforeCollapse", {
	args: {},
	success: SidebarMessage,
	mode: "switch",
}) {
	static readonly layer = this.toLayer(
		Effect.succeed(() =>
			Effect.sleep(HOVER_LEAVE_GRACE_MS).pipe(Effect.as(SidebarMessage.CompletedWaitBeforeCollapse())),
		),
	)
}

/**
 * Whether `x`, `y` (viewport coordinates) are still inside the floating sidebar's box. Closing a tab
 * or running a view transition removes or covers the node under the pointer and causes Chromium to
 * emit a synthetic `mouseleave` whose coordinates remain inside the sidebar.
 */
const isInsideFloatingSidebar = (x: number, y: number, sidebarWidth: number) => {
	const viewportHeight = typeof window !== "undefined" ? window.innerHeight : 0
	const insideY = y > 0 && (viewportHeight <= 0 || y < viewportHeight - 1)
	return x > 0 && x < sidebarWidth && insideY
}

/**
 * Which tabs there are, in what order and where: a change to it (pinning, a drop, a close) animates; a new
 * title or a page loading doesn't, so those commit at once.
 */
const arrangementOf = (browser: BrowserState) =>
	[
		...browser.tabs.map((tab) => `${tab.zone}:${tab.folder ?? ""}:${tab.id}`),
		// A folder collapsing or expanding is not a change of arrangement: its rows fold away in place
		// (`.pinned-folder-body`), with the rows below following them down or up, rather than gliding.
		...browser.folders.map((folder) => `${folder.id}:${folder.parent ?? ""}:${folder.at}`),
	].join(" ")

const inZone = (browser: BrowserState | null, zone: TabZone) =>
	browser === null ? [] : browser.tabs.filter((tab) => tab.zone === zone)

/** The Pinned tree of the profile on screen. */
const activePinned = (browser: BrowserState | null): ReadonlyArray<PinnedRow> =>
	browser === null
		? []
		: pinnedTree(
				inZone(browser, "Pinned"),
				browser.folders.filter((folder) => folder.profile === browser.activeProfileId),
			)

/**
 * In Unified mode, the floating hover sidebar's overlay view starts below `UnifiedBar` (`y = UNIFIED_BAR_HEIGHT`).
 * Window-coordinate anchors and menu positions sent to the shell add that offset so menus and popovers
 * land on the exact clicked point once the overlay expands to the window.
 */
const hoverTopOffset = (props: SidebarProps, browser: BrowserState | null) =>
	props.variant === "Floating" && browser?.addressBar === "Unified" && browser.overlay === null
		? UNIFIED_BAR_HEIGHT
		: 0

const shiftAnchor = (anchor: Rect | null, dy: number): Rect | null =>
	anchor === null || dy === 0 ? anchor : { ...anchor, y: anchor.y + dy }

/**
 * A dropped tab lands before the tab at `slot.index` in its zone or folder. The shell counts that index
 * among the other children there, so one moved down its own zone or folder lands one earlier. In Pinned
 * a tab dropped on a tab makes a folder of the two, and one dropped on a folder's header goes in first.
 */
const dropped = SidebarDef.update("Dropped", ($, { item, slot }) => {
	const cleared = $.evolve({ dragging: null, dropSlot: null })
	const moveTo = (folder: FolderId | null, index: number) =>
		item._tag === "Tab"
			? send(ShellCommand.cases.MovePinnedTab.make({ id: item.id, folder, index }))
			: send(ShellCommand.cases.MoveFolder.make({ id: item.id, parent: folder, index }))
	return Match.valueTags(slot, {
		Zone: ({ zone, index }) => {
			if (item._tag === "Folder") return cleared
			const tabs = inZone($.model.browser, zone)
			// A tab in a split takes the split along, except into Favorites, where it goes alone. The shell
			// counts the index among the zone's tabs that are not moving.
			const split = zone === "Favorite" ? undefined : splitOf($.model.browser?.splits ?? [], item.id)
			const moving: ReadonlyArray<TabId> = split?.tabs ?? [item.id]
			const from = tabs.findIndex((tab) => moving.includes(tab.id))
			const at = tabs.slice(0, index).filter((tab) => !moving.includes(tab.id)).length
			if (from === at && from !== -1) return cleared
			return cleared.run(send(ShellCommand.cases.MoveTab.make({ id: item.id, zone, index: at })))
		},
		Pinned: ({ folder, index }) => {
			// A split's tab moves the split, as one.
			const moving =
				item._tag === "Tab"
					? (splitOf($.model.browser?.splits ?? [], item.id)?.tabs ?? [item.id])
					: [item.id]
			const at = pinnedIndex(activePinned($.model.browser), folder, index, moving)
			return at === null ? cleared : cleared.run(moveTo(folder, at))
		},
		Onto: ({ tab }) =>
			item._tag === "Tab" && item.id !== tab
				? cleared.run(send(ShellCommand.cases.CreateFolder.make({ at: tab, add: item.id })))
				: cleared,
		Into: ({ folder }) => (item.id === folder ? cleared : cleared.run(moveTo(folder, 0))),
	})
})

/** Ends the folder's editing, if one is edited, and sends the shell `nameOf` it as its name. */
const endFolderRename = (nameOf: (model: SidebarModel, folder: PinnedFolder | undefined) => string) =>
	SidebarDef.update(($) => {
		const id = $.model.renaming
		if (id === null) return $.model
		const folder = $.model.browser?.folders.find((each) => each.id === id)
		return $.evolve({ renaming: null, folderName: null, renamed: id }).run(
			send(ShellCommand.cases.RenameFolder.make({ id, name: nameOf($.model, folder) })),
		)
	})

/** Enter, or the field losing the keyboard, keeps what was typed. */
const keptFolderName = endFolderRename((model, folder) => model.folderName ?? folder?.name ?? "")

/** Escape keeps the name it had. */
const escapedFolderName = endFolderRename((_model, folder) => folder?.name ?? "")

/** Ends the tab's editing, if one is edited, and sends the shell `nameOf` it as its name. */
const endTabRename = (nameOf: (model: SidebarModel, tab: Tab | undefined) => string) =>
	SidebarDef.update(($) => {
		const id = $.model.renamingTab
		if (id === null) return $.model
		const tab = $.model.browser?.tabs.find((each) => each.id === id)
		return $.evolve({ renamingTab: null, tabName: null, renamedTab: id }).run(
			send(ShellCommand.cases.RenameTab.make({ id, name: nameOf($.model, tab) })),
		)
	})

/** Enter, or the field losing the keyboard, keeps what was typed, or the name it showed. */
const keptTabName = endTabRename((model, tab) => model.tabName ?? (tab === undefined ? "" : titleOf(tab)))

/** Escape keeps the name it had: the one it was given, or none. */
const escapedTabName = endTabRename((_model, tab) => tab?.name ?? "")

/** The bottom bar's plus, which turns into a cross while its menu (`NewMenu.ts`) is open. */
const NewButton = (h: H, open: boolean) =>
	h.button
		.ref(NewMenuButton)
		.class("icon-button", "new-button", open && "open")
		.attrs({ "aria-label": "New", "aria-haspopup": "menu", "aria-expanded": String(open) })
		.on("click", SidebarMessage.ClickedNew())
		.children(Icon(h, "plus"))

/**
 * The height `.favorites` occupies in the full-width sidebar, so the `Minimal` rail reserves the exact
 * same height and keeps Pinned, New Tab, and Today tabs at the same vertical position before and on hover.
 */
const favoritesGridHeight = (count: number, sidebarWidth: number) => {
	const columns = Math.max(1, Math.floor((sidebarWidth - 8) / 60))
	const rows = Math.ceil(count / columns)
	return rows * 48 + Math.max(0, rows - 1) * 8
}

/**
 * One profile's tabs: Favorites, the profile's name, Pinned, the divider, New Tab and Today. Only the
 * active profile's pane takes the pointer and drops; its neighbours are drawn so a swipe shows them coming in.
 */
const ProfilePane = (h: H, model: SidebarModel, props: SidebarProps, profile: Profile, active: boolean) => {
	// The active profile's tabs are the state's own.
	const tabs = active && model.browser !== null ? model.browser.tabs : profile.tabs
	const inPane = (zone: TabZone) => tabs.filter((tab) => tab.zone === zone)
	const favorites = inPane("Favorite")
	const pinned = inPane("Pinned")
	const today = inPane("Today")
	const mods = active ? (model.browser?.mods ?? []) : []
	const folders = (model.browser?.liveFolders ?? []).filter((each) => each.profile === profile.id)
	const pinnedRows = pinnedTree(
		pinned,
		(model.browser?.folders ?? []).filter((each) => each.profile === profile.id),
	)
	const activeUrl = tabs.find((tab) => tab.id === profile.activeTabId)?.url ?? null
	const dragging = active && model.dragging !== null
	const offScreen = new Set<string>(model.offScreen)
	const pane: Pane = {
		activeTabId: profile.activeTabId,
		dropSlot: active ? model.dropSlot : null,
		dragging: active ? model.dragging : null,
		renaming: active ? model.renaming : null,
		folderName: model.folderName,
		renamingTab: active ? model.renamingTab : null,
		tabName: model.tabName,
		named: (id) => active && props.variant !== "Minimal" && !offScreen.has(id),
		driving: model.browser?.agent.driving ?? [],
		orb: orbLookOf(model.browser),
		splits: model.browser?.splits ?? [],
	}
	const compact = model.browser?.compactSidebar === true
	const palette = !compact && active && model.browser !== null ? paletteModeOf(model.browser) : null
	// The profile's name, just above Pinned, takes a drop as the top of Pinned: a tab carried up past the
	// first row, a folder's header above all, still lands first.
	const topOfPinned = DropSlot.cases.Pinned.make({ folder: null, index: 0 })
	// The line parts Pinned from Today, and carries Clear: with nothing pinned it stays while Clear has work.
	const parted =
		pinnedRows.length > 0 ||
		folders.length > 0 ||
		mods.some(
			(mod) =>
				mod.enabled &&
				!mod.hidden?.includes("sidebar") &&
				(mod.manifest.sidebar || mod.manifest.ui?.sidebar || mod.manifest.provider),
		) ||
		dragging
	const clearable = clearedToday(today, model.browser?.splits ?? [], profile.activeTabId).length > 0
	const favoritesStyle =
		props.variant === "Minimal" && favorites.length > 0
			? {
					"--favorites-height": `${favoritesGridHeight(favorites.length, model.browser?.sidebarWidth ?? SIDEBAR_WIDTH)}px`,
				}
			: undefined
	return h.div
		.class("profile-pane", active && "active", profile.private && "private")
		.attr("aria-label", profile.name)
		.prop("inert", !active)
		.children(
			(favorites.length > 0 || dragging) &&
				DropZone(
					h.div
						.class("favorites-zone", favorites.length === 0 && "empty")
						.style(favoritesStyle ?? {}),
					DropSlot.cases.Zone.make({ zone: "Favorite", index: favorites.length }),
				).children(
					favorites.length === 0
						? h.span.class("zone-hint").children("Drop here to add to Favorites")
						: h.ul
								.class("favorites")
								.children(
									favorites.map((each, index) =>
										FavoriteTile(h, each, index, favorites.length, pane),
									),
								),
				),
			// A Favorite is an icon alone, so its name is typed under the grid, beside its icon.
			favorites
				.filter((each) => each.id === pane.renamingTab)
				.map((each) =>
					h.div
						.class("favorite-rename")
						.children(Favicon(h, each), TabNameField(h, each, pane.tabName)),
				),
			!compact &&
				(profile.private
					? // The Private profile is not renamed: it says what it is, and its menu closes it.
						h.div
							.class("profile-header", "private")
							.dropTarget({ accepts: [TAB_DRAG, FOLDER_DRAG], dropEffect: "move" })
							.on("dragover", () => SidebarMessage.DraggedOver({ slot: topOfPinned }))
							.on("drop", ({ data }) => droppedOn(data, topOfPinned))
							.attr(
								"title",
								"Private: nothing here is kept, and it all goes when you close it or quit",
							)
							.on(
								"contextmenu",
								({ x, y }) => SidebarMessage.RightClickedProfile({ id: profile.id, x, y }),
								{ preventDefault: true },
							)
							.children(
								ProfileMark(h, profile),
								h.span.class("profile-header-name").children(profile.name),
								h.span.class("private-note").children("Nothing is kept"),
							)
					: h.button
							.class("profile-header")
							.dropTarget({ accepts: [TAB_DRAG, FOLDER_DRAG], dropEffect: "move" })
							.on("dragover", () => SidebarMessage.DraggedOver({ slot: topOfPinned }))
							.on("drop", ({ data }) => droppedOn(data, topOfPinned))
							.attrs({
								title: `Rename ${profile.name} or Change Its Icon`,
								"aria-haspopup": "dialog",
							})
							.on("click", ({ x, y }) =>
								SidebarMessage.ClickedProfileName({ id: profile.id, x, y }),
							)
							.on(
								"contextmenu",
								({ x, y }) => SidebarMessage.RightClickedProfile({ id: profile.id, x, y }),
								{ preventDefault: true },
							)
							.children(
								ProfileMark(h, profile),
								h.span.class("profile-header-name").children(profile.name),
							)),
			h.div
				.class("tab-scroll")
				// The list's rows glide inside its group, which clips them to the list (`styles.css`).
				.style({ viewTransitionName: active && props.variant !== "Minimal" ? "tab-list" : "none" })
				.children(
					SidebarMods(h, profile.id, mods, "abovePins"),
					folders.length > 0 &&
						h.div
							.class("live-folders")
							.children(folders.map((folder) => LiveFolderView(h, folder, activeUrl))),
					(pinnedRows.length > 0 || dragging) &&
						DropZone(
							h.div.class("pinned-zone", pinnedRows.length === 0 && "empty"),
							DropSlot.cases.Pinned.make({ folder: null, index: pinnedRows.length }),
						).children(
							pinnedRows.length === 0
								? h.span.class("zone-hint").children("Drop here to pin")
								: h.ul.class("tabs").children(PinnedRows(h, pinnedRows, null, pane)),
						),
					SidebarMods(h, profile.id, mods, "belowPins"),
					(parted || clearable) &&
						h.div
							.class("divider")
							// Named only in the active pane: a view transition needs each name once.
							.style({
								viewTransitionName:
									active && props.variant !== "Minimal" ? "divider" : "none",
							})
							.children(
								h.hr,
								clearable &&
									h.button
										.class("clear")
										.on("click", SidebarMessage.ClickedClearToday())
										.children(Icon(h, "clear"), "Clear"),
							),
					!compact &&
						h.button
							.class("new-tab", palette === "NewTab" && "opening")
							.style({
								viewTransitionName:
									active && props.variant !== "Minimal" ? "new-tab" : "none",
							})
							.attrs({ "aria-label": "New Tab", title: "New Tab" })
							.on("click", SidebarMessage.ClickedNewTab())
							.children(Icon(h, "plus"), h.span.class("new-tab-label").children("New Tab")),
					DropZone(
						h.div.class("today-zone"),
						DropSlot.cases.Zone.make({ zone: "Today", index: today.length }),
					).children(
						h.ul.class("tabs").children(TodayRows(h, today, model.browser?.groups ?? [], pane)),
					),
				),
		)
}

/**
 * A profile's icon in the bottom bar, as Arc's spaces: the active one in its colour, the rest dimmed.
 * Click another profile's icon to go to it, and the active one's to edit its theme; right-click any for
 * its menu (Change Icon, Edit Theme, Delete).
 */
const ProfileButton = (h: H, profile: Profile, active: boolean, editing: boolean) =>
	h.button
		.class("space", active && "active", active && editing && "editing", profile.private && "private")
		.attrs({
			// The Private profile always wears its own theme.
			title: active && !profile.private ? `${profile.name}: Edit Theme` : profile.name,
			"aria-label": profile.name,
			"aria-current": active ? "true" : "false",
		})
		// The active profile's icon opens its theme, as clicking the space does in Arc.
		// Another profile's icon is `SelectAtOnce`'s to send on the click's own task, with `SwipedToProfile`
		// as fallback (idempotent in the shell).
		.attr("data-select-profile", active ? undefined : profile.id)
		.on("click", () =>
			active
				? profile.private
					? undefined
					: SidebarMessage.ClickedSpace()
				: SidebarMessage.SwipedToProfile({ id: profile.id }),
		)
		.on("contextmenu", ({ x, y }) => SidebarMessage.RightClickedProfile({ id: profile.id, x, y }), {
			preventDefault: true,
		})
		.children(ProfileMark(h, profile))

/** How much of the bucket's ring shows while a download's size is not known: it spins rather than fills. */
const UNKNOWN_PROGRESS = 0.25

/** The bucket: an inbox, with a ring round it filling up while something downloads. */
const Bucket = (h: H, browser: BrowserState | null) => {
	const active = browser?.downloads.filter(isActive) ?? []
	const total = active.reduce((sum, each) => sum + each.totalBytes, 0)
	const received = active.reduce((sum, each) => sum + each.receivedBytes, 0)
	const known = total > 0 && active.every((each) => downloadProgress(each) !== null)
	const open = hasOverlay(browser, "Downloads")
	return h.button
		.ref(BucketButton)
		.class("bucket", active.length > 0 && "busy", !known && "indeterminate", open && "open")
		.attrs({ "aria-label": "Downloads", title: "Downloads" })
		.style({ "--progress": `${(known ? received / total : UNKNOWN_PROGRESS) * 360}deg` })
		.on("mouseenter", SidebarMessage.EnteredBucket())
		.on("mouseleave", SidebarMessage.LeftBucket())
		.on("click", SidebarMessage.ClickedBucket())
		.children(Icon(h, "downloads"))
}

/** The speech bubble beside the bucket: opens the feedback sheet (`Feedback.ts`), as ⌥⌘F does. */
const FeedbackButton = (h: H, open: boolean) =>
	h.button
		.class("feedback-button", open && "open")
		.attrs({ "aria-label": "Send Feedback", title: "Send Feedback (⌥⌘F)", "aria-haspopup": "dialog" })
		.on("click", SidebarMessage.ClickedFeedback())
		.children(Icon(h, "chat"))

/** A measured element's box, as the shell takes an anchor: `null` when there was none to measure. */
const anchorOf = (rect: Option.Option<Rect>): Rect | null =>
	Option.match(rect, {
		onNone: () => null,
		onSome: ({ x, y, width, height }) => ({ x, y, width, height }),
	})

/** Where the bucket is, for the downloads' card and its stand-in in the overlay's view. */
const measureBucket = (expanded: boolean) =>
	HtmlCommand.measure(BucketButton, (rect) =>
		SidebarMessage.CompletedMeasureBucket({
			anchor: anchorOf(rect),
			expanded,
		}),
	)

/**
 * Shows while an agent is connected or still has tabs it acts on, with Stop: that disconnects every
 * agent and lets go of their tabs, and agent control stays on for the next one.
 */
const AgentBar = (h: H, model: SidebarModel) => {
	const agent = model.browser?.agent
	if (agent === undefined || (agent.clients === 0 && agent.driving.length === 0)) return null
	const tabs = agent.driving.length === 1 ? "1 tab" : `${agent.driving.length} tabs`
	return h.div
		.class("agent-bar")
		.attr("role", "status")
		.children(
			AgentOrb(h, orbLookOf(model.browser)),
			h.span
				.class("agent-label")
				.children(agent.clients > 0 ? `Agent connected · ${tabs}` : `Agent used ${tabs}`),
			h.button.class("agent-stop").on("click", SidebarMessage.ClickedStopAgents()).children("Stop"),
		)
}

/**
 * Bark's update, as Arc shows it at the sidebar's foot: Restart to Update once one is downloaded, and how
 * a check the user asked for goes. A quiet check shows nothing until its update is ready.
 */
const UpdateBar = (h: H, update: UpdateState) => {
	const shown = updateShown(update)
	if (shown === null) return null
	const line = (glyph: Glyph | null, text: string, look: "busy" | "done" | "failed") =>
		h.div
			.class("update-bar", look)
			.attrs({ role: "status", title: text })
			.children(glyph !== null && Icon(h, glyph), h.span.class("update-label").children(text))
	return Match.value(shown).pipe(
		Match.tagsExhaustive({
			Idle: () => null,
			Checking: () => line("reload", "Checking for updates…", "busy"),
			Downloading: () => line("downloads", "Downloading the update…", "busy"),
			UpToDate: () => line("check", `Bark ${update.version} is up to date`, "done"),
			Failed: ({ message }) => line(null, message, "failed"),
			Ready: ({ version }) =>
				h.button
					.class("update-bar", "ready")
					.attr("title", `Restart Bark to update to ${version}`)
					.on("click", SidebarMessage.ClickedRestartToUpdate())
					.children(
						Icon(h, "sparkle"),
						h.span.class("update-label").children("Restart to Update"),
						h.span.class("update-version").children(version),
					),
		}),
	)
}

const controlMedia = (id: TabId, action: MediaAction) =>
	send(ShellCommand.cases.ControlMedia.make({ id, action }))

const SidebarNoDeps = SidebarDef.make({
	init: () => ({
		browser: null,
		dragging: null,
		dropSlot: null,
		copiedLink: false,
		reloads: 0,
		hoveringBucket: false,
		leavingHover: false,
		offScreen: [],
		selecting: null,
		renaming: null,
		folderName: null,
		renamed: null,
		renamingTab: null,
		tabName: null,
		renamedTab: null,
	}),
	update: {
		// A new profile on screen slides in with its pane instead.
		ChangedBrowserState: ($, { state: sent }) => {
			// A tab clicked a moment ago stays drawn selected while the states sent before the click arrive.
			const selecting = stillSelecting($.model.selecting, sent)
			const state = selecting === null ? sent : withActive(sent, selecting.id)
			const leavingHover = state.sidebarHovered && state.overlay === null ? $.model.leavingHover : false
			const hoveringBucket = state.overlay === null ? $.model.hoveringBucket : false
			// A drop on the page's edge can take the dragged row away before its `dragend` comes, which then
			// never does: the drag is over once the edges stop taking it.
			const dropped = hasOverlay($.model.browser, "SplitDrop") && !hasOverlay(state, "SplitDrop")
			const evolved = dropped
				? $.evolve({
						browser: state,
						selecting,
						leavingHover,
						hoveringBucket,
						dragging: null,
						dropSlot: null,
					})
				: $.evolve({ browser: state, selecting, leavingHover, hoveringBucket })
			const arranged =
				$.props.variant !== "Minimal" &&
				$.model.browser !== null &&
				$.model.browser.activeProfileId === state.activeProfileId &&
				arrangementOf($.model.browser) !== arrangementOf(state)
					? evolved.viewTransition(["tabs"])
					: evolved
			// Inline rename inputs only focus in the visible full-width sidebar (Docked or Floating).
			const canFocusRename = $.props.variant !== "Minimal"
			// A tab chosen to rename (Rename Tab…, or a double-click): its name is selected, to type over.
			const nextTab = state.renamingTab
			const changed =
				nextTab === null
					? $.model.renamingTab === null && $.model.renamedTab === null
						? arranged
						: arranged.evolve({ renamingTab: null, tabName: null, renamedTab: null })
					: nextTab === $.model.renamingTab || nextTab === $.model.renamedTab
						? arranged
						: canFocusRename
							? arranged
									.evolve({ renamingTab: nextTab, tabName: null, renamedTab: null })
									.run(HtmlCommand.focus(TabNameInput, silent))
									.run(HtmlCommand.select(TabNameInput, silent))
							: arranged.evolve({ renamingTab: nextTab, tabName: null, renamedTab: null })
			const next = state.renamingFolder
			if (next === null)
				return $.model.renaming === null && $.model.renamed === null
					? changed
					: changed.evolve({ renaming: null, folderName: null, renamed: null })
			if (next === $.model.renaming || next === $.model.renamed) return changed
			// A new folder, or one chosen to rename: its name is selected, to type over.
			return canFocusRename
				? changed
						.evolve({ renaming: next, folderName: null, renamed: null })
						.run(HtmlCommand.focus(FolderNameInput, silent))
						.run(HtmlCommand.select(FolderNameInput, silent))
				: changed.evolve({ renaming: next, folderName: null, renamed: null })
		},
		ClickedCopyLink: ($) =>
			$.evolve({ copiedLink: true }).run(runAction("CopyUrl")).run(WaitAfterCopy.make({})),
		CompletedWaitAfterCopy: ($) => $.evolve({ copiedLink: false }),
		// The popover's arrow points at the button, so the shell is told where the button is.
		ClickedSiteControls: ($) =>
			$.run(
				HtmlCommand.measure(SidebarSiteControlsButton, (rect) =>
					SidebarMessage.CompletedMeasureSiteControls({
						anchor: anchorOf(rect),
					}),
				),
			),
		CompletedMeasureSiteControls: ($, { anchor }) => {
			const shifted = shiftAnchor(anchor, hoverTopOffset($.props, $.model.browser))
			return shifted === null
				? $.model
				: $.run(send(ShellCommand.cases.OpenSiteControls.make({ anchor: shifted })))
		},
		// With no tab on screen there is no address to edit: the palette opens a new one.
		ClickedAddress: ($) =>
			$.run(
				send(
					ShellCommand.cases.OpenPalette.make({
						mode: activeTab($.model.browser) === undefined ? "NewTab" : "CurrentTab",
					}),
				),
			),
		// `SelectAtOnce` has sent the shell `SelectTab` already, from the click's own task.
		ClickedTab: ($, { id }) => {
			const browser = $.model.browser
			if (browser === null || !selectsAhead(browser, id)) return $.model
			// A click before the shell got to the last one is still ahead of the tab the shell has selected.
			const from = $.model.selecting?.from ?? browser.activeTabId
			return $.evolve({ browser: withActive(browser, id), selecting: { id, from } }).run(
				ExpireSelecting.make({}),
			)
		},
		// The shell never said: what it last said stands (it went A and back before sending anything).
		ExpiredSelecting: ($) => {
			const { browser, selecting } = $.model
			if (browser === null || selecting === null) return $.model
			return $.evolve({ browser: withActive(browser, selecting.from), selecting: null })
		},
		ClickedCloseTab: ($, { id }) => $.run(send(ShellCommand.cases.CloseTab.make({ id }))),
		ClickedRemoveTab: ($, { id }) => $.run(send(ShellCommand.cases.RemoveTab.make({ id }))),
		ClickedTabSound: ($, { id }) => $.run(send(ShellCommand.cases.ToggleTabMuted.make({ id }))),
		ClickedMediaPlayer: ($, { id }) => $.run(send(ShellCommand.cases.SelectTab.make({ id }))),
		ClickedMediaPlay: ($, { id }) => $.run(controlMedia(id, "Play")),
		ClickedMediaPause: ($, { id }) => $.run(controlMedia(id, "Pause")),
		ClickedMediaPrevious: ($, { id }) => $.run(controlMedia(id, "PreviousTrack")),
		ClickedMediaNext: ($, { id }) => $.run(controlMedia(id, "NextTrack")),
		ClickedMediaSound: ($, { id }) => $.run(send(ShellCommand.cases.ToggleTabMuted.make({ id }))),
		ClickedMediaClose: ($, { id }) => $.run(send(ShellCommand.cases.DismissMedia.make({ id }))),
		MiddleClickedTab: ($, { id }) => $.run(send(ShellCommand.cases.CloseTab.make({ id }))),
		RightClickedTab: ($, { id, x, y }) =>
			$.run(
				send(
					ShellCommand.cases.ShowTabMenu.make({
						id,
						x: Math.round(x),
						y: Math.round(y + hoverTopOffset($.props, $.model.browser)),
					}),
				),
			),
		ClickedNewTab: ($) => $.run(send(ShellCommand.cases.OpenPalette.make({ mode: "NewTab" }))),
		// The menu stands over the plus, so the shell is told where the plus is.
		ClickedNew: ($) =>
			$.run(
				HtmlCommand.measure(NewMenuButton, (rect) =>
					SidebarMessage.CompletedMeasureNew({
						anchor: anchorOf(rect),
					}),
				),
			),
		CompletedMeasureNew: ($, { anchor }) => {
			const shifted = shiftAnchor(anchor, hoverTopOffset($.props, $.model.browser))
			return shifted === null
				? $.model
				: $.run(send(ShellCommand.cases.ShowNewMenu.make({ anchor: shifted })))
		},
		ClickedProfileName: ($, { id, x, y }) =>
			$.run(
				send(
					ShellCommand.cases.EditProfile.make({
						id,
						x: Math.round(x),
						y: Math.round(y + hoverTopOffset($.props, $.model.browser)),
					}),
				),
			),
		RightClickedProfile: ($, { id, x, y }) =>
			$.run(
				send(
					ShellCommand.cases.ShowProfileMenu.make({
						id,
						x: Math.round(x),
						y: Math.round(y + hoverTopOffset($.props, $.model.browser)),
					}),
				),
			),
		SwipedToProfile: ($, { id }) => $.run(send(ShellCommand.cases.SelectProfile.make({ id }))),
		ClickedClearToday: ($) => $.run(runAction("ClearToday")),
		ClickedToggleSidebar: ($) => $.run(runAction("ToggleSidebar")),
		EnteredMinimalSidebar: ($) =>
			$.props.variant === "Minimal" &&
			$.model.browser?.sidebarMode === "Minimal" &&
			$.model.browser.overlay === null
				? $.run(send(ShellCommand.cases.SetSidebarHovered.make({ hovered: true })))
				: $.model,
		EnteredFloatingSidebar: ($) => ($.model.leavingHover ? $.evolve({ leavingHover: false }) : $.model),
		LeftFloatingSidebar: ($, { x, y }) => {
			if (
				$.props.variant !== "Floating" ||
				$.model.browser?.overlay !== null ||
				$.model.dragging !== null ||
				$.model.renaming !== null ||
				$.model.renamingTab !== null
			)
				return $.model
			if (isInsideFloatingSidebar(x, y, $.model.browser.sidebarWidth ?? SIDEBAR_WIDTH)) return $.model
			return $.evolve({ leavingHover: true }).run(WaitBeforeCollapse.make({}))
		},
		CompletedWaitBeforeCollapse: ($) => {
			if (!$.model.leavingHover) return $.model
			if (
				$.props.variant !== "Floating" ||
				$.model.browser?.overlay !== null ||
				$.model.dragging !== null ||
				$.model.renaming !== null ||
				$.model.renamingTab !== null
			)
				return $.evolve({ leavingHover: false })
			return $.evolve({ leavingHover: false }).run(
				send(ShellCommand.cases.SetSidebarHovered.make({ hovered: false })),
			)
		},
		ClickedBack: ($) => $.run(runAction("GoBack")),
		ClickedForward: ($) => $.run(runAction("GoForward")),
		ClickedReload: ($) => $.evolve({ reloads: $.model.reloads + 1 }).run(runAction("Reload")),
		ClickedWindowButton: ($, { button }) =>
			$.run(send(ShellCommand.cases.PressWindowButton.make({ button }))),
		ClickedStopAgents: ($) => $.run(send(ShellCommand.cases.StopAgents.make({}))),
		ClickedRestartToUpdate: ($) => $.run(runAction("RestartToUpdate")),
		ClickedModCommand: ($, { profile, id, command }) =>
			$.run(send(ShellCommand.cases.OpenModCommand.make({ profile, id, command, detach: false }))),
		ClickedModProvider: ($, { profile, id, action }) =>
			$.run(send(ShellCommand.cases.UseModProvider.make({ profile, id, action }))),
		ClickedModRefresh: ($, { profile, id }) =>
			$.run(send(ShellCommand.cases.RefreshMod.make({ profile, id }))),
		ClickedModLink: ($, { profile, id, url }) =>
			$.run(send(ShellCommand.cases.OpenModLink.make({ profile, id, url }))),
		ClickedLiveFolderHeader: ($, { id }) =>
			$.run(send(ShellCommand.cases.ToggleLiveFolderCollapsed.make({ id }))),
		ClickedLiveFolderItem: ($, { id, url }) =>
			$.run(send(ShellCommand.cases.OpenLiveFolderItem.make({ id, url }))),
		ClickedLiveFolderKey: ($, { id }) => $.run(send(ShellCommand.cases.ConnectLiveFolder.make({ id }))),
		RightClickedLiveFolder: ($, { id, x, y }) =>
			$.run(
				send(
					ShellCommand.cases.ShowLiveFolderMenu.make({
						id,
						x: Math.round(x),
						y: Math.round(y + hoverTopOffset($.props, $.model.browser)),
					}),
				),
			),
		ClickedGroupHeader: ($, { id }) => $.run(send(ShellCommand.cases.ToggleGroupCollapsed.make({ id }))),
		ClickedCloseGroup: ($, { id }) => $.run(send(ShellCommand.cases.CloseGroup.make({ id }))),
		// While a tab is dragged in the docked sidebar, the page's edges take it too, into Split View (`SplitDrop.ts`).
		StartedDraggingTab: ($, { id }) => {
			const evolved = $.evolve({ dragging: Dragged.cases.Tab.make({ id }) })
			return $.props.variant === "Docked"
				? evolved.run(send(ShellCommand.cases.BeganTabDrag.make({ id })))
				: evolved
		},
		StartedDraggingFolder: ($, { id }) => $.evolve({ dragging: Dragged.cases.Folder.make({ id }) }),
		EndedDragging: ($) => {
			const evolved = $.evolve({ dragging: null, dropSlot: null })
			return $.props.variant === "Docked"
				? evolved.run(send(ShellCommand.cases.EndedTabDrag.make({})))
				: evolved
		},
		DraggedOver: ($, { slot }) =>
			sameSlot($.model.dropSlot, slot) ? $.model : $.evolve({ dropSlot: slot }),
		Dropped: dropped,
		ClickedFolderHeader: ($, { id }) =>
			$.run(send(ShellCommand.cases.ToggleFolderCollapsed.make({ id }))),
		RightClickedFolder: ($, { id, x, y }) =>
			$.run(
				send(
					ShellCommand.cases.ShowFolderMenu.make({
						id,
						x: Math.round(x),
						y: Math.round(y + hoverTopOffset($.props, $.model.browser)),
					}),
				),
			),
		// The shell starts the edit, as it does from the menu, so the next state keeps it going.
		DoubleClickedFolderName: ($, { id }) => $.run(send(ShellCommand.cases.EditFolderName.make({ id }))),
		TypedFolderName: ($, { value }) => $.evolve({ folderName: value }),
		PressedEnterInFolderName: keptFolderName,
		PressedEscapeInFolderName: escapedFolderName,
		BlurredFolderName: keptFolderName,
		// The shell starts the edit, as Rename Tab… in the tab's menu does.
		DoubleClickedTab: ($, { id }) => $.run(send(ShellCommand.cases.EditTabName.make({ id }))),
		TypedTabName: ($, { value }) => $.evolve({ tabName: value }),
		PressedEnterInTabName: keptTabName,
		PressedEscapeInTabName: escapedTabName,
		BlurredTabName: keptTabName,
		ClickedSpace: ($) => $.run(runAction("EditTheme")),
		EnteredBucket: ($) => $.evolve({ hoveringBucket: true }).run(WaitForHoverIntent.make({})),
		LeftBucket: ($) => $.evolve({ hoveringBucket: false }),
		CompletedHoverIntent: ($) =>
			$.model.hoveringBucket && $.model.browser?.overlay === null
				? $.run(measureBucket(false))
				: $.model,
		ClickedBucket: ($) => $.evolve({ hoveringBucket: false }).run(measureBucket(true)),
		ClickedFeedback: ($) => $.run(runAction("SendFeedback")),
		CompletedMeasureBucket: ($, { anchor, expanded }) =>
			$.run(
				send(
					ShellCommand.cases.OpenDownloads.make({
						anchor: shiftAnchor(anchor, hoverTopOffset($.props, $.model.browser)),
						expanded,
					}),
				),
			),
		ScrolledTabs: ($, { offScreen }) => $.evolve({ offScreen }),
	},
	subscriptions: () => [
		Subscription.make(
			"browserState",
			Stream.unwrap(ShellBridge.useSync((bridge) => bridge.states)).pipe(
				Stream.map((state) => SidebarMessage.ChangedBrowserState({ state })),
			),
		),
	],
	view: (h, model) => {
		const props = h.props
		const browser = model.browser
		const profiles = browser?.profiles ?? []
		const activeIndex = Math.max(
			0,
			profiles.findIndex((each) => each.id === browser?.activeProfileId),
		)
		const dragging = model.dragging !== null
		const addressInSidebar = browser?.addressBar === "Sidebar"
		const unified = browser?.addressBar === "Unified"
		return (
			h.aside
				.class(
					"sidebar",
					dragging && "dragging",
					props.variant === "Minimal" && "minimal",
					props.variant === "Floating" && "floating",
					browser?.compactSidebar === true && "compact",
				)
				.attr("data-compact", browser?.compactSidebar ? "true" : undefined)
				.onMount(SelectAtOnce({}))
				.on("mouseenter", () =>
					props.variant === "Minimal"
						? SidebarMessage.EnteredMinimalSidebar()
						: props.variant === "Floating"
							? SidebarMessage.EnteredFloatingSidebar()
							: undefined,
				)
				.on("mouseleave", ({ x, y }) =>
					props.variant === "Floating" ? SidebarMessage.LeftFloatingSidebar({ x, y }) : undefined,
				)
				// Hidden, it slides away but stays in the page, out of reach of the pointer and the keyboard.
				.prop("inert", props.variant === "Docked" && browser?.sidebarVisible === false)
				.children(
					// Room for the traffic lights, or the sidebar's own in full screen, where macOS hides them, and
					// off macOS, where the system's would sit over the page's top right; with
					// the address in the sidebar, navigation too, and the address under them. In Unified mode the
					// top bar carries them across the window, so Favorites start at the top. Off macOS with the
					// buttons hidden there is nothing here but navigation, and with the address on top the row is
					// not drawn at all (`.app.no-window-buttons`), so the tabs move up.
					!unified &&
						h.div.class("titlebar").children(
							Match.value(browser?.windowButtons ?? "System").pipe(
								Match.when("System", () => h.div.class("traffic-lights")),
								Match.when("FullScreen", () => WindowButtons(h)),
								Match.when("Windows", () => SidebarCaptionButtons(h)),
								Match.when("Hidden", () => null),
								Match.exhaustive,
							),
							addressInSidebar && [
								h.div.class("spacer"),
								...SidebarNavButtons(h, browser),
								SidebarReloadButton(h, model),
							],
						),
					addressInSidebar && SidebarAddress(h, model),
					h.div
						.class("profile-viewport", dragging && "dragging")
						.onMount(SwipeProfiles({ ids: profiles.map(({ id }) => id), index: activeIndex }))
						.children(
							h.div
								.class("profile-track")
								.onMount(
									TrackOffScreenTabs({
										arrangement: browser === null ? "" : arrangementOf(browser),
										profile: browser?.activeProfileId ?? DEFAULT_PROFILE_ID,
									}),
								)
								.children(
									profiles.map((each, index) =>
										ProfilePane(h, model, props, each, index === activeIndex),
									),
								),
						),
					AgentBar(h, model),
					browser !== null && UpdateBar(h, browser.update),
					browser !== null &&
						browser.nowPlaying.length > 0 &&
						MediaStack(h, browser.nowPlaying, browser.activeProfileId),
					h.footer.class("bottom-bar").children(
						h.div
							.class("bottom-start")
							.children(Bucket(h, browser), FeedbackButton(h, hasOverlay(browser, "Feedback"))),
						h.nav
							.class("spaces")
							.attr("aria-label", "Profiles")
							.children(
								profiles.map((each, index) =>
									ProfileButton(
										h,
										each,
										index === activeIndex,
										hasOverlay(browser, "ThemeEditor"),
									),
								),
							),
						NewButton(h, hasOverlay(browser, "NewMenu")),
					),
				)
		)
	},
})

export const Sidebar = SidebarNoDeps.pipe(
	Component.provide(
		Layer.mergeAll(
			SendShellCommand.layer,
			WaitAfterCopy.layer,
			ExpireSelecting.layer,
			WaitForHoverIntent.layer,
			WaitBeforeCollapse.layer,
		),
	),
)

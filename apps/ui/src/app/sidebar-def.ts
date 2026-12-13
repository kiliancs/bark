/**
 * The shared sidebar component as its parts see it (`Sidebar.ts`): its props, messages, Model, definition,
 * the `h` its views take, and the elements its Commands find by ref. Mounted docked or minimal in `App.ts`,
 * and floating in `SidebarHover.ts` (the overlay view).
 */
import {
	BrowserState,
	FolderId,
	GroupId,
	LiveFolderId,
	ProfileId,
	Rect,
	TabId,
	WindowButton,
} from "@bark/protocol"
import { Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { Dragged, DropSlot } from "../pinned.ts"

/** The drag type a Pinned folder carries while it is dragged. */
export const FOLDER_DRAG = "application/x-bark-folder"

const SidebarVariant = Schema.Literals(["Docked", "Minimal", "Floating"])

export const SidebarProps = Schema.Struct({
	variant: SidebarVariant,
})
export type SidebarProps = typeof SidebarProps.Type

export const SidebarMessage = UiSchema.TaggedEnum({
	ChangedBrowserState: { state: BrowserState },
	ClickedAddress: {},
	ClickedCopyLink: {},
	CompletedWaitAfterCopy: {},
	ClickedSiteControls: {},
	CompletedMeasureSiteControls: { anchor: Schema.NullOr(Rect) },
	ClickedTab: { id: TabId },
	ExpiredSelecting: {},
	ClickedCloseTab: { id: TabId },
	ClickedRemoveTab: { id: TabId },
	ClickedTabSound: { id: TabId },
	ClickedMediaPlayer: { id: TabId },
	ClickedMediaPlay: { id: TabId },
	ClickedMediaPause: { id: TabId },
	ClickedMediaPrevious: { id: TabId },
	ClickedMediaNext: { id: TabId },
	ClickedMediaSound: { id: TabId },
	ClickedMediaClose: { id: TabId },
	MiddleClickedTab: { id: TabId },
	RightClickedTab: { id: TabId, x: Schema.Finite, y: Schema.Finite },
	ClickedNewTab: {},
	ClickedNew: {},
	CompletedMeasureNew: { anchor: Schema.NullOr(Rect) },
	RightClickedProfile: { id: ProfileId, x: Schema.Finite, y: Schema.Finite },
	ClickedProfileName: { id: ProfileId, x: Schema.Finite, y: Schema.Finite },
	SwipedToProfile: { id: ProfileId },
	ClickedClearToday: {},
	ClickedToggleSidebar: {},
	EnteredMinimalSidebar: {},
	EnteredFloatingSidebar: {},
	LeftFloatingSidebar: { x: Schema.Finite, y: Schema.Finite },
	CompletedWaitBeforeCollapse: {},
	ClickedBack: {},
	ClickedForward: {},
	ClickedReload: {},
	ClickedWindowButton: { button: WindowButton },
	ClickedStopAgents: {},
	ClickedRestartToUpdate: {},
	ClickedGroupHeader: { id: GroupId },
	ClickedCloseGroup: { id: GroupId },
	ClickedModCommand: { profile: ProfileId, id: Schema.String, command: Schema.String },
	ClickedModProvider: {
		profile: ProfileId,
		id: Schema.String,
		action: Schema.Literals(["Install", "Open"]),
	},
	ClickedModRefresh: { profile: ProfileId, id: Schema.String },
	ClickedModLink: { profile: ProfileId, id: Schema.String, url: Schema.String },
	ClickedLiveFolderHeader: { id: LiveFolderId },
	ClickedLiveFolderItem: { id: LiveFolderId, url: Schema.String },
	ClickedLiveFolderKey: { id: LiveFolderId },
	RightClickedLiveFolder: { id: LiveFolderId, x: Schema.Finite, y: Schema.Finite },
	StartedDraggingTab: { id: TabId },
	StartedDraggingFolder: { id: FolderId },
	EndedDragging: {},
	DraggedOver: { slot: DropSlot },
	Dropped: { item: Dragged, slot: DropSlot },
	ClickedFolderHeader: { id: FolderId },
	RightClickedFolder: { id: FolderId, x: Schema.Finite, y: Schema.Finite },
	DoubleClickedFolderName: { id: FolderId },
	TypedFolderName: { value: Schema.String },
	PressedEnterInFolderName: {},
	PressedEscapeInFolderName: {},
	BlurredFolderName: {},
	DoubleClickedTab: { id: TabId },
	TypedTabName: { value: Schema.String },
	PressedEnterInTabName: {},
	PressedEscapeInTabName: {},
	BlurredTabName: {},
	ClickedSpace: {},
	EnteredBucket: {},
	LeftBucket: {},
	CompletedHoverIntent: {},
	ClickedBucket: {},
	ClickedFeedback: {},
	CompletedMeasureBucket: { anchor: Schema.NullOr(Rect), expanded: Schema.Boolean },
	ScrolledTabs: { offScreen: Schema.Array(Schema.String) },
})

export type SidebarMessage = typeof SidebarMessage.Type

/** The sliders button in the sidebar's address bar, which the site controls' arrow points at. */
export const SidebarSiteControlsButton = Html.ref("Sidebar.siteControls", "button")

export const NewMenuButton = Html.ref("Sidebar.newMenu", "button")

/** The Pinned folder's name being typed, which the sidebar edits in place of the name. */
export const FolderNameInput = Html.ref("Sidebar.folderName", "input")

/** The Favorite or Pinned tab's name being typed (Rename Tab…), in place of its title. */
export const TabNameInput = Html.ref("Sidebar.tabName", "input")

/** The downloads' bucket at the sidebar's foot, where the downloads peek out from. */
export const BucketButton = Html.ref("Sidebar.bucket", "button")

export const SidebarModel = Schema.Struct({
	browser: Schema.NullOr(BrowserState),
	/** The tab or folder being dragged around the sidebar, which shows the empty zones it could land in. */
	dragging: Schema.NullOr(Dragged),
	/** Where the dragged tab would land, drawn as a line between tabs. */
	dropSlot: Schema.NullOr(DropSlot),
	/** Whether the address bar's copy button shows that it just copied. */
	copiedLink: Schema.Boolean,
	/** How many times Reload was clicked: each click draws its arrow anew, so it turns once more. */
	reloads: Schema.Int,
	/** Whether the pointer is on the bucket, which peeks at the downloads once it has rested there. */
	hoveringBucket: Schema.Boolean,
	/** Whether the pointer recently left the floating hover sidebar and is within the collapse grace period. */
	leavingHover: Schema.Boolean,
	/**
	 * The active pane's listed tabs well out of view, which don't glide when the arrangement changes
	 * (`TrackOffScreenTabs`). Favorites and tabs not measured yet do.
	 */
	offScreen: Schema.Array(Schema.String),
	/**
	 * The tab just clicked, drawn selected at once rather than a round trip to the shell later, until the
	 * shell's state selects it too (or it is gone).
	 */
	selecting: Schema.NullOr(Schema.Struct({ id: TabId, from: Schema.NullOr(TabId) })),
	/** The folder whose name is being edited here: `BrowserState.renamingFolder` until it is done. */
	renaming: Schema.NullOr(FolderId),
	/** The name typed so far, or `null` while it is the folder's own. */
	folderName: Schema.NullOr(Schema.String),
	/**
	 * The folder whose new name was just sent: until the shell stops naming it in `renamingFolder`, it is
	 * not edited again.
	 */
	renamed: Schema.NullOr(FolderId),
	/** The tab whose name is being edited here: `BrowserState.renamingTab` until it is done. */
	renamingTab: Schema.NullOr(TabId),
	/** The tab's name typed so far, or `null` while it is the tab's own. */
	tabName: Schema.NullOr(Schema.String),
	/** The tab whose new name was just sent: not edited again until the shell stops naming it. */
	renamedTab: Schema.NullOr(TabId),
})

export type SidebarModel = typeof SidebarModel.Type

export const SidebarDef = Html.component({
	name: "Sidebar",
	props: SidebarProps,
	model: SidebarModel,
	message: SidebarMessage,
})

export type SidebarH = Component.Helper<typeof SidebarDef>

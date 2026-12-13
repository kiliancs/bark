/**
 * The browser UI's root component as its parts see it (`App.ts`): its messages, its Model, its definition
 * and the `h` its views take, and the elements its Commands find by ref. The sidebar's own messages and
 * state live in `sidebar-def.ts` (`Sidebar.ts`).
 */
import { AppMenu, BrowserState, ProfileId, Rect, SplitId, TabId, WindowButton } from "@bark/protocol"
import { Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"

export const AppMessage = UiSchema.TaggedEnum({
	ChangedBrowserState: { state: BrowserState },
	ClickedAddress: {},
	ClickedCopyLink: {},
	CompletedWaitAfterCopy: {},
	ClickedSiteControls: {},
	CompletedMeasureSiteControls: { anchor: Schema.NullOr(Rect) },
	ClickedNewTab: {},
	ClickedReopenClosedTab: {},
	ClickedToggleSidebar: {},
	PressedSidebarEdge: {},
	DraggedSidebarEdge: { dx: Schema.Finite },
	ReleasedSidebarEdge: {},
	DoubleClickedSidebarEdge: {},
	ClickedBack: {},
	ClickedForward: {},
	ClickedReload: {},
	ClickedWindowButton: { button: WindowButton },
	/** One of the unified top bar's menus, or its menu button (`null`) while the window is too narrow. */
	ClickedAppMenu: { menu: Schema.NullOr(AppMenu) },
	CompletedMeasureAppMenu: { menu: Schema.NullOr(AppMenu), anchor: Schema.NullOr(Rect) },
	ClickedModCommand: { profile: ProfileId, id: Schema.String, command: Schema.String },
	PressedSplitDivider: { id: SplitId, index: Schema.Int },
	DraggedSplitDivider: { dx: Schema.Finite, room: Schema.Finite },
	ReleasedSplitDivider: {},
	DoubleClickedSplitDivider: { id: SplitId },
	ClickedReloadTab: { id: TabId },
	ClickedCloseSidePanel: {},
})

export type AppMessage = typeof AppMessage.Type

/** The sliders button, which the site controls' arrow points at. */
export const SiteControlsButton = Html.ref("App.siteControls", "button")

/**
 * The unified top bar's menus, each opened under its own button, and the one button for all of them. A ref
 * is found by its name, so each call for one menu names the same button.
 */
export const appMenuButton = (menu: AppMenu) => Html.ref(`App.appMenu.${menu}`, "button")

export const AllMenusButton = Html.ref("App.appMenu", "button")

export const AppModel = Schema.Struct({
	browser: Schema.NullOr(BrowserState),
	/** The sidebar's width when its edge was pressed, while the edge is dragged. */
	resizeFrom: Schema.NullOr(Schema.Int),
	/** The split whose divider right of pane `index` is being dragged, and its shares when it was pressed. */
	splitResize: Schema.NullOr(
		Schema.Struct({ id: SplitId, index: Schema.Int, from: Schema.Array(Schema.Finite) }),
	),
	/** Whether the address bar's copy button shows that it just copied. */
	copiedLink: Schema.Boolean,
	/** How many times Reload was clicked: each click draws its arrow anew, so it turns once more. */
	reloads: Schema.Int,
})

export type AppModel = typeof AppModel.Type

export const AppDef = Html.component({ name: "App", model: AppModel, message: AppMessage })

export type H = Component.Helper<typeof AppDef>

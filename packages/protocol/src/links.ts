/**
 * Links that open somewhere other than a tab, as in Arc: Peek, a page floating over a Favorite or Pinned
 * tab that a link to another site opened from, and Little Arc, a small window of its own for a link
 * another app opened in Bark.
 */
import { Schema } from "effect"
import { ProfileId } from "./profile.ts"
import { Rect } from "./site.ts"
import { Toast } from "./toast.ts"

/**
 * The page in Peek. `frame` is its card in the window, header and page together: the shell lays the
 * page's own view over the card below its header, which is `PEEK_HEADER_HEIGHT` tall.
 */
export const Peek = Schema.Struct({
	url: Schema.String,
	title: Schema.String,
	loading: Schema.Boolean,
	frame: Rect,
})
export type Peek = typeof Peek.Type

/** How tall Peek's header is, above the page: the shell and the UI both place the page under it. */
export const PEEK_HEADER_HEIGHT = 40

export const LittleArcId = Schema.String.pipe(Schema.brand("LittleArcId"))
export type LittleArcId = typeof LittleArcId.Type

/** A Little Arc window, as its toolbar draws it. */
export const LittleArc = Schema.Struct({
	id: LittleArcId,
	/** The profile it opened in, whose theme its toolbar wears. */
	profile: ProfileId,
	url: Schema.String,
	title: Schema.String,
	favicon: Schema.NullOr(Schema.String),
	loading: Schema.Boolean,
	canGoBack: Schema.Boolean,
	canGoForward: Schema.Boolean,
	/** What a shortcut or button just did there, said in its toolbar for a moment, or `null`. */
	toast: Schema.NullOr(Toast),
})
export type LittleArc = typeof LittleArc.Type

/** What a Little Arc's toolbar buttons do to its page. */
export const LittleArcNavigation = Schema.Literals(["Back", "Forward", "Reload"])
export type LittleArcNavigation = typeof LittleArcNavigation.Type

/** How tall a Little Arc's toolbar is, above its page. */
export const LITTLE_ARC_TOOLBAR_HEIGHT = 40

/** Stepping backward or forward in a page's navigation history (e.g. Backspace / Shift+Backspace). */
export const HistoryDirection = Schema.Literals(["Back", "Forward"])
export type HistoryDirection = typeof HistoryDirection.Type

/** Which bottom corner of the tab the link preview sits in: left by default, right when the pointer is there. */
export const LinkPreviewSide = Schema.Literals(["Left", "Right"])
export type LinkPreviewSide = typeof LinkPreviewSide.Type

/**
 * The destination of a link the pointer is over, shown in a small overlay at the bottom of the page
 * (`LinkPreview.ts`), as Firefox and Chrome do.
 */
export const LinkPreview = Schema.Struct({
	url: Schema.String,
	side: LinkPreviewSide,
})
export type LinkPreview = typeof LinkPreview.Type

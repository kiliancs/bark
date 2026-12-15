/** The IPC channel names. Its own module, so the sandboxed preload can import it without Effect. */
export const Channel = {
	state: "bark:state",
	command: "bark:command",
	sync: "bark:sync",
	ready: "bark:ready",
	/** A tab's page reporting its media (`MediaReport`), from the tabs' preload. */
	media: "bark:media",
	securityKey: "bark:security-key",
	/** Whether a frame has edits, a live capture or Picture in Picture. No form data crosses IPC. */
	frameInUse: "bark:frame-in-use",
	/** The shell asking a tab's page to play, pause or skip (`MediaAction`). */
	mediaAction: "bark:media-action",
	/**
	 * A frame of a tab saying its video left Picture in Picture through the player's back-to-tab button, for
	 * the shell to bring the tab and the window forward. Electron does nothing with the button itself.
	 */
	backToTab: "bark:back-to-tab",
	/** A tab's preload asking to navigate Back or Forward on Backspace / Shift+Backspace. */
	navigateHistory: "bark:navigate-history",
	/** The active profile's browsing history, to the command palette's view while it is open. */
	history: "bark:history",
	/**
	 * An extension's worker or page asking, synchronously, whether a tab is the active one of its window and
	 * which window that is (`TabActivity`), from the extensions' preload.
	 */
	tabActivity: "bark:tab-activity",
	/**
	 * An extension's worker or page calling a `chrome.sidePanel` method (`SIDE_PANEL_METHODS`) with its argument, from `side-panel-preload.ts`;
	 * answered with the call's result, or rejected with why it failed.
	 */
	sidePanel: "bark:side-panel",
	/**
	 * A frame asking synchronously for its tab's effective autoplay policy on commit, and the shell pushing
	 * updates when the global default or site override changes.
	 */
	autoplayPolicy: "bark:autoplay-policy",
	/**
	 * A frame asking synchronously at document-start for adblocker scriptlets (`##+js(...)`) matching its URL.
	 */
	adBlockerScriptlets: "bark:adblocker-scriptlets",
	/**
	 * A frame asking asynchronously which of its page's candidate link URLs are in the profile's history.
	 * Replies with only the visited subset so unrelated history never crosses into a renderer.
	 */
	visitedLinks: "bark:visited-links",
	/** The shell notifying a profile's live frames that its browsing history changed (visit or clear). */
	visitedLinksChanged: "bark:visited-links-changed",
	/**
	 * A frame asking the shell to read a cross-origin stylesheet from the session's cache so `:visited`
	 * rules can be mirrored (Electron's content layer has no `VisitedLinkReader`).
	 */
	visitedStylesheet: "bark:visited-stylesheet",
	/**
	 * A call from an agent's script to one control request (`control/code.ts`), from the hidden page's
	 * preload; it is answered with the request's result or why it failed.
	 */
	codeCall: "bark:code-call",
} as const

/** The `chrome.sidePanel` methods Bark answers, which `side-panel-preload.ts` sends on `Channel.sidePanel`. */
export const SIDE_PANEL_METHODS = [
	"setPanelBehavior",
	"getPanelBehavior",
	"setOptions",
	"getOptions",
	"open",
	"close",
	"getLayout",
] as const
export type SidePanelMethod = (typeof SIDE_PANEL_METHODS)[number]

/** Autoplay policies carried over `Channel.autoplayPolicy` to sandboxed frame preloads without Effect. */
export const AUTOPLAY_POLICY_VALUES = ["Allow", "BlockAudio", "BlockAll"] as const
export type PreloadAutoplayPolicy = (typeof AUTOPLAY_POLICY_VALUES)[number]

export const isAutoplayPolicyValue = (value: unknown): value is PreloadAutoplayPolicy =>
	value === "Allow" || value === "BlockAudio" || value === "BlockAll"

/** What `Channel.tabActivity` answers; a tab Bark does not know is inactive, in window -1. */
export interface TabActivity {
	readonly active: boolean
	readonly windowId: number
}

/** Whether the shell's answer is a `TabActivity`: the preload that asks runs sandboxed, without Schema. */
export const isTabActivity = (value: unknown): value is TabActivity =>
	typeof value === "object" &&
	value !== null &&
	"active" in value &&
	typeof value.active === "boolean" &&
	"windowId" in value &&
	typeof value.windowId === "number"

/** Whether a preload IPC reply is a string. */
export const isString = (value: unknown): value is string => typeof value === "string"

/** Whether a preload IPC reply is an array of strings. */
export const isStringArray = (value: unknown): value is ReadonlyArray<string> =>
	Array.isArray(value) && value.every((entry) => typeof entry === "string")

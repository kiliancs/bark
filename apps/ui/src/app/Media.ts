/**
 * The media players at the sidebar's foot (`App.ts`), as Arc's: one card for each tab off screen that is
 * playing, stacked, with its artwork and controls.
 */
import { type NowPlaying, type ProfileId } from "@bark/protocol"
import { type Glyph, Icon } from "../Icon.ts"
import { SidebarMessage, type SidebarH as H } from "./sidebar-def.ts"

/** `transport` skips tracks, `primary` plays and pauses, `sound` mutes: each has its place in the row. */
const MediaButton = (
	h: H,
	glyph: Glyph,
	label: string,
	message: SidebarMessage,
	role: "transport" | "primary" | "sound" = "transport",
) =>
	h.button
		.class("media-button", role)
		.attrs({ "aria-label": label, title: label })
		.on("click", message)
		.children(Icon(h, glyph))

/** Three bars that bounce on the artwork's corner while the tab plays. */
const MediaBars = (h: H) => h.span.class("media-bars").attr("aria-hidden", "true").children(h.i, h.i, h.i)

const cssUrl = (src: string | null) => (src === null ? "none" : `url(${JSON.stringify(src)})`)

/**
 * The player's picture. The session's artwork fills the tile. Under it is the tab's icon at its own size,
 * on a blur of itself: an icon is a few pixels across and stretched over the tile it would smear, so it is
 * what shows for a page with no artwork, and for one whose artwork does not load.
 */
const MediaArtwork = (h: H, media: NowPlaying) =>
	h.span.class("media-artwork").children(
		h.span
			.class("media-tile")
			.style({ "--art": cssUrl(media.artwork), "--icon": cssUrl(media.favicon) })
			.children(
				media.favicon === null
					? Icon(h, "sound")
					: h.img.class("media-icon").attrs({ src: media.favicon, alt: "", draggable: "false" }),
			),
		media.playing && MediaBars(h),
	)

/**
 * One media player, as Arc's: what a tab off screen is playing, with its artwork, title and site, and its
 * controls: the track buttons together under the card's middle, mute at its edge. Clicking the artwork or
 * the title goes to the tab; the close button, shown on hover, pauses it and hides the player. `depth` is
 * its place in the stack, 0 in front.
 */
const MediaPlayer = (h: H, media: NowPlaying, depth: number) => {
	const id = media.tabId
	const byline = media.artist === "" ? media.site : `${media.artist} · ${media.site}`
	return h.div
		.key(media.tabId)
		.class("media-player", media.playing && "playing", depth > 0 && "behind")
		.style({ "--depth": String(depth) })
		.attrs({ role: "group", "aria-label": media.title })
		.children(
			h.button
				.class("media-close")
				.attrs({ "aria-label": "Close Player", title: "Close Player" })
				.on("click", SidebarMessage.ClickedMediaClose({ id }))
				.children(Icon(h, "close")),
			h.button
				.class("media-open")
				.attr("title", `Go to ${media.title}`)
				.on("click", SidebarMessage.ClickedMediaPlayer({ id }))
				.children(
					MediaArtwork(h, media),
					h.span
						.class("media-text")
						.children(
							h.span.class("media-title").children(media.title),
							h.span.class("media-byline").children(byline),
						),
				),
			h.div
				.class("media-controls")
				.children(
					MediaButton(
						h,
						"previous",
						"Previous Track",
						SidebarMessage.ClickedMediaPrevious({ id }),
					).disabled(!media.canPrevious),
					media.playing
						? MediaButton(
								h,
								"pause-solid",
								"Pause",
								SidebarMessage.ClickedMediaPause({ id }),
								"primary",
							)
						: MediaButton(
								h,
								"play-solid",
								"Play",
								SidebarMessage.ClickedMediaPlay({ id }),
								"primary",
							),
					MediaButton(h, "next", "Next Track", SidebarMessage.ClickedMediaNext({ id })).disabled(
						!media.canNext,
					),
					MediaButton(
						h,
						media.muted ? "muted" : "sound",
						media.muted ? "Unmute" : "Mute",
						SidebarMessage.ClickedMediaSound({ id }),
						"sound",
					),
				),
		)
}

/**
 * The media players at the sidebar's foot: one card per tab off screen with media, the front one on top
 * and the rest peeking out above it. Pointed at or focused, the stack fans out over the tabs so each can
 * be played, paused or gone to.
 */
export const MediaStack = (h: H, players: ReadonlyArray<NowPlaying>, activeProfileId: ProfileId) => {
	const otherProfile = players[0] !== undefined && players[0].profileId !== activeProfileId
	return h.div
		.class("media-stack", players.length > 1 && "stacked", otherProfile && "other-profile")
		.style({ "--count": String(players.length) })
		.attrs({
			role: "group",
			"aria-label": players.length > 1 ? `Now Playing, ${players.length} tabs` : "Now Playing",
			"data-cross-profile": otherProfile ? "true" : undefined,
		})
		.children(players.map((media, depth) => MediaPlayer(h, media, depth)))
}

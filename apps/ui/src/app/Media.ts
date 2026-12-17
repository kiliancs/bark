/**
 * The media players at the sidebar's foot (`App.ts`), after Arc's: one card for each tab off screen that is
 * playing, stacked, with its artwork, where it is in its media, and its controls.
 *
 * Its own component, so the clock that moves the progress bar while something plays redraws the players
 * and nothing else. The shell sends where the media was when the page last said (`NowPlaying.position`);
 * the players count on from there.
 */
import { NowPlaying, ProfileId, ShellCommand, TabId } from "@bark/protocol"
import { Component, Subscription, UiSchema } from "@effect/ui"
import { Clock, Schema, Stream } from "effect"
import { barkScreen } from "../tessera/screen.ts"
import { send, SendShellCommand } from "../SendShellCommand.ts"
import { MediaStackView } from "../tessera/media.ts"

/** How far the skip buttons go, in seconds, for a page with no tracks to skip to. */
const SKIP_SECONDS = 10
/** How long a seek the player asked for is shown before the page says where it went, at most. */
const SEEK_HOLD_MS = 3000

const MediaMessage = UiSchema.TaggedEnum({
	Ticked: { now: Schema.Finite },
	ClickedPlayer: { id: TabId },
	ClickedPlay: { id: TabId },
	ClickedPause: { id: TabId },
	ClickedPrevious: { id: TabId },
	ClickedNext: { id: TabId },
	ClickedSkip: { id: TabId, by: Schema.Finite },
	Scrubbed: { id: TabId, percent: Schema.Finite },
	ClickedSound: { id: TabId },
	ClickedPictureInPicture: { id: TabId },
	ClickedClose: { id: TabId },
})

const Seek = Schema.Struct({ id: TabId, position: Schema.Finite, at: Schema.Finite })

const MediaModel = Schema.Struct({
	/** The time of the last tick, in milliseconds since the epoch: `0` until the first. */
	now: Schema.Finite,
	/** The seek the player last asked for, shown until the page reports from after it. */
	seek: Schema.NullOr(Seek),
})
type MediaModel = typeof MediaModel.Type

const MediaProps = Schema.Struct({
	players: Schema.Array(NowPlaying),
	activeProfileId: Schema.optionalKey(ProfileId),
	/** Whether the player offers Picture in Picture: Bark can float a video here, and the sidebar has room. */
	pictureInPicture: Schema.Boolean,
})

const MediaDef = barkScreen({
	name: "MediaPlayers",
	props: MediaProps,
	model: MediaModel,
	message: MediaMessage,
})

/** Where the media is at `now`: where the page said, moved on at its rate while it plays. */
export const positionAt = (media: NowPlaying, now: number) => {
	const moved = media.playing && now > media.positionAt ? ((now - media.positionAt) / 1000) * media.rate : 0
	const position = Math.max(0, media.position + moved)
	return media.duration === null ? position : Math.min(position, media.duration)
}

/** Where the player shows the media: the seek it asked for until the page says where it went. */
const shownPosition = (media: NowPlaying, model: MediaModel) => {
	const { seek } = model
	if (
		seek !== null &&
		seek.id === media.tabId &&
		media.positionAt <= seek.at &&
		model.now - seek.at < SEEK_HOLD_MS
	)
		return seek.position
	return positionAt(media, model.now)
}

/** `1:05`, or `1:02:05` past an hour, as a player counts. */
export const clockTime = (seconds: number) => {
	const whole = Math.max(0, Math.floor(seconds))
	const pad = (value: number) => String(value).padStart(2, "0")
	const minutes = Math.floor(whole / 60)
	return minutes >= 60
		? `${Math.floor(minutes / 60)}:${pad(minutes % 60)}:${pad(whole % 60)}`
		: `${minutes}:${pad(whole % 60)}`
}

const control = (id: TabId, action: "Play" | "Pause" | "PreviousTrack" | "NextTrack") =>
	send(ShellCommand.cases.ControlMedia.make({ id, action }))

/**
 * The media players at the sidebar's foot: one card per tab off screen with media, the front one on top
 * and the rest peeking out above it. Pointed at or focused, the stack fans out over the tabs so each can
 * be played, paused or gone to.
 */
const MediaPlayersNoDeps = MediaDef.make({
	init: () => ({ now: 0, seek: null }),
	update: {
		Ticked: ($, { now }) => $.evolve({ now }),
		ClickedPlayer: ($, { id }) => $.run(send(ShellCommand.cases.SelectTab.make({ id }))),
		ClickedPlay: ($, { id }) => $.run(control(id, "Play")),
		ClickedPause: ($, { id }) => $.run(control(id, "Pause")),
		ClickedPrevious: ($, { id }) => $.run(control(id, "PreviousTrack")),
		ClickedNext: ($, { id }) => $.run(control(id, "NextTrack")),
		ClickedSkip: ($, { id, by }) => {
			const media = $.props.players.find((each) => each.tabId === id)
			if (media === undefined || media.duration === null) return $.model
			const position = Math.min(media.duration, Math.max(0, shownPosition(media, $.model) + by))
			return $.evolve({ seek: { id, position, at: $.model.now } }).run(
				send(ShellCommand.cases.SeekMedia.make({ id, position })),
			)
		},
		Scrubbed: ($, { id, percent }) => {
			const media = $.props.players.find((each) => each.tabId === id)
			if (media === undefined || media.duration === null) return $.model
			const position = (Math.min(100, Math.max(0, percent)) / 100) * media.duration
			return $.evolve({ seek: { id, position, at: $.model.now } }).run(
				send(ShellCommand.cases.SeekMedia.make({ id, position })),
			)
		},
		ClickedSound: ($, { id }) => $.run(send(ShellCommand.cases.ToggleTabMuted.make({ id }))),
		ClickedPictureInPicture: ($, { id }) =>
			$.run(send(ShellCommand.cases.PictureInPictureMedia.make({ id }))),
		ClickedClose: ($, { id }) => $.run(send(ShellCommand.cases.DismissMedia.make({ id }))),
	},
	// The clock runs only while a player's bar is moving.
	subscriptions: ({ props }) => [
		props.players.some((media) => media.playing && media.duration !== null) &&
			Subscription.make(
				"clock",
				Stream.tick("1 second").pipe(
					Stream.mapEffect(() => Clock.currentTimeMillis),
					Stream.map((now) => MediaMessage.Ticked({ now })),
				),
			),
	],
	view: (h, model) => {
		const { players, activeProfileId } = h.props
		const crossProfile =
			activeProfileId !== undefined &&
			players[0]?.profileId !== undefined &&
			players[0].profileId !== activeProfileId
		return h
			.extension(MediaStackView, {
				crossProfile,
				players: players.map((media, depth) => {
					const byline = media.artist === "" ? media.site : `${media.artist} · ${media.site}`
					const seekable = media.duration !== null
					const otherProfile =
						activeProfileId !== undefined &&
						media.profileId !== undefined &&
						media.profileId !== activeProfileId
					const timeline =
						media.duration === null
							? media.playing && media.positionAt > 0
								? { _tag: "Live" as const }
								: { _tag: "None" as const }
							: (() => {
									const position = shownPosition(media, model)
									const percent = media.duration > 0 ? (position / media.duration) * 100 : 0
									return {
										_tag: "Seekable" as const,
										elapsed: clockTime(position),
										remaining: `-${clockTime(media.duration - position)}`,
										percent: percent.toFixed(2),
										valueText: `${clockTime(position)} of ${clockTime(media.duration)}`,
									}
								})()
					return {
						id: media.tabId,
						title: media.title,
						byline,
						playing: media.playing,
						behind: depth > 0,
						video: media.video,
						muted: media.muted,
						favicon: media.favicon,
						artwork: media.artwork,
						timeline,
						showPip: h.props.pictureInPicture && media.video,
						skips: !media.canPrevious && !media.canNext && seekable,
						skipSeconds: SKIP_SECONDS,
						canPrevious: media.canPrevious,
						canNext: media.canNext,
						otherProfile,
					}
				}),
			})
			.on("open", ({ id }) => MediaMessage.ClickedPlayer({ id: TabId.make(id) }))
			.on("close", ({ id }) => MediaMessage.ClickedClose({ id: TabId.make(id) }))
			.on("play", ({ id }) => MediaMessage.ClickedPlay({ id: TabId.make(id) }))
			.on("pause", ({ id }) => MediaMessage.ClickedPause({ id: TabId.make(id) }))
			.on("previous", ({ id }) => MediaMessage.ClickedPrevious({ id: TabId.make(id) }))
			.on("next", ({ id }) => MediaMessage.ClickedNext({ id: TabId.make(id) }))
			.on("skip", ({ id, by }) => MediaMessage.ClickedSkip({ id: TabId.make(id), by }))
			.on("scrub", ({ id, percent }) => MediaMessage.Scrubbed({ id: TabId.make(id), percent }))
			.on("sound", ({ id }) => MediaMessage.ClickedSound({ id: TabId.make(id) }))
			.on("pip", ({ id }) => MediaMessage.ClickedPictureInPicture({ id: TabId.make(id) }))
	},
})

export const MediaPlayers = MediaPlayersNoDeps.pipe(Component.provide(SendShellCommand.layer))

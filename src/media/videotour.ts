/**
 * Video tour controller. Manages playback and camera animation for video tours
 * defined by a timeline of view rectangles and durations.
 * @author Marcel Duin <marcel@micr.io>
 */

import type { Models } from '$types/models'
import type { HTMLMicrioElement } from '$core/element'
import type { MicrioImage } from '$core/image'

import { get } from '$core/store'
import { toCenterJSON } from '$utils/math'
import { easeInOut } from '$render/easing'
import { createMachine, type Machine } from '$core/machine'
import {
	reduceVideoTour,
	videoTourInitial,
	type VideoTourContext,
	type VideoTourEvent,
	type VideoTourState,
} from './videotour-state'

/** Active owners of `data-video-tour-active` per viewer, so an outgoing teardown cannot clear another owner's flag. */
const activeVideoTours = new WeakMap<HTMLMicrioElement, Set<object>>()

/**
 * Registers or releases an owner of `data-video-tour-active` on `micrio`.
 * @internal
 */
export function setVideoTourActive(micrio: HTMLMicrioElement, owner: object, active: boolean): void {
	let owners = activeVideoTours.get(micrio)
	if (active) {
		if (!owners) {
			owners = new Set()
			activeVideoTours.set(micrio, owners)
		}
		owners.add(owner)
		micrio.dataset.videoTourActive = ''
	} else if (owners) {
		owners.delete(owner)
		if (owners.size === 0) {
			activeVideoTours.delete(micrio)
			delete micrio.dataset.videoTourActive
		}
	}
}

/**
 * Internal representation of a segment in a video tour timeline.
 * @internal
 */
interface VideoTourSegment {
	/** Duration of the camera animation for this segment (ms). */
	duration: number
	/** Duration to pause at the end of this segment's animation (ms). */
	pauseDuration: number
	/** Start time of this segment's animation (ms). */
	start: number
	/** Target camera view for this segment. */
	view: Models.Camera.View
}

/**
 * Controls the playback of a video tour, animating the camera according
 * to a predefined timeline and synchronizing with associated audio/video media.
 * Instances are typically created and managed internally.
 */
export class VideoTourInstance {
	/** The parsed timeline segments derived from the tour data. @internal */
	#timeline: VideoTourSegment[] = []
	/** Timeout ID for scheduling the next step or pause. @internal */
	#_to: ReturnType<typeof setTimeout> | undefined
	/** Flag indicating if user interaction events should be disabled during playback. @internal */
	#unhookEvents = false
	/** The language-specific content data for the tour. @internal */
	#content: Models.ImageData.VideoTourCultureData
	/** Reference to the main HTMLMicrioElement. @internal */
	#micrio: HTMLMicrioElement
	/** Reference to the parent MicrioImage. @internal */
	#image: MicrioImage
	/** The tour data object. @internal */
	#data: Models.ImageData.VideoTour
	/** The clock/segment state is owned by one reducer. @internal */
	#ctx: VideoTourContext
	#machine: Machine<VideoTourState, VideoTourEvent>

	/** Index of the currently active or upcoming segment. @internal */
	get #currentIndex(): number | undefined {
		const { segment } = this.#machine.$state
		return segment >= 0 ? segment : undefined
	}

	/** Clock origin while playing; undefined when no clock is running. @internal */
	get #startedAt(): number | undefined {
		const { startedAt } = this.#machine.$state
		return startedAt > 0 ? startedAt : undefined
	}

	/** Frozen clock offset while paused. @internal */
	get #pausedAt(): number | undefined {
		const { pausedAt } = this.#machine.$state
		return pausedAt > 0 ? pausedAt : undefined
	}

	/** Whether the tour is actively playing. @internal */
	get #playing(): boolean {
		return this.#machine.$state.phase === 'playing'
	}

	/** Whether the tour is paused (or idle/ended). @internal */
	get #_paused(): boolean {
		return this.#machine.$state.phase !== 'playing'
	}

	/** Whether the last seek started from a paused state. @internal */
	get #wasPaused(): boolean {
		return this.#machine.$state.phase === 'paused'
	}

	/**
	 * Creates a VideoTourInstance.
	 * @param image The parent {@link MicrioImage} instance.
	 * @param data The {@link Models.ImageData.VideoTour} data object.
	 */
	constructor(image: MicrioImage, data: Models.ImageData.VideoTour) {
		this.#image = image
		this.#data = data
		this.#micrio = image.engine.micrio
		const content = data.i18n?.[get(this.#micrio._lang)]
		if (!content) {
			throw new Error('No valid content for video tour!')
		}
		this.#content = content
		this.#ctx = { duration: content.duration }
		this.#machine = createMachine({
			initial: videoTourInitial,
			context: this.#ctx,
			reduce: reduceVideoTour,
		})
		this.#unhookEvents = !data.keepInteraction && this.#micrio.events.$enabled
		data.instance = this
		this.read()
		this.#micrio.events._dispatch('videotour-start', this.#data)
	}

	/** Cleans up the tour instance, stops animations, and re-hooks events if necessary. */
	destroy(): void {
		if (this.#unhookEvents) {
			this.#micrio.events.enabled.set(true)
		}
		this.#deactivateEvents()
		setVideoTourActive(this.#micrio, this, false)
		clearTimeout(this.#_to)
		if (this.#playing) {
			this.#image.camera.stop()
		}
		this.#micrio.events._dispatch('videotour-stop', this.#data)
		this.#machine.send({ type: 'destroy' })
		this.#data.instance = undefined
	}

	/** Parses the raw timeline data from the tour content into the internal `timeline` array. */
	read(): void {
		const { timeline } = this.#content
		this.#timeline = []
		for (let i = 0; i < timeline.length; i++) {
			const p = timeline[i - 1],
				s = timeline[i]
			const start = p !== undefined ? p.end : 0
			this.#timeline.push({
				view: s.rect,
				start: start * 1000,
				duration: (s.start - start) * 1000,
				pauseDuration: (s.end - s.start) * 1000,
			})
		}
		this.#initEvents()
		if (this.#startedAt && !this.#playing) {
			this.progress = this.currentTime
		}
	}

	/** Initializes event data by clamping end times to duration. @internal */
	#initEvents(): void {
		const { events } = this.#content
		if (!events?.length) {
			return
		}
		const { duration } = this
		for (const e of events) {
			e.start = e.start || 0
			e.end = Math.min(e.end || 0, duration)
		}
	}

	/** Deactivates any currently active events, dispatching a final `tour-event`. @internal */
	#deactivateEvents(): void {
		const { events } = this.#content
		if (!events?.length) {
			return
		}
		for (const e of events) {
			if (e.active) {
				e.active = false
				this.#micrio.events._dispatch('tour-event', { ...e })
			}
		}
	}

	/**
	 * Checks all tour events against the given time and dispatches `tour-event`
	 * when an event becomes active or inactive.
	 * Called externally during playback (e.g. from MicrioMedia time updates).
	 */
	updateEvents(time: number): void {
		const { events } = this.#content
		if (!events?.length) {
			return
		}
		for (const e of events) {
			const active = e.start <= time && e.end >= time
			if (active !== Boolean(e.active)) {
				e.active = active
				this.#micrio.events._dispatch('tour-event', { ...e })
			}
		}
	}

	/** Getter for the total duration of the tour in seconds. */
	get duration(): number {
		return this.#content.duration
	}
	/** Setter for the total duration (updates internal content and state machine context). */
	set duration(v: number) {
		this.#content.duration = v
		this.#ctx.duration = v
	}
	/** Getter for the current paused state. */
	get paused(): boolean {
		return this.#_paused
	}
	/** Getter indicating if the tour has ended. */
	get ended(): boolean {
		return this.currentTime >= this.duration
	}
	/** Getter for the current playback time in seconds. */
	get currentTime(): number {
		if (this.#machine.$state.phase === 'ended') {
			return this.duration
		}
		return (this.#pausedAt ?? (this.#startedAt ? Date.now() - this.#startedAt : 0)) / 1000
	}
	/** Setter for the current playback time (seeks to the corresponding progress). */
	set currentTime(v: number) {
		this.#setProgress(v / this.#content.duration)
	}
	/** Getter for the current progress percentage (0-1). */
	get progress(): number {
		return this.currentTime / this.#content.duration
	}
	/** Setter for the current progress percentage (seeks to that point). */
	set progress(v: number) {
		this.#setProgress(v)
	}

	/** Starts or resumes tour playback. */
	play(): void {
		// A finished tour always starts over, paused or still running.
		if (this.ended) {
			this.#rewind()
		}
		// Re-read after the rewind: the previous phase may have been `playing` at the end.
		const state = this.#machine.$state

		this.#startedPlaying()

		if (state.phase === 'paused') {
			this.#machine.send({ type: 'play', now: Date.now() })
			this.#gotoTime(state.pausedAt)
		} else if (state.phase !== 'playing') {
			this.#machine.send({ type: 'play', now: Date.now() })
			this.#gotoStep(0, 0)
		}
	}

	/** Pauses the tour playback. */
	pause(): void {
		// `#currentIndex` is not a precondition: a timeline whose first segment never
		// arrives leaves it undefined, and that tour still has to be pauseable (and its
		// interaction lock released).
		if (this.#_paused || this.#startedAt === undefined) {
			return
		}
		const wasEnded = this.ended
		this.#machine.send({ type: 'pause', now: Date.now() })
		this.#stoppedPlaying()
		clearTimeout(this.#_to)
		if (this.#currentIndex !== undefined && this.#currentIndex >= 0) {
			this.#image.camera.stop()
		}
		if (wasEnded) {
			this.#reset()
		}
	}

	/** Forgets the playback clock so the next play starts from the beginning. @internal */
	#rewind(): void {
		this.#machine.send({ type: 'rewind' })
	}

	/** Resets the tour state after ending or stopping. @internal */
	#reset(): void {
		this.#stoppedPlaying()
		// The clock has to be cleared before `read()`, which otherwise restores the ended
		// position while `#startedAt` survives and skips the replay's camera.
		this.#rewind()
		this.read()
	}

	/**
	 * Navigates the camera animation to a specific timeline step.
	 * Schedules the animation start based on the step's start time.
	 * @internal
	 * @param index The index of the target timeline segment.
	 * @param perc Optional starting progress percentage for the animation (0-1).
	 */
	#gotoStep(index: number, perc?: number): void {
		if (this.#startedAt === undefined) {
			return
		}
		clearTimeout(this.#_to)

		if (this.#timeline[index] === undefined) {
			if (!this.paused || !this.#wasPaused) {
				const remaining = Math.max(0, Math.round(this.duration * 1000 - (Date.now() - this.#startedAt)))
				if (remaining > 0) {
					this.#_to = setTimeout(() => {
						this.pause()
					}, remaining)
				}
			}
			return
		}

		const step = this.#timeline[index]
		const diff = Math.round(step.start - (Date.now() - this.#startedAt))
		this.#machine.send({ type: 'segment', index })
		this.#image.camera.stop()

		if (diff > 0) {
			if (!this.#_paused) {
				this.#_to = setTimeout(() => {
					this.#startAni(perc)
				}, diff)
			}
		} else {
			this.#startAni(perc)
		}
	}

	/** Schedules navigation to the next step after the current step's pause duration. @internal */
	#nextStep(): void {
		if (this.#currentIndex !== undefined) {
			this.#gotoStep(this.#currentIndex + 1)
		}
	}

	/**
	 * Starts the camera animation for the current step.
	 * @internal
	 * @param perc Optional starting progress percentage for the animation (0-1).
	 */
	#startAni(perc = 0): void {
		if (this.#currentIndex === undefined || Number.isNaN(perc)) {
			return
		}
		const step = this.#timeline[this.#currentIndex]
		if (step === undefined) {
			return
		}

		const prevStep = this.#timeline[this.#currentIndex - 1]
		const prevView: Models.Camera.View | undefined = prevStep?.view

		if (this.#wasPaused && prevView !== undefined) {
			const p = easeInOut.get(perc)
			const pv = toCenterJSON(prevView)
			const nv = toCenterJSON(step.view)
			this.#image.camera.setView(
				[
					pv.centerX * (1 - p) + nv.centerX * p - (pv.width * (1 - p) + nv.width * p) / 2,
					pv.centerY * (1 - p) + nv.centerY * p - (pv.height * (1 - p) + nv.height * p) / 2,
					pv.width * (1 - p) + nv.width * p,
					pv.height * (1 - p) + nv.height * p,
				],
				{ noLimit: true },
			)
			this.#nextStep()
		} else {
			this.#image.camera
				.flyToView(step.view, {
					duration: step.duration,
					progress: perc,
					prevView,
				})
				.then(() => {
					if (this.#currentIndex !== undefined && step === this.#timeline[this.#currentIndex]) {
						this.#nextStep()
					}
				})
				.catch(() => {})
		}
	}

	/** Sets playing state attributes and dispatches events. @internal */
	#startedPlaying(): void {
		setVideoTourActive(this.#micrio, this, true)
		this.#micrio.events._dispatch('videotour-play')
		if (this.#unhookEvents) {
			this.#micrio.events.enabled.set(false)
		}
	}

	/** Clears playing state attributes and dispatches events. @internal */
	#stoppedPlaying(): void {
		this.#micrio.events._dispatch('videotour-pause')
		if (this.#unhookEvents) {
			this.#micrio.events.enabled.set(true)
		}
	}

	/**
	 * Seeks the tour to a specific progress percentage.
	 * @param perc The target progress (0-1).
	 */
	#setProgress(perc: number): void {
		perc = Math.max(0, Math.min(1, perc))
		const wasPaused = this.paused || !this.#playing
		this.pause()

		if (!wasPaused) {
			this.#startedPlaying()
		}

		const newTime = this.duration * perc * 1000
		this.#machine.send({ type: 'seek', ms: newTime, now: Date.now(), resume: !wasPaused })
		this.#gotoTime(newTime)
	}

	/**
	 * Seeks the tour playback to a specific timestamp (in milliseconds).
	 * Finds the correct timeline segment and starts the animation from the calculated progress.
	 * @internal
	 * @param ms The target timestamp in milliseconds.
	 */
	#gotoTime(ms: number): void {
		let seg: VideoTourSegment | undefined
		let i = 0
		for (; i < this.#timeline.length && this.#timeline[i].start <= ms; i++) {
			seg = this.#timeline[i]
		}

		if (!seg) {
			if (this.#timeline.length > 0) {
				this.#image.camera.stop()
			}
			if (!this.paused) {
				this.#gotoStep(0)
			}
			this.updateEvents(ms / 1000)
			return
		}

		this.#image.camera.stop()
		const perc = seg.duration > 0 ? (ms - seg.start) / seg.duration : 0

		if (perc > 1) {
			this.#gotoStep(i)
			if (seg.view !== undefined) {
				this.#image.camera.setView(seg.view, { noLimit: true })
			}
		} else {
			if (i > 1) {
				this.#image.camera.setView(this.#timeline[i - 2].view, { noLimit: true })
			}
			this.#gotoStep(i - 1, perc)
		}

		this.updateEvents(ms / 1000)
	}
}

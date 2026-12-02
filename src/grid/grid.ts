import type { Models } from '$types/models'
import type { HTMLMicrioElement } from '$core/element'

import { MicrioImage } from '$core/image'
import { get, writable, type Unsubscriber, type Writable, tick } from '$core/store'
import { Frame } from '$core/frame'
import type { Gallery } from '$gallery/controller'
import { MicrioElement } from '$core/component'
import type { GridActionType } from './actions'
import { getEasing } from '$render/easing'
import { createElement, sleep } from '$utils/dom'
import { pointInArea } from '$utils/math'

import { getCols } from './format'
import { hookGridKeys } from './keyboard'
import '$ui/button'
import {
	getInFromIdSources,
	inFromIdTimeout,
	OPACITY_VISIBLE,
	setupBehindTransition,
	setupInFromIdTransition,
	transition,
} from './transitions'
import { handleAction, createTourEventHandler } from './action-handlers'
import { executeGridEffect, isGridEffect } from './effects'
import './grid.css'

/** Props injected into a `<micrio-grid>` element by the gallery controller. */
interface GridProps {
	micrio: HTMLMicrioElement
	image: MicrioImage
	gallery: Gallery
}

/** The main Grid controller that arranges {@link MicrioImage} instances into a CSS grid layout. */
export class Grid extends MicrioElement<GridProps> {
	/** The custom element tag name. @internal */
	static tag = 'micrio-grid'

	/** @internal */
	readonly _images: MicrioImage[] = []
	/** @internal */
	readonly _imageMap = new Map<string, MicrioImage>()

	/** All {@link MicrioImage} instances managed by this grid. */
	get images(): readonly MicrioImage[] {
		return this._images
	}

	/** Currently displayed {@link MicrioImage} tiles in the active grid layout. */
	get currentImages(): readonly MicrioImage[] {
		return this._current
	}

	/** Get a grid {@link MicrioImage} instance by its image ID, if it is part of this grid. */
	getImage(id: string): MicrioImage | undefined {
		return this._imageMap.get(id)
	}

	/**
	 * Dynamically registers a new image bundle into this live grid without tearing down WebGL.
	 * Idempotent: returns the existing {@link MicrioImage} if `bundle.id` is already tracked.
	 */
	addImage(bundle: Models.ImageBundle.BundleImage): MicrioImage {
		const id = bundle.id || bundle.info.id
		const existing = this._imageMap.get(id)
		if (existing) {
			return existing
		}
		const imageSettings: Partial<Models.ImageInfo.Settings> = {
			...(this.#gallery._config.settings as Partial<Models.ImageInfo.Settings> | undefined),
			...bundle.settings,
		}
		const img = new MicrioImage(
			this.micrio._engine,
			{
				id,
				info: { ...bundle.info, id },
				settings: imageSettings,
				data: bundle.data,
			},
			{ area: [this._images.length, 0, 1, 1] },
		)
		this.#gallery._images.push(img)
		this.#trackImage(img)
		return img
	}

	/** @internal */
	_current: MicrioImage[] = []

	/** The full current layout as passed to `set()`, including empty placeholder cells */
	#currentLayout: Models.Grid.GridEntry[] = []

	/** Live override for named album Grid Effects (updated at runtime by the editor via `setEffects`). */
	#customEffects: Models.Grid.GridEffect[] | undefined

	/** Monotonic run token used to cancel an in-flight multi-step `runEffect()` when superseded. */
	#effectRunId = 0

	/** Tracks the currently open marker if it declared a `gridEffectOnClose` action. */
	#markerWithCloseEffect: Models.ImageData.Marker | undefined

	/** All named {@link Models.Grid.GridEffect} definitions available on this grid. */
	get effects(): readonly Models.Grid.GridEffect[] {
		return this.#customEffects ?? this.image?.$settings?.grid?.effects ?? this.#gallery?._config.grid?.effects ?? []
	}

	/** Replace the live list of named {@link Models.Grid.GridEffect} definitions without rebuilding WebGL. */
	setEffects(effects: Models.Grid.GridEffect[]): void {
		this.#customEffects = effects
	}

	/** Returns the current grid layout entries (including empty placeholders). */
	getLayout(): readonly Models.Grid.GridEntry[] {
		return this.#currentLayout
	}

	/** Explicit `z` overrides per image id, kept until another entry sets one or the image leaves the layout */
	#zOverrides = new Map<string, number>()

	/** Transition-only tiers applied by `in-from-id`, as image id -> the `zIndex` it was given */
	#transitionZ = new Map<string, number>()

	/** @internal */
	_buttons = new Map<string, HTMLButtonElement>()

	/** Placeholder tiles for empty grid entries. @internal */
	#emptyTiles: HTMLButtonElement[] = []

	/** @internal */
	_clickable: 'focus' | 'zoom' | false = false
	/** @internal */
	_panZoom: 'cells' | 'grid' = 'grid'

	/** @internal */
	readonly _focussed: Writable<MicrioImage | undefined> = writable()
	/** The currently focussed (single-view) image, if any. */
	get $focussed(): MicrioImage | undefined {
		return get(this._focussed)
	}
	/** @internal */
	readonly _markersShown: Writable<MicrioImage[]> = writable<MicrioImage[]>([])

	#history: Models.Grid.GridHistory[] = []

	/** True when the grid has navigated away from its initial layout. @internal */
	get _hasHistory(): boolean {
		return this.#history.length > 0
	}

	/** @internal */
	_aniDurationIn = 1
	#aniDurationOut = 0.5
	#transitionDelay = 0.5

	/** @internal */
	_nextCrossFadeDuration: number | undefined
	#isHorizontal = false
	/** The explicit `columns` option of the current layout, if any */
	#currentColumns: number | undefined
	/** The `cover` option of the current layout, if any */
	#currentCover: boolean | undefined
	/** The `scale` option of the current layout, if any */
	#currentScale: number | undefined
	/** Last measured `<micr-io>` host dimensions `[w, h]` for resize detection */
	#lastHostSize: [number, number] | undefined
	readonly #cellSizes = new Map<string, [number, number?]>()

	/** @internal */
	_lastAction: string | undefined
	#viewUnsub: Unsubscriber | undefined
	/** @internal */
	#_to: ReturnType<typeof setTimeout> | undefined
	/** @internal */
	#_fadeTo: ReturnType<typeof setTimeout> | undefined
	#setId = 0
	#timingFunction: Models.Camera.TimingFunction = 'ease'
	#closeBtn!: HTMLElement
	#resetBtn!: HTMLElement
	#syncNavButtons: (() => void) | undefined

	/** @internal */
	static _handlingKeys = false

	/** The parent `<micrio-*>` element this grid is bound to. */
	micrio!: HTMLMicrioElement
	/** The main {@link MicrioImage} that serves as the grid viewport. */
	image!: MicrioImage
	#gallery!: Gallery

	#inited = false

	/** @internal */
	_onMount() {
		if (this.#inited) {
			return
		}
		const { micrio, image, gallery } = this._props
		if (micrio === undefined || image === undefined || gallery === undefined) {
			return
		}
		this.#inited = true
		this.micrio = micrio
		this.image = image
		this.#gallery = gallery
		for (const img of this.#gallery._images) {
			this.#trackImage(img)
		}

		const g = this.image.$settings?.grid
		this._clickable = g?.clickable === 'focus' || g?.clickable === 'zoom' ? g.clickable : false
		this._panZoom = g?.panZoom === 'cells' ? 'cells' : 'grid'
		if (this._clickable !== false && this.image.$settings.hookKeys) {
			this._addCleanup(hookGridKeys(this))
		}
		if (g?.transitionDuration !== undefined) {
			this._aniDurationIn = this.#aniDurationOut = g.transitionDuration
		}
		if (g?.transitionDurationOut !== undefined) {
			this.#aniDurationOut = g.transitionDurationOut
		}

		// Hook before the first layout: a serial tour can pause while `set()` is still
		// awaiting its transition, and an event listener installed afterwards drops it.
		this.#hook()
		const initialFocus = g?.initialFocusId ? this._imageMap.get(g.initialFocusId) : undefined
		const startEffectId = g?.startEffectId ?? this.#gallery._config.grid?.startEffectId
		const startEffect = startEffectId ? this.effects.find((e) => e.id === startEffectId) : undefined
		if (initialFocus) {
			this._focussed.set(initialFocus)
			this._markersShown.set([initialFocus])
			this.set([{ id: initialFocus.id, size: [1], area: [0, 0, 1, 1] }], {
				noBlur: true,
				noHistory: true,
				cover: this.image.$settings?.initType === 'cover',
				duration: 0,
			})
				.then(() => {
					if (initialFocus.canvas) {
						initialFocus.canvas.zIndex = Math.max(this.#zOverrides.get(initialFocus.id) ?? 3, 3)
					}
					this.#removeGrid()
					this.micrio.current.set(initialFocus)
					this.micrio.events._dispatch('grid-load')
				})
				.catch(() => {})
		} else if (startEffect) {
			const firstType = startEffect.steps[0]?.type
			const needsSeed = firstType === 'flyTo' || firstType === 'resize' || firstType === 'back'
			const runStart = async () => {
				if (needsSeed) {
					await this.set(this.#galleryGridImages, {
						cover: this.image.$settings?.initType === 'cover',
						duration: 0,
						noHistory: true,
					})
				}
				await this.runEffect(startEffect, { instant: true })
				this.micrio.events._dispatch('grid-load')
			}
			runStart().catch(() => {})
		} else {
			this.set(this.#galleryGridImages, {
				cover: this.image.$settings?.initType === 'cover',
				duration: 0,
			})
				.then(() => {
					this.micrio.events._dispatch('grid-load')
				})
				// A layout animation started during load is aborted by the next `set()`/teardown;
				// that rejection is expected, so it must not surface as an unhandled one.
				.catch(() => {})
		}

		this.#closeBtn = createElement('micrio-button', {
			setProps: { type: 'close', onclick: () => this.back(), title: 'Close' },
		})
		this.#resetBtn = createElement('micrio-button', {
			className: 'grid-reset',
			setProps: {
				type: 'close',
				onclick: () => {
					void this.reset().catch(() => {})
				},
				title: 'Reset grid',
			},
		})
		this._addCleanup(() => {
			this.#closeBtn.remove()
			this.#resetBtn.remove()
			this.#syncNavButtons = undefined
		})
		if (!g?.noCloseButton) {
			const syncCloseBtn = () => {
				const editMode = get(this.micrio.editMode)
				if (this.$focussed && !editMode) {
					this.#resetBtn.remove()
					this.append(this.#closeBtn)
				} else {
					this.#closeBtn.remove()
					const isSubLayout =
						!this.$focussed &&
						this.#history.length > 0 &&
						this._current.length > 1 &&
						this._current.length < this._images.length
					if (
						isSubLayout &&
						!editMode &&
						this.micrio.state.$tour === undefined &&
						get(this.micrio.state.popover) === undefined
					) {
						this.parentElement?.append(this.#resetBtn)
					} else {
						this.#resetBtn.remove()
					}
				}
			}
			this.#syncNavButtons = syncCloseBtn
			this._addCleanup(this._focussed.subscribe(syncCloseBtn))
			this._addCleanup(this.micrio.editMode.subscribe(syncCloseBtn))
			this._addCleanup(this.micrio.state.tour.subscribe(syncCloseBtn))
			this._addCleanup(this.micrio.state.popover.subscribe(syncCloseBtn))
		}

		this.micrio.events._dispatch('grid-init', this)
	}

	/** @internal */
	_onDestroy() {
		// Bump the set id so an in-flight `in-from-id` readiness gate stops polling
		// and never starts its deferred camera animations on the torn-down grid.
		this.#inited = false
		this.#setId++
		this.#effectRunId++
		this.#markerWithCloseEffect = undefined
		this.#clearTimeouts()
		// A serial tour pauses every grid camera; leaving the grid must not leave them paused.
		for (const i of this._images) {
			i.camera.resume()
		}
		this.#viewUnsub?.()
		this.#viewUnsub = undefined
		if (this.#_tourEventHandler) {
			this.micrio.removeEventListener('tour-event', this.#_tourEventHandler)
		}
		if (this.#onSerialPause) {
			this.micrio.removeEventListener('serialtour-pause', this.#onSerialPause)
		}
		if (this.#onSerialPlay) {
			this.micrio.removeEventListener('serialtour-play', this.#onSerialPlay)
		}
	}

	#onSerialPause?: () => void
	#onSerialPlay?: () => void

	#hook() {
		// Every subscription here runs `#placeGrid`/`#removeGrid` or a marker's `gridAction` on
		// this grid, so they have to go with it: a removed grid would otherwise keep resizing
		// tiles, starting camera animations and scheduling timeouts on torn-down images.
		this._addCleanup(
			this.micrio.state.marker.subscribe((m) => {
				if (get(this.micrio.editMode)) {
					return
				}
				if (m && typeof m !== 'string') {
					const d = m.data?._meta
					const gridEffect = m.data?.gridEffect
					const onClose = m.data?.gridEffectOnClose
					this.#markerWithCloseEffect = onClose === 'back' || onClose === 'reset' ? m : undefined

					if (gridEffect !== undefined) {
						const sourceImageId =
							this._images.find((i) => i.$data?.markers?.some((n) => n === m || n.id === m.id))?.id ??
							this.$focussed?.id
						void tick().then(() => {
							if (get(this.micrio.editMode)) {
								return
							}
							this.runEffect(gridEffect, {
								sourceImageId,
								sourceMarkerId: m.id,
								focusTransition: m.data?.gridTourTransition,
							}).catch(() => {})
						})
						return
					}

					const gs = d?.gridSize
					if (gs !== undefined && gs !== '' && gs !== 0) {
						// Resize the tile of the image carrying the marker. `enlarge` takes an
						// index into the *current* layout, and the resize happens before the
						// deferred `gridAction` below, so an action-carrying marker ends up with
						// the action's layout (the resize is a one-shot at marker open, not
						// something restored when the marker closes).
						const micId = this._images.find((i) => i.$data?.markers?.find((n) => n === m))?.id
						const idx = this._current.findIndex((i) => i.id === micId)
						const s: [number, number] =
							typeof gs === 'number' ? [gs, gs] : [Number(gs.split(',')[0]), Number(gs.split(',')[1])]
						// `"abc"` and the like parse to NaN, and `enlarge` would write a `span NaN`
						// grid area: only a positive integer span is a size.
						if (idx >= 0 && s.every((n) => Number.isInteger(n) && n > 0)) {
							this.enlarge(idx, s[0], s[1]).catch(() => {})
						}
					}
					void tick().then(() => {
						const a = d?.gridAction?.split('|')
						const name = a?.[0]
						if (a?.length && typeof name === 'string') {
							a.shift()
							// The opened marker's `gridTourTransition` is the transition that action's
							// focus should use when it lands on a single image
							this.action(name, a.join('|'), undefined, m.data?.gridTourTransition)
						}
					})
				} else if (m === undefined && this.#markerWithCloseEffect !== undefined) {
					const onClose = this.#markerWithCloseEffect.data?.gridEffectOnClose
					this.#markerWithCloseEffect = undefined
					if (onClose === 'back') {
						this.back().catch(() => {})
					} else if (onClose === 'reset') {
						this.reset().catch(() => {})
					}
				}
			}),
		)

		if (this._clickable !== false) {
			this.addEventListener('click', (e) => {
				if (get(this.micrio.editMode)) {
					return
				}
				const { target } = e
				this._clickCell(target instanceof HTMLElement ? target.dataset.id : undefined)
			})

			const syncGridOverlay = () => {
				if (
					get(this.micrio.editMode) ||
					this.micrio.state.$tour !== undefined ||
					this.micrio.state.$marker !== undefined ||
					this.$focussed !== undefined
				) {
					this.#removeGrid()
				} else {
					this.#placeGrid()
				}
			}
			this._addCleanup(this.micrio.state.tour.subscribe(syncGridOverlay))
			this._addCleanup(this.micrio.state.marker.subscribe(syncGridOverlay))
			this._addCleanup(this._focussed.subscribe(syncGridOverlay))
			this._addCleanup(this.micrio.editMode.subscribe(syncGridOverlay))
		}

		// Reset the grid cleanly when a tour finishes (instead of stranding the user in a mid-tour
		// sub-layout) and before a Grid video tour starts from a focused tile or filtered sub-layout.
		let prevTour: Models.ImageData.MarkerTour | Models.ImageData.VideoTour | undefined
		this._addCleanup(
			this.micrio.state.tour.subscribe((nextTour) => {
				const wasTour = prevTour
				prevTour = nextTour
				if (get(this.micrio.editMode)) {
					return
				}
				if (wasTour !== undefined && nextTour === undefined) {
					if (this.$focussed !== undefined || this.#history.length > 0) {
						void this.reset().catch(() => {})
					}
				} else if (nextTour !== undefined && !('steps' in nextTour)) {
					if (this.$focussed !== undefined || this.#history.length > 0) {
						void this.reset(0).catch(() => {})
					}
				}
			}),
		)

		this.#_tourEventHandler = createTourEventHandler(this)
		this.micrio.addEventListener('tour-event', this.#_tourEventHandler)
		this.#onSerialPause = () => {
			for (const i of this._images) {
				i.camera.pause()
			}
		}
		this.#onSerialPlay = () => {
			for (const i of this._images) {
				i.camera.resume()
			}
		}
		this.micrio.addEventListener('serialtour-pause', this.#onSerialPause)
		this.micrio.addEventListener('serialtour-play', this.#onSerialPlay)

		const onResize = () => {
			this.#handleResize()
		}
		this.micrio.addEventListener('resize', onResize)
		this._addCleanup(() => {
			this.micrio.removeEventListener('resize', onResize)
		})
	}

	/** Re-apply uniform spacing areas and cover-fill framing when `<micr-io>` changes dimensions. */
	#handleResize(): void {
		if (this.$focussed || this.#currentLayout.length === 0 || this.#_to !== undefined) {
			return
		}
		const hostRect = this.micrio.getBoundingClientRect()
		const w = this.micrio.offsetWidth || hostRect.width
		const h = this.micrio.offsetHeight || hostRect.height
		if (w <= 0 || h <= 0) {
			return
		}
		if (this.#lastHostSize && this.#lastHostSize[0] === w && this.#lastHostSize[1] === h) {
			return
		}
		this.#lastHostSize = [w, h]

		// Re-measure cell areas at the new host aspect so uniform pixel gutters stay square
		const freshEntries: Models.Grid.GridEntry[] = this.#currentLayout.map((e) =>
			!e.id || e.empty
				? { empty: true, size: e.size }
				: { id: e.id, size: e.size, view: e.view, cover: e.cover, z: e.z },
		)
		this.#printGrid(freshEntries, {
			horizontal: this.#isHorizontal,
			scale: this.#currentScale,
			columns: this.#currentColumns,
		})
		for (const entry of freshEntries) {
			if (!entry.id || entry.empty || !entry.area) {
				continue
			}
			const img = this._imageMap.get(entry.id)
			if (!img || !img._placed) {
				continue
			}
			img.camera.setArea(entry.area, { direct: true, noDispatch: true })
			const wantsCover = entry.cover ?? this.#currentCover
			if (wantsCover && !entry.view) {
				const coverView = this.#getCoverView(img, entry.area)
				if (coverView) {
					img.camera.setView(coverView, { noRender: true })
				}
			}
		}
		this.micrio._engine.render()
	}

	/** @internal */
	#_tourEventHandler: ((e: Event) => void) | undefined

	#clearTimeouts(): void {
		clearTimeout(this.#_to)
		clearTimeout(this.#_fadeTo)
		this.#_to = undefined
		this.#_fadeTo = undefined
	}

	/** Undo the stacking an `in-from-id` transition applied.
	 *
	 * A superseded transition never reaches its `done()`, so this also has to run
	 * when the next `set()` starts; otherwise its tiers keep outranking every
	 * later stacking (including a focused cell's `zIndex` of 3). Only the canvases
	 * still carrying the tier it assigned are touched, so a `z` or focus applied
	 * afterwards wins. */
	#clearTransitionZ(): void {
		for (const [id, z] of this.#transitionZ) {
			const c = this._imageMap.get(id)?.canvas
			if (c && c.zIndex === z) {
				c.zIndex = this.#zOverrides.get(id) ?? 0
			}
		}
		this.#transitionZ.clear()
	}

	/** Restore every image's stacking order after a delayed or `in-from-id` transition. */
	#resetZ(): void {
		for (const i of this._images) {
			if (i.canvas) {
				i.canvas.zIndex = this.#zOverrides.get(i.id) ?? 0
			}
		}
		this.#transitionZ.clear()
	}

	#trackImage(img: MicrioImage): void {
		this._images.push(img)
		this._imageMap.set(img.id, img)
	}

	get #galleryGridImages(): Models.Grid.GridImage[] {
		return this.#gallery._images.map((i) => ({ id: i.id, size: [1] as [number, number?] }))
	}

	#savePreviousLayout(): void {
		const byId = new Map(this._current.map((i) => [i.id, i] as const))
		this.#history.push({
			layout: this.#currentLayout.map((e) =>
				!e.id || e.empty
					? { empty: true, size: e.size }
					: {
							id: e.id,
							view: e.view !== undefined ? (byId.get(e.id)?.state.$view ?? e.view) : undefined,
							size: this.#cellSizes.get(e.id) ?? e.size,
							cover: e.cover,
						},
			),
			horizontal: this.#isHorizontal,
			columns: this.#currentColumns,
			cover: this.#currentCover,
			view: this.image.camera.getView(),
		})
	}

	/** Set the grid to display the given images, arranging them into a CSS grid.
	 * Use `{ empty: true }` for explicit empty cells; this always renders an empty
	 * placeholder cell, even when the entry also has an `id`.
	 * Entries without an `id` are also treated as empty cells for backwards compatibility. */
	set(
		images: Models.Grid.GridEntry[] = [],
		opts: {
			noHistory?: boolean
			keepGrid?: boolean
			horizontal?: boolean
			duration?: number
			view?: Models.Camera.View
			noCamAni?: boolean
			forceAreaAni?: boolean
			noBlur?: boolean
			noFade?: boolean
			transition?: Models.Grid.GridSetTransition
			/** Seconds the `in-from-id` readiness gate may wait for base tiles. */
			readinessTimeout?: number
			forceAni?: boolean
			coverLimit?: boolean
			cover?: boolean
			scale?: number
			columns?: number
		} = {},
	): Promise<MicrioImage[]> {
		const setId = ++this.#setId
		this.#clearTransitionZ()
		if (this._images.length > 0) {
			for (const i of this._images) {
				i.camera.stop()
			}
		}
		this.image.camera.stop()

		return new Promise((ok, err) => {
			delete this.image.$settings?.focus
			this._lastAction = undefined

			if (opts.cover === false && opts.coverLimit) {
				opts.coverLimit = false
			}
			if (opts.coverLimit && opts.cover === undefined) {
				opts.cover = true
			}
			const focussed = this.$focussed
			const isDelayed = opts.transition?.endsWith('-delayed')
			const isBehindDelay = opts.transition === 'behind-delayed'
			const { _engine: engine } = this.micrio

			const imageEntries = images.filter((i): i is Models.Grid.GridImage => Boolean(i.id) && !i.empty)
			const prevById = new Map(this._current.map((img) => [img.id, img] as const))
			if (opts.transition === 'crossfade') {
				opts.duration = 0
			} else if (opts.transition === 'behind' || opts.transition === 'behind-delayed') {
				const tiers = setupBehindTransition(this, imageEntries, opts, focussed)
				// Record the transient tiers so a superseded set (which never reaches `done()`)
				// can undo them; they are not part of `#zOverrides`.
				if (tiers.length > 0) {
					this.#transitionZ = new Map(tiers.map((t) => [t.id, t.z] as const))
				}
			}

			const ready = this.image._placed
			const dur = opts.duration ?? (opts.noHistory ? this.#aniDurationOut : this._aniDurationIn)
			const defaultDur = this._nextCrossFadeDuration ?? this.image.$settings.crossfadeDuration ?? 1
			// For `behind-delayed`, fit the entire staggered wave (all launch delays + each tile's
			// flight) inside `dur` so the whole animation completes within the requested duration.
			const behindCount = imageEntries.length
			const behindStaggerFrac =
				isBehindDelay && behindCount > 1 && dur > 0 ? Math.min(0.6, (behindCount - 1) / (behindCount + 1)) : 0
			const behindStepDelay =
				isBehindDelay && behindCount > 1 && dur > 0 ? (dur * behindStaggerFrac) / (behindCount - 1) : 0
			const itemDur = isBehindDelay ? dur * (1 - behindStaggerFrac) : dur
			const crossfadeDur = isBehindDelay ? itemDur / 2 : dur || this._aniDurationIn
			this._nextCrossFadeDuration = undefined
			if (ready) {
				engine._itemTransitionDuration = itemDur
				engine._crossfadeDuration = crossfadeDur
			}

			const doUnfocus = !opts.noBlur && focussed !== undefined
			if (doUnfocus) {
				this.blur()
			}

			if (!opts.noHistory && this.#currentLayout.length > 0) {
				this.#savePreviousLayout()
			}
			this.#currentLayout = images.map((e) => ({ ...e }))
			this.#currentColumns = opts.columns
			this.#isHorizontal = Boolean(opts.horizontal)
			this.#currentCover = opts.cover
			this.#currentScale = opts.scale

			this.#removeImages(this._images.filter((i) => !imageEntries.find((n) => n.id === i.id)))
			this.#printGrid(images, {
				horizontal: opts.horizontal,
				scale: opts.scale,
				columns: opts.columns,
			})

			this.#clearTimeouts()

			let resolved = false
			const error = () => {
				if (setId !== this.#setId) {
					return
				}
				this.#clearTimeouts()
				if (!resolved) {
					err()
				}
			}

			// For the 'in-from-id' transition, hold the entire transition (viewport
			// camera, per-item area animations and fades) until all newly added images
			// have loaded their base tiles, so they don't pop in mid-animation.
			const isInFromId = opts.transition === 'in-from-id'
			const inFromId = isInFromId ? getInFromIdSources(imageEntries, prevById) : undefined
			let openGate: (() => void) | undefined
			const readyGate: Promise<void> | undefined = isInFromId
				? new Promise<void>((r) => {
						openGate = r
					})
				: undefined
			const whenReady = (fn: () => void): void => {
				if (readyGate) {
					void readyGate.then(() => {
						if (setId === this.#setId) {
							fn()
						}
					})
				} else {
					fn()
				}
			}

			if (ready && !opts.noCamAni) {
				whenReady(() => {
					const p = opts.view
						? this.image.camera.flyToView(opts.view, { duration: dur * 1000 })
						: this.image.camera.flyToFullView({ duration: dur * 1000 })
					p.catch(error)
				})
			}

			if (opts.coverLimit === undefined && this.image.$settings.limitToCoverScale) {
				opts.coverLimit = true
			}
			// Release any prior coverLimit during the transition so tiles can smoothly animate
			// between full-image (contain) and cover-fill without snapping on frame 1.
			// Requested `coverLimit` (and overview cover-fill lock) is re-applied in `done()`.
			for (const i of imageEntries) {
				this._imageMap.get(i.id)?.camera.setCoverLimit(false)
			}

			const isAppear = opts.transition === 'appear-delayed'
			const getDelay = (i: number): number => {
				if (isBehindDelay) {
					return i * behindStepDelay
				}
				return i * this.#transitionDelay + (i > 0 && isAppear ? dur : 0)
			}

			this._current = imageEntries.map((img, i) =>
				this.#placeImage(img, {
					duration: !opts.forceAni && doUnfocus && img.id !== focussed?.id ? 0 : itemDur,
					delay: isDelayed ? getDelay(i) : 0,
					noCamAni: isAppear && i > 0 ? true : Boolean(opts.noCamAni),
					forceAreaAni: isAppear && i > 0 ? false : opts.forceAreaAni || Boolean(inFromId?.fromAreas.has(img.id)),
					cover: img.cover ?? opts.cover,
					fromArea: inFromId?.fromAreas.get(img.id),
					fadeInPlace: Boolean(inFromId?.fadeInPlaceIds.has(img.id)),
					ready: readyGate,
					isCurrent: () => setId === this.#setId,
				}),
			)

			// A layout entry may pin its own stacking order. Overrides are remembered
			// per image, so they survive later sets and transitions until another
			// entry sets a different `z` (or the image leaves the layout).
			for (const entry of imageEntries) {
				if (entry.z === undefined) {
					continue
				}
				this.#zOverrides.set(entry.id, entry.z)
				if (!inFromId) {
					const c = this._imageMap.get(entry.id)?.canvas
					if (c) {
						c.zIndex = entry.z
					}
				}
			}

			if (inFromId) {
				const tiers = setupInFromIdTransition(this, imageEntries, this._current, prevById, inFromId, {
					timeout: inFromIdTimeout(dur, crossfadeDur, opts.readinessTimeout),
					canOpen: () => setId === this.#setId,
					open: () => openGate?.(),
				})
				this.#transitionZ = new Map(tiers.map((t) => [t.id, t.z] as const))
			}

			if (isAppear) {
				for (const i of this._current.slice(1)) {
					// Preset the target but keep the eased value untouched: a newly
					// added image has to stay hidden until its staggered fade-in.
					i.canvas?._setOpacityDirect(OPACITY_VISIBLE, false)
				}
			}

			const fadeIn = () => {
				for (const [i, img] of this._current.entries()) {
					const fadeDelayMs = isDelayed ? getDelay(i) * 1000 : 0
					void sleep(fadeDelayMs).then(() => {
						// The sleep is outside the two cancellable timers; a superseded set must
						// not fade the layout that replaced it.
						if (setId === this.#setId) {
							img.canvas?._fadeIn()
							// A zero-duration set leaves the engine idle, so nothing else would
							// draw the frames that step the opacity back up from 0.
							engine.render()
						}
					})
				}
			}

			const done = () => {
				if (setId !== this.#setId) {
					return
				}
				this.#clearTimeouts()
				Frame.request(() => (engine._crossfadeDuration = defaultDur))
				if (isDelayed || isInFromId) {
					this.#resetZ()
				}
				const lockCoverTiles = opts.coverLimit === true || (opts.coverLimit !== false && !this.$focussed)
				if (lockCoverTiles) {
					for (const i of imageEntries) {
						if ((i.cover ?? opts.cover) && !i.view) {
							this._imageMap.get(i.id)?.camera.setCoverLimit(true)
						}
					}
				}
				if (this._clickable !== false) {
					if (this.micrio.state.$tour || this.micrio.state.$marker || this.$focussed) {
						this.#removeGrid()
					} else {
						this.#placeGrid()
					}
				}
				this._lastAction = undefined
				this.#syncNavButtons?.()
				resolved = true
				ok(this._current)
			}

			whenReady(() => {
				if (!dur && !crossfadeDur) {
					if (!opts.noFade) {
						fadeIn()
					}
					done()
				} else {
					if (!opts.noFade) {
						const fadeStartMs = isBehindDelay ? 0 : Math.max(0, (dur / 2) * 1000)
						this.#_fadeTo = setTimeout(fadeIn, fadeStartMs)
					}
					const totalSec = isBehindDelay
						? dur
						: Math.max(crossfadeDur, dur) + (isDelayed ? (imageEntries.length - 1) * this.#transitionDelay : 0)
					this.#_to = setTimeout(done, totalSec * 1000)
				}
			})
		})
	}

	#hasChanged(): boolean {
		if (this._current.length !== this._images.length) {
			return true
		}
		return this._current.some((img, i) => img.id !== this._images[i].id)
	}

	#printGrid(
		images: Models.Grid.GridEntry[],
		opts: {
			horizontal?: boolean
			scale?: number
			columns?: number
		},
	): void {
		const numTiles = images.reduce((n, i) => n + (i.size?.[0] ?? 1) * (i.size?.[1] ?? 1), 0)
		const rowCols = images.reduce((n, i) => n + (i.size?.[0] ?? 1), 0)
		const cols = opts.columns ?? (opts.horizontal ? rowCols : getCols(images.length, numTiles))
		this.style.gridTemplateColumns = `repeat(${cols}, auto)`
		for (const btn of this._buttons.values()) {
			btn.remove()
		}
		this._buttons.clear()
		for (const t of this.#emptyTiles) {
			t.remove()
		}
		this.#emptyTiles.length = 0
		this.style.removeProperty('--translate')
		this.style.removeProperty('--scale')

		const tileMeta: { el: HTMLButtonElement; img?: Models.Grid.GridImage; spanX: number; spanY: number }[] = []
		for (const i of images) {
			let tile: HTMLButtonElement
			let gridImg: Models.Grid.GridImage | undefined
			if (!i.id || i.empty) {
				tile = createElement('button')
				tile.disabled = true
				tile.classList.add('grid-empty')
				this.#emptyTiles.push(tile)
			} else {
				tile = createElement('button')
				this._buttons.set(i.id, tile)
				tile.dataset.id = i.id
				// The tiles are keyboard focus targets (`keyboard.ts` moves focus between them),
				// so they need a name: without one every cell reads as just "button".
				tile.setAttribute('aria-label', this._imageMap.get(i.id)?.$info?.title ?? i.id)
				gridImg = i
			}
			const size = i.size ?? [1]
			const spanX = Math.max(1, size[0] || size[1] || 1)
			const spanY = Math.max(1, size[1] ?? 1)
			if (size[0] !== 1 || size[1] !== undefined) {
				tile.style.gridArea = `auto / auto / span ${size[1]} / span ${size[0] || size[1]}`
				if (i.id && !i.empty) {
					this.#cellSizes.set(i.id, size)
				}
			} else {
				tile.style.removeProperty('grid-area')
				if (i.id && !i.empty) {
					this.#cellSizes.delete(i.id)
				}
			}
			tile.dataset.scrollThrough = ''
			this.append(tile)
			tileMeta.push({ el: tile, img: gridImg, spanX, spanY })
		}

		this.classList.toggle('grid-pan-zoom', this._panZoom === 'grid')

		const wasHiddenClass = this.classList.contains('grid-cells-hidden')
		if (wasHiddenClass) {
			this.classList.remove('grid-cells-hidden')
		}
		if (this._clickable === false) {
			this.style.display = ''
		}

		this.micrio.events._dispatch('grid-layout-set', this)

		this.style.transform = ''
		const hostRect = this.micrio.getBoundingClientRect()
		const w = this.micrio.offsetWidth || hostRect.width
		const h = this.micrio.offsetHeight || hostRect.height
		if (w > 0 && h > 0) {
			this.#lastHostSize = [w, h]
		}
		const s = Math.max(0, Math.min(1, 1 - (opts.scale ?? 1)))

		// Measure every cell first so spacing uses a single uniform pixel inset derived from
		// one 1×1 grid unit — keeping gutters and edges identical across 1×1, 2×1, and 2×2 cells.
		const measured = tileMeta.map((m) => ({
			img: m.img,
			spanX: m.spanX,
			spanY: m.spanY,
			r: m.el.getBoundingClientRect(),
		}))
		let unitW = Number.POSITIVE_INFINITY
		let unitH = Number.POSITIVE_INFINITY
		for (const m of measured) {
			if (m.r.width > 0) {
				unitW = Math.min(unitW, m.r.width / m.spanX)
			}
			if (m.r.height > 0) {
				unitH = Math.min(unitH, m.r.height / m.spanY)
			}
		}
		const minUnit = Number.isFinite(unitW) && Number.isFinite(unitH) ? Math.min(unitW, unitH) : 0
		const pad = (s / 2) * minUnit

		for (const { img, r } of measured) {
			if (img && !img.area) {
				const padX = Math.min(pad, r.width * 0.49)
				const padY = Math.min(pad, r.height * 0.49)
				img.area = [
					(r.x - hostRect.x + padX) / w,
					(r.y - hostRect.y + padY) / h,
					(r.width - padX * 2) / w,
					(r.height - padY * 2) / h,
				]
			}
		}

		if (this._clickable === false) {
			this.style.display = 'none'
		}
		if (wasHiddenClass) {
			this.classList.add('grid-cells-hidden')
		}
	}

	#placeGrid(): void {
		if (
			this._clickable === false ||
			get(this.micrio.editMode) ||
			this.micrio.state.$tour ||
			this.micrio.state.$marker
		) {
			return
		}
		this.classList.remove('grid-cells-hidden')
		// `done()` and `placeOrRemove` both reach here in one `set()` when a focussed image is
		// blurred, so the previous subscription has to go or every focus/blur cycle adds one.
		this.#viewUnsub?.()
		this.#viewUnsub = this.image.state.view.subscribe(this.#updateGrid)
	}

	#removeGrid(): void {
		this.#viewUnsub?.()
		this.#viewUnsub = undefined
		this.classList.add('grid-cells-hidden')
	}

	#updateGrid = (): void => {
		const xy = this.image.camera.getXY(0, 0, true)
		this.style.setProperty('--translate', `translate3d(${xy[0]}px, ${xy[1]}px, 0)`)
		this.style.setProperty('--scale', this.image.camera.getScale().toString())
		this.dispatchEvent(new CustomEvent('update'))
	}

	/** Compute the exact normalized cover-fill camera view `[x, y, w, h]` for `img` inside `area`. */
	#getCoverView(img: MicrioImage, area: Models.Camera.View | undefined): Models.Camera.View | undefined {
		const info = img.$info
		if (!area || !info?.width || !info?.height) {
			return undefined
		}
		let parentW = this.image.canvas?.width || this.micrio.offsetWidth
		let parentH = this.image.canvas?.height || this.micrio.offsetHeight
		if (!parentW || !parentH) {
			const hostRect = this.micrio.getBoundingClientRect()
			parentW = parentW || hostRect.width
			parentH = parentH || hostRect.height
		}
		const cellW = area[2] * parentW
		const cellH = area[3] * parentH
		if (cellW <= 0 || cellH <= 0) {
			return undefined
		}
		const imgAspect = info.width / info.height
		const cellAspect = cellW / cellH
		const [fx, fy] = img.$settings.focus ?? [0.5, 0.5]
		if (imgAspect > cellAspect) {
			const vw = cellAspect / imgAspect
			const vx = Math.max(0, Math.min(1 - vw, fx - vw / 2))
			return [vx, 0, vw, 1]
		}
		if (imgAspect < cellAspect) {
			const vh = imgAspect / cellAspect
			const vy = Math.max(0, Math.min(1 - vh, fy - vh / 2))
			return [0, vy, 1, vh]
		}
		return [0, 0, 1, 1]
	}

	#placeImage(
		entry: Models.Grid.GridImage,
		opts: {
			duration: number
			delay: number
			noCamAni?: boolean
			forceAreaAni?: boolean
			cover?: boolean
			fromArea?: Models.Camera.View
			fadeInPlace?: boolean
			ready?: Promise<void>
			isCurrent?: () => boolean
		},
	): MicrioImage {
		const { _engine: engine } = this.micrio
		const img = this._imageMap.get(entry.id)
		if (!img) {
			throw new Error(`Grid image not found: ${entry.id}`)
		}

		if (!img._placed) {
			engine._addChild(img, this.image)
		}

		// Place at the source area immediately so its tiles start loading before
		// the transition begins. When there is no source to animate from
		// (`fadeInPlace`), place directly at the final area instead so the item
		// simply fades in at its defined end position.
		if (entry.area && (opts.fromArea || opts.fadeInPlace)) {
			img.camera.setArea(opts.fromArea ?? entry.area, { noDispatch: true, direct: true })
			engine.render()
		}

		// The actual transition: animate to the target area and optionally fly the
		// image's camera. When a `ready` promise is supplied (in-from-id), this is
		// deferred until all images have loaded so they don't pop in.
		const start = () => {
			const apply = () => {
				if (opts.isCurrent && !opts.isCurrent()) {
					return
				}
				if (entry.area) {
					img.camera.setArea(entry.area, {
						direct: opts.duration === 0 || (!opts.forceAreaAni && !get(img.visible)),
					})
				}
				const aniOpts = { duration: opts.duration * 1000, timingFunction: this.#timingFunction, limit: false }
				if (!opts.noCamAni && !img.camera._aniDone && img._placed) {
					let p: Promise<void>
					if (entry.view) {
						p = img.camera.flyToView(entry.view, aniOpts)
					} else if (opts.cover) {
						const coverView = this.#getCoverView(img, entry.area)
						p = coverView ? img.camera.flyToView(coverView, aniOpts) : img.camera.flyToCoverView(aniOpts)
					} else {
						p = img.camera.flyToView([0, 0, 1, 1], aniOpts)
					}
					p.catch(() => {})
				}
			}

			if (opts.delay) {
				void sleep(opts.delay * 1000)
					.then(apply)
					.then(() => {
						engine.render()
					})
			} else {
				apply()
			}
		}

		if (opts.ready) {
			void opts.ready.then(start)
		} else {
			start()
		}

		return img
	}

	#removeImages(images: MicrioImage[]): void {
		const { _engine } = this.micrio
		for (const i of images) {
			if (i._placed) {
				i.canvas?._fadeOut()
			}
			this._buttons.get(i.id)?.remove()
			this._buttons.delete(i.id)
			this.#zOverrides.delete(i.id)
		}
		_engine.render()
	}

	/** @internal */
	_insideGrid(): boolean {
		const c = this.micrio.$current
		return c === this.image || (c !== undefined && this._imageMap.has(c.id))
	}

	/** Reset the grid to its initial layout (all gallery images), clearing all history. */
	reset(duration?: number, noCamAni?: boolean, forceAni?: boolean): Promise<MicrioImage[]> {
		this.#effectRunId++
		return this._resetInternal(duration, noCamAni, forceAni)
	}

	/** Internal reset invoked inside an active effect run without cancelling the effect itself. @internal */
	async _resetInternal(duration?: number, noCamAni?: boolean, forceAni?: boolean): Promise<MicrioImage[]> {
		const state = this.#history[0]
		for (const i of this._images) {
			i.camera.stop()
		}
		this.image.camera.stop()
		this._markersShown.set([])
		await tick()
		if (
			!forceAni &&
			!noCamAni &&
			this.micrio.camera?.isZoomedOut() &&
			!this.micrio.state.$tour &&
			!this.$focussed &&
			!this.#hasChanged()
		) {
			duration = 0
		}
		return this.set(this.#layoutFromHistoryEntry(state) ?? this.#galleryGridImages, {
			noHistory: true,
			duration,
			noCamAni,
			forceAni,
			cover: state?.cover ?? this.image.$settings?.initType === 'cover',
			horizontal: state !== undefined ? state.horizontal : false,
			columns: state?.columns,
		}).then((i) => {
			this.#history.length = 0
			this.#syncNavButtons?.()
			this.micrio.current.set(this.image)
			return i
		})
	}

	/** @internal */
	_flyToMarkers(tag?: string, duration?: number, noZoom?: boolean): Promise<MicrioImage[]> {
		const spl = tag?.split('|').map((s) => s.trim())
		const name = spl?.[0] ?? ''
		const images = !name
			? this._images
			: this._images.filter((i) => Boolean(i.$data?.markers?.find((m) => m.tags?.includes(name))))
		return this.set(
			images.map((img) => {
				const m = img.$data?.markers?.find((n) => n.tags?.includes(name))
				return { id: img.id, size: [1], view: !noZoom ? m?.view : undefined }
			}),
			{ duration, horizontal: spl?.[1] === 'h' },
		)
	}

	/** Navigate to the previous layout state from the history stack. */
	back(duration?: number): Promise<void> {
		this.#effectRunId++
		return this._backInternal(duration)
	}

	/** Internal back invoked inside an active effect run without cancelling the effect itself. @internal */
	async _backInternal(duration?: number): Promise<void> {
		const state = this.#history.pop()
		if (!state) {
			return
		}

		this.micrio.current.set(this.image)

		const focussed = this.$focussed
		if (focussed) {
			this.blur()
		}

		const input = this.#layoutFromHistoryEntry(state) ?? []
		await this.set(input, {
			duration,
			noHistory: true,
			horizontal: state.horizontal,
			columns: state.columns,
			cover: state.cover ?? this.image.$settings?.initType === 'cover',
			view: state.view,
		})
		this.#syncNavButtons?.()
	}

	#layoutFromHistoryEntry(state: Models.Grid.GridHistory | undefined): Models.Grid.GridEntry[] | undefined {
		if (!state?.layout?.length) {
			return undefined
		}
		return state.layout
			.map((entry): Models.Grid.GridEntry | null => {
				if (!entry.id || entry.empty) {
					return { empty: true, size: entry.size }
				}
				if (!this._imageMap.has(entry.id)) {
					return null
				}
				return {
					id: entry.id,
					size: entry.size ?? [1],
					...(entry.view !== undefined ? { view: entry.view } : {}),
					...(entry.cover !== undefined ? { cover: entry.cover } : {}),
				}
			})
			.filter((entry): entry is Models.Grid.GridEntry => entry !== null)
	}

	#setTimingFunction(fn: Models.Camera.TimingFunction): void {
		this.micrio._engine._itemTransitionTimingFunction = getEasing((this.#timingFunction = fn))
	}

	/** @internal */
	_clickCell(_img?: MicrioImage | string): void {
		const img = typeof _img === 'string' ? this._imageMap.get(_img) : _img
		if (this._clickable === false || !img) {
			return
		}
		for (const b of this._buttons.values()) {
			b.classList.remove('focussed')
		}
		this._buttons.get(img.id)?.classList.add('focussed')
		if (this._clickable === 'zoom') {
			const a = img.opts.area ?? [0, 0, 1, 1]
			this.image.camera.flyToView(a, { duration: this._aniDurationIn * 1000, limit: false }).catch(() => {})
		} else {
			this.gridFocus(img).catch(() => {})
		}
	}

	/** Focus the grid on a single image, optionally with a transition animation. */
	async gridFocus(img: MicrioImage | undefined, opts: Models.Grid.FocusOptions = {}): Promise<void> {
		if (!img) {
			return this.back()
		}

		if (opts.coverLimit) {
			opts.cover = true
		}

		const m = this.micrio

		if (!get(m._visible).find((i) => i === this.image)) {
			m.current.set(this.image)
		}

		const focussed = this.$focussed

		if (focussed === img) {
			return
		}

		const direct =
			!opts.transition?.startsWith('slide') &&
			!opts.transition?.startsWith('swipe') &&
			!opts.transition?.startsWith('behind') &&
			(opts.duration === 0 ||
				(focussed && !(focussed.canvas?._areaAnimating() ?? false) && !this._current.includes(img)))
		if (direct) {
			img.camera.setArea([0, 0, 1, 1], { noDispatch: true, direct: true })
		}
		if (focussed) {
			this.blur()
		}

		img.camera.setCoverLimit(Boolean(opts.cover))
		this.#setTimingFunction('ease')

		const target = await transition(this, img, focussed, opts)

		if (img.canvas) {
			// A focused cell is always on top; an explicit layout `z` above that still wins
			img.canvas.zIndex = Math.max(this.#zOverrides.get(img.id) ?? 3, 3)
		}
		this._focussed.set(img)

		return this.set(target, {
			noBlur: true,
			duration: opts.duration,
			forceAreaAni: opts.transition !== 'crossfade',
			cover: Boolean(opts.cover),
			coverLimit: Boolean(opts.coverLimit),
		})
			.then(() => {
				m.events._dispatch('grid-focus', img)
				this.#removeGrid()
				if (m.$current !== img) {
					m.current.set(img)
				}
				this.image.camera.setLimit([0, 0, 1, 1])
			})
			.catch(() => {})
	}

	/** Remove focus from the currently focussed image and return to the grid overview. */
	blur(): void {
		const focussed = this.$focussed
		if (!focussed) {
			return
		}
		for (const b of this._buttons.values()) {
			b.classList.remove('focussed')
		}
		if (focussed.canvas) {
			// Back into the grid, above it but below a newly focused cell
			focussed.canvas.zIndex = Math.max(this.#zOverrides.get(focussed.id) ?? 2, 2)
		}
		this.micrio.events._dispatch('grid-blur')
		this._focussed.set(undefined)
		this.image.camera.setLimit([0, 0, 1, 1])
		this.micrio.current.set(this.image)
	}

	/** Execute a grid action by type (e.g. `focus`, `reset`, `back`, `effect`) with optional data and duration. */
	action(
		action: GridActionType | string,
		data?: string,
		duration?: number,
		focusTransition?: Models.Grid.MarkerFocusTransition,
	): void {
		handleAction(this, action, data, duration, focusTransition)
	}

	/**
	 * Execute a named album {@link Models.Grid.GridEffect} (by ID) or an inline {@link Models.Grid.GridEffect} object.
	 * Supersedes any currently running multi-step effect.
	 */
	async runEffect(effectOrId: string | Models.Grid.GridEffect, opts: Models.Grid.RunEffectOptions = {}): Promise<void> {
		let effect: Models.Grid.GridEffect | undefined
		if (typeof effectOrId === 'string') {
			effect = this.effects.find((e) => e.id === effectOrId)
		} else if (isGridEffect(effectOrId)) {
			effect = effectOrId
		}
		if (!effect) {
			if (typeof effectOrId === 'string') {
				console.warn(`[Micrio Grid] Unknown grid effect ID: "${effectOrId}"`)
			}
			return
		}
		const runId = ++this.#effectRunId
		await executeGridEffect(this, effect, opts, () => runId !== this.#effectRunId)
	}

	/** Enlarge a specific grid cell to span the given number of columns/rows, re-laying out without history. */
	enlarge(idx: number, width: number, height: number = width): Promise<MicrioImage[]> {
		const cover = this.image.$settings?.initType === 'cover'
		if (this.#currentLayout.length === 0) {
			const galleryImages = this.#gallery._images
			if (galleryImages.length === 0) {
				return Promise.resolve(this._current)
			}
			return this.set(
				galleryImages.map((img, i) => ({
					id: img.id,
					size: i === idx ? ([width, height] as [number, number]) : [1],
				})),
				{
					noHistory: true,
					keepGrid: true,
					duration: 0.5,
					cover,
					columns: this.#currentColumns,
					horizontal: this.#isHorizontal,
				},
			)
		}
		// `idx` indexes the image layout, so placeholders have to be skipped when
		// matching it. The current layout is the one the caller is looking at —
		// rebuilding a history entry here would resize a cell from an older layout.
		let imageIndex = 0
		const input: Models.Grid.GridEntry[] = this.#currentLayout.map((e) => {
			if (!e.id || e.empty) {
				return { empty: true, size: e.size ?? [1] }
			}
			const size = imageIndex++ === idx ? ([width, height] as [number, number]) : (e.size ?? [1])
			return { id: e.id, size }
		})
		return this.set(input, {
			noHistory: true,
			keepGrid: true,
			duration: 0.5,
			cover,
			columns: this.#currentColumns,
			horizontal: this.#isHorizontal,
		})
	}

	/**
	 * Controls which grid tiles display their interactive marker layers while in overview mode.
	 * Pass `'all'` to show markers on every image, `'none'` to clear, or an explicit list of images.
	 */
	showMarkers(target: MicrioImage[] | 'all' | 'none'): void {
		if (target === 'all') {
			this._markersShown.set([...this._images])
		} else if (target === 'none') {
			this._markersShown.set([])
		} else {
			this._markersShown.set(target)
		}
	}

	/**
	 * Hit-tests `<micr-io>`-relative CSS pixel coordinates `(elX, elY)` against the visible grid tiles
	 * (in descending `zIndex` order), returning the hit image and normalized `[0..1]` coordinates when
	 * the point lands inside the rendered image bounds (excluding grid gutters / letterbox margins).
	 */
	getImageAtPoint(elX: number, elY: number): { image: MicrioImage; x: number; y: number } | undefined {
		const candidates = [...this._current].sort((a, b) => (b.canvas?.zIndex ?? 0) - (a.canvas?.zIndex ?? 0))
		for (const img of candidates) {
			if (!img._placed) {
				continue
			}
			const [vx, vy, vw, vh] = img.camera.getViewportRect()
			if (vw <= 0 || vh <= 0 || elX < vx || elX > vx + vw || elY < vy || elY > vy + vh) {
				continue
			}
			const coo = img.camera.getCooFromElement(elX, elY, true)
			const x = coo[0]
			const y = coo[1]
			if (Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= 1 && y >= 0 && y <= 1) {
				return { image: img, x, y }
			}
		}
		return undefined
	}

	/* @internal */
	_getImageAt(clientX: number, clientY: number): MicrioImage | undefined {
		const current = this.micrio.$current
		if (current && this._imageMap.get(current.id) === current) {
			return current
		}
		if (this._panZoom === 'grid') {
			return this.image
		}
		const [vx, vy] = this.image.camera.getCoo(clientX, clientY, true)
		return this._current.find((i) => {
			const { area } = i.opts
			return area ? pointInArea(vx, vy, [area[0], area[1], area[2], area[3]]) : false
		})
	}
}

customElements.define(Grid.tag, Grid)

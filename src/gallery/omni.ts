import type { HTMLMicrioElement } from '$core/element'
import type { MicrioImage } from '$core/image'
import type { Models } from '$types/models'
import type { Omni } from '$types/models/omni'
import { MicrioElement } from '$core/component'
import type { Engine } from '$render/engine'
import { easeInOut } from '$render/easing'
import { archive } from '$utils/archive'
import { createElement } from '$utils/dom'
import { icons } from '$ui/icons'
import { get, writable } from '$core/store'
import { Frame } from '$core/frame'
import '$ui/dial'

/** Callback for preloading thumbnail textures within a range around a center index. */
type PreloadRangeFn = (
	center: number,
	total: number,
	d: number,
	getTile: (idx: number) => { baseTileIdx: number; thumbSrc?: string } | undefined,
	engine: Engine,
	hasArchive: boolean,
	dir?: 1 | -1,
) => void

/** Manages omni 3D object rotation UI: dial, swipe gestures, frame navigation, and layer menu. */
function stopComparePointer(e: Event): void {
	e.stopPropagation()
}

export class OmniUI {
	#micrio: HTMLMicrioElement
	#image: MicrioImage
	#parent: HTMLElement

	#swiperLength = 0
	#swiperOpts: { sensitivity?: number; continuous?: boolean; coverLimit?: boolean } = {}

	#startIndex: number | undefined
	/** Rotation at the start of a drag, in degrees (seamless mode). */
	#startRotation = 0
	/** Frames per rotation; the conversion base between frames and degrees. */
	#frames = 0
	/** True when the renderer is the SOG viewer: rotation is continuous degrees. */
	#seamless = false
	#startX: number | undefined
	#hitTresh = false
	#snapTo: number[] = []
	#raf: ((time: number) => void) | undefined
	#pointers = new Map<number, boolean>()
	#isFullWidth = false
	#startedWithShift = false
	#firstTouchId: number | undefined
	#goto: (i: number) => void = () => {}
	#preloadRangeFn: PreloadRangeFn
	/** Preloads frames around an index; set while `setup` has frames to preload. */
	#preloadAt: ((center: number, dir?: 1 | -1) => void) | undefined
	/** Set by `destroy`, so an in-flight `setup` does not keep going. */
	#destroyed = false
	#cleanups: (() => void)[] = []

	/** Navigate to a specific frame index. Seamless mode converts it to degrees. */
	goto(i: number): void {
		if (this.#seamless) {
			this.#setRotation((i / Math.max(1, this.#frames)) * 360)
		} else {
			this.#goto(i)
		}
	}

	/** Set the object rotation in degrees. Legacy mode snaps it to the nearest frame. */
	setRotation(deg: number): void {
		this.#setRotation(deg)
	}

	/** Preloads the base textures an animated rotation is heading towards. @internal */
	preloadDirection(center: number, dir: 1 | -1): void {
		this.#preloadAt?.(center, dir)
	}

	/** Continuous rotation in degrees, 0 at the first frame. */
	get rotation(): number {
		return this.#image.state.$omniRotation
	}

	/** Active frame index currently displayed (derived from the rotation when seamless). */
	get currentIndex(): number {
		if (this.#seamless) {
			const frames = this.#frames || 1
			return ((Math.round((this.rotation / 360) * frames) % frames) + frames) % frames
		}
		return this.#image.canvas?._activeImageIdx ?? -1
	}

	/** Applies a rotation in degrees, snapping to a frame in the legacy renderer. */
	#setRotation = (deg: number): void => {
		const normalized = ((deg % 360) + 360) % 360
		if (!this.#seamless) {
			this.#goto(Math.round((normalized / 360) * this.#frames))
			return
		}
		const image = this.#image
		image.state.omniRotation.set(normalized)
		// Keep the legacy frame bookkeeping in sync without snapping the renderer.
		const frames = this.#frames || 1
		const idx = Math.round((normalized / 360) * frames) % frames
		if (image.canvas && image.canvas._activeImageIdx !== idx) {
			image.canvas._setActiveImage(idx, 0)
		}
	}

	/* @internal */
	constructor(micrio: HTMLMicrioElement, image: MicrioImage, parent: HTMLElement, preloadRangeFn: PreloadRangeFn) {
		this.#micrio = micrio
		this.#image = image
		this.#parent = parent
		this.#preloadRangeFn = preloadRangeFn
	}

	/** Initialize the omni UI: create frame objects, set up dial, swipe gestures, and layer menu. */
	async setup(): Promise<void> {
		const micrio = this.#micrio
		const image = this.#image
		const parent = this.#parent

		const settings = image.$settings
		const { omni } = settings
		if (!omni) {
			return
		}

		const engine = micrio._engine
		const info = image.$info

		const totalFrames = omni.frames
		const numLayers = omni.layers?.length ?? 1
		const pagesPerLayer = totalFrames / numLayers
		this.#frames = pagesPerLayer
		this.#seamless = micrio._engine._sog
		// `startIndex` is an absolute frame; wrap it into the layer the way `#goto` does
		let startIdx = omni.startIndex ?? 0
		while (startIdx < 0) {
			startIdx += pagesPerLayer
		}
		startIdx %= pagesPerLayer

		if (!image._placed) {
			return
		}

		const frames: Omni.Frame[] = []
		for (let j = 0; j < totalFrames; j++) {
			const frame: Omni.Frame = {
				id: `${info.id}/${j}`,
				image,
				visible: writable(false),
				_frame: j,
				opts: { area: [0, 0, 1, 1] },
				_placed: false,
				_baseTileIdx: -1,
				thumbSrc: image._getTileSrc(image._levels, 0, 0, j),
			}
			void engine._addEmbed(frame, image, { opacity: 0, asImage: false })
			frames.push(frame)
		}

		// The SOG viewer has its own asset; Micrio's tile archive is never read.
		// The hybrid overlay does not read it either: it skips the base layer and
		// only requests the target-layer tiles for the settled frame.
		if (!micrio._engine._sog && Number.parseFloat(info.version) >= 5) {
			await archive
				.load(info.tileBasePath || info.path, `${info.tilesId ?? info.id}/base`, (p: number) =>
					micrio._ui?._setProps?.({ loadingProgress: p }),
				)
				.catch(() => {})
		}

		// The archive fetch can take seconds, and the gallery may have been removed in the
		// meantime: continuing would build the dial into a detached parent, add a `pointerdown`
		// listener to the shared canvas and leave `_noPinchPan`/`_isSwipe` set on the engine
		// (which `#cleanSwiper` has already cleared), so the next image inherits them.
		if (this.#destroyed) {
			return
		}

		image.canvas?._setActiveImage(startIdx, 0)
		image.state.omniRotation.set((startIdx / pagesPerLayer) * 360)
		engine.render()

		const hasArchive = Boolean(image.$settings.gallery?.archive) || Number.parseFloat(info.version) >= 5
		const preloadD = Math.min(
			Math.ceil(pagesPerLayer / 2),
			'requestIdleCallback' in globalThis ? Math.max(36, Math.floor(pagesPerLayer / 8) * 2) : 50,
		)

		const preloadLayer = (c: number, layerIdx: number, dir?: 1 | -1) => {
			const layerOffset = layerIdx * pagesPerLayer
			this.#preloadRangeFn(
				c,
				pagesPerLayer,
				preloadD,
				(idx) => {
					const frame = frames[layerOffset + idx]
					return frame !== undefined ? { baseTileIdx: frame._baseTileIdx, thumbSrc: frame.thumbSrc } : undefined
				},
				engine,
				hasArchive,
				dir,
			)
		}

		const preload = (c: number, dir?: 1 | -1) => {
			// Every frame is rendered from the single SOG; tile thumbnails are dead
			// weight. The hybrid overlay requests only the settled frame's target
			// layer itself, so the base/thumbnail preload is dead weight too.
			if (micrio._engine._sog) {
				return
			}
			const cmp = get(image.state.layerCompare)
			if (cmp && numLayers > 1) {
				preloadLayer(c, cmp.layerA, dir)
				preloadLayer(c, cmp.layerB, dir)
				return
			}
			preloadLayer(c, get(image.state.layer), dir)
		}
		this.#preloadAt = preload

		// `noDial` hides the only rotation control, so everything else (the swipe
		// gesture, the frame strip and the layer menu) has to work without it
		let dial: MicrioElement | undefined
		if (!omni.noDial) {
			const el = createElement('micrio-dial', {
				parent,
				setProps: {
					currentRotation: (startIdx / pagesPerLayer) * 360,
					frames: pagesPerLayer,
					degrees: Boolean(omni.showDegrees),
					onturn: (frame: number) => {
						if (this.#seamless) {
							this.#setRotation((frame / pagesPerLayer) * 360)
						} else {
							this.goto(Math.round(frame) % pagesPerLayer)
						}
					},
				},
			})
			if (!(el instanceof MicrioElement)) {
				return
			}
			dial = el
		}

		this.#swiperLength = pagesPerLayer
		this.#swiperOpts = { continuous: true }

		this.#goto = (idx: number) => {
			while (idx < 0) {
				idx += pagesPerLayer
			}
			idx %= pagesPerLayer
			image.canvas?._setActiveImage(idx, 0)
			image.state.omniRotation.set((idx / pagesPerLayer) * 360)
			preload(idx)
			engine.render()
		}

		this.#cleanups.push(
			image.state.omniRotation.subscribe((rotation) => {
				dial?._setProps?.({ currentRotation: rotation })
			}),
		)

		this.#initSwiper()
		image.omni = this
		preload(startIdx)

		this.#cleanups.push(
			image.state.layer.subscribe(() => {
				// A layer change does not rotate the object, so keep the continuous
				// rotation (legacy mode keeps it snapped to the active frame).
				dial?._setProps?.({ currentRotation: this.rotation })
				preload(this.currentIndex)
			}),
			image.state.layerCompare.subscribe((cmp) => {
				if (cmp) {
					preload(this.currentIndex)
				}
			}),
		)

		// Live curtain-wipe & opacity-blend comparison controls for multi-layer omni objects
		let compareEl: HTMLElement | undefined
		let compareCleanup: (() => void) | undefined
		let activeCompareMode: 'switch' | 'crossfade' | 'wipe' | 'blend' | undefined
		const clearCompareUi = () => {
			compareCleanup?.()
			compareCleanup = undefined
			compareEl?.remove()
			compareEl = undefined
		}
		const getLayerLabel = (idx: number): string => {
			const layers = image.$settings.omni?.layers
			const lang = get(micrio._lang) || 'en'
			const name = layers?.[idx]?.i18n?.[lang]?.trim()
			return name || `Layer ${idx + 1}`
		}
		const mountCompareUi = (mode: 'wipe' | 'blend') => {
			clearCompareUi()
			const prev = get(image.state.layerCompare)
			const layerA = prev && prev.layerA < numLayers ? prev.layerA : 0
			const layerB =
				prev && prev.layerB < numLayers && prev.layerB !== layerA ? prev.layerB : Math.min(1, numLayers - 1)
			const position = prev ? prev.position : 0.5
			image.state.layerCompare.set({ mode, layerA, layerB, position })

			if (mode === 'wipe') {
				const wrap = createElement('div', { className: 'micrio-omni-wipe', parent })
				wrap.style.setProperty('--split', String(position))
				createElement('div', { className: 'micrio-omni-wipe-line', parent: wrap })
				const leftLbl = createElement('span', { className: 'micrio-omni-wipe-label left', parent: wrap })
				leftLbl.textContent = getLayerLabel(layerA)
				const rightLbl = createElement('span', { className: 'micrio-omni-wipe-label right', parent: wrap })
				rightLbl.textContent = getLayerLabel(layerB)

				const handle = createElement('button', {
					className: 'micrio-omni-wipe-handle',
					attrs: {
						type: 'button',
						'aria-label': 'Drag to compare layers',
						'data-scroll-through': '',
					},
					parent: wrap,
				})
				handle.innerHTML =
					'<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5"/></svg>'

				const setPos = (nextPos: number) => {
					const clamped = Math.max(0.02, Math.min(0.98, nextPos))
					wrap.style.setProperty('--split', String(clamped))
					const cur = get(image.state.layerCompare)
					if (cur) {
						image.state.layerCompare.set({ ...cur, position: clamped })
					}
				}

				let activeDragCleanup: (() => void) | undefined
				const onDown = (e: PointerEvent) => {
					if (e.button !== 0) {
						return
					}
					e.preventDefault()
					e.stopPropagation()
					activeDragCleanup?.()
					handle.classList.add('dragging')
					micrio.events.enabled.set(false)
					const rect = micrio.getBoundingClientRect()
					const onMove = (ev: PointerEvent) => {
						if (rect.width > 0) {
							setPos((ev.clientX - rect.left) / rect.width)
						}
					}
					const onUp = () => {
						activeDragCleanup = undefined
						handle.classList.remove('dragging')
						micrio.events.enabled.set(true)
						globalThis.removeEventListener('pointermove', onMove)
						globalThis.removeEventListener('pointerup', onUp)
						globalThis.removeEventListener('pointercancel', onUp)
					}
					activeDragCleanup = onUp
					globalThis.addEventListener('pointermove', onMove)
					globalThis.addEventListener('pointerup', onUp)
					globalThis.addEventListener('pointercancel', onUp)
				}
				const onKey = (e: KeyboardEvent) => {
					const cur = get(image.state.layerCompare)
					if (!cur) {
						return
					}
					if (e.key === 'ArrowLeft') {
						e.preventDefault()
						setPos(cur.position - 0.05)
					} else if (e.key === 'ArrowRight') {
						e.preventDefault()
						setPos(cur.position + 0.05)
					}
				}
				handle.addEventListener('pointerdown', onDown)
				handle.addEventListener('keydown', onKey)
				const unsubLang = micrio._lang.subscribe(() => {
					leftLbl.textContent = getLayerLabel(layerA)
					rightLbl.textContent = getLayerLabel(layerB)
				})
				compareEl = wrap
				compareCleanup = () => {
					activeDragCleanup?.()
					handle.removeEventListener('pointerdown', onDown)
					handle.removeEventListener('keydown', onKey)
					unsubLang()
				}
			} else {
				const bar = createElement('div', {
					className: 'micrio-omni-blend',
					attrs: { 'data-scroll-through': '' },
					parent,
				})
				const leftLbl = createElement('span', { parent: bar })
				leftLbl.textContent = getLayerLabel(layerA)
				const sliderEl = createElement('input', {
					attrs: {
						type: 'range',
						min: '0',
						max: '100',
						step: '1',
						value: String(Math.round(position * 100)),
						'aria-label': 'Blend between omni layers',
					},
					parent: bar,
				})
				if (!(sliderEl instanceof HTMLInputElement)) {
					return
				}
				const slider = sliderEl
				const rightLbl = createElement('span', { parent: bar })
				rightLbl.textContent = getLayerLabel(layerB)
				const pct = createElement('span', { className: 'micrio-omni-blend-pct', parent: bar })
				pct.textContent = `${Math.round(position * 100)}%`

				const onInput = () => {
					const val = Number(slider.value) / 100
					pct.textContent = `${Math.round(val * 100)}%`
					const cur = get(image.state.layerCompare)
					if (cur) {
						image.state.layerCompare.set({ ...cur, position: val })
					}
				}
				slider.addEventListener('input', onInput)
				bar.addEventListener('pointerdown', stopComparePointer)
				const unsubLang = micrio._lang.subscribe(() => {
					leftLbl.textContent = getLayerLabel(layerA)
					rightLbl.textContent = getLayerLabel(layerB)
				})
				compareEl = bar
				compareCleanup = () => {
					slider.removeEventListener('input', onInput)
					bar.removeEventListener('pointerdown', stopComparePointer)
					unsubLang()
				}
			}
		}

		const syncLayerMode = (mode: 'switch' | 'crossfade' | 'wipe' | 'blend' | undefined) => {
			if (numLayers <= 1) {
				if (compareEl) {
					clearCompareUi()
					image.state.layerCompare.set(undefined)
				}
				activeCompareMode = undefined
				return
			}
			const nextMode = mode ?? 'switch'
			if (nextMode === activeCompareMode) {
				// Refresh localized layer labels if renamed while active
				if (compareEl) {
					const cur = get(image.state.layerCompare)
					if (cur && nextMode === 'wipe') {
						const l = compareEl.querySelector('.micrio-omni-wipe-label.left')
						const r = compareEl.querySelector('.micrio-omni-wipe-label.right')
						if (l) {
							l.textContent = getLayerLabel(cur.layerA)
						}
						if (r) {
							r.textContent = getLayerLabel(cur.layerB)
						}
					} else if (cur && nextMode === 'blend') {
						const spans = Array.from(compareEl.querySelectorAll('span'))
						const leftSpan = spans.at(0)
						const rightSpan = spans.at(1)
						if (leftSpan !== undefined) {
							leftSpan.textContent = getLayerLabel(cur.layerA)
						}
						if (rightSpan !== undefined) {
							rightSpan.textContent = getLayerLabel(cur.layerB)
						}
					}
				}
				return
			}
			activeCompareMode = nextMode
			if (nextMode === 'wipe' || nextMode === 'blend') {
				mountCompareUi(nextMode)
			} else {
				clearCompareUi()
				image.state.layerCompare.set(undefined)
			}
		}
		syncLayerMode(omni.layerMode)
		this.#cleanups.push(() => {
			clearCompareUi()
			image.state.layerCompare.set(undefined)
		})

		// The editor toggles dial & layer comparison settings on the live image, so follow
		// the settings store rather than reading them once at setup.
		let shownDegrees = Boolean(omni.showDegrees)
		this.#cleanups.push(
			image._settings.subscribe((s) => {
				const degrees = Boolean(s.omni?.showDegrees)
				if (degrees !== shownDegrees) {
					shownDegrees = degrees
					dial?._setProps?.({ degrees })
				}
				syncLayerMode(s.omni?.layerMode)
			}),
		)

		const omniCfg = image.$settings.omni
		const omniNumLayers = omniCfg?.layers?.length ?? 1
		if (omniCfg?.layers && omniNumLayers > 1) {
			const layerNames = omniCfg.layers.map((l, i) => ({
				i18n: Object.fromEntries(
					Object.entries(l.i18n ?? {}).map(([lang, name]: [string, string?]) => [
						lang,
						{ title: name ?? `Layer ${i + 1}` },
					]),
				),
			}))
			const langs = Object.keys(info.revision ?? {})
			if (langs.length === 0) {
				const ml = get(micrio._lang)
				if (ml) {
					langs.push(ml)
				}
			}
			if (langs.length > 0) {
				for (const lang of langs) {
					for (let i = 0; i < layerNames.length; i++) {
						if (layerNames[i].i18n[lang] === undefined) {
							layerNames[i].i18n[lang] = { title: `Layer ${i + 1}` }
						}
					}
				}
			}
			const printLayerMenu = () => {
				const currentLayer = get(image.state.layer)
				image.data.update((d) => {
					if (!d) {
						d = {}
					}
					if (!d.pages) {
						d.pages = []
					}
					d.pages = d.pages.filter((p) => !p.id?.startsWith('_omni-layers'))
					d.pages.push({
						id: `_omni-layers-${currentLayer}`,
						i18n: layerNames[currentLayer].i18n,
						icon: icons.layerGroup,
						children: layerNames
							.map((title, i) => ({
								id: `omni-layer-${i}`,
								i18n: title.i18n,
								action: () => {
									image.state.layer.set(i)
								},
							}))
							.filter((p) => p.id !== `omni-layer-${currentLayer}`),
					})
					return d
				})
			}
			printLayerMenu()
			this.#cleanups.push(image.state.layer.subscribe(printLayerMenu))
		}
	}

	/** Tear down the omni UI, remove listeners, and clean up resources. */
	destroy(): void {
		this.#destroyed = true
		// A frame still queued would keep re-queueing itself and calling `#goto` on the torn-down
		// canvas — the failure `Frame` has no way to notice on its own.
		if (this.#raf) {
			Frame.cancel(this.#raf)
			this.#raf = undefined
		}
		this.#cleanSwiper()
		for (const cleanup of this.#cleanups) {
			cleanup()
		}
		this.#cleanups = []
		this.#preloadAt = undefined
	}

	// ─── Swipe gesture handlers (was GallerySwiper) ──────────────

	#initSwiper() {
		const micrio = this.#micrio

		if (!this.#swiperOpts.sensitivity) {
			this.#swiperOpts.sensitivity = Number(micrio.dataset.swipeSensitivity ?? 1)
		}

		const snap = micrio.dataset.swipeSnap
		if (snap) {
			this.#snapTo = snap.split(',').map(Number)
		}

		this.#micrio.dataset.hooked = ''

		// The subscription only fires on *change*, so the flag has to be seeded from
		// the current view too — otherwise the first single-pointer drag is inert
		// until the camera view happens to change.
		const syncFullWidth = (v: Models.Camera.View | undefined): void => {
			if (this.#swiperOpts.coverLimit) {
				this.#isFullWidth = this.#image.camera.isZoomedOut()
			} else {
				// Rotate while the image's full width is visible: a horizontal drag then
				// has nothing to pan, so it turns the object, while the same drag can
				// still pan the vertically cropped view.
				this.#isFullWidth = v ? Math.round(v[2] * 1000) / 1000 >= 1 : true
			}
		}
		syncFullWidth(this.#image.state.$view)
		this.#cleanups.push(this.#image.state.view.subscribe(syncFullWidth))

		micrio._engine._noPinchPan = true
		micrio._engine._isSwipe = true

		this.#micrio.canvas.element.addEventListener('pointerdown', this.#dStart)
	}

	#cleanSwiper() {
		this.#micrio.canvas.element.removeEventListener('pointerdown', this.#dStart)
		if (this.#firstTouchId !== undefined) {
			try {
				this.#micrio.releasePointerCapture(this.#firstTouchId)
			} catch {}
			this.#firstTouchId = undefined
		}
		this.#pointers.clear()
		this.#removeSwipeListeners()
		delete this.#micrio.dataset.panning
		delete this.#micrio.dataset.hooked
		this.#micrio._engine._noPinchPan = false
		this.#micrio._engine._isSwipe = false
	}

	#removeSwipeListeners() {
		this.#micrio.removeEventListener('pointermove', this.#dMove)
		this.#micrio.removeEventListener('pointerup', this.#dStop)
		this.#micrio.removeEventListener('pointercancel', this.#dStop)
	}

	#isDragging = (): boolean =>
		this.#pointers.size === 2 || ((this.#isFullWidth || this.#startedWithShift) && this.#pointers.size === 1)

	#dStart = (e: PointerEvent): void => {
		if (e.button !== 0) {
			return
		}
		const newDrag = !this.#isDragging()
		// A secondary pointer must not rewrite the origin's shift decision mid-gesture.
		if (newDrag) {
			this.#startedWithShift = e.shiftKey
		}
		this.#pointers.set(e.pointerId, true)
		if (this.#pointers.size > 2) {
			this.#pointers.clear()
			this.#removeSwipeListeners()
			return
		}

		if (newDrag) {
			this.#hitTresh = false
			this.#micrio.dataset.panning = ''
			this.#startIndex = this.currentIndex
			this.#startRotation = this.rotation
			this.#startX = e.clientX
			this.#firstTouchId = e.pointerId
			this.#micrio.addEventListener('pointermove', this.#dMove)
			this.#micrio.addEventListener('pointerup', this.#dStop)
			this.#micrio.addEventListener('pointercancel', this.#dStop)
			try {
				this.#micrio.setPointerCapture(e.pointerId)
			} catch {}
		}
	}

	#dMove = (e: PointerEvent): void => {
		// The gesture origin, refreshed only when a pinch turns into a swipe (below).
		let origin = this.#startX
		if (
			!this.#isDragging() ||
			e.pointerId !== this.#firstTouchId ||
			origin === undefined ||
			this.#startIndex === undefined
		) {
			return
		}

		if (!this.#hitTresh) {
			if (this.#pointers.size !== 2) {
				// A single pointer is always a swipe: keep the origin at the
				// pointerdown so the first move already turns the object
				this.#hitTresh = true
			} else if (
				Math.abs(e.clientX - origin) >
				(this.#micrio.events._pinchFactor && this.#micrio.events._pinchFactor > 1.25 ? 0.3 : 0.15) *
					this.#micrio.offsetWidth
			) {
				// A pinch that turns into a swipe is measured from where it crossed
				this.#hitTresh = true
				this.#startX = origin = e.clientX
				this.#startRotation = this.rotation
			}
		}
		if (!this.#hitTresh) {
			return
		}

		const current = this.#micrio.$current
		if (!current) {
			return
		}
		const { camera } = current
		const scale = !this.#swiperOpts.continuous
			? 1
			: Math.max(0.1, (camera.getXY(1, 0.5)[0] - camera.getXY(0, 0.5)[0]) / this.#micrio.offsetWidth)
		if (this.#seamless) {
			// Seamless: the drag moves through degrees, not frame steps.
			const deltaDeg =
				((e.clientX - origin) / (this.#micrio.offsetWidth * scale)) * 360 * (this.#swiperOpts.sensitivity ?? 1)
			this.#setRotation(this.#startRotation - deltaDeg)
			return
		}

		const delta = Math.round(
			((e.clientX - origin) / (this.#micrio.offsetWidth * scale)) *
				this.#swiperLength *
				(this.#swiperOpts.sensitivity ?? 1),
		)
		let idx = this.#startIndex - delta

		if (this.#swiperOpts.continuous) {
			while (idx < 0) {
				idx += this.#swiperLength
			}
			while (idx > this.#swiperLength - 1) {
				idx -= this.#swiperLength
			}
		}

		idx = Math.max(0, Math.min(this.#swiperLength - 1, idx))

		if (idx !== this.currentIndex) {
			this.#goto(idx)
		}
	}

	#dStop = (e: PointerEvent): void => {
		this.#pointers.delete(e.pointerId)
		if (e.pointerId === this.#firstTouchId) {
			try {
				this.#micrio.releasePointerCapture(this.#firstTouchId)
			} catch {}
			this.#firstTouchId = undefined
			// The remaining pointers no longer have the origin this gesture measures from.
			// End it rather than leave listeners attached to moves that are all dropped.
			if (this.#pointers.size > 0) {
				this.#pointers.clear()
				this.#swipeEnd()
				return
			}
		}
		if (this.#pointers.size === 0) {
			this.#swipeEnd()
		}
	}

	#swipeEnd(): void {
		delete this.#micrio.dataset.panning
		this.#removeSwipeListeners()
		this.#hitTresh = false

		if (this.#snapTo.length > 0) {
			const snapToIndex =
				this.#snapTo[
					this.#snapTo.map((i, idx) => [idx, Math.abs(i - this.currentIndex)]).sort((a, b) => a[1] - b[1])[0][0]
				]
			if (snapToIndex !== this.currentIndex) {
				this.animateTo(snapToIndex)
			}
		}
	}

	/** Smoothly animate to a target frame index. */
	animateTo(idx: number): void {
		if (this.#raf) {
			Frame.cancel(this.#raf)
		}
		const duration = 250,
			started = performance.now()

		if (this.#seamless) {
			const target = (idx / Math.max(1, this.#frames)) * 360
			const start = this.rotation
			let delta = target - start
			while (delta > 180) {
				delta -= 360
			}
			while (delta < -180) {
				delta += 360
			}
			const frame = (time: number): void => {
				const p = Math.min(1, (time - started) / duration)
				if (p < 1) {
					this.#raf = frame
					Frame.request(frame)
				} else {
					this.#raf = undefined
				}
				this.#setRotation(start + delta * easeInOut.get(p))
			}
			this.#raf = frame
			Frame.request(frame)
			return
		}

		const startIdx = this.currentIndex
		const delta = startIdx - idx
		const frame = (time: number): void => {
			const p = Math.min(1, (time - started) / duration)
			if (p < 1) {
				this.#raf = frame
				Frame.request(frame)
			} else {
				this.#raf = undefined
			}
			const d = startIdx - Math.round(easeInOut.get(p) * delta)
			if (d !== this.currentIndex) {
				this.#goto(d)
			}
		}

		this.#raf = frame
		Frame.request(frame)
	}
}

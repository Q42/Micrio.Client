import { MicrioElement } from '$core/component'
import type { HTMLMicrioElement } from '$core/element'
import type { MicrioImage } from '$core/image'
import type { Gallery as GalleryController } from '$gallery/controller'
import type { Engine } from '$render/engine'
import type { Models } from '$types/models'
import type { GalleryConfig } from '$types/models/info'
import { i18n } from '$core/i18n/strings'
import { get, writable } from '$core/store'
import { Frame } from '$core/frame'
import { Camera } from '$core/camera'
import { OmniUI } from '$gallery/omni'
import { SwipeGallery } from '$gallery/swipe'
import { createElement, isEditableTarget } from '$utils/dom'
import { BookViewer } from '$book/main'
import '$ui/button'

const scrubPad = 16

/** Properties for the {@link MicrioGallery} custom element. @internal */
export interface GalleryProps {
	controller?: GalleryController
}

import './gallery.css'

/**
 * Handles gallery navigation UI (scrubber, prev/next, strip-swipe) and omni 3D object rotation.
 * Two modes: standard gallery (scrubber + arrow buttons, with optional strip-swipe)
 * and omni (dial + swipe gesture + layer menu).
 */
class MicrioGallery extends MicrioElement<GalleryProps> {
	/** Current page index (0-based) in the gallery timeline. */
	#currentPage = -1
	/** Index of the first image in the current page. */
	#currentImageIdx = 0
	/** All MicrioImage instances in this gallery. */
	#images: MicrioImage[] = []
	/** Logical page layout: array of image index arrays per page (for spreads). */
	#pageToImages: number[][] = []
	/** The parent MicrioImage hosting this gallery (switch/omni). */
	#parentImage!: MicrioImage
	/** @internal */
	#_ul: HTMLElement | null = null
	#trackFillEl: HTMLElement | null = null
	#tickEls: HTMLElement[] = []
	#tickPages: number[] = []
	#handleEl: HTMLElement | null = null
	#handleLabelEl: HTMLElement | null = null
	#hoverLabelEl: HTMLElement | null = null
	#prevBtn: MicrioElement | null = null
	#nextBtn: MicrioElement | null = null
	/** @internal */
	#_left = 0
	#hoverIdx = -1
	#dragging = false
	#dragIsPointer = false
	/** Pointer id captured during a scrub drag, for `setPointerCapture`. */
	#dragPointerId = -1
	#box: DOMRect | null = null
	/** OmniUI instance when the current image is an omni 3D object. */
	#omni: OmniUI | undefined
	/** SwipeGallery instance when this is a strip-swipe gallery. */
	#swipeGallery: SwipeGallery | undefined
	/** Map tracking in-flight preload requests (keyed by thumbSrc). */
	#preloading = new Set<string>()
	#preloadD = 0

	/** 3d book viewer @internal */
	#book3d: BookViewer | undefined
	/** Whether the current gallery is a 3D book (enables rotate-view buttons). */
	#isBook3D = false
	/** Whether the 3D book allows the 90° rotate-view feature. */
	#allowBookRotation = true

	/** @internal */
	_onMount() {
		const micrio = this._getMicrio()
		if (!micrio) {
			return
		}

		const image = micrio.$current
		if (!image) {
			return
		}

		const settings = image.$settings
		if (settings?.omni) {
			this.#omni = new OmniUI(micrio, image, this, (c, total, d, getTile, engine, hasArchive, dir) => {
				this.#preloadRange(c, total, d, getTile, engine, hasArchive, dir)
			})
			void this.#omni.setup()
			return
		}

		const { controller } = this._props
		if (!controller) {
			return
		}

		this.#renderGallery(micrio, image, controller)

		// Scrubber button titles are translated, so refresh them on a UI language change
		// (the scrubber bar itself is only built once)
		this._watchLater(micrio._lang, () => {
			const $i18n = get(i18n)
			this.#prevBtn?._setProps({ title: $i18n._galleryPrev })
			this.#nextBtn?._setProps({ title: $i18n._galleryNext })
			this.querySelector<MicrioElement>('micrio-button.rotateLeft')?._setProps({ title: $i18n._galleryRotateLeft })
			this.querySelector<MicrioElement>('micrio-button.rotateRight')?._setProps({ title: $i18n._galleryRotateRight })
		})
	}

	/** Returns the X pixel position of a page in the scrubber bar. */
	#getX(idx: number): number {
		if (!this.#_ul) {
			return 0
		}
		const w = this.#_ul.clientWidth
		const max = Math.max(1, this.#pageToImages.length - 1)
		return scrubPad + (idx / max) * (w - scrubPad * 2)
	}

	/** Returns a human-readable page label (e.g. "3" or "5-6" for spreads). */
	#pageLabel(idx: number): string {
		const imgs = this.#pageToImages[idx]
		if (imgs === undefined) {
			return String(idx + 1)
		}
		// Page numbers are image numbers, so a single-image page uses its image
		// index too: on a spread album the last page is not page `idx + 1`.
		if (imgs.length === 1) {
			return String(imgs[0] + 1)
		}
		return `${imgs[0] + 1}-${imgs[imgs.length - 1] + 1}`
	}

	/**
	 * Returns the page index containing the given image index (for spread-aware
	 * navigation), or `-1` when the image is not part of the gallery.
	 */
	#imageIdxToPage(n: number): number {
		return this.#pageToImages.findIndex((p) => p.includes(n))
	}

	/**
	 * Navigates to a specific page in the gallery.
	 * @param i Target page index.
	 * @param fast If true, uses a faster transition.
	 * @param duration Transition duration in ms.
	 * @param force Force navigation even if page hasn't changed.
	 * @returns Resolves with the first MicrioImage of the target page, once the
	 *          camera animation (swipe slide / 3D book flip) has completed.
	 */
	async #goto(i: number, fast = false, duration = 150, force = false): Promise<MicrioImage | undefined> {
		const images = this.#images
		if (images.length === 0 || i < 0) {
			return undefined
		}
		const page = Math.round(Math.max(0, Math.min(this.#pageToImages.length - 1, i)))
		const imgIdx = this.#pageToImages[page]?.[0] ?? 0
		const changed = force || page !== this.#currentPage
		const prevPage = this.#currentPage
		this.#currentPage = page
		this.#currentImageIdx = imgIdx
		this.#syncPageCamera()
		if (changed) {
			this.#frameChanged()
		}
		if (this.#book3d) {
			await this.#book3d.goto(page)
		} else if (this.#swipeGallery) {
			await this.#swipeGallery._animateTo(page, fast, duration, prevPage)
		} else if (changed) {
			const pageImages = this.#pageToImages[page]
			const num = (pageImages?.length ?? 1) - 1
			this.#parentImage.canvas?._setActiveImage(imgIdx, num)
			this.#parentImage.camera.setView([0, 0, 1, 1])
			const v = get(this.#parentImage.state.view)
			if (v !== undefined) {
				for (const idx of pageImages ?? []) {
					this.#images[idx]?.state.view.set(v)
				}
			}
		}
		if (this.#parentImage.album) {
			this.#parentImage.album.hooked = true
		}
		return images[imgIdx]
	}

	/** Called when the current page changes: dispatches event, preloads images, updates UI. */
	#frameChanged() {
		this.#preload(this.#currentImageIdx)
		const micrio = this._getMicrio()
		const ids = (this.#pageToImages[this.#currentPage] ?? []).map((i) => this.#images[i].id)
		micrio?.events._dispatch('gallery-show', ids)

		if (this.#swipeGallery) {
			this.#parentImage.album?.currentImage?.set(this.#images[this.#currentImageIdx])
		}
		this.#updateScrubber()
	}

	/**
	 * A spread page is one camera on its own canvas, but the album parent is `$current` (a
	 * spread has two images visible at once). Route the zoom API and UI that target the parent
	 * to the current page's camera, the way the 3D book album does.
	 */
	#syncPageCamera(): void {
		// Only a strip has page cameras; the other album types own the parent camera (book3d
		// installs its own overrides there) and must not have them cleared here.
		if (this.#swipeGallery === undefined) {
			return
		}
		const { camera } = this.#parentImage
		const page = this.#swipeGallery._pageCamera(this.#currentPage)
		camera._zoomOverride = page === undefined ? undefined : (n) => void page.zoom(n)
		camera._isZoomedInOverride = page === undefined ? undefined : () => !page.isZoomedOut()
	}

	// ─── Scrubber (clickable timeline bar) ─────────────────────────

	/** Initiates a scrub drag (pointer or touch). */
	#scrubStart = (e: PointerEvent | TouchEvent) => {
		e.preventDefault()
		e.stopPropagation()
		if (this.#dragging || ((this.#dragIsPointer = 'button' in e) && e.button !== 0) || !this.#_ul) {
			return
		}
		this.#box = this.#_ul.getBoundingClientRect()
		const micrio = this._getMicrio()
		if (!micrio) {
			return
		}
		micrio._keepRendering = this.#dragging = true
		this.dataset.dragging = ''
		this.#hoverIdx = -1
		// Capture the pointer so pointermove/pointerup keep targeting the scrubber
		// even when the cursor leaves it (or the window) mid-drag.
		if (this.#dragIsPointer && 'button' in e) {
			this.#dragPointerId = e.pointerId
			try {
				this.#_ul.setPointerCapture(e.pointerId)
			} catch {}
		}
		globalThis.addEventListener(this.#dragIsPointer ? 'pointermove' : 'touchmove', this.#scrubMove)
		globalThis.addEventListener(this.#dragIsPointer ? 'pointerup' : 'touchend', this.#scrubStop)
		// A cancelled touch (a system gesture, a second finger) never fires `touchend`, so
		// without this the drag would stay active — keeping `_keepRendering` on, the `dragging`
		// class set and a global `touchmove` listener attached to every later move.
		globalThis.addEventListener(this.#dragIsPointer ? 'pointercancel' : 'touchcancel', this.#scrubStop)
		this.#scrubMove(e)
	}

	/** Returns [0-1 progress, page index] for a pointer/touch event on the scrubber. */
	#getScrubXPercIdx(e: PointerEvent | TouchEvent): [number, number] {
		const box = this.#box ?? this.#_ul?.getBoundingClientRect()
		if (!box) {
			return [0, 0]
		}
		const total = this.#pageToImages.length
		const clientX = 'button' in e ? e.clientX : e.touches[0].clientX
		const perc = Math.min(1, Math.max(0, (clientX - box.left - scrubPad) / (box.width - scrubPad * 2)))
		const idx = Math.max(0, Math.min(total - 1, Math.round(perc * Math.max(1, total - 1))))
		return [perc, idx]
	}

	/** Updates scrubber position during drag. */
	#scrubMove = (e: PointerEvent | TouchEvent) => {
		const box = this.#box
		if (!box) {
			return
		}
		const [perc, idx] = this.#getScrubXPercIdx(e)
		this.#_left = scrubPad + perc * (box.width - scrubPad * 2)
		if (idx !== this.#currentPage) {
			void this.#goto(idx, true)
		}
	}

	/** Tracks hover position on scrubber (when not dragging). */
	#scrubPointerMove = (e: PointerEvent | TouchEvent) => {
		if (!this.#dragging) {
			const nextHover = this.#getScrubXPercIdx(e)[1]
			if (nextHover === this.#hoverIdx) {
				return
			}
			this.#hoverIdx = nextHover
		}
		this.#updateScrubber()
	}

	/** Ends scrub drag. */
	#scrubStop = () => {
		globalThis.removeEventListener(this.#dragIsPointer ? 'pointermove' : 'touchmove', this.#scrubMove)
		globalThis.removeEventListener(this.#dragIsPointer ? 'pointerup' : 'touchend', this.#scrubStop)
		globalThis.removeEventListener(this.#dragIsPointer ? 'pointercancel' : 'touchcancel', this.#scrubStop)
		if (this.#dragIsPointer) {
			try {
				this.#_ul?.releasePointerCapture(this.#dragPointerId)
			} catch {}
			this.#dragPointerId = -1
		}
		this.#dragging = false
		// The cached rect is only stable while a drag is active; hover must measure fresh.
		this.#box = null
		delete this.dataset.dragging
		// Also reached from `_onDestroy`, where the viewer may already be gone: clear the render
		// flag when it is still there, but the handle and the trailing navigation only need the
		// normal path.
		const micrio = this._getMicrio()
		if (micrio) {
			micrio._keepRendering = false
		}
		// Re-render before the trailing goto: releasing on the page the drag already
		// reached does not run `#frameChanged`, so without this the handle would keep
		// its `dragging` class (and its mid-drag position) until the next update.
		this.#updateScrubber()
		if (!micrio) {
			return
		}
		void this.#goto(this.#currentPage)
	}

	// ─── Preloading (eager thumbnail loading for nearby pages) ─────

	/**
	 * Preloads thumbnail textures within a range around a center index.
	 * `dir` narrows the range to the side a rotation is heading towards.
	 * Uses requestIdleCallback for low-priority texture loading.
	 */
	#preloadRange(
		center: number,
		total: number,
		d: number,
		getTile: (idx: number) => { baseTileIdx: number; thumbSrc?: string } | undefined,
		engine: Engine,
		hasArchive: boolean,
		dir?: 1 | -1,
	) {
		if (!total || !engine?.ready) {
			return
		}
		// Prefer idle time for low-priority thumbnail work; fall back to the shared
		// frame scheduler instead of a private requestAnimationFrame.
		const request: (cb: () => void) => void =
			globalThis.requestIdleCallback !== undefined
				? (cb) => {
						globalThis.requestIdleCallback(cb)
					}
				: (cb) => {
						Frame.request(cb)
					}
		const from = dir === 1 ? 1 : -d
		const to = dir === -1 ? -1 : d
		for (let x = from; x <= to; x++) {
			if (!x) {
				continue
			}
			let rX = center + x
			while (rX < 0) {
				rX += total
			}
			while (rX >= total) {
				rX -= total
			}
			const tile = getTile(rX)
			if (tile?.thumbSrc) {
				const { thumbSrc } = tile
				if (!this.#preloading.has(thumbSrc)) {
					// Claim the frame before scheduling it: with animation look-ahead the
					// same range is requested on every frame change, and idle callbacks can
					// queue for longer than one animation frame.
					this.#preloading.add(thumbSrc)
					request(() => {
						try {
							if (engine.ready) {
								engine._getTexture(tile.baseTileIdx, thumbSrc, false, { force: hasArchive })
							}
						} finally {
							this.#preloading.delete(thumbSrc)
						}
					})
				}
			}
		}
	}

	/** Preloads gallery thumbnails around a given page index (used by standard gallery nav). */
	#preload(c: number) {
		const images = this.#images
		if (images.length === 0 || images.length <= 1) {
			return
		}
		const { engine } = images[0]
		const hasArchive = Boolean(images[0]?.$settings?.gallery?.archive)
		this.#preloadRange(
			c,
			images.length,
			this.#preloadD,
			(idx) =>
				images[idx] !== undefined
					? { baseTileIdx: images[idx]._baseTileIdx, thumbSrc: images[idx].thumbSrc }
					: undefined,
			engine,
			hasArchive,
		)
	}

	// ─── Keyboard ──────────────────────────────────────────────────

	#keydown = (e: KeyboardEvent) => {
		// The handler is on `document`, so it also sees keys typed on the host page: arrows and
		// Home/End in a text field are not gallery navigation. Same guard as the grid's handler.
		if (e.defaultPrevented || isEditableTarget(e.target)) {
			return
		}

		switch (e.key) {
			case 'PageUp':
			case 'ArrowLeft': {
				void this.#goto(this.#currentPage - 1, true)
				break
			}
			case 'PageDown':
			case 'ArrowRight': {
				void this.#goto(this.#currentPage + 1, true)
				break
			}
			case 'Home': {
				void this.#goto(0)
				break
			}
			case 'End': {
				void this.#goto(this.#pageToImages.length - 1)
				break
			}
			default: {
				return
			}
		}
	}

	// ─── Standard gallery render (scrubber + strip-swipe) ──────────

	/**
	 * Renders the standard gallery UI: scrubber bar, prev/next buttons,
	 * registers images with the engine, and sets up input handlers.
	 */
	#renderGallery(micrio: HTMLMicrioElement, image: MicrioImage, controller: GalleryController) {
		const images: MicrioImage[] = [...controller._images]
		if (images.length === 0) {
			return
		}

		this.#images = images
		this.#parentImage = image

		const layout = controller._getPageLayout()
		this.#pageToImages = layout.pages

		const startImageIdx = controller._config.startId
			? Math.max(
					0,
					images.findIndex((i) => i.id === controller._config.startId),
				)
			: 0
		const idx = layout.pages.findIndex((p) => p.includes(startImageIdx))
		const pageIdx = idx >= 0 ? idx : 0

		this.#preloadD = 'requestIdleCallback' in globalThis ? 100 : 50

		const engine = micrio._engine
		const parent = image
		const isSwipe = controller._config.type === 'swipe'
		const isBook3D = (this.#isBook3D = controller._config.type === 'book3d')
		this.#allowBookRotation = controller._config.settings?.allowRotation !== false

		if (isSwipe) {
			this.#swipeGallery = new SwipeGallery(
				micrio,
				images,
				this.#pageToImages,
				(page) => {
					void this.#goto(page)
				},
				() => this.#currentPage,
			)
		}

		// Initial scrubber render (before children are ready)
		this.#currentPage = pageIdx
		this.#buildScrubber()
		this.#updateScrubber()

		// Set up album object for external API access
		const currentIndex = () => this.#currentPage
		const goToPage = (n: number) => this.#goto(n)
		const album: Models.Album = {
			numPages: layout.numPages,
			get currentIndex() {
				return currentIndex()
			},
			info: parent.$settings.gallery,
			prev: () => {
				void goToPage(currentIndex() - 1)
			},
			next: () => {
				void goToPage(currentIndex() + 1)
			},
			// Navigate to the page containing image `n`, but resolve with the exact
			// image at that index (spread pages contain more than one image). An index
			// that is not part of the album resolves `undefined` and does not move:
			// jumping to page 0 would be a surprising place to land.
			goto: (n: number) => {
				const page = this.#imageIdxToPage(n)
				// A miss means `n` is not an image of this album either, so the
				// requested index resolves to `undefined` without moving
				return page < 0 ? Promise.resolve(this.#images[n]) : goToPage(page).then(() => this.#images[n])
			},
			...(this.#swipeGallery ? { currentImage: writable(images[startImageIdx]) } : {}),
		}
		parent.album = album

		if (this.#swipeGallery) {
			this.#swipeGallery._setup(pageIdx, parent, engine)
			this.#currentImageIdx = startImageIdx
			this.#currentPage = pageIdx
			this.#syncPageCamera()
			controller._setZoomOutHandler(() => this.#swipeGallery?._zoomOutCurrentPage() ?? Promise.resolve())
			this._addCleanup(() => {
				controller._setZoomOutHandler()
				parent.camera._zoomOverride = undefined
				parent.camera._isZoomedInOverride = undefined
			})
			this.#frameChanged()
			album.hooked = true
		} else if (isBook3D) {
			this.#loadBook3d(parent, controller._items, startImageIdx, controller._config)
			controller._setZoomOutHandler(() => this.#book3d?.flyToFullView() ?? Promise.resolve())
			this._addCleanup(() => {
				controller._setZoomOutHandler()
			})
		} else {
			// Switch gallery: embed all images on the parent canvas, keeping each image's own
			// Camera bound to the parent canvas so coordinates & marker views remap through `opts.area`.
			for (const d of images) {
				d.camera ??= new Camera(d)
				if (parent.canvas !== undefined) {
					d.camera._bindEngineCanvas(parent.canvas)
				}
				void engine._addEmbed(d, parent, { opacity: 0, asImage: true })
			}
			this._addCleanup(
				parent.state.view.subscribe((v) => {
					if (v === undefined) {
						return
					}
					for (const imgIndex of this.#pageToImages[this.#currentPage] ?? []) {
						this.#images[imgIndex]?.state.view.set(v)
					}
				}),
			)
			controller._setZoomOutHandler(() =>
				parent.camera.isZoomedOut() ? Promise.resolve() : parent.camera.flyToFullView(),
			)
			this._addCleanup(() => {
				controller._setZoomOutHandler()
			})
			const pageImages = this.#pageToImages[pageIdx]
			const num = (pageImages?.length ?? 1) - 1
			parent.canvas?._setActiveImage(pageImages[0], num)
			parent.camera.setView([0, 0, 1, 1])
			this.#currentPage = pageIdx
			this.#frameChanged()
			album.hooked = true
		}

		// Strip-swipe pointer events on the canvas element
		if (this.#swipeGallery && images.length > 1) {
			const swipeGallery = this.#swipeGallery
			micrio.canvas.element.addEventListener('pointerdown', swipeGallery._handlePointerDown)
			this._addCleanup(() => {
				micrio.canvas.element.removeEventListener('pointerdown', swipeGallery._handlePointerDown)
			})
		}

		globalThis.addEventListener('keydown', this.#keydown)
		this._addCleanup(() => {
			globalThis.removeEventListener('keydown', this.#keydown)
		})
	}

	#loadBook3d(parent: MicrioImage, items: Models.ImageInfo.ImageInfo[], pageIdx: number, config: GalleryConfig): void {
		// Book3D album: the album ships its own WebGL renderer for the shared
		// `<canvas>`, so no engine instancing happens here. Keep all DOM UI
		// (scrubber, prev/next, keyboard nav, album API, gallery-show) intact,
		// and mark the pages visible so their markers render.
		if (parent.album) {
			parent.album.hooked = true
		}
		const { micrio } = parent.engine
		const individualAspects = Boolean(config.settings?.individualAspects)
		// A book requested while another is still animating would leave the first
		// one's frame queued forever, and every later frame would keep running it
		this.#book3d?._stop()
		const visibleBookImages = new Set<MicrioImage>()
		const imagesById = new Map<string, MicrioImage>()
		for (const img of this.#images) {
			imagesById.set(img.id, img)
		}
		const book3d = (this.#book3d = new BookViewer({
			_canvas: micrio.canvas.element,
			_images: items,
			_startPageIdx: pageIdx,
			_hardCover: typeof config.settings?.hardcover === 'boolean' ? config.settings.hardcover : undefined,
			_lightingPreset: typeof config.settings?.lighting === 'string' ? config.settings.lighting : undefined,
			_useIndividualAspects: individualAspects,
			_seeThroughMargins: individualAspects,
			_allowRotation: this.#allowBookRotation,
			_onPageChange: (p: number) => {
				void this.#goto(p)
			},
			_onPageFlipStart: (ev) => {
				micrio.events._dispatch('book-page-flip', ev)
			},
			_onDraw: (_drawn: { id: string; bounds: [number, number, number, number] }[]) => {
				const nextVisible = new Set<MicrioImage>()
				for (const drawn of _drawn) {
					const img = imagesById.get(drawn.id)
					if (!img) {
						continue
					}
					nextVisible.add(img)
					if (!visibleBookImages.has(img)) {
						visibleBookImages.add(img)
						img.visible.set(true)
					}
					if (!img.camera._getXYDirectOverride) {
						book3d._hookImageBook3d(img)
					}
					img.state.view.set(drawn.bounds)
				}
				for (const img of visibleBookImages) {
					if (!nextVisible.has(img)) {
						visibleBookImages.delete(img)
						img.visible.set(false)
					}
				}
			},
		}))
		micrio.events.unhookScroll()
		micrio.events.unhookPinch()
		for (const img of this.#images) {
			book3d._hookImageBook3d(img)
		}
		parent.camera._zoomOverride = (n: number) => {
			book3d.zoom(n)
		}
		parent.camera._isZoomedInOverride = () => book3d.isZoomedIn()
		parent.camera._flyToFullViewOverride = (opts) => book3d.flyToFullView(opts)
		const book3dController = book3d._createController()
		this._props.controller?._setBook3d(book3dController)
		void this.#book3d._ready.then(() => {
			// A late resolve after the gallery was removed must not touch a torn-down parent.
			if (!this.isConnected) {
				return
			}
			parent._placed = true
			this.#frameChanged()
			micrio.events._dispatch('book-ready', book3dController)
		})
	}

	/** Builds the scrubber bar DOM (ticks, track, handle, prev/next buttons). */
	#buildScrubber() {
		const total = this.#pageToImages.length
		if (this.#images.length === 0 || total <= 1 || this.querySelector('ul')) {
			return
		}
		const $i18n = get(i18n)
		const dense = total > 24
		const tickStep = dense ? Math.max(1, Math.ceil(total / 24)) : 1
		const curr = this.#currentPage

		const prevBtn = createElement('micrio-button', {
			parent: this,
			setProps: {
				type: 'prev',
				title: $i18n._galleryPrev,
				disabled: curr <= 0,
				onclick: () => this.#goto(this.#currentPage - 1),
			},
		})
		this.#prevBtn = prevBtn instanceof MicrioElement ? prevBtn : null

		if (this.#isBook3D && this.#allowBookRotation) {
			createElement('micrio-button', {
				parent: this,
				setProps: {
					type: 'rotateLeft',
					title: $i18n._galleryRotateLeft,
					onclick: () => this.#book3d?.rotateView(-1),
				},
			})
		}

		const ul = createElement('ul', {
			className: dense ? 'dense' : '',
			parent: this,
			events: {
				pointerdown: (e: Event) => {
					if (e instanceof PointerEvent) {
						this.#scrubStart(e)
					}
				},
				pointermove: (e: Event) => {
					if (e instanceof PointerEvent) {
						this.#scrubPointerMove(e)
					}
				},
				pointerleave: () => {
					this.#hoverIdx = -1
					this.#updateScrubber()
				},
			},
		})
		this.#_ul = ul
		ul.addEventListener('touchstart', this.#scrubStart, { passive: false })

		const trackFill = createElement('span')
		this.#trackFillEl = trackFill
		createElement('span', { parent: ul, children: [trackFill] })

		const tickEls: HTMLElement[] = []
		const tickPages: number[] = []
		for (let i = 0; i < total; i++) {
			if (dense && i % tickStep !== 0 && i !== total - 1) {
				continue
			}
			tickPages.push(i)
			tickEls.push(
				createElement('span', {
					attrs: dense && i % (tickStep * 5) === 0 ? { 'data-major': '' } : {},
					style: { left: `${total > 1 ? (i / (total - 1)) * 100 : 50}%` },
				}),
			)
		}
		this.#tickEls = tickEls
		this.#tickPages = tickPages
		createElement('span', { parent: ul, children: tickEls })

		this.#handleEl = createElement('button', {
			parent: ul,
			props: { role: 'slider', tabIndex: 0 },
			attrs: { 'aria-label': 'Gallery position', 'aria-valuemin': '1', 'aria-valuemax': String(total) },
		})

		this.#handleLabelEl = createElement('span', { parent: ul })
		this.#hoverLabelEl = createElement('span', { attrs: { 'data-part': 'hover-label' } })

		const nextBtn = createElement('micrio-button', {
			parent: this,
			setProps: {
				type: 'next',
				title: $i18n._galleryNext,
				disabled: curr >= total - 1,
				onclick: () => this.#goto(this.#currentPage + 1),
			},
		})
		this.#nextBtn = nextBtn instanceof MicrioElement ? nextBtn : null

		if (this.#isBook3D && this.#allowBookRotation) {
			createElement('micrio-button', {
				parent: this,
				setProps: {
					type: 'rotateRight',
					title: $i18n._galleryRotateRight,
					onclick: () => this.#book3d?.rotateView(1),
				},
			})
		}
	}

	/** Updates scrubber bar state: track fill, ticks, handle position, labels. */
	#updateScrubber() {
		const total = this.#pageToImages.length
		if (!total) {
			return
		}
		const curr = this.#currentPage
		const dense = total > 24
		const fillPct = total > 1 ? (curr / (total - 1)) * 100 : 0
		const left = this.#_ul && !this.#dragging ? this.#getX(curr) : this.#_left

		const trackFill = this.#trackFillEl
		if (trackFill) {
			const width = `${fillPct}%`
			if (trackFill.style.width !== width) {
				trackFill.style.width = width
			}
		}

		for (let idx = 0; idx < this.#tickEls.length; idx++) {
			const i = this.#tickPages[idx]
			const tick = this.#tickEls[idx]
			tick.toggleAttribute('data-active', i === curr)
			tick.toggleAttribute('data-hover', i === this.#hoverIdx)
		}

		const handle = this.#handleEl
		if (handle) {
			const leftPx = `${left}px`
			if (handle.style.left !== leftPx) {
				handle.style.left = leftPx
			}
			handle.classList.toggle('dragging', this.#dragging)
			handle.setAttribute('aria-valuenow', String(curr + 1))
		}

		const hl = this.#handleLabelEl
		if (hl) {
			const leftPx = `${left}px`
			if (hl.style.left !== leftPx) {
				hl.style.left = leftPx
			}
			hl.classList.toggle('dragging', this.#dragging)
			const label = this.#pageLabel(curr)
			if (hl.dataset.page !== label) {
				hl.dataset.page = label
				hl.textContent = label + (dense ? ` / ${this.#images.length}` : '')
			}
		}

		const hoverLabel = this.#hoverLabelEl
		if (hoverLabel) {
			if (this.#hoverIdx >= 0 && this.#hoverIdx !== curr && !this.#dragging) {
				if (!hoverLabel.isConnected) {
					this.#_ul?.append(hoverLabel)
				}
				hoverLabel.style.left = `${total > 1 ? (this.#hoverIdx / (total - 1)) * 100 : 50}%`
				hoverLabel.textContent = this.#pageLabel(this.#hoverIdx)
			} else if (hoverLabel.isConnected) {
				hoverLabel.remove()
			}
		}

		if (this.#prevBtn) {
			this.#prevBtn.querySelector('button')?.toggleAttribute('disabled', curr <= 0)
		}
		if (this.#nextBtn) {
			this.#nextBtn.querySelector('button')?.toggleAttribute('disabled', curr >= total - 1)
		}
	}

	/** @internal */
	_onDestroy() {
		// A scrub drag in flight has its move/up listeners on `globalThis` and only `#scrubStop`
		// removes them, so a gallery removed mid-drag would otherwise keep scrubbing (and keep
		// driving `#goto` and camera animations) from a detached element.
		if (this.#dragging) {
			// `_getMicrio()` walks a parent chain that is already gone here, so release the
			// shared render flag through the image this gallery was built for.
			this.#parentImage.engine.micrio._keepRendering = false
			this.#scrubStop()
		}
		// `Frame` only removes a callback by running it, so a book left mid-flip keeps queuing its
		// own frame forever — and keeps driving `img.visible`/`state.view` on this removed gallery.
		// `#loadBook3d` already stops a book it replaces; the teardown path has to do the same.
		if (this.#book3d) {
			this._props.controller?._setBook3d()
			this.#book3d._stop()
			this.#book3d = undefined
			const micrio = this.#parentImage?.engine.micrio
			if (micrio?.isConnected) {
				micrio.events.hookZoom()
			}
		}
		this.#omni?.destroy()
		this.#omni = undefined
		this.#swipeGallery?._destroy()
		this.#swipeGallery = undefined
	}
}

customElements.define('micrio-gallery', MicrioGallery)

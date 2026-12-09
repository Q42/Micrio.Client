/**
 * Manages the Micrio compute engine, render loop, tile loading, and WebGL integration.
 * @author Marcel Duin <marcel@micr.io>
 */

import type { TextureBitmap } from './textures'
import type { HTMLMicrioElement } from '$core/element'
import type { Unsubscriber } from '$core/store'
import type { Camera } from '$core/camera'
import type { Models } from '$types/models'

import { MicrioImage } from '$core/image'
import { DEFAULT_TILE_SIZE } from '$core/globals'
import { get } from '$core/store'
import { Frame } from '$core/frame'
import { archive } from '$utils/archive'
import { Browser } from '$utils/browser'
import { loadTexture, runningThreads, numThreads, abortDownload } from './textures'

import { TileCanvas } from './tile-canvas'
import type Image from './tile-image'
import { segsX, segsY } from './constants'
import { type Bicubic, easeInOut } from './easing'
import { Viewport } from './shared'

/** The tile's request/upload phase. `FAILED` is terminal, like `DRAWN`, until eviction. */
const TILE_EMPTY = 0
const TILE_REQUESTED = 1
const TILE_READY = 2
const TILE_DRAWN = 3
const TILE_FAILED = 3
type TileLoadState = typeof TILE_EMPTY | typeof TILE_REQUESTED | typeof TILE_READY | typeof TILE_DRAWN

interface TileEntry {
	/** @internal */
	_texture?: WebGLTexture
	/** @internal */
	_loadState: TileLoadState
	/** @internal */
	_opacity: number
	/** @internal */
	_loadedAt?: number
	/** @internal */
	_deleteAt?: number
	/** @internal */
	_timeoutId?: ReturnType<typeof globalThis.setTimeout>
}

interface CanvasEntry {
	canvas: TileCanvas
	micrioImage: MicrioImage | Models.Omni.Frame
	/** The public Camera instance, present only for full canvases (not embeds). */
	camera?: Camera
}

/** Frees a decoded bitmap that will not be uploaded to a texture. @internal */
function closeTextureBitmap(img: TextureBitmap): void {
	if (globalThis.ImageBitmap !== undefined && img instanceof ImageBitmap && typeof img.close === 'function') {
		img.close()
	}
}

/**
 * The main Micrio compute controller class. Handles the engine lifecycle,
 * render loop, tile management, and WebGL integration.
 * Accessed via `micrio._engine`.
 * @internal
 */
export class Engine {
	/** Flag indicating the engine has been initialized and is ready. */
	ready = false

	/** Viewport for the main HTML element. */
	readonly el: Viewport = new Viewport()

	/** Shared Float32Array for standard tile vertex data. @internal */
	readonly _vertexBuffer: Float32Array = new Float32Array(6 * 3)
	/** Shared Float32Array for 360 tile vertex data. @internal */
	readonly _vertexBuffer360: Float32Array = new Float32Array(6 * 3 * segsX * segsY)

	/** Array holding all instantiated TileCanvas instances managed by this engine. @internal */
	readonly _canvases: TileCanvas[] = []

	/** Total number of tiles across all images in all canvases. @internal */
	_numTiles = 0
	/** Total number of Image instances across all canvases. @internal */
	_numImages = 0

	/** Timestamp of the current frame (performance.now()). */
	now = 0
	/** Flag indicating if any animation is active in any canvas this frame. @internal */
	_animating = false
	/** Overall loading progress (0-1) based on tiles drawn vs tiles needed. @internal */
	_progress = 0
	/** Total number of tiles needed across all canvases this frame. @internal */
	_toDrawTotal = 0
	/** Total number of tiles successfully drawn (or already loaded) across all canvases this frame. @internal */
	_doneTotal = 0

	/** Default duration (seconds) for crossfade between canvases. @internal */
	_crossfadeDuration = 0.25
	/** Default duration (seconds) for grid item transitions. @internal */
	_itemTransitionDuration = 0.5
	/** Default easing function for grid transitions. @internal */
	_itemTransitionTimingFunction: Bicubic = easeInOut
	/** Default duration (seconds) for transitions between 360 spaces. @internal */
	_spacesTransitionDuration = 0.5
	/** Default duration (seconds) for fading embedded images/videos. @internal */
	_embedFadeDuration = 0.5

	/** Elasticity factor for kinetic dragging (higher = more movement). @internal */
	_dragElasticity = 1

	/** Flag indicating if a `book3d` album is active. The album ships its own WebGL
	 *  renderer on the shared `<canvas>`, so the engine stays fully inert (no canvases,
	 *  render loop, or texture loading) while the DOM UI (markers, gallery controls) still works.
	 *  @internal
	 */
	_book3d = false

	/** Flag indicating a SOG Gaussian splat viewer owns the shared `<canvas>`. Like
	 *  `_book3d`, the engine stays inert so no tiles are loaded or drawn.
	 *  @internal
	 */
	_sog = false

	/** True when the SOG draws on its own transparent canvas above the photo
	 *  renderer, which keeps drawing tiles for the settled frame. @internal
	 */
	_sogHybrid = false

	/** In hybrid mode: false while the SOG is moving, so tile loading waits for
	 *  the frame the rotation settles on. @internal
	 */
	_sogSettled = true

	/** Flag indicating if a binary archive is being used. @internal */
	_hasArchive = false
	/** Layer offset when using an archive. @internal */
	_archiveLayerOffset = 0

	/** Number of "underzoom" levels. @internal */
	_underzoomLevels = 4
	/** Number of lowest resolution layers to skip loading initially. @internal */
	_skipBaseLevels = 0
	/** Minimum longest-side pixel size for pyramid levels (0 = disabled). @internal */
	_minLevelSize = 0

	/** Flag for barebone mode (minimal texture loading). @internal */
	_bareBone = false

	/** Flag indicating if the current context is a swipe gallery. @internal */
	_isSwipe = false

	/** Flag to disable panning during pinch gestures. @internal */
	_noPinchPan = false

	/** Target direction for 360 transition. @internal */
	_direction = 0
	/** Horizontal distance for 360 transition. @internal */
	_distanceX = 0
	/** Vertical distance for 360 transition. @internal */
	_distanceY = 0

	/** Estimated time per frame in seconds (used for animation speed normalization). @internal */
	_frameTime: number = 1 / 60

	/** Array storing references to all MicrioImage instances managed by the engine. @internal */
	#images: (MicrioImage | Models.Omni.Frame | undefined)[] = []
	/** Flag indicating if barebone mode is active. @internal */
	#bareBoneSetting = false
	/** Set of base tile indices (loaded, never evicted). @internal */
	#baseTiles = new Set<number>()
	/** Set storing the indices of tiles drawn in the current frame. @internal */
	#drawnSet = new Set<number>()
	/** Set storing the indices of tiles drawn in the previous frame. @internal */
	#prevDrawnSet = new Set<number>()
	/** Timestamp of the last idle tile eviction pass. */
	#lastEvictCheck = 0
	/** Unified tile state storage. @internal */
	#tiles = new Map<number, TileEntry>()
	/** Map tracking ongoing texture download requests. @internal */
	#requests = new Map<number, string>()
	/** Forget in-memory tiles after X seconds not drawn. */
	#deleteAfterSeconds: number

	/** Array storing store unsubscriber functions. @internal */
	#unsubscribe: Unsubscriber[] = []

	/** Per-canvas unsubscribers, released when that canvas is removed. @internal */
	#canvasUnsubs = new Map<MicrioImage, Unsubscriber>()

	/** Maps engine-level Image instances to their MicrioImage for embedded images. @internal */
	#engImageToMicrio = new Map<Image, MicrioImage | Models.Omni.Frame>()
	/** Reverse map: MicrioImage → engine Image for O(1) lookup in video callbacks. @internal */
	#micrioToEngImage = new Map<MicrioImage | Models.Omni.Frame, Image>()

	/** If true, prevents the engine from auto-setting direction during 360 transitions. @internal */
	_preventDirectionSet = false

	/** Static Float32Array holding texture coordinates for a standard quad. @internal */
	static readonly _textureBuffer: Float32Array = Engine.#getTextureBuffer(1, 1)
	/** Static Float32Array holding texture coordinates for the 360 sphere. @internal */
	static _textureBuffer360: Float32Array

	/** Flag indicating if the current context is a gallery. @internal */
	#isGallery = false

	#drawing = false

	/** The currently active canvas entry. @internal */
	#activeCanvasEntry: CanvasEntry | null = null
	/** Map from MicrioImage/Frame → canvas entry (O(1) direct lookup). @internal */
	#entryByImage = new Map<MicrioImage | Models.Omni.Frame, CanvasEntry>()

	/** Bound video `play` listener, so the same reference can be added and removed. @internal */
	#onVideoPlay = () => {
		this.render()
	}

	/** The video element that currently has {@link #onVideoPlay} attached. @internal */
	#currentVideo: HTMLVideoElement | undefined

	/** Returns the engine TileCanvas for a MicrioImage, or undefined. @internal */
	_getCanvas(img: MicrioImage | Models.Omni.Frame): TileCanvas | undefined {
		return this.#entryByImage.get(img)?.canvas
	}

	/**
	 * Returns the engine Image backing a MicrioImage or Omni frame, or undefined.
	 *
	 * A canvas holds one engine Image per source, and every embed of a parent image shares the
	 * parent's canvas, so an operation on one embed cannot look itself up by "the first image
	 * with `_localIdx > 0`" — that is whichever embed happened to be added first.
	 * @internal
	 */
	_getEngImage(img: MicrioImage | Models.Omni.Frame): Image | undefined {
		return this.#micrioToEngImage.get(img)
	}

	/** Stores a canvas entry in the lookup maps. @internal */
	#setEntry(entry: CanvasEntry): void {
		this.#entryByImage.set(entry.micrioImage, entry)
	}

	/** The main HTMLMicrioElement instance. */
	micrio: HTMLMicrioElement

	constructor(micrio: HTMLMicrioElement) {
		this.micrio = micrio
		if (Browser.iOS) {
			this.#deleteAfterSeconds = 5
		} else {
			this.#deleteAfterSeconds = get(this.micrio.canvas.isMobile) ? 30 : 90
		}
		this.render = this.render.bind(this)
		this.#unsubscribe.push(micrio.current.subscribe(this.#setCanvas.bind(this)))
	}

	/**
	 * Generates a Float32Array containing texture coordinates for a quad.
	 *
	 * Each cell holds two triangles (12 floats: 6 vertices of `u, v`), laid out contiguously as
	 * `(u0,v0) (u0,v1) (u1,v0)` then `(u0,v1) (u1,v1) (u1,v0)`, where `u0 = x/segX`,
	 * `u1 = (x+1)/segX` and likewise for `v`. The vertex indices for one cell are the same six
	 * in both runs:
	 *
	 * ```
	 * u indices:  0 2 6   4 8 10
	 * v indices:  1 5 11  3 7 9
	 * ```
	 *
	 * so the two assignments below write all twelve floats by chaining equalities: the inner
	 * parenthesized assignment sets each vertex's base coordinate (`x/segX` or `y/segY`), and
	 * the `+ dX` / `+ dY` applied to it yields the second edge. Kept compact because it runs
	 * once per quad type, not per frame.
	 * @internal
	 */
	static #getTextureBuffer(segX: number, segY: number): Float32Array {
		const b = new Float32Array(2 * 6 * segX * segY)
		const dX = 1 / segX,
			dY = 1 / segY
		for (let i = 0, y = 0; y < segY; y++) {
			for (let x = 0; x < segX; x++, i += 12) {
				b[i + 3] = b[i + 7] = b[i + 9] = (b[i + 1] = b[i + 5] = b[i + 11] = y * dY) + dY
				b[i + 4] = b[i + 8] = b[i + 10] = (b[i + 0] = b[i + 2] = b[i + 6] = x * dX) + dX
			}
		}
		return b
	}

	/**
	 * Initializes the engine and prepares the 360 texture buffer.
	 * @internal
	 */
	_load(): void {
		if (this.ready) {
			return
		}

		Engine._textureBuffer360 = Engine.#getTextureBuffer(segsX, segsY)

		this.ready = true

		this.#unsubscribe.push(
			this.micrio.barebone.subscribe((b) => {
				this._bareBone = b
				this.#bareBoneSetting = b
			}),
		)
	}

	/**
	 * Callback for the engine to request drawing a tile.
	 * @internal
	 * @returns True if the tile texture is ready and drawn, false otherwise.
	 */
	_drawTile = (
		imgIdx: number,
		i: number,
		layer: number,
		x: number,
		y: number,
		opacity: number,
		animating: boolean,
		targetLayer: boolean,
	): boolean => {
		// The slot of a released embed is cleared; nothing should be drawing it any more.
		const c = this.#images[imgIdx]
		if (c === undefined) {
			return false
		}
		this.#drawnSet.add(i)
		const tile = this.#getTileEntry(i)
		tile._deleteAt = undefined

		const numLoading = runningThreads()
		const hasCamera = 'camera' in c
		const isVideo = hasCamera && c._isVideo
		const is360 = hasCamera && c._is360
		const img = hasCamera ? c : c.image
		const frame = '_frame' in c ? c._frame : undefined

		if (tile._loadState === TILE_EMPTY && numLoading < numThreads) {
			if (this.#bareBoneSetting ? numLoading > 2 && animating : targetLayer && animating && numLoading > 0) {
				return false
			}

			if (isVideo && !is360) {
				tile._loadState = TILE_READY
				tile._texture = this.micrio._webgl._getTexture()
			} else {
				tile._loadState = TILE_REQUESTED
				const src = img._getTileSrc(layer, x, y, frame)
				if (src) {
					// Read the setting only when a load actually starts; this used to be a store
					// read for every drawn tile on every frame.
					this._getTexture(i, src, animating, { noSmoothing: hasCamera && c.$settings.noSmoothing })
				} else {
					tile._loadState = TILE_EMPTY
					return false
				}
			}
		} else if (tile._loadState >= TILE_READY) {
			if (!this.#drawing) {
				this.#drawStart()
			}

			if (tile._texture) {
				if (isVideo) {
					if (!img._video || !img._video.dataset.playing) {
						return false
					}
					this.micrio._webgl._updateTexture(tile._texture, img._video)
				}
				this.micrio._webgl._drawTile(tile._texture, opacity, is360)
			}

			if (tile._loadState === TILE_READY) {
				tile._loadState = TILE_DRAWN
				tile._loadedAt = this.now
			}

			// `TILE_FAILED` shares the terminal `TILE_DRAWN` value but has no texture:
			// reporting it as drawn let the hybrid overlay hide its SOG backdrop in
			// front of an empty tile.
			return Boolean(tile._texture)
		}
		return false
	}

	/** @internal */
	_getTileOpacity = (i: number): number => {
		return this.#tiles.get(i)?._opacity || 0
	}

	/** @internal */
	_setTileOpacity = (i: number, direct = false, imageOpacity = 1): number => {
		const tile = this.#tiles.get(i)
		if (!tile) {
			return 0
		}
		if (tile._opacity < 1) {
			if (direct) {
				tile._opacity = 1
			} else if (tile._loadedAt && tile._loadedAt > 0) {
				tile._opacity = Math.min(1, (this.now - tile._loadedAt) / 250) * imageOpacity
			} else {
				tile._opacity = 0
			}
		}
		return tile._opacity
	}

	/** @internal */
	_setImageVisible = (img: Image, visible: boolean): void => {
		const micrioImage = this.#engImageToMicrio.get(img)
		if (micrioImage && 'visible' in micrioImage) {
			micrioImage.visible.set(visible)
		}
	}

	/** Unbinds event listeners, stops rendering, and cleans up resources. @internal */
	_unbind(): void {
		this.#stop()
		while (this.#unsubscribe.length > 0) {
			this.#unsubscribe.pop()?.()
		}
		for (const unsub of this.#canvasUnsubs.values()) {
			unsub()
		}
		this.#canvasUnsubs.clear()
		// The last `video` emission added a listener to a real video element; unsubscribing does
		// not run the callback that would remove it, so the element would keep the engine alive.
		if (this.#currentVideo) {
			this.#currentVideo.removeEventListener('play', this.#onVideoPlay)
			this.#currentVideo = undefined
		}
		for (const src of this.#requests.values()) {
			abortDownload(src)
		}
		this.#requests.clear()
		for (const [idx, tile] of this.#tiles.entries()) {
			if (tile._timeoutId) {
				clearTimeout(tile._timeoutId)
			}
			this.#deleteTile(idx)
		}
		this.#tiles.clear()
		this.#reset()
	}

	/**
	 * Drops every tile's GPU handle so a restored WebGL context uploads its textures again.
	 *
	 * A lost context invalidates all of its objects, but the tile entries keep the handles and
	 * `_loadState >= TILE_READY`, so `#drawTile` would keep drawing the dead handle. `#cleanup` only
	 * evicts an out-of-view tile after `#deleteAfterSeconds`, so an in-view tile would never
	 * be reloaded and the viewer would stay blank. In-flight requests belong to the old context
	 * too, and `_getTexture` refuses an index that is still requested.
	 * @internal
	 */
	_resetTiles(): void {
		for (const tile of this.#tiles.values()) {
			tile._texture = undefined
			tile._loadState = TILE_EMPTY
			tile._deleteAt = undefined
			if (tile._timeoutId) {
				clearTimeout(tile._timeoutId)
				tile._timeoutId = undefined
			}
		}
		// Deleting the entry currently being visited is safe for a Map iterator, so this is a
		// plain loop rather than a snapshot copy.
		for (const [idx, src] of this.#requests) {
			abortDownload(src)
			this.#deleteRequest(idx)
		}
	}

	/**
	 * Adds a new image canvas instance to the engine.
	 * @internal
	 */
	#addCanvas(c: MicrioImage): void {
		if (this._book3d) {
			return
		}
		const i = c.$info
		if (c.error) {
			this.micrio._loading.set(false)
			return
		}

		if (!c._noImage && (!i.width || !i.height)) {
			throw new Error('Invalid Micrio image size')
		}

		const settings = c.$settings

		this.#isGallery = Boolean(this.micrio.gallery) || c._isOmni

		const hasArchive = Boolean(settings.gallery?.archive) || (c._isOmni && Number.parseFloat(i.version) >= 5)
		if (hasArchive) {
			this._hasArchive = true
			this._archiveLayerOffset = settings.gallery?.archiveLayerOffset ?? 0
		}
		// Both of these are engine-level, so they are set for *every* canvas rather than only
		// when a bundle opts in: otherwise one v3.x (or `skipBaseLevels`) image downgrades the
		// level of detail of every image opened afterwards in the same element.
		this._underzoomLevels = i.version && Number.parseFloat(i.version) <= 3.1 ? 8 : 4
		this._minLevelSize = settings?.minLevelSize ?? 0

		if (i.is360) {
			settings.limitToCoverScale = false
		}
		const coverLimit = Boolean(settings.limitToCoverScale)
		const coverStart = coverLimit || settings.initType === 'cover'

		if (c._noImage) {
			this.micrio._loading.set(false)
		}

		const focus = [0.5, 0.5]
		const f = settings.focus
		const isSpaces = Boolean(i.spacesId)
		if (f) {
			if (!Number.isNaN(f[0]) && f[0] !== null) {
				focus[0] = f[0]
			}
			if (!Number.isNaN(f[1]) && f[1] !== null) {
				focus[1] = f[1]
			}
		}

		const vid360 = settings._360?.video
		const is360Video = i.is360 && vid360 && (vid360.src || ('video' in vid360 && vid360.video))

		const gallerySwitch = c._isOmni || (this.#isGallery && settings.gallery?.type === 'switch')

		const numOmniLayers = Math.max(1, settings.omni?.layers?.length ?? 1)
		if (settings.omni) {
			settings.omni.layerStartIndex = Math.min(numOmniLayers - 1, settings.omni?.layerStartIndex ?? 0)
		}

		const canvas = new TileCanvas(
			this,
			i.width,
			i.height,
			c._opacity,
			coverLimit,
			i.tileSize ?? DEFAULT_TILE_SIZE,
			i.is360 ?? false,
			c._noImage,
			Boolean(i.isDeepZoom),
			settings.freeMove ?? false,
			coverStart,
			settings.zoomLimit || 1,
			settings.zoomLimitDPRFix !== false ? this.micrio.canvas.getRatio(c.$settings) : 1,
			settings.camspeed ?? 1,
			c.camera.rotationY,
			gallerySwitch,
			settings.gallery !== undefined && settings.gallery.isSpreads === true && settings.gallery.type === 'swipe',
			c._isOmni,
			settings.pinchZoomOutLimit ?? false,
			numOmniLayers,
			Boolean(i.isSingle || is360Video),
			settings.omni?.layerStartIndex ?? 0,
			false,
		)

		c._placed = true
		canvas._micrioImage = c
		this.#setEntry({ canvas, micrioImage: c, camera: c.camera })
		this.#images.push(c)

		this.#bindCamera(c)

		if (c.opts.area) {
			c.camera.setArea(c.opts.area, { direct: true, noDispatch: true, noRender: true })
		}

		if (settings?.restrict) {
			c.camera.setLimit(settings.restrict)
		}

		if (settings?.crossfadeDuration) {
			this._crossfadeDuration = settings.crossfadeDuration
		}
		if (settings?.embedFadeDuration) {
			this._embedFadeDuration = settings.embedFadeDuration
		}
		if (settings?.dragElasticity !== undefined) {
			this._dragElasticity = settings.dragElasticity
		}
		this._skipBaseLevels = settings?.skipBaseLevels ?? 0

		if (settings?.omni) {
			canvas._omniDistance = -(settings.omni.distance ?? 0)
			canvas._omniFieldOfView = settings.omni.fieldOfView ?? 0
			canvas._omniVerticalAngle = settings.omni.verticalAngle ?? 0
			canvas._omniOffsetX = settings.omni.offsetX ?? 0
			canvas._layerCrossfade = settings.omni.layerMode === 'crossfade'
			c.state.view.set([0, 0, 1, 1])
		}
		if (Object.hasOwn(this.micrio.dataset, 'limited') && c.canvas) {
			c.canvas._limited = true
		}

		canvas._sendViewport()

		if (this._numTiles > 0) {
			const coarsest = canvas.images[0]?._layers.at(-1)
			if (coarsest && coarsest._cols * coarsest._rows > 1) {
				for (let idx = coarsest._start; idx < coarsest._end; idx++) {
					this.#baseTiles.add(idx)
				}
			} else {
				this.#registerBaseTile(this._numTiles - 1)
			}
		}

		const v = get(c.state.view) || settings.view
		if (v && !(v[0] === 0 && v[1] === 0 && v[2] === 1 && v[3] === 1)) {
			canvas._setView(v[0] + v[2] / 2, v[1] + v[3] / 2, v[2], v[3], false, false, false, false)
		} else if ((isSpaces || !i.is360) && focus.toString() !== '0.5,0.5') {
			canvas.camera.setCoo(focus[0], focus[1], 0)
			settings.focus = undefined
		}

		// Scoped to this canvas rather than to the engine: `_removeCanvas` has to be able to
		// release it, or a closed image keeps its video element subscribed forever.
		let currentVideo: HTMLVideoElement | undefined
		const unsubVideo = c.video.subscribe((video) => {
			if (currentVideo) {
				currentVideo.removeEventListener('play', this.#onVideoPlay)
			}
			currentVideo = video ?? undefined
			this.#currentVideo = currentVideo
			if (currentVideo) {
				currentVideo.addEventListener('play', this.#onVideoPlay)
			}
		})
		this.#canvasUnsubs.set(c, () => {
			unsubVideo()
			// Unsubscribing does not run the callback that would release the listener; a
			// removed canvas's detached video would otherwise keep requesting frames.
			currentVideo?.removeEventListener('play', this.#onVideoPlay)
			if (this.#currentVideo === currentVideo) {
				this.#currentVideo = undefined
			}
			currentVideo = undefined
		})

		if (c._noImage) {
			c.visible.set(true)
		}

		this.#setCanvas(c)
	}

	/**
	 * Binds a MicrioImage's Camera instance to the engine canvas and typed arrays.
	 * @internal
	 */
	#bindCamera(img: MicrioImage): void {
		const entry = this.#entryByImage.get(img)
		if (!entry) {
			return
		}
		img.camera._bindEngineCanvas(entry.canvas)
	}

	#setCanvas(canvas?: MicrioImage): void {
		if (!canvas || (canvas._placed && canvas === this.#activeCanvasEntry?.micrioImage)) {
			return
		}
		if (this._book3d) {
			return
		}

		if (!canvas._placed) {
			const current = get(this.micrio.current)
			if (!current || (!canvas.$info.isIIIF && canvas.$info.id !== current.id)) {
				return
			}
			this.#addCanvas(canvas)
			if (canvas._embeds.length > 0) {
				for (const e of canvas._embeds) {
					void this._addEmbed(e, canvas)
				}
			}
		} else if (canvas !== this.#activeCanvasEntry?.micrioImage) {
			const entry = this.#entryByImage.get(canvas)
			if (!entry) {
				return
			}
			if (entry.canvas._hasParent) {
				return
			}

			const previous = this.#activeCanvasEntry
			// Only a 360 canvas has a heading worth carrying: a 2D camera's 360 state is unused.
			const previousCamera = previous?.canvas.is360 ? previous.canvas._camera360 : undefined
			const pitch = previousCamera?._pitch ?? 0
			this.#activeCanvasEntry = entry

			if (canvas._is360 && previousCamera && !this._preventDirectionSet) {
				// The viewer keeps the heading it had. `_yaw` is the space-frame yaw — each
				// image's `rotationY` is only what places its own content under that direction —
				// and `_setDirection` stores the yaw of that rotated frame, hence its `_baseYaw`.
				// The waypoint vector's `_direction`/`_distance*` still drive the parallax walk
				// offset (`_moveTo`).
				const camera = entry.canvas._camera360
				entry.canvas._setDirection(previousCamera._yaw + camera._baseYaw, pitch, true)
			}

			if (entry.canvas._targetOpacity === 0) {
				entry.canvas._fadeIn()
			}

			if (canvas.$settings.omni?.layerStartIndex) {
				canvas.state.layer.set(canvas.$settings.omni.layerStartIndex)
			}
			this._preventDirectionSet = false
			this.ready = true
			this.render()
		}
	}

	/** Places a MicrioImage on the engine directly, without touching the `current` store. @internal */
	_addCanvasDirect(c: MicrioImage): void {
		if (c._placed) {
			return
		}
		this.#addCanvas(c)
	}

	/** Removes a canvas instance from the engine. @internal */
	_removeCanvas(c: MicrioImage): void {
		if (!c._placed) {
			throw new Error('Canvas is not placed yet')
		}
		const entry = this.#entryByImage.get(c)
		if (!entry) {
			return
		}
		// Embeds share their parent's canvas, so they have to be detached with it. Leaving their
		// entries pointing at a canvas that is no longer in `_canvases`, with `_placed` still
		// true, makes the re-add loop in `#setCanvas` skip them (`_addEmbed` returns early), so
		// they would never be drawn again after `close()` + `open()`.
		const embeds: (MicrioImage | Models.Omni.Frame)[] = []
		for (const img of entry.canvas.images) {
			const owner = this.#engImageToMicrio.get(img)
			if (owner !== undefined && owner !== c) {
				embeds.push(owner)
			}
		}
		for (const embed of embeds) {
			this._removeEmbed(embed)
		}
		entry.canvas._remove()
		this.#entryByImage.delete(c)
		// `close()` + `open()` is a supported cycle, so everything this canvas held has to go:
		// its tiles (a base tile is never evicted by `#cleanup`), its slot in `#images`, and the
		// video subscription it registered. Otherwise each cycle keeps a WebGL texture and a
		// reference to the image alive for the life of the element.
		for (const img of entry.canvas.images) {
			this.#releaseTiles(img)
		}
		const idx = this.#images.indexOf(c)
		if (idx >= 0) {
			this.#images[idx] = undefined
		}
		const unsub = this.#canvasUnsubs.get(c)
		if (unsub) {
			unsub()
			this.#canvasUnsubs.delete(c)
		}
		// The image is unplaced again, so a later `#setCanvas` rebuilds its canvas. Leaving it
		// "placed" — with no entry and no canvas — would make `#setCanvas` return early forever
		// and the image could never be shown again.
		c._placed = false
		if (this.#activeCanvasEntry === entry) {
			this.#activeCanvasEntry = null
		}
		this.render()
	}

	/** Requests the next animation frame from the shared {@link Frame} scheduler. */
	render(): void {
		if (this._book3d) {
			return
		}
		Frame.request(this.#draw)
	}

	#draw = (now: number = performance.now()): void => {
		if (!this.micrio.isConnected || !this.micrio.$current) {
			return
		}
		if (this._book3d) {
			return
		}

		this.#drawing = false

		const more = this._shouldDraw(now)

		if (this._sog && (!this._sogHybrid || !this._sogSettled)) {
			// The SOG viewer does the drawing, but it mirrors Micrio's camera: run
			// the same camera/animation step, then publish the view that came out
			// of it. The tile canvas neither draws nor loads textures. In hybrid
			// mode this only runs while the SOG moves: the photo is untouched,
			// so no per-frame tiles are requested.
			for (const c of this._canvases) {
				c._notifyView()
			}
			this.micrio.events._dispatch('draw')
			if (
				this._animating ||
				this.micrio._keepRendering ||
				this.micrio.events.isNavigating ||
				this.micrio.$current?._video?.paused === false
			) {
				this.render()
			}
			return
		}

		if (
			more ||
			this.micrio._keepRendering ||
			this.micrio.events.isNavigating ||
			this.micrio.$current?._video?.paused === false
		) {
			this.render()
		}

		if (this.#isGallery) {
			this.#drawStart()
		}
		this.#drawnSet.clear()
		for (const c of this._canvases) {
			c._draw()
		}

		this.micrio.events._dispatch('draw')

		this.#cleanup()

		this.micrio._webgl._drawEnd()
	}

	/** @internal */
	_shouldDraw(now: number): boolean {
		// At least 1ms: two draws in the same millisecond (the synchronous `_drawSync`, or a resize
		// burst) would otherwise make this Infinity and stall every opacity step for that frame.
		this._frameTime = 1000 / Math.max(1, Math.min(33, now - this.now))
		this.now = now
		this._doneTotal = 0
		this._toDrawTotal = 0
		this._animating = false
		for (const c of this._canvases) {
			c._shouldDraw()
		}
		return this._animating || this._progress < 1
	}

	#stop(): void {
		Frame.cancel(this.#draw)
	}

	/** Gets or creates a tile entry for the given index. @internal */
	#getTileEntry(i: number): TileEntry {
		let tile = this.#tiles.get(i)
		if (!tile) {
			tile = { _loadState: TILE_EMPTY, _opacity: 0 }
			this.#tiles.set(i, tile)
		}
		return tile
	}

	/** Registers a base tile index (mark loaded, cache in set). @internal */
	#registerBaseTile(idx: number): void {
		// In hybrid mode the SOG is the backdrop, so a base tile may not be assumed
		// opaque: that would report the target layer complete and stop the render
		// loop before the tile has actually loaded and drawn.
		const tile = this.#getTileEntry(idx)
		if (!this._sogHybrid) {
			tile._opacity = 1
		}
		this.#baseTiles.add(idx)
	}

	/** Prepares the WebGL context for drawing a new frame. @internal */
	#drawStart(): void {
		if (this.#drawing) {
			return
		}
		this.micrio._webgl._drawStart()
		this.#drawing = true
	}

	/**
	 * Initiates loading of a texture using the texture loader utility.
	 * @internal
	 */
	_getTexture(
		i: number,
		src: string,
		ani: boolean,
		opts: {
			force?: boolean
			noSmoothing?: boolean
		} = {},
	): void {
		const tile = this.#tiles.get(i)
		if (tile?._texture || this.#requests.has(i) || (!opts.force && runningThreads() >= numThreads)) {
			return
		}
		const inArchive = archive.db.has(src)
		if (!inArchive) {
			this.micrio._loading.set(true)
		}
		this.#requests.set(i, src)
		;(inArchive ? archive._getImage(src) : loadTexture(src))
			.then((img) => {
				// The tile can be released while its download is in flight (`#releaseTiles` aborts
				// what it can, but an already-completed fetch still resolves). Uploading then
				// re-creates the entry and a GPU texture that nothing will ever free.
				if (this.#requests.get(i) !== src) {
					closeTextureBitmap(img)
					return
				}
				this.#gotTexture(i, img, ani, opts.noSmoothing)
			})
			.catch(() => {
				// Only the request this call created may be settled: `#cleanup` and `#releaseTiles`
				// delete requests, and a later frame can start a new one for the same index.
				if (this.#requests.get(i) !== src) {
					return
				}
				this.#deleteRequest(i)
				const failed = this.#tiles.get(i)
				if (failed?._loadState === TILE_REQUESTED) {
					// The tile failed (or its request was aborted) without a texture. Leave it
					// terminal and counted so `_progress` can reach 1 and the render loop stops;
					// normal eviction retries it once it has been out of view.
					failed._loadState = TILE_FAILED
					failed._loadedAt = performance.now()
				}
			})
	}

	/** @internal */
	#gotTexture(i: number, img: TextureBitmap, ani: boolean, noSmoothing?: boolean): void {
		const tile = this.#getTileEntry(i)
		tile._texture = this.micrio._webgl._getTexture(img, tile._texture, noSmoothing)
		closeTextureBitmap(img)
		tile._loadState = TILE_READY

		tile._timeoutId = setTimeout(
			() => {
				this.#deleteRequest(i)
			},
			ani ? 150 : 50,
		)
	}

	/** @internal */
	#deleteRequest(i: number): void {
		this.#requests.delete(i)
		const tile = this.#tiles.get(i)
		if (tile?._timeoutId) {
			clearTimeout(tile._timeoutId)
			tile._timeoutId = undefined
		}

		if (this.#requests.size === 0) {
			this.micrio._loading.set(false)
		}
	}

	/** @internal */
	#deleteTile(idx: number): void {
		const tile = this.#tiles.get(idx)
		if (tile) {
			if (tile._texture) {
				this.micrio._webgl.gl?.deleteTexture(tile._texture)
				tile._texture = undefined
			}
			if (tile._timeoutId) {
				clearTimeout(tile._timeoutId)
			}
			this.#tiles.delete(idx)
		}
	}

	/**
	 * Checks if a tile (by global index) is inside the current camera viewport of its canvas.
	 * @internal
	 */
	#isTileInViewport(idx: number): boolean {
		for (const c of this._canvases) {
			if (c._isTileInViewport(idx)) {
				return true
			}
		}
		return false
	}

	/**
	 * Performs cleanup after each frame.
	 * @internal
	 */
	#cleanup(): void {
		const now = this.now || performance.now()

		for (const idx of this.#prevDrawnSet) {
			if (this.#drawnSet.has(idx)) {
				continue
			}
			if (this.#baseTiles.has(idx)) {
				continue
			}

			const tile = this.#tiles.get(idx)
			if (!tile || tile._loadState === TILE_EMPTY) {
				continue
			}

			tile._opacity = 0

			switch (tile._loadState) {
				case TILE_REQUESTED: {
					const request = this.#requests.get(idx)
					if (request) {
						abortDownload(request)
						// The abort rejection is ignored by the `src` guard in `_getTexture`, and a
						// surviving request entry would make the next request early-return forever.
						this.#deleteRequest(idx)
					}
					tile._loadState = TILE_EMPTY
					break
				}

				case TILE_READY: {
					if (this.#requests.has(idx)) {
						this.#deleteRequest(idx)
					}
					this.#deleteTile(idx)
					break
				}

				case TILE_DRAWN: {
					if (!tile._deleteAt) {
						tile._deleteAt = now
					}
					break
				}
			}
		}

		// O(1) swap: `#drawnSet` becomes the next frame's `#prevDrawnSet`, and the old
		// `#prevDrawnSet` is cleared at the start of the next draw.
		const tmp = this.#prevDrawnSet
		this.#prevDrawnSet = this.#drawnSet
		this.#drawnSet = tmp

		if (now - this.#lastEvictCheck >= 500) {
			this.#lastEvictCheck = now
			const expiryMs = this.#deleteAfterSeconds * 1000
			for (const [idx, tile] of this.#tiles) {
				if (tile._deleteAt && now - tile._deleteAt > expiryMs) {
					if (this.#isTileInViewport(idx)) {
						tile._deleteAt = now
					} else {
						this.#deleteTile(idx)
					}
				}
			}
		}
	}

	/**
	 * Resizes the viewport and updates engine dimensions.
	 * @internal
	 */
	_resize(c: Models.Canvas.ViewRect): void {
		this.el.set(c.width, c.height, c.left, c.top, c.ratio, c.scale, c.portrait)
		for (const canvas of this._canvases) {
			canvas._resize()
		}
		if (this.ready) {
			this.#stop()
			this.#draw()
		}
	}

	/**
	 * Draws a frame immediately, bypassing the frame scheduler.
	 * Used by operations that must be on screen (or in the drawing buffer) before the
	 * browser gets another chance to run a frame - such as while a native context menu
	 * is open, which stalls `requestAnimationFrame`.
	 * @internal
	 */
	_drawSync(): void {
		this.#stop()
		this.#draw()
	}

	/** Add a child image to the current canvas, either embed or independent canvas. @internal */
	#addImage = (
		image: MicrioImage | Models.Omni.Frame,
		parent: MicrioImage,
		isEmbed = false,
		opacity = 1,
		fromScale?: number,
	): void => {
		if (this._book3d) {
			return
		}
		this.#images.push(image)
		this.#placeOnCanvas(image, parent, isEmbed, opacity, fromScale)
	}

	/** @internal */
	#placeOnCanvas = (
		image: MicrioImage | Models.Omni.Frame,
		parent: MicrioImage,
		isEmbed: boolean,
		opacity: number,
		fromScale?: number,
	): void => {
		const i = '$info' in image ? image.$info : parent.$info

		const a = image.opts.area ?? [0, 0, 1, 1]
		const _360 = image instanceof MicrioImage ? (image.$settings._360 ?? {}) : {}
		const parentEntry = this.#entryByImage.get(parent)
		if (!parentEntry) {
			return
		}

		let canvas: TileCanvas
		if (!isEmbed) {
			if (!(image instanceof MicrioImage)) {
				return
			}
			const isGallery = Boolean(image.$settings.gallery?.archive || image.$settings.gallery?.type)
			// A swipe album's spread page hosts both page images in one canvas, so that canvas
			// has to draw each hosted image's base level (the album parent carries the config).
			const pagesHaveBackground =
				parent.$settings.gallery?.isSpreads === true && parent.$settings.gallery.type === 'swipe'
			let childOpts: { coverLimit?: boolean; coverStart?: boolean; pagesHaveBackground?: boolean } = {}
			if (isGallery) {
				childOpts = { coverLimit: false, coverStart: false, pagesHaveBackground }
			} else {
				childOpts = {
					coverLimit: Boolean(image.$settings?.limitToCoverScale) || Boolean(parent.$settings?.limitToCoverScale),
					coverStart:
						image.$settings?.limitToCoverScale ||
						image.$settings?.initType === 'cover' ||
						parent.$settings?.initType === 'cover',
					pagesHaveBackground,
				}
			}
			canvas = parentEntry.canvas._addChild(a[0], a[1], a[0] + a[2], a[1] + a[3], i.width, i.height, childOpts)
			canvas._micrioImage = image
		} else {
			const engImage = parentEntry.canvas._addImage(
				a[0],
				a[1],
				a[0] + a[2],
				a[1] + a[3],
				i.width,
				i.height,
				i.tileSize ?? DEFAULT_TILE_SIZE,
				i.isSingle ?? false,
				Boolean(i.isDeepZoom || (this._hasArchive && i.isBundle)),
				i.isVideo ?? false,
				opacity,
				_360.rotX ?? 0,
				_360.rotY ?? 0,
				_360.rotZ ?? 0,
				_360.scale ?? 1,
				fromScale ?? 0,
			)
			// `_addImage` starts an embed at its target opacity. Starting it transparent
			// instead makes `_opacityTick` fade it in over `_embedFadeDuration`, the same
			// duration `_orphanEmbed` fades it out with.
			if (opacity > 0) {
				engImage.opacity = 0
			}
			this.#engImageToMicrio.set(engImage, image)
			this.#micrioToEngImage.set(image, engImage)
			image._placed = true
			this.#setEntry({ canvas: parentEntry.canvas, micrioImage: image })

			image._baseTileIdx = this._numTiles - 1
			this.#registerBaseTile(image._baseTileIdx)
			return
		}

		image._placed = true
		this.#setEntry({ canvas, micrioImage: image, camera: image.camera })

		if (!isEmbed) {
			this.#bindCamera(image)
			const { focus } = image.$settings
			if (focus) {
				canvas.camera.setCoo(focus[0], focus[1], 0)
			} else if (canvas._hasParent) {
				canvas._setView(canvas.view._centerX, canvas.view._centerY, canvas.view.width, canvas.view.height, false, false)
			}

			canvas._sendViewport()
		}

		image._baseTileIdx = this._numTiles - 1
		this.#registerBaseTile(image._baseTileIdx)
	}

	/** Adds an embedded MicrioImage instance. @internal */
	_addEmbed(
		image: MicrioImage | Models.Omni.Frame,
		parent: MicrioImage,
		opts: Models.Embeds.EmbedOptions = {},
	): Promise<void> | void {
		if (this._book3d) {
			return
		}
		if (image._placed) {
			return
		}
		this.#addImage(
			image,
			parent,
			true,
			opts.opacity ?? 1,
			'camera' in image && opts.asImage ? undefined : opts.fromScale,
		)
	}

	/** Add a child independent canvas to the current canvas. @internal */
	_addChild = (image: MicrioImage, parent: MicrioImage) => {
		this.#addImage(image, parent)
	}

	/**
	 * Releases an embedded image: detaches its engine Image from the parent canvas, drops
	 * every lookup and frees its tiles. Called from `MicrioImage._releaseOrphans`.
	 * @internal
	 */
	_removeEmbed(image: MicrioImage | Models.Omni.Frame): void {
		const entry = this.#entryByImage.get(image)
		const engImage = this.#micrioToEngImage.get(image)
		this.#entryByImage.delete(image)
		this.#micrioToEngImage.delete(image)
		image._placed = false
		if (engImage !== undefined) {
			this.#engImageToMicrio.delete(engImage)
			entry?.canvas._removeImage(engImage)
			// A placement that returned early before creating its engine Image leaves the
			// array's slot out of step with `_numImages`, so only clear the slot that really
			// belongs to this image.
			if (this.#images[engImage._index] === image) {
				this.#images[engImage._index] = undefined
			}
			this.#releaseTiles(engImage)
		}
		this.render()
	}

	/** Frees every tile entry of a released image, aborting its in-flight loads. @internal */
	#releaseTiles(image: Image): void {
		const start = image._startOffset
		const end = image._endOffset
		let hadRequest = false
		for (const [i, request] of this.#requests) {
			if (i >= start && i < end) {
				abortDownload(request)
				this.#requests.delete(i)
				hadRequest = true
			}
		}
		for (const i of this.#baseTiles) {
			if (i >= start && i < end) {
				this.#baseTiles.delete(i)
			}
		}
		for (const i of this.#tiles.keys()) {
			if (i >= start && i < end) {
				this.#deleteTile(i)
			}
		}
		if (hadRequest && this.#requests.size === 0) {
			this.micrio._loading.set(false)
		}
	}

	/** Fades an image (main or embed) to a target opacity. @internal */
	_fadeImage(img: MicrioImage | Models.Omni.Frame, opacity: number, direct = false): void {
		const entry = this.#entryByImage.get(img)
		const c = entry?.canvas
		if (!c) {
			return
		}
		if (entry.camera) {
			c._targetOpacity = opacity
		} else {
			// One engine Image per embed: fading "every embed of the canvas" fades the siblings too.
			const engImage = this.#micrioToEngImage.get(img)
			if (engImage) {
				engImage._tOpacity = opacity
				if (direct) {
					engImage.opacity = opacity
				}
			}
		}
		this.render()
	}

	// --- Facade methods (delegates to TileCanvas via getCanvas) ---
	// Most facade methods have been replaced by MicrioImage.canvas getter.
	/** @internal */
	_setImageVideoPlaying(img: MicrioImage | Models.Omni.Frame, playing: boolean): void {
		const engImage = this.#micrioToEngImage.get(img)
		if (engImage) {
			engImage._isVideoPlaying = playing
		}
	}

	/** Resets all canvases. @internal */
	#reset(): void {
		for (const c of this._canvases) {
			c._reset()
		}
	}

	/** Removes a TileCanvas from the managed list. @internal */
	_remove(c: TileCanvas): void {
		for (let i = 0; i < this._canvases.length; i++) {
			if (this._canvases[i] === c) {
				this._canvases.splice(i, 1)
				return
			}
		}
	}
}

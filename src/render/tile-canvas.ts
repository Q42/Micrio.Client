import type { Models } from '$types/models'
import { View, DrawRect, Viewport } from './shared'
import type { Engine } from './engine'
import type { MicrioImage } from '$core/image'
import { easeInOut } from './easing'
import { base360Distance } from './constants'

import Kinetic from './kinetic'
import Ani from './ani'
import Camera2D from './camera-2d'
import Image from './tile-image'
import Camera360 from './camera-360'
import type EngineCamera from './engine-camera'

/**
 * Represents a single rendering canvas within the Micrio engine.
 * Orchestrates image loading, tile calculation, camera control, and drawing.
 * @author Marcel Duin <marcel@micr.io>
 * @internal
 */

/** @internal */
export class TileCanvas {
	/** The logical view rectangle for this canvas. */
	readonly view!: View

	/** The focus area view for this canvas. */
	readonly focus!: View
	/** @internal */
	readonly _ani!: Ani
	/** @internal */
	readonly _kinetic!: Kinetic
	/** @internal */
	readonly _camera2d!: Camera2D
	/** @internal */
	readonly _camera360!: Camera360
	/** Camera controller (Camera2D or Camera360 depending on is360). */
	readonly camera!: EngineCamera
	readonly #rect: DrawRect = new DrawRect()
	/** Screen viewport dimensions for this canvas. */
	readonly el: Viewport = new Viewport()

	/** Array of Image instances (tile sources) attached to this canvas. */
	readonly images: Image[] = []

	/** Cached diagonal (sqrt(w² + h²)), updated on resize. @internal */
	_diagonal = 0

	readonly #children: TileCanvas[] = []
	readonly #area!: View
	readonly #currentArea!: View
	readonly #targetArea!: View
	readonly visible!: View
	readonly #full!: View

	#areaAniPerc = 1
	#areaAniPaused = false

	#_zIndex = 0
	#childrenDirty = false

	/** Z-index for ordering among sibling canvases. */
	get zIndex(): number {
		return this.#_zIndex
	}
	set zIndex(v: number) {
		if (this.#_zIndex !== v) {
			this.#_zIndex = v
			if (this.parent !== undefined) {
				this.parent.#childrenDirty = true
			}
		}
	}

	/** @internal */
	readonly _toDraw: number[] = []

	/** Aspect ratio (image width / image height). */
	readonly aspect: number

	#isVisible = false

	/** @internal */
	_opacity = 0
	#bOpacity = 0

	#isReady = false
	/** @internal */
	_activeImageIdx = -1

	/** True when every planned tile was drawn fully opaque in the last frame. @internal */
	_targetComplete = false

	/** @internal */
	_omniFieldOfView = 0
	/** @internal */
	_omniVerticalAngle = 0
	/** @internal */
	_omniDistance = 0
	/** @internal */
	_omniOffsetX = 0

	/** @internal */
	_limited = false

	/** Active layer index for multi-layer (omni) content. */
	layer = 0
	/** When true, switching between omni layers crossfades smoothly while frame rotation stays instant. @internal */
	_layerCrossfade = false
	/** Active live layer comparison (curtain wipe or opacity blend). @internal */
	_layerCompare: Models.ImageInfo.OmniLayerCompare | undefined
	/** Outgoing & incoming layer indices during an active layer crossfade. */
	#layerFadeFrom: number | undefined
	#layerFadeTo: number | undefined

	/** The MicrioImage that owns this canvas, if placed. Set by Engine. @internal */
	_micrioImage?: MicrioImage

	readonly #tileSize: number
	readonly is360: boolean
	/** @internal */
	readonly _noImage: boolean
	readonly #isDeepZoom: boolean
	/** @internal */
	readonly _freeMove: boolean
	/** @internal */
	readonly _coverStart: boolean
	readonly maxScale: number
	/** @internal */
	readonly _scaleMultiplier: number
	/** @internal */
	readonly _camSpeed: number
	/** @internal */
	_rotationY: number
	readonly #isGallerySwitch: boolean
	readonly #pagesHaveBackground: boolean
	readonly isOmni: boolean
	/** @internal */
	readonly _pinchZoomOutLimit: boolean
	/** @internal */
	readonly _omniNumLayers: number

	/** Reference to the parent Engine instance. */
	readonly main: Engine
	/** Logical width of the image in pixels. */
	width: number
	/** Logical height of the image in pixels. */
	height: number
	/** @internal */
	_targetOpacity: number
	/** @internal */
	_coverLimit: boolean
	/** @internal */
	readonly _hasParent: boolean

	constructor(
		main: Engine,
		width: number,
		height: number,
		targetOpacity: number,
		coverLimit: boolean,
		tileSize: number,
		is360: boolean,
		noImage: boolean,
		isDeepZoom: boolean,
		freeMove: boolean,
		coverStart: boolean,
		maxScale: number,
		scaleMultiplier: number,
		camSpeed: number,
		rotationY: number,
		isGallerySwitch: boolean,
		pagesHaveBackground: boolean,
		isOmni: boolean,
		pinchZoomOutLimit: boolean,
		omniNumLayers: number,
		isSingle: boolean,
		omniStartLayer: number,
		hasParent = false,
	) {
		this.main = main
		this.width = width
		this.height = height
		this._targetOpacity = targetOpacity
		this._coverLimit = coverLimit
		this._hasParent = hasParent
		this.#tileSize = tileSize
		this.is360 = is360
		this._noImage = noImage
		this.#isDeepZoom = isDeepZoom
		this._freeMove = freeMove
		this._coverStart = coverLimit ? true : coverStart
		this.maxScale = maxScale
		this._scaleMultiplier = scaleMultiplier
		this._camSpeed = camSpeed
		this._rotationY = rotationY
		this.#isGallerySwitch = isGallerySwitch
		this.#pagesHaveBackground = pagesHaveBackground
		this.isOmni = isOmni
		this._pinchZoomOutLimit = pinchZoomOutLimit
		this._omniNumLayers = omniNumLayers
		if (!hasParent) {
			main._canvases.push(this)
		}

		this.aspect = width / height
		this._diagonal = Math.hypot(width, height)

		this.view = new View(this)
		this.focus = new View(this)
		this._ani = new Ani(this)
		this._kinetic = new Kinetic(this)
		this._camera2d = new Camera2D(this)
		this._camera360 = new Camera360(this)
		this.camera = this.is360 ? this._camera360 : this._camera2d
		this.#area = new View(this)
		this.#currentArea = new View(this)
		this.#targetArea = new View(this)
		this.visible = new View(this)
		this.#full = new View(this)

		if (is360) {
			this.view.set(0.5, 0.5, 1, 0.5)
		}

		if (!hasParent) {
			this.el._copy(main.el)
			this._setView(this.view._centerX, this.view._centerY, this.view.width, this.view.height, false, false)
			this._resize()
		}

		if (!noImage) {
			this._addImage(0, 0, 1, 1, width, height, tileSize, isSingle, isDeepZoom, false, targetOpacity)
		} else {
			this.main._numImages++
			this.#bOpacity = 1
			this._opacity = 1
			this.#isReady = true
			if (omniStartLayer > 0) {
				this._setActiveLayer(omniStartLayer)
			}
		}
	}

	/** Reference to the parent canvas (if this is a child/grid item). */
	parent!: TileCanvas

	/** Sets the parent canvas for a child canvas. */
	#setParent(parent: TileCanvas): void {
		this.parent = parent
	}

	/**
	 * Adds an image source (usually tiled) to this canvas.
	 * @internal
	 */
	_addImage(
		x0: number,
		y0: number,
		x1: number,
		y1: number,
		w: number,
		h: number,
		tileSize: number,
		isSingle: boolean,
		isDeepZoom: boolean,
		isVideo: boolean,
		opa: number,
		rotX = 0,
		rotY = 0,
		rotZ = 0,
		scale = 1,
		fromScale = 0,
	): Image {
		const image = new Image(
			this,
			this.main._numImages++,
			this.images.length,
			w,
			h,
			tileSize,
			isSingle,
			isDeepZoom,
			isVideo,
			this.main._numTiles,
			opa,
			opa,
			rotX,
			rotY,
			rotZ,
			scale,
			fromScale,
		)
		image._setArea(x0, y0, x1, y1)
		this.images.push(image)
		this.main._numTiles = image._endOffset
		if (this.images.length === 1) {
			this._setActiveImage(0)
		}
		return image
	}

	/**
	 * Detaches an embedded image; the engine frees its tiles. Any tiles already queued for
	 * the current frame are dropped with it.
	 * @internal
	 */
	_removeImage(image: Image): void {
		const idx = this.images.indexOf(image)
		if (idx < 0) {
			return
		}
		this.images.splice(idx, 1)
		for (let i = this._toDraw.length - 1; i >= 0; i--) {
			const tile = this._toDraw[i]
			if (tile >= image._startOffset && tile < image._endOffset) {
				this._toDraw.splice(i, 1)
			}
		}
	}

	/** @internal */
	_addChild(
		x0: number,
		y0: number,
		x1: number,
		y1: number,
		width: number,
		height: number,
		opts: { coverLimit?: boolean; coverStart?: boolean; pagesHaveBackground?: boolean } = {},
	): TileCanvas {
		const coverLimit = opts.coverLimit ?? true
		const coverStart = opts.coverStart ?? true
		const c = new TileCanvas(
			this.main,
			width,
			height,
			1,
			coverLimit,
			this.#tileSize,
			false, // is360
			false, // noImage
			this.main._hasArchive || this.#isDeepZoom, // isDeepZoom
			false, // freeMove
			coverStart,
			1, // maxScale
			1, // scaleMultiplier
			this._camSpeed,
			0, // rotationY
			false, // isGallerySwitch
			opts.pagesHaveBackground ?? false, // pagesHaveBackground
			false, // isOmni
			this._pinchZoomOutLimit,
			1, // omniNumLayers
			false, // isSingle
			0, // omniStartLayer
			true, // hasParent
		)
		c.#setParent(this)
		c._setArea(x0, y0, x1, y1, true, true)
		this.#children.push(c)
		return c
	}

	/** Steps the opacity fade animation and applies 360 transition movement. */
	#stepOpacity(): void {
		let fadeDuration = this.main._crossfadeDuration
		if (this.main._distanceX !== 0 || this.main._distanceY !== 0) {
			fadeDuration = this.main._spacesTransitionDuration
		} else if (this.main._canvases.length === 1 && !this._hasParent) {
			fadeDuration = 0.25
		}
		const delta: number = 1 / fadeDuration / this.main._frameTime
		const fadingIn: boolean = this._targetOpacity > 0 && this._targetOpacity >= this._opacity
		this._opacity = fadingIn ? Math.min(1, this._opacity + delta) : Math.max(0, this._opacity - delta)
		this.#bOpacity = easeInOut.get(this._opacity)

		if (this.main._distanceX !== 0 || this.main._distanceY !== 0) {
			const fact: number = this._opacity === 0 ? 0 : easeInOut.get(1 - this._opacity) * (fadingIn ? 1 : -1)
			this._camera360._moveTo(
				this.main._distanceX * fact * base360Distance,
				this.main._distanceY * fact * base360Distance,
				this.main._direction,
			)
		}
	}

	/** Notifies the JS host about visibility changes. */
	#setCanvasVisible(b: boolean): void {
		this._micrioImage?.visible?.set(b)
		this.#isVisible = b
	}

	/** Initiates a fade-out animation (fades to opacity 0). @internal */
	_fadeOut(): void {
		this._targetOpacity = 0
		this.zIndex = 0
	}

	/** Directly sets the canvas opacity, without animating.
	 *
	 * With `syncEased` (the default), also updates the internal eased opacity
	 * actually used for rendering, which is otherwise only recomputed while a
	 * fade animation is stepping. The staggered `appear-delayed` transition
	 * passes `false`: it presets the target to keep items visible during their
	 * area animation, but the eased value has to stay at 0 so a newly added
	 * image still appears at its delayed fade-in. @internal */
	_setOpacityDirect(o: number, syncEased = true): void {
		this._opacity = this._targetOpacity = o
		if (syncEased) {
			this.#bOpacity = easeInOut.get(o)
		}
	}

	/** The eased opacity actually used for drawing. @internal */
	get _easedOpacity(): number {
		return this.#bOpacity
	}

	/** Initiates a fade-in animation. @internal */
	_fadeIn(): void {
		this.#isReady = true
		if (!this._hasParent && this.#currentArea.width === 1 && this.#currentArea.height === 1) {
			for (const child of this.main._canvases) {
				// A canvas that hosts child canvases (a gallery, grid or omni parent)
				// must never be faded out: hidden, its `_shouldDraw` stops stepping
				// those children, which stalls every awaited strip animation.
				if (child !== this && child.#children.length === 0) {
					child._fadeOut()
				}
			}
		}
		this._targetOpacity = 1
	}

	/** Checks if the canvas area is currently animating. @internal */
	_areaAnimating(): boolean {
		return !this.#areaAniPaused && this.#areaAniPerc < 1
	}

	/** Checks if the canvas is effectively hidden. */
	#isHidden(): boolean {
		return (
			(this._targetOpacity === 0 && this._opacity === 0) ||
			this.#currentArea.width === 0 ||
			this.#currentArea.height === 0
		)
	}

	/** Determines if the canvas needs to be drawn in the next frame and calculates tiles needed. @internal */
	_shouldDraw(): void {
		if (!this._areaAnimating() && this.#isHidden()) {
			if (this.#isVisible) {
				this.#setCanvasVisible(false)
			}
			return
		}

		let animating: boolean = this._ani._step() < 1 || this._kinetic.step() < 1 || !this.#isReady

		this._toDraw.length = 0

		if (this.#partialView(false)) {
			animating = true
		}

		if (!this.is360 && !this._areaAnimating() && (this.visible.width <= 0 || this.visible.height <= 0)) {
			if (this.#isVisible) {
				this.#setCanvasVisible(false)
			}
			return
		}

		if (!this.#isVisible && this._opacity >= 1) {
			this.#setCanvasVisible(true)
		}

		if (this.is360) {
			this._camera360._calculate3DFrustum()
		}

		if (this.#isReady && this._opacity !== this._targetOpacity) {
			this.#stepOpacity()
			animating = true
		}

		const scale: number = (this.is360 ? this._camera360._scale : this._camera2d._scale) * this.el.scale

		const m = this.main

		// A SOG renderer draws every frame from one splat; planning tiles for the
		// 64 omni photographs would be pure waste. The hybrid overlay only touches
		// the photograph once the rotation settled on a frame.
		const sogEngine = m.micrio._engine
		if (!sogEngine._sog || (sogEngine._sogHybrid && sogEngine._sogSettled)) {
			const fadeFrom = this.#layerFadeFrom
			const fadeTo = this.#layerFadeTo
			let layerFadeDone = fadeFrom !== undefined && fadeTo !== undefined
			const perLayer = this._omniNumLayers > 1 ? this.images.length / this._omniNumLayers : 0
			const topFadeIdx =
				fadeFrom !== undefined && fadeTo !== undefined && perLayer > 0
					? Math.max(fadeFrom, fadeTo) * perLayer + this._activeImageIdx
					: -1
			for (let i = 0; i < this.images.length; i++) {
				const image = this.images[i]
				if (!image._shouldRender()) {
					if (image._doRender) {
						m._setImageVisible(image, (image._doRender = false))
					}
				} else {
					if (i > 0 && !image._doRender) {
						m._setImageVisible(image, (image._doRender = true))
					}
					if (image._isVideo && image._isVideoPlaying) {
						animating = true
					}
					const isCrossfading = i === topFadeIdx
					if (image._opacityTick((this.#isGallerySwitch && !isCrossfading) || this._opacity < 1)) {
						animating = true
						if (isCrossfading) {
							layerFadeDone = false
						}
					}
					if (image.opacity > 0) {
						m._doneTotal += image._getTiles(scale)
					}
				}
			}
			if (layerFadeDone && fadeFrom !== undefined && fadeTo !== undefined) {
				// Crossfade finished: drop the outgoing bottom layer so it stops planning tiles
				const fromIdx = fadeFrom * perLayer + this._activeImageIdx
				const fromImg = this.images.at(fromIdx)
				if (fadeFrom < fadeTo && fromImg !== undefined) {
					fromImg._tOpacity = 0
					fromImg.opacity = 0
				}
				this.#layerFadeFrom = undefined
				this.#layerFadeTo = undefined
			}

			m._toDrawTotal += this._toDraw.length
			m._progress = m._toDrawTotal === 0 ? 1 : m._doneTotal / m._toDrawTotal
		}

		for (const child of this.#children) {
			child._shouldDraw()
		}

		if (animating) {
			m._animating = true
		}
	}

	/**
	 * Publishes a view change to the image's camera without drawing. Used when an
	 * external renderer (the SOG viewer) owns the canvas.
	 * @internal
	 */
	_notifyView(): void {
		if (this.view._changed) {
			this._micrioImage?.camera?._viewChanged()
			this.view._changed = false
		}
		for (const child of this.#children) {
			child._notifyView()
		}
	}

	/** Executes the drawing commands for the current frame for this canvas. @internal */
	_draw(): void {
		this._targetComplete = false
		if (this._targetOpacity === 0 && this._opacity === 0) {
			return
		}

		const m = this.main
		const gl = m.micrio._webgl
		const ctx = gl.gl
		if (!ctx) {
			return
		} // WebGL not initialized (e.g. book3d album)
		const { el } = this
		const v = this.view

		const animating = this._ani._isStarted()

		ctx.viewport(this.el.left, m.el.height - el.height - el.top, el.width, el.height)

		ctx.uniformMatrix4fv(gl._pmLoc, false, this._camera360._pMatrix.arr)

		if (this.#pagesHaveBackground) {
			for (const im of this.images) {
				if (!(im.x1 <= v.x0 || im.x0 >= v.x1 || im.y1 <= v.y0 || im.y0 >= v.y1)) {
					this.#setTile(im._endOffset - 1)
					gl._drawTile(undefined, im._tOpacity)
				}
			}
		}

		const r = this.#rect
		const hybrid = m.micrio._engine._sogHybrid
		const wipe = this._layerCompare?.mode === 'wipe' && this._omniNumLayers > 1 ? this._layerCompare : undefined
		const wipePerLayer = wipe ? this.images.length / this._omniNumLayers : 0
		const wipeSplitPx = wipe ? Math.round(el.width * Math.max(0, Math.min(1, wipe.position))) : 0
		const scissorY = m.el.height - el.height - el.top
		if (wipe) {
			ctx.enable(ctx.SCISSOR_TEST)
		}
		let drawn = 0
		let opaque = 0
		for (const i of this._toDraw) {
			this.#setTile(i)

			if (wipe && wipePerLayer > 0) {
				const imgLayer = Math.floor(r.image._localIdx / wipePerLayer)
				if (imgLayer === wipe.layerA) {
					if (wipeSplitPx <= 0) {
						continue
					}
					ctx.scissor(el.left, scissorY, wipeSplitPx, el.height)
				} else if (imgLayer === wipe.layerB) {
					const rightW = el.width - wipeSplitPx
					if (rightW <= 0) {
						continue
					}
					ctx.scissor(el.left + wipeSplitPx, scissorY, rightW, el.height)
				}
			}

			const isTargetLayer = r.layer === r.image._targetLayer - 1 || (!m._bareBone && r.layer === r.image._targetLayer)
			const isBaseTile = i === r.image._endOffset - 1
			const opa = m._getTileOpacity(i)

			const didDraw =
				(isTargetLayer || opa === 1 || isBaseTile) &&
				m._drawTile(
					r.image._index,
					i,
					r.layer,
					r.x,
					r.y,
					opa * this.#bOpacity * r.image.opacity,
					animating,
					r.layer === r.image._targetLayer - 1,
				)

			if (!didDraw) {
				continue
			}
			drawn++
			if (opa >= 1) {
				opaque++
			}
			// Without a base tile in hybrid mode, the first target-layer tile is
			// what marks the photo ready.
			if (isBaseTile || (hybrid && r.layer === r.image._targetLayer)) {
				r.image._gotBase = m.now
				if (!this.#isReady) {
					this._fadeIn()
				}
			}
		}
		if (wipe) {
			ctx.disable(ctx.SCISSOR_TEST)
		}
		// The SOG backdrop may only disappear once every planned tile is actually
		// on screen: a loaded-but-still-fading tile or a failed one still needs it.
		this._targetComplete = this._toDraw.length > 0 && drawn === this._toDraw.length && opaque === this._toDraw.length

		if (this.#childrenDirty) {
			this.#children.sort((a, b) => {
				if (a.zIndex === b.zIndex) {
					return 0
				}
				return a.zIndex > b.zIndex ? 1 : -1
			})
			this.#childrenDirty = false
		}
		for (const child of this.#children) {
			child._draw()
		}

		if (v._changed) {
			this._micrioImage?.camera?._viewChanged()
		}
		v._changed = false
	}

	#partialView(noDispatch: boolean): boolean {
		const c = this.main.el
		const hP = this._hasParent
		const s = hP ? this.parent._getScale() : 1 / c.ratio
		const pW = hP ? this.parent.width : c.width
		const pH = hP ? this.parent.height : c.height
		const pV = hP ? this.parent.view : this.#full
		const v = this.view
		const a = this.#currentArea
		const b = this.#area
		const t = this.#targetArea

		const animating = this._areaAnimating()

		if (animating) {
			const delta: number = 1 / this.main._itemTransitionDuration / this.main._frameTime
			this.#areaAniPerc = Math.min(1, this.#areaAniPerc + delta)
			const p = this.main._itemTransitionTimingFunction.get(this.#areaAniPerc)
			const interpCenterX = b._centerX + (t._centerX - b._centerX) * p
			const interpCenterY = b._centerY + (t._centerY - b._centerY) * p
			const interpWidth = b.width + (t.width - b.width) * p
			const interpHeight = b.height + (t.height - b.height) * p
			a.set(interpCenterX, interpCenterY, interpWidth, interpHeight)
			if (this.#areaAniPerc === 1) {
				if (this.zIndex === 1) {
					this.zIndex = 0
				}
				b._copy(t)
			}
			this.view._changed = true
		}

		// A page canvas hosts a whole spread page, whose content extends past the leader image's
		// [0,1] box. Clamping the visible region to that box would report the page as hidden (and
		// queue no tiles) whenever the view sits over the other half of the page.
		const imageBox = !this.is360 && !this.#pagesHaveBackground
		let visX0 = Math.max(v.x0, v.x0 + ((pV.x0 - a.x0) / a.width) * v.width)
		let visX1 = Math.min(v.x1, v.x0 + (1 - (a.x1 - Math.min(a.x1, pV.x1)) / a.width) * v.width)
		if (imageBox) {
			visX0 = Math.max(0, visX0)
			visX1 = Math.min(1, visX1)
		}
		let visY0 = Math.max(imageBox ? 0 : v.y0, v.y0 + ((pV.y0 - a.y0) / a.height) * v.height)
		let visY1 = Math.min(imageBox ? 1 : v.y1, v.y0 + (1 - (a.y1 - Math.min(a.y1, pV.y1)) / a.height) * v.height)
		if (imageBox) {
			visY0 = Math.max(visY0, 0)
			visY1 = Math.min(visY1, 1)
		}

		const visCenterX = (visX0 + visX1) / 2
		const visCenterY = (visY0 + visY1) / 2
		const visWidth = visX1 - visX0
		const visHeight = visY1 - visY0

		this.visible.set(visCenterX, visCenterY, visWidth, visHeight)

		const ratio = hP ? 1 : c.ratio
		const fadingOut = this._targetOpacity < this._opacity
		if (
			!fadingOut &&
			this.el.set(
				a.width * s * pW,
				a.height * s * pH,
				(a.x0 - pV.x0) * pW * s,
				(a.y0 - pV.y0) * pH * s,
				ratio,
				hP ? 1 : c.scale,
				hP ? false : c._isPortrait,
			)
		) {
			if (!noDispatch) {
				this._sendViewport()
			}
			this.view._changed = true
			this._resize()
			if (!this.is360) {
				this._camera2d._setCanvas()
				this._camera2d._updateProjection()
			}
		}

		return animating
	}

	/** Sets the target area for this canvas within its parent, optionally animating. @internal */
	_setArea(x0: number, y0: number, x1: number, y1: number, direct: boolean, noDispatch: boolean): void {
		this.#areaAniPaused = false
		if (direct) {
			this.#area._setArea(x0, y0, x1, y1)
			this.#currentArea._setArea(x0, y0, x1, y1)
		} else {
			this.#area._copy(this.#currentArea)
			this.#areaAniPerc = 0
			if (this.zIndex === 0) {
				this.zIndex = 1
			}
			this._ani._limit = false
		}
		this.#targetArea._setArea(x0, y0, x1, y1)
		this.#partialView(noDispatch)
		this._sendViewport()
	}

	/** Calculates the vertex positions for a given tile index and updates the vertex buffer. */
	#setTile(i: number): void {
		const r = this.#rect
		this.#findTileRect(i)
		if (this.is360) {
			if (r.image._localIdx === 0) {
				this._camera360._setTile360(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0)
			} else {
				r.image._setDrawRect(r)
			}
		} else {
			const a = this.aspect,
				v = this.main._vertexBuffer
			v[0] = v[3] = v[9] = (r.x0 - 0.5) * a
			v[1] = v[7] = v[16] = 0.5 - r.y0
			v[4] = v[10] = v[13] = 0.5 - r.y1
			v[6] = v[12] = v[15] = (r.x1 - 0.5) * a
			v[2] = v[5] = v[8] = v[11] = v[14] = v[17] = 0
		}
	}

	/** Notifies JS host about the current screen viewport details. @internal */
	_sendViewport(): void {
		const c = this.main.el
		this._micrioImage?._viewport?.set([
			this.el.left / c.ratio,
			this.el.top / c.ratio,
			this.el.width / c.ratio,
			this.el.height / c.ratio,
		])
	}

	/** Cached image index for O(1) consecutive tile rect lookups. */
	#lastTileImg = 0

	/** Finds the Image and Layer for a global tile index and fills the shared {@link #rect}. */
	#findTileRect(i: number): void {
		const imgs = this.images
		let img = this.#lastTileImg
		if (img >= imgs.length || i < imgs[img]._startOffset || i >= imgs[img]._endOffset) {
			img = 0
			while (img < imgs.length - 1 && i >= imgs[img]._endOffset) {
				img++
			}
			this.#lastTileImg = img
		}
		const image = imgs[img]

		let l = 0
		while (l < image._layers.length - 1 && i >= image._layers[l]._end) {
			l++
		}
		image._layers[l]._getTileRect(i, this.#rect)
	}

	/** Checks if a tile (by global index) is within the current camera viewport of this canvas. @internal */
	_isTileInViewport(idx: number): boolean {
		if (this.is360) {
			return false
		}
		const r = this.#rect,
			v = this.view
		this.#findTileRect(idx)
		if (r.layer <= r.image._targetLayer) {
			return false
		}
		return !(r.x1 <= v.x0 || r.x0 >= v.x1 || r.y1 <= v.y0 || r.y0 >= v.y1)
	}

	/** Handles resizing of the canvas element. @internal */
	_resize(): void {
		if (this.#children.length > 0) {
			const c = this.main.el
			this.width = c.width
			this.height = c.height
			this._diagonal = Math.hypot(c.width, c.height)
		}
		if (!this._hasParent) {
			if (this.is360) {
				this._camera360._resize()
			} else {
				this._camera2d._setCanvas()
				this._camera2d._updateProjection()
			}
		}
	}

	/** Resets the canvas state. @internal */
	_reset(): void {
		this._kinetic.stop()
		this._ani.stop()
		if (this.images.length > 0) {
			const mainImage = this.images[0]
			mainImage._gotBase = 0
			mainImage.opacity = 0
		}
	}

	/** Removes this canvas instance from the main controller. @internal */
	_remove(): void {
		this.#setCanvasVisible(false)
		this.main._remove(this)
	}

	/** Sets the active layer for multi-layer omni objects. @internal */
	_setActiveLayer(idx: number): void {
		const prev = this.layer
		const shouldFade =
			this._layerCrossfade && !this._layerCompare && this._omniNumLayers > 1 && idx !== prev && this.images.length > 0
		this.layer = idx
		if (shouldFade) {
			this.#layerFadeFrom = prev
			this.#layerFadeTo = idx
		} else {
			this.#layerFadeFrom = undefined
			this.#layerFadeTo = undefined
		}
		this._setActiveImage(this._activeImageIdx, 0, shouldFade)
		this.view._changed = true
	}

	/** Configures live curtain wipe or opacity blend between two omni layers. @internal */
	_setLayerCompare(compare: Models.ImageInfo.OmniLayerCompare | undefined): void {
		this._layerCompare = compare
		this.#layerFadeFrom = undefined
		this.#layerFadeTo = undefined
		this._setActiveImage(this._activeImageIdx)
		this.view._changed = true
	}

	/** Sets the active image(s) for gallery/omni canvases. @internal */
	_setActiveImage(idx: number, num = 0, fromLayerChange = false): void {
		if (!fromLayerChange) {
			this.#layerFadeFrom = undefined
			this.#layerFadeTo = undefined
		}
		const perLayer = this.images.length / this._omniNumLayers
		const cmp = this._layerCompare && this._omniNumLayers > 1 ? this._layerCompare : undefined
		if (cmp) {
			const idxA = cmp.layerA * perLayer + idx
			const idxB = cmp.layerB * perLayer + idx
			const p = Math.max(0, Math.min(1, cmp.position))
			const lower = Math.min(idxA, idxB)
			const upper = Math.max(idxA, idxB)
			// In blend mode, keep lower-index layer at full opacity and dissolve the upper layer on top
			// so premultiplied alpha blending stays 100% opaque with zero dark dip at 50%.
			let upperOpacity = 1
			if (cmp.mode === 'blend') {
				upperOpacity = idxA < idxB ? p : 1 - p
			}
			for (let i = 0; i < this.images.length; i++) {
				const im = this.images[i]
				if (i === lower) {
					im._tOpacity = 1
					im.opacity = 1
				} else if (i === upper) {
					im._tOpacity = upperOpacity
					im.opacity = upperOpacity
				} else {
					im._tOpacity = 0
					im.opacity = 0
				}
			}
			this._activeImageIdx = idx
			this.view._changed = true
			this._camera2d._correctMinMax()
			return
		}

		if (fromLayerChange && this.#layerFadeFrom !== undefined && this.#layerFadeTo !== undefined) {
			const fromIdx = this.#layerFadeFrom * perLayer + idx
			const toIdx = this.#layerFadeTo * perLayer + idx
			const lower = Math.min(fromIdx, toIdx)
			const upper = Math.max(fromIdx, toIdx)
			const fadingInUpper = toIdx === upper
			for (let i = 0; i < this.images.length; i++) {
				const im = this.images[i]
				if (i === lower) {
					im._tOpacity = 1
					im.opacity = 1
				} else if (i === upper) {
					im.opacity = fadingInUpper ? 0 : 1
					im._tOpacity = fadingInUpper ? 1 : 0
				} else {
					im._tOpacity = 0
					im.opacity = 0
				}
			}
			this._activeImageIdx = idx
			this.view._changed = true
			this._camera2d._correctMinMax()
			return
		}

		const offset = this.layer * perLayer
		for (let i = 0; i < this.images.length; i++) {
			const im = this.images[i]
			const diff = i - offset - idx
			if (diff !== 0) {
				im._tOpacity = diff >= 0 && diff <= num ? 1 : 0
			} else {
				im._tOpacity = 1
				this._activeImageIdx = idx
				this.view._changed = true
			}
		}
		this._camera2d._correctMinMax()
	}

	/** Sets the logical view directly. @internal */
	_setView(
		centerX: number,
		centerY: number,
		width: number,
		height: number,
		noLimit: boolean,
		noLastView: boolean,
		correctNorth = false,
		forceLimit = false,
	): void {
		const mE = this.main.el

		if (mE._areaHeight > 0) {
			height += height / (1 - mE._areaHeight / mE.height)
			this._ani._limit = false
			mE._areaHeight = 0
		}
		if (mE._areaWidth > 0) {
			width += width * (mE._areaWidth / mE.width)
			this._ani._limit = false
			mE._areaWidth = 0
		}
		if (noLimit) {
			this._ani._limit = false
		}

		this.view.set(centerX, centerY, width, height)
		if (forceLimit && !noLimit) {
			this.view._limit(false, false, this._freeMove)
		}
		if (!noLastView) {
			this._ani._lastView._copy(this.view)
		}

		if (this.width > 0) {
			if (this.is360) {
				this._camera360._setView(centerX, centerY, width, height, { noLimit, correctNorth })
				this.view.set(centerX, centerY, width, height)
			} else if (this._camera2d._applyView()) {
				this._camera2d._updateProjection()
			}
		}
	}

	/** @internal */
	_getScale(): number {
		return this.is360 ? this._camera360._scale : this._camera2d._scale
	}
	/** @internal */
	_isZoomedIn(): boolean {
		const c360 = this._camera360
		return this.is360 ? c360._perspective <= c360._minPerspective : this._camera2d._isZoomedIn()
	}
	/** @internal */
	_isZoomedOut(b = false): boolean {
		const c360 = this._camera360
		return this.is360 ? c360._perspective >= c360._maxPerspective : this._camera2d._isZoomedOut(b)
	}

	/** @internal */
	_correctMinMax(noLimit?: boolean): void {
		this._camera2d._correctMinMax(noLimit)
	}

	/** @internal */
	_setMinScale(s: number): void {
		const c2d = this._camera2d
		c2d._minScale = s
		c2d._correctMinMax()
		c2d._applyView()
		// The 2D projection needs `_updateProjection`'s view translate; the 360 one needs the
		// rotations. Calling the 360 update on a 2D canvas left `w` at zero for its z=0 vertices,
		// so nothing rendered until the next pan/zoom/resize.
		if (this.is360) {
			this._camera360._update()
		} else {
			this._camera2d._updateProjection()
		}
	}

	/** @internal */
	_setDirection(yaw: number, pitch: number, resetPersp = false): void {
		if (Number.isNaN(pitch)) {
			pitch = this._camera360._pitch
		}
		this._camera360._setDirection(yaw, pitch, resetPersp ? this._camera360._defaultPerspective : 0)
	}
	/** @internal */
	_getMatrix(
		x: number,
		y: number,
		s: number,
		r: number,
		rX: number,
		rY: number,
		rZ: number,
		t: number,
		sX = 1,
		sY = 1,
		noCorrectNorth = false,
	): Float32Array {
		const fact: number = 20000 / this.width
		return this._camera360._getMatrix(x, y, s * fact, r, rX, rY, rZ, t, sX, sY, noCorrectNorth).arr
	}

	/** @internal */
	_aniPause(): void {
		this.#areaAniPaused = true
		this._ani.pause()
	}
	/** @internal */
	_aniResume(): void {
		this.#areaAniPaused = false
		this._ani.resume()
	}
	/** @internal */
	_aniStop(): void {
		this._ani.stop()
		for (const child of this.#children) {
			child._aniStop()
		}
	}

	/** @internal */
	_aniDone(): void {
		const cam = this._micrioImage?.camera
		if (!cam) {
			return
		}
		if (cam._aniDone) {
			cam._aniDone()
		}
		while (cam._aniDoneAdd.length > 0) {
			cam._aniDoneAdd.shift()?.()
		}
		cam._aniAbort = cam._aniDone = undefined
	}
	/** @internal */
	_aniAbort(): void {
		const cam = this._micrioImage?.camera
		if (!cam) {
			return
		}
		if (cam._aniAbort) {
			cam._aniAbort()
		}
		cam._aniDoneAdd.length = 0
		cam._aniAbort = cam._aniDone = undefined
	}
}

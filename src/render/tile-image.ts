/**
 * Represents a single image source (tiled or single) within a TileCanvas.
 * Handles tile pyramid, layer management, and tile culling.
 * @author Marcel Duin <marcel@micr.io>
 * @internal
 */

import type { DrawRect } from './shared'
import { twoNth, mod1 } from '$utils/math'
import { DEFAULT_TILE_SIZE } from '$core/globals'
import { Vec4, Mat4 } from './mat'
import type { TileCanvas } from './tile-canvas'

/** Represents a single resolution layer within an Image. @internal */
class Layer {
	/** @internal */
	readonly _tileWidth: number
	/** @internal */
	readonly _tileHeight: number

	readonly #image: Image
	/** @internal */
	readonly _index: number
	/** @internal */
	readonly _start: number
	/** @internal */
	readonly _end: number
	readonly #tileSize: number
	/** @internal */
	readonly _cols: number
	/** @internal */
	readonly _rows: number

	constructor(image: Image, index: number, start: number, end: number, tileSize: number, cols: number, rows: number) {
		this.#image = image
		this._index = index
		this._start = start
		this._end = end
		this.#tileSize = tileSize
		this._cols = cols
		this._rows = rows
		this._tileWidth = tileSize / image.width
		this._tileHeight = tileSize / image.height
	}

	/** @internal */
	_getTileRect(idx: number, r: DrawRect): DrawRect {
		const localIdx = idx - this._start
		const x = localIdx % this._cols
		const y = Math.floor(localIdx / this._cols)
		const i = this.#image

		r.x0 = i.x0 + ((x * this.#tileSize) / i.width) * i._rWidth
		r.y0 = i.y0 + ((y * this.#tileSize) / i.height) * i._rHeight
		r.x1 = i.x0 + Math.min(((x + 1) * this.#tileSize) / i.width, 1) * i._rWidth
		r.y1 = i.y0 + Math.min(((y + 1) * this.#tileSize) / i.height, 1) * i._rHeight

		r.image = i
		r.layer = this._index
		r.x = x
		r.y = y

		return r
	}
}

/** Sorts tile indices descending so base/lower layers are drawn first. @internal */
const sortTileIndices = (a: number, b: number): number => b - a

/** Represents a single image source (tiled or single) within a TileCanvas. @internal */
export default class Image {
	static readonly #toDraw: number[] = []
	static #toDrawSeen: Uint16Array = new Uint16Array(0)
	static #toDrawSeenBase = 0
	static #toDrawSeenGen = 0

	readonly #vec: Vec4 = new Vec4()
	readonly #mat: Mat4 = new Mat4()

	#rScale = 0
	/** @internal */
	readonly _layers: Layer[] = []
	#numLayers = 0
	/** @internal */
	_targetLayer = 0

	/** Left edge of the image area in canvas-relative coordinates. */
	x0 = 0
	/** Top edge of the image area in canvas-relative coordinates. */
	y0 = 0
	/** Right edge of the image area in canvas-relative coordinates. */
	x1 = 1
	/** Bottom edge of the image area in canvas-relative coordinates. */
	y1 = 1
	/** @internal */
	_rWidth = 1
	/** @internal */
	_rHeight = 1

	#areaCenterX = 0.5
	#areaCenterY = 0.5
	#areaWidth = 1
	#areaHeight = 1

	#sphere3DX = 0
	#sphere3DY = 0
	#sphere3DZ = -1
	#angularWidth = 0
	#angularHeight = 0

	/** @internal */
	_gotBase = 0

	/** @internal */
	readonly _endOffset!: number
	#aspect = 0

	#doneTotal = 0

	/** @internal */
	_doRender = false

	#is360Embed = false

	/** @internal */
	_isVideoPlaying = false

	static #sampledXs: Float64Array = new Float64Array(200)
	static #sampledYs: Float64Array = new Float64Array(200)
	static #uniqueXs: Float64Array = new Float64Array(200)
	static #sampledLength = 0

	readonly #canvas: TileCanvas

	/** @internal */
	readonly _index: number
	/** @internal */
	readonly _localIdx: number
	/** Original image width in pixels. */
	readonly width: number
	/** Original image height in pixels. */
	readonly height: number
	readonly #tileSize: number
	readonly #isSingle: boolean
	/** @internal */
	readonly _isVideo: boolean
	/** First global tile index of this image's pyramid; used to free its tiles on release. @internal */
	readonly _startOffset: number
	/** Current rendered opacity (0-1) of this image. */
	opacity: number
	/** @internal */
	_tOpacity: number
	/** @internal */
	_rotX: number
	/** @internal */
	_rotY: number
	/** @internal */
	_rotZ: number
	readonly #scale: number
	readonly #fromScale: number

	constructor(
		canvas: TileCanvas,
		index: number,
		localIdx: number,
		width: number,
		height: number,
		tileSize: number,
		isSingle: boolean,
		isDeepZoom: boolean,
		isVideo: boolean,
		startOffset: number,
		opacity: number,
		tOpacity: number,
		rotX: number,
		rotY: number,
		rotZ: number,
		scale: number,
		fromScale: number,
	) {
		this.#canvas = canvas
		this._index = index
		this._localIdx = localIdx
		this.width = width
		this.height = height
		// The pyramid starts at `tileSize` and doubles, so a non-positive size is a step that
		// can never reach the bound and would spin on the main thread forever. `MicrioImage`
		// guards the same input for its zoom-level count, but the original bundle data still
		// carries it here, and an imported/unvalidated bundle is exactly where a 0 comes from.
		tileSize = typeof tileSize === 'number' && tileSize > 0 ? tileSize : DEFAULT_TILE_SIZE
		this.#tileSize = tileSize
		this.#isSingle = isSingle
		this._isVideo = isVideo
		this._startOffset = startOffset
		this.opacity = opacity
		this._tOpacity = tOpacity
		this._rotX = rotX
		this._rotY = rotY
		this._rotZ = rotZ
		this.#scale = scale
		this.#fromScale = fromScale
		const maxi = width > height ? width : height
		this.#is360Embed = this.#canvas.is360 && this._localIdx > 0

		this.#numLayers = isDeepZoom && !isSingle ? 2 : 1
		for (let s = tileSize; s < maxi * canvas.main._underzoomLevels; s *= 2) {
			this.#numLayers++
		}
		if (canvas.main._hasArchive || this.#fromScale > 0) {
			this.#numLayers -= 3 - canvas.main._archiveLayerOffset
		}
		if (this.#fromScale > 0) {
			this.#numLayers--
		}
		this.#numLayers = Math.max(1, this.#numLayers)
		if (canvas.main._minLevelSize > 0 && !isSingle) {
			const minSize = canvas.main._minLevelSize
			let capped = 1
			while (capped < this.#numLayers && maxi / twoNth(capped) >= minSize) {
				capped++
			}
			this.#numLayers = capped
		}

		let o = startOffset
		for (let l = 0; l < this.#numLayers; l++) {
			const s2 = twoNth(l) * this.#tileSize
			const c = Math.ceil(width / s2)
			const r = Math.ceil(height / s2)
			this._layers.push(new Layer(this, this._layers.length, o, (this._endOffset = o += c * r), s2, c, r))
		}
	}

	/** Sets the relative area this image occupies within its parent canvas. @internal */
	_setArea(x0: number, y0: number, x1: number, y1: number): void {
		this.x0 = x0
		this.y0 = y0
		this.x1 = x1
		this.y1 = y1

		this.#areaWidth = x1 + (x1 < x0 ? 1 : 0) - x0
		this.#areaHeight = y1 - y0
		this.#areaCenterX = x0 + this.#areaWidth / 2
		this.#areaCenterY = y0 + this.#areaHeight / 2

		if (this.#canvas.is360) {
			this.#areaCenterX = mod1(this.#areaCenterX)
		}

		this._rWidth = this.#areaWidth
		this._rHeight = this.#areaHeight
		this.#aspect = this.width / this.height
		this.#rScale =
			this.#aspect > this.#canvas.aspect
				? (this.#canvas.width / this.width) * this._rWidth
				: (this.#canvas.height / this.height) * this._rHeight

		if (this.#canvas.is360) {
			this.#calculate3DSpherePosition()
		}
	}

	/** Converts 2D sphere coordinates to 3D unit sphere position */
	#calculate3DSpherePosition(): void {
		let yaw = (this.#areaCenterX - 0.5) * 2 * Math.PI
		const pitch = (this.#areaCenterY - 0.5) * Math.PI

		yaw += this.#canvas._camera360._baseYaw

		this.#sphere3DX = Math.cos(pitch) * Math.sin(yaw)
		this.#sphere3DY = Math.sin(pitch)
		this.#sphere3DZ = Math.cos(pitch) * Math.cos(yaw)

		this.#angularWidth = this.#areaWidth * 2 * Math.PI
		this.#angularHeight = this.#areaHeight * Math.PI
	}

	/**
	 * Checks if embed's 3D sphere position is within camera's viewing frustum
	 */
	#sphere3DOverlap(): boolean {
		if (!this.#canvas.is360) {
			return false
		}
		const c = this.#canvas._camera360
		const dp =
			this.#sphere3DX * c._cameraForwardX + this.#sphere3DY * c._cameraForwardY + this.#sphere3DZ * c._cameraForwardZ
		return (
			Math.acos(Math.max(-1, Math.min(1, dp))) < c._fieldOfView + Math.max(this.#angularWidth, this.#angularHeight) / 2
		)
	}

	/** Checks if the image's bounding box is completely outside the current view. */
	#outsideView(): boolean {
		if (this.#is360Embed) {
			return !this.#sphere3DOverlap()
		}
		const v = this.#canvas.view
		return this.x1 <= v.x0 || this.x0 >= v.x1 || this.y1 <= v.y0 || this.y0 >= v.y1
	}

	/** Determines if this image should be rendered in the current frame. @internal */
	_shouldRender(): boolean {
		if (this.#fromScale > 0 && this.#fromScale > this.#canvas.camera._scale) {
			return false
		}
		if ((this._isVideo || this._localIdx > 0) && this.opacity === 0 && this._tOpacity === 0) {
			return false
		}
		if (this._index === this.#canvas._activeImageIdx || (this.#canvas.is360 && this._localIdx === 0)) {
			return true
		}
		return !this.#outsideView()
	}

	/**
	 * Steps the opacity animation for this image.
	 * @internal
	 * @returns True if the opacity changed (animation is active or snapped).
	 */
	_opacityTick(direct: boolean): boolean {
		const tOp = this._tOpacity
		if (this.opacity === tOp) {
			return false
		}
		const delta = 1 / (this.#canvas.main._frameTime * this.#canvas.main._embedFadeDuration)
		let opacity = tOp
		if (!direct) {
			opacity = tOp > this.opacity ? Math.min(tOp, this.opacity + delta) : Math.max(tOp, this.opacity - delta)
		}
		this.opacity = Math.min(1, Math.max(0, opacity))
		return this.opacity !== tOp
	}

	/**
	 * Calculates the set of tiles needed to render the current view for this image.
	 * @internal
	 * @returns The number of tiles from this image that are already loaded/drawn.
	 */
	_getTiles(scale: number): number {
		const hybrid = this.#canvas.main.micrio._engine._sogHybrid
		// The hybrid overlay only needs the settled frame; planning the fading
		// previous frame would download its target layer again for nothing.
		if (hybrid && this._tOpacity <= 0) {
			return 0
		}
		if (this.opacity <= 0) {
			return 0
		}
		this.#doneTotal = 0
		const d = Image.#toDraw
		let s = Image.#toDrawSeen

		if (this.#is360Embed) {
			scale = this.#getEmbeddedScale(scale)
			if (!(this._doRender = scale > 0)) {
				return 0
			}
		} else {
			scale = Math.max(scale, this.#canvas.camera._minScale) * this.#rScale
		}

		const n = this._endOffset - this._startOffset
		let gen = ++Image.#toDrawSeenGen
		if (s.length < n) {
			s = Image.#toDrawSeen = new Uint16Array(n)
			gen = Image.#toDrawSeenGen = 1
		} else if (gen > 0xffff) {
			s.fill(0)
			gen = Image.#toDrawSeenGen = 1
		}
		Image.#toDrawSeenBase = this._startOffset

		// The hybrid overlay only ever shows the photograph for one settled frame at
		// the current zoom: the SOG covers everything while the camera moves, so an
		// overview/base tile would just be a low-resolution flash in front of the
		// sharp target layer.
		const last = this._endOffset - 1
		const lastIdx = last - this._startOffset
		if (this._gotBase === 0 && !hybrid) {
			d.push(last)
			s[lastIdx] = gen
			this.#canvas.main._setTileOpacity(last, true, 1)
		} else if (this.#is360Embed) {
			d.push(last)
			s[lastIdx] = gen
			this.#doneTotal++
		}

		const lIdx = this.#getTargetLayer(scale)
		const c = this.#canvas

		if (this._localIdx === 0 && c.is360) {
			this.#get360Tiles(this._layers[lIdx])
		} else if (this.#is360Embed) {
			this.#getTilesViewport(lIdx)
			this.#doneTotal++
		} else if (c.visible.x0 < c.visible.x1 && c.visible.y0 < c.visible.y1) {
			const v = c.view
			this.#getTilesRect(
				lIdx,
				Math.max(c.visible.x0, v.x0),
				Math.max(c.visible.y0, v.y0),
				Math.min(c.visible.x1, v.x1),
				Math.min(c.visible.y1, v.y1),
			)
		}

		d.sort(sortTileIndices)
		for (const t of d) {
			c._toDraw.push(t)
		}
		d.length = 0

		return this.#doneTotal
	}

	/** Calculates the target layer index based on the current scale. */
	#getTargetLayer(scale: number): number {
		let l: number = this.#isSingle || this.#canvas._limited ? this.#numLayers : 1 + this.#canvas.main._skipBaseLevels
		if (!this.#isSingle && !this.#canvas._limited) {
			for (; l < this.#numLayers; l++) {
				if (twoNth(l) * scale >= 1) {
					break
				}
			}
		}
		return (this._targetLayer = l - 1)
	}

	/** Calculates and adds tiles within a given rectangular area for a specific layer. */
	#getTilesRect(layerIdx: number, x0: number, y0: number, x1: number, y1: number): void {
		if (this.#outsideView()) {
			return
		}

		const l = this._layers[layerIdx]
		const tH = l._tileHeight,
			tW = l._tileWidth
		const rH = this._rHeight,
			rW = this._rWidth

		const r = Math.min(l._cols - 1, Math.floor(Math.max(0, x1 - this.x0) / rW / tW))
		const b = Math.min(l._rows - 1, Math.floor(Math.max(0, y1 - this.y0) / rH / tH))
		const c = Math.floor(Math.max(0, x0 - this.x0) / rW / tW)
		let y = Math.floor(Math.max(0, y0 - this.y0) / rH / tH)

		for (; y <= b; y++) {
			for (let x = c; x <= r; x++) {
				this.#setToDraw(l, x, y)
			}
		}
	}

	/**
	 * Calculates tiles for 360 embeds using viewport-based coordinates. Only reached for a
	 * `#is360Embed` image, so the longitude intersection always wraps around the seam.
	 */
	#getTilesViewport(layerIdx: number): void {
		if (this.#outsideView()) {
			return
		}

		const layer = this._layers[layerIdx]
		const c = this.#canvas
		const tol = 0.1
		const vcy = c.view._centerY
		const vh = c.view.height + tol,
			vw = c.view.width + tol
		const ecx = this.#areaCenterX,
			ecy = this.#areaCenterY,
			eh = this.#areaHeight,
			ew = this.#areaWidth

		const iy0 = Math.max(vcy - vh / 2, ecy - eh / 2)
		const iy1 = Math.min(vcy + vh / 2, ecy + eh / 2)
		if (iy0 >= iy1) {
			return
		}

		const vcx = mod1(c.view._centerX)
		const vx0 = mod1(vcx - vw / 2),
			vx1 = mod1(vcx + vw / 2)
		const ex0 = mod1(ecx - ew / 2),
			ex1 = mod1(ecx + ew / 2)
		let ix0: number, ix1: number

		if (vx1 > vx0 && ex1 > ex0) {
			ix0 = Math.max(vx0, ex0)
			ix1 = Math.min(vx1, ex1)
			if (ix0 >= ix1) {
				return
			}
		} else if (vx1 < vx0 && ex1 > ex0) {
			if (!(ex0 <= vx1 || ex1 >= vx0)) {
				return
			}
			ix0 = ex0
			ix1 = ex1
		} else if (vx1 > vx0 && ex1 < ex0) {
			if (!(vx0 <= ex1 || vx1 >= ex0)) {
				return
			}
			ix0 = vx0
			ix1 = vx1
		} else {
			ix0 = Math.max(vx0, ex0)
			ix1 = Math.min(vx1, ex1)
		}

		const eL = ecx - ew / 2,
			eR = ecx + ew / 2
		if (eR > 1) {
			if (ix0 < eL) {
				ix0 += 1
			}
			if (ix1 < eL) {
				ix1 += 1
			}
		} else if (ix0 > ecx + 0.5) {
			ix0 -= 1
		} else if (ix1 > ecx + 0.5) {
			ix1 -= 1
		}

		const eB = ecy - eh / 2
		const tH = layer._tileHeight,
			tW = layer._tileWidth
		const c0 = Math.floor(Math.max(0, Math.min(1, (ix0 - eL) / ew)) / tW)
		const c1 = Math.min(layer._cols - 1, Math.floor(Math.max(0, Math.min(1, (ix1 - eL) / ew)) / tW))
		const r0 = Math.floor(Math.max(0, Math.min(1, (iy0 - eB) / eh)) / tH)
		const r1 = Math.min(layer._rows - 1, Math.floor(Math.max(0, Math.min(1, (iy1 - eB) / eh)) / tH))

		for (let row = r0; row <= r1; row++) {
			for (let col = c0; col <= c1; col++) {
				this.#setToDraw(layer, col, row)
			}
		}
	}

	#setToDraw(l: Layer, x: number, y: number): void {
		const gen = Image.#toDrawSeenGen
		const s = Image.#toDrawSeen
		const sb = Image.#toDrawSeenBase
		const i = Math.min(this._endOffset - 1, l._start + y * l._cols + x)
		const si = i - sb
		if (si < s.length) {
			if (s[si] === gen) {
				return
			}
			s[si] = gen
		}
		Image.#toDraw.push(i)

		// The coarsest tile is normally marked opaque immediately so the image has a
		// backdrop. In hybrid mode the SOG is that backdrop, and forcing the tile
		// opaque would report the target layer complete before it is even drawn —
		// which would hide the SOG and leave a blank frame.
		const hybrid = this.#canvas.main.micrio._engine._sogHybrid
		const isSingleCoarsest = l._index === this.#numLayers - 1 && l._cols * l._rows === 1
		const direct = isSingleCoarsest && !hybrid
		if (this.#canvas.main._setTileOpacity(i, direct, this.#canvas._opacity) >= 1) {
			this.#doneTotal++
		} else if (
			// The hybrid overlay waits for the SOG to cover the switch, so it must
			// not fall back to coarser tiles: only the target layer is requested.
			!hybrid &&
			!this.#isSingle &&
			!this.#canvas._limited &&
			l._index < this.#numLayers - 1
		) {
			this.#setToDraw(this._layers[l._index + 1], x >> 1, y >> 1)
		}
	}

	/** Calculates the vertex positions for an embedded image within a 360 canvas. @internal */
	_setDrawRect(r: DrawRect): void {
		const v = this.#canvas.main._vertexBuffer
		const s = Math.PI * 2 * this.#canvas._camera360._radius
		const m = this.#mat,
			p = this.#vec
		const cX = this.x0 + this._rWidth / 2,
			cY = this.y0 + this._rHeight / 2
		const center = this.#canvas._camera360._getVec3(cX, cY, true, 5)

		m._identity()
		m._translate(center.x, center.y, center.z)
		m._rotateY(Math.atan2(center.x, center.z) + Math.PI + this._rotY)
		m._rotateX(-Math.sin((cY - 0.5) * Math.PI) - this._rotX)
		m._rotateZ(-this._rotZ)
		m._scaleFlat(this.#scale * 0.5)

		const dx0 = (r.x0 - cX) * s,
			dx1 = (r.x1 - cX) * s
		const dy0 = -(r.y0 - cY) * 0.5 * s,
			dy1 = -(r.y1 - cY) * 0.5 * s

		p.x = dx0
		p.y = dy0
		p.z = 0
		p._transformMat4(m)
		v[0] = p.x
		v[1] = p.y
		v[2] = p.z
		p.x = dx0
		p.y = dy1
		p.z = 0
		p._transformMat4(m)
		v[3] = p.x
		v[4] = p.y
		v[5] = p.z
		p.x = dx1
		p.y = dy0
		p.z = 0
		p._transformMat4(m)
		v[6] = p.x
		v[7] = p.y
		v[8] = p.z
		p.x = dx1
		p.y = dy1
		p.z = 0
		p._transformMat4(m)
		v[12] = p.x
		v[13] = p.y
		v[14] = p.z
		v[9] = v[3]
		v[10] = v[4]
		v[11] = v[5]
		v[15] = v[6]
		v[16] = v[7]
		v[17] = v[8]
	}

	/**
	 * Effective scale of an embedded image: only reached for a 360 embed (the caller checks
	 * `#is360Embed`), where the embed's angular size on the sphere decides its tile density.
	 */
	#getEmbeddedScale(s: number): number {
		return s * Math.max(this.#areaWidth * 2, this.#areaHeight) * (this.#canvas.width / this.width)
	}

	#get360Tiles(l: Layer): void {
		const c = this.#canvas,
			h = c.el.height,
			w = c.el.width
		const sp = c._camera360._fieldOfView > Math.PI / 2 ? 20 : 12
		const eps = 1e-8,
			offX = c._camera360._offX

		Image.#sampledLength = 0
		const add = (x: number, y: number) => {
			const coo = c._camera360._getCoo(x, y)
			const i = Image.#sampledLength++
			Image.#sampledXs[i] = coo.x
			Image.#sampledYs[i] = coo.y
		}

		for (let i = 0; i <= sp; i++) {
			const t = i / sp
			add(t * w, 0)
			add((1 - t) * w, h)
			add(w, t * h)
			add(0, (1 - t) * h)
		}
		for (let gy = 1; gy <= 3; gy++) {
			const sy = (h * gy) / 4
			for (let gx = 1; gx <= 3; gx++) {
				add((w * gx) / 4, sy)
			}
			add((w * gy) / 4, h - 1)
		}

		const n = Image.#sampledLength
		let maxY = -Infinity,
			minY = Infinity
		for (let i = 0; i < n; i++) {
			const v = Image.#sampledYs[i]
			if (v < minY) {
				minY = v
			}
			if (v > maxY) {
				maxY = v
			}
		}
		minY = Math.max(0, minY - 0.001)
		maxY = Math.min(1, maxY + 0.05)

		const ux = Image.#uniqueXs,
			xs = Image.#sampledXs
		for (let i = 0; i < n; i++) {
			xs[i] = mod1(xs[i] - offX)
		}

		// Insertion-sort sampled Xs first, then dedup in a single O(n) pass.
		for (let i = 1; i < n; i++) {
			const key = xs[i]
			let j = i - 1
			while (j >= 0 && xs[j] > key) {
				xs[j + 1] = xs[j]
				j--
			}
			xs[j + 1] = key
		}

		let m = 0
		for (let i = 0; i < n; i++) {
			const val = xs[i]
			if (m === 0 || val - ux[m - 1] >= eps) {
				ux[m++] = val
			}
		}

		let a0 = 0,
			a1 = 1,
			full = false
		if (m < 2) {
			full = true
			minY = 0
			maxY = 1
		} else {
			let idx = -1,
				maxGap = 0
			for (let i = 0; i < m - 1; i++) {
				const g = ux[i + 1] - ux[i]
				if (g > maxGap) {
					maxGap = g
					idx = i
				}
			}
			const wGap = ux[0] + 1 - ux[m - 1]
			const wrapMax = wGap > maxGap
			if (wrapMax) {
				maxGap = wGap
				idx = m - 1
			}

			if (1 - maxGap >= 1 - 1e-6) {
				full = true
			} else if (wrapMax) {
				a0 = ux[0]
				a1 = ux[m - 1]
			} else {
				a0 = ux[(idx + 1) % m]
				a1 = ux[idx] + 1
			}
		}

		if (minY < 0.05 || maxY > 0.95) {
			full = true
		}

		const tH = l._tileHeight,
			tW = l._tileWidth
		let r0 = Math.max(0, Math.floor((minY - 0.001) / tH))
		let r1 = Math.min(l._rows - 1, Math.max(0, Math.floor((maxY + tH - 1e-10) / tH)))
		if (minY < 1e-5) {
			r0 = 0
		}
		if (maxY > 1 - 1e-5) {
			r1 = l._rows - 1
		}

		const wrap = a1 > 1
		for (let row = r0; row <= r1; row++) {
			if (full) {
				for (let col = 0; col < l._cols; col++) {
					this.#setToDraw(l, col, row)
				}
			} else {
				const c0 = Math.max(0, Math.floor((a0 - 0.001) / tW) - 1)
				if (!wrap) {
					const c1 = Math.min(l._cols - 1, Math.ceil((a1 + 0.001) / tW))
					for (let col = c0; col <= c1; col++) {
						this.#setToDraw(l, col, row)
					}
				} else {
					for (let col = c0; col < l._cols; col++) {
						this.#setToDraw(l, col, row)
					}
					const c1 = Math.min(l._cols - 1, Math.ceil(mod1(a1 + 0.001) / tW))
					for (let col = 0; col <= c1; col++) {
						this.#setToDraw(l, col, row)
					}
				}
			}
		}
	}
}

import type { MicrioImage } from './image'
import type { Models } from '$types/models'
import type { TileCanvas } from '$render/tile-canvas'

import { mod, toCenterJSON } from '$utils/math'
import { getEasing } from '$render/easing'

/**
 * Represents the virtual camera used to view a {@link MicrioImage}.
 * Provides methods for controlling the viewport (position, zoom, rotation),
 * converting between screen and image coordinates, and managing animations.
 *
 * Instances are typically accessed via `micrioImage.camera`.
 * @author Marcel Duin <marcel@micr.io>
 */
export class Camera {
	/** Y-axis sphere rotation in radians for 360 images. @internal */
	rotationY = 0

	/** Direct reference to the engine TileCanvas for compute operations. @internal */
	#canvas?: TileCanvas

	/** Promise resolve function called when a camera animation completes successfully. @internal */
	_aniDone: (() => void) | undefined

	/** Promise reject function called when a camera animation is aborted (e.g., by user interaction). @internal */
	_aniAbort: (() => void) | undefined

	/** Array of additional callbacks to execute when an animation finishes. Used for queuing actions. @internal */
	_aniDoneAdd: (() => void)[] = []

	/** Possible .zoom() override for Book3D */
	_zoomOverride: ((n: number) => void) | undefined

	/** Possible override for Book3D */
	_isZoomedInOverride: (() => boolean) | undefined

	/** Possible override for `_getXYDirect` for Book3D and the SOG viewer */
	_getXYDirectOverride:
		| ((x: number, y: number, opts?: { radius?: number; rotation?: number }) => Float64Array)
		| undefined

	/** Possible override for `#getCooDirect` for Book3D @internal */
	_getCooDirectOverride: ((x: number, y: number, noLimit?: boolean) => Float64Array) | undefined

	/** getMatrix book3d override */
	_getMatrixOverride:
		| ((
				x: number,
				y: number,
				scale: number,
				rotX?: number,
				rotY?: number,
				rotZ?: number,
				scaleX?: number,
				scaleY?: number,
				/** The element's content width in CSS pixels (used to convert `scale` to a world size). */
				width?: number,
		  ) => Float32Array)
		| undefined
	/** flyToView book3d override @internal */
	_flyToViewOverride: ((view: Models.Camera.View, opts?: Models.Camera.AnimationOptions) => Promise<void>) | undefined
	/** flyToCoo book3d override @internal */
	_flyToCooOverride:
		| ((coords: Models.Camera.Coords, opts?: Models.Camera.AnimationOptions) => Promise<void>)
		| undefined
	/** flyToFullView book3d override @internal */
	_flyToFullViewOverride: ((opts?: Models.Camera.AnimationOptions) => Promise<void>) | undefined

	readonly #image: MicrioImage

	/** @internal The parent MicrioImage instance. */
	get image(): MicrioImage {
		return this.#image
	}

	/**
	 * Creates a Camera instance.
	 * @internal
	 * @param image The parent {@link MicrioImage} instance.
	 */
	constructor(image: MicrioImage) {
		this.#image = image
	}

	/**
	 * Binds the engine TileCanvas instance for direct compute operations.
	 * @internal
	 */
	_bindEngineCanvas(canvas: TileCanvas): void {
		this.#canvas = canvas
	}

	// ─── View / coordinate transforms ──────────────────────────────

	/**
	 * Gets the current image view rectangle [x0, y0, width, height].
	 */
	getView = (): Models.Camera.View => {
		const v = this.#canvas?.view.arr
		return v ? [v[0] - v[2] / 2, v[1] - v[3] / 2, v[2], v[3]] : [0, 0, 1, 1]
	}

	/**
	 * Gets the current image view rectangle [x0, y0, width, height] relative to the image (0-1).
	 * @returns The live Float64Array buffer from the engine.
	 */
	getViewRaw = (): Float64Array => {
		return this.#canvas?.view.arr ?? new Float64Array(4)
	}

	/**
	 * Sets the camera view instantly to the specified viewport.
	 * @param view The target viewport as a View [x0, y0, width, height].
	 * @param opts Options for setting the view.
	 */
	setView(
		view: Models.Camera.View,
		opts: {
			/** If true, allows setting a view outside the normal image boundaries. */
			noLimit?: boolean
			/** If true (for 360), corrects the view based on the `trueNorth` setting. */
			correctNorth?: boolean
			/** If true, prevents triggering a render after setting the view. */
			noRender?: boolean
		} = {},
	): void {
		if (!this.#canvas) {
			return
		}
		let { centerX, centerY, width, height } = toCenterJSON(view)
		// When this image shares a parent canvas (e.g. an embed using useParentCamera),
		// remap view coordinates from the sub-image's [0,1] space to the parent canvas.
		if (this.#image.opts.useParentCamera) {
			const a = this.#image.opts.area
			if (a) {
				centerX = a[0] + centerX * a[2]
				centerY = a[1] + centerY * a[3]
				width *= a[2]
				height *= a[3]
			}
		}
		this.#canvas._setView(centerX, centerY, width, height, Boolean(opts.noLimit), false, opts.correctNorth)
		if (!opts.noRender) {
			this.#image.engine.render()
		}
	}

	/**
	 * Gets the relative image coordinates [x, y, scale, depth, yaw?, pitch?] corresponding to a screen coordinate.
	 * Rounds the result for cleaner output.
	 * @param x The screen X coordinate in pixels.
	 * @param y The screen Y coordinate in pixels.
	 * @param absolute If true, treats x/y as absolute browser window coordinates.
	 * @param noLimit If true, allows returning coordinates outside the image bounds (0-1).
	 * @returns A Float64Array containing the relative image coordinates [x, y, scale, depth, yaw?, pitch?].
	 */
	getCoo(x: number, y: number, absolute = false, noLimit = false): Float64Array {
		const coo = this.#getCooDirect(x, y, absolute, noLimit).slice(0)
		for (let i = 0; i < coo.length; i++) {
			coo[i] = Math.round(coo[i] * 1000000) / 1000000
		}
		return coo
	}

	/**
	 * Gets image coordinates [x, y, scale, depth, yaw?, pitch?] for given screen coordinates. Calls engine directly.
	 * @internal
	 */
	#getCooDirect(x: number, y: number, abs = false, noLimit = false) {
		if (this._getCooDirectOverride) {
			if (abs) {
				const box = this.#image.engine.micrio.getBoundingClientRect()
				x -= box.left
				y -= box.top
			}
			return this._getCooDirectOverride(x, y, noLimit)
		}
		const c = this.#canvas
		if (!c) {
			return new Float64Array(5)
		}
		if (abs) {
			const box = this.#image.engine.micrio.getBoundingClientRect()
			x -= box.left
			y -= box.top
		}
		const coo = (c.is360 ? c._camera360._getCoo(x, y) : c.camera._getCoo(x, y, abs, noLimit)).arr
		const area = this.#embedArea()
		if (area === undefined) {
			return coo
		}
		// An embed that shares its host's camera speaks in its own image coordinates, so map the
		// host-canvas coordinates the camera returned back through its area.
		const out = coo.slice(0)
		out[0] = (coo[0] - area[0]) / area[2]
		out[1] = (coo[1] - area[1]) / area[3]
		return out
	}

	/** The rectangle this image occupies in its host canvas's image space, when it shares that
	 *  canvas's camera (a gallery page embed). `undefined` for a top-level image, whose
	 *  coordinates already are the canvas's.
	 */
	#embedArea(): Models.Camera.View | undefined {
		const { opts } = this.#image
		return opts.useParentCamera && opts.area !== undefined ? opts.area : undefined
	}

	/**
	 * Gets the screen coordinates [x, y, scale, depth] corresponding to relative image coordinates.
	 * @param x The image X coordinate (0-1).
	 * @param y The image Y coordinate (0-1).
	 * @param abs If true, returns absolute browser window coordinates instead of element-relative.
	 * @param radius Optional offset radius for 360 calculations.
	 * @param rotation Optional offset rotation (radians) for 360 calculations.
	 * @param noTrueNorth If true (for 360), ignores the `trueNorth` correction.
	 * @returns A Float64Array containing the screen coordinates [x, y, scale, depth].
	 */
	getXY(x: number, y: number, abs = false, radius?: number, rotation?: number, noTrueNorth?: boolean): Float64Array {
		return this._getXYDirect(x, y, { abs, radius, rotation, noTrueNorth }).slice(0)
	}

	/**
	 * Gets screen coordinates [x, y, scale, depth] for given image coordinates. Calls engine directly.
	 * @internal
	 */
	_getXYDirect(
		x: number,
		y: number,
		opts: {
			abs?: boolean
			radius?: number
			rotation?: number
			noTrueNorth?: boolean
		} = {},
	) {
		const area = this.#embedArea()
		if (area !== undefined) {
			// This image's coordinates live inside its area in the host canvas's image space.
			x = area[0] + x * area[2]
			y = area[1] + y * area[3]
		}
		if (this._getXYDirectOverride) {
			return this._getXYDirectOverride(x, y, opts)
		}
		const c = this.#canvas
		if (!c) {
			return new Float64Array(5)
		}
		const tNDiff = this.#image._is360 && !opts.noTrueNorth ? -this.rotationY / (Math.PI * 2) : 0
		if (c.is360) {
			return c._camera360._getXYZ(x - tNDiff, y).arr
		}
		if (opts.rotation !== undefined && !Number.isNaN(opts.rotation)) {
			return c._camera2d._getXYOmni(x - tNDiff, y, opts.radius ?? 0, opts.rotation, Boolean(opts.abs)).arr
		}
		return c._camera2d._getXY(x - tNDiff, y, Boolean(opts.abs)).arr
	}

	/**
	 * Projects a normalized image-space area `[x, y, width, height]` to screen-space CSS pixels,
	 * returning its axis-aligned bounding rectangle and 4 projected corner coordinates
	 * (top-left, top-right, bottom-right, bottom-left).
	 * Returns `undefined` when the camera is not ready or the area is obscured / behind the camera.
	 * @param area The normalized image area `[x0, y0, width, height]`.
	 */
	getAreaScreenRect(
		area: Models.Camera.View,
	): { x: number; y: number; width: number; height: number; corners: [number, number][] } | undefined {
		if (area.length < 4 || (!this.#canvas && !this._getXYDirectOverride)) {
			return undefined
		}
		const [x0, y0, w, h] = area
		const pts: [number, number][] = [
			[x0, y0],
			[x0 + w, y0],
			[x0 + w, y0 + h],
			[x0, y0 + h],
		]
		const is360 = Boolean(this.#image._is360 || this.#canvas?.is360)
		const hasOverride = this._getXYDirectOverride !== undefined
		const corners: [number, number][] = []
		let minX = Infinity
		let minY = Infinity
		let maxX = -Infinity
		let maxY = -Infinity

		for (const [px, py] of pts) {
			const xy = this._getXYDirect(px, py)
			const sx = xy[0]
			const sy = xy[1]
			if (!Number.isFinite(sx) || !Number.isFinite(sy)) {
				return undefined
			}
			if (is360 && xy[3] >= 0) {
				return undefined
			}
			if (hasOverride && sx === -1 && sy === -1) {
				return undefined
			}
			corners.push([sx, sy])
			if (sx < minX) {
				minX = sx
			}
			if (sy < minY) {
				minY = sy
			}
			if (sx > maxX) {
				maxX = sx
			}
			if (sy > maxY) {
				maxY = sy
			}
		}

		return {
			x: minX,
			y: minY,
			width: maxX - minX,
			height: maxY - minY,
			corners,
		}
	}

	/**
	 * Returns this image's rendered viewport `[left, top, width, height]` in CSS pixels
	 * relative to the host `<micr-io>` element (matching the tile rect inside a grid,
	 * or `[0, 0, offsetWidth, offsetHeight]` for a standalone canvas).
	 */
	getViewportRect(): [number, number, number, number] {
		const c = this.#canvas
		if (c) {
			const ratio = c.main.el.ratio || 1
			return [c.el.left / ratio, c.el.top / ratio, c.el.width / ratio, c.el.height / ratio]
		}
		const el = this.#image.engine.micrio
		return [0, 0, el.offsetWidth, el.offsetHeight]
	}

	/**
	 * Converts normalized image coordinates `[0..1]` into CSS pixel coordinates `[x, y]`
	 * relative to the host `<micr-io>` element (adding the tile viewport offset when inside a grid).
	 * Returns `undefined` when the camera is not ready or the point is obscured.
	 */
	getElementXY(x: number, y: number): [number, number] | undefined {
		if (!this.#canvas && !this._getXYDirectOverride) {
			return undefined
		}
		const xy = this._getXYDirect(x, y)
		const sx = xy[0]
		const sy = xy[1]
		if (!Number.isFinite(sx) || !Number.isFinite(sy)) {
			return undefined
		}
		const is360 = Boolean(this.#image._is360 || this.#canvas?.is360)
		if (is360 && xy[3] >= 0) {
			return undefined
		}
		if (this._getXYDirectOverride !== undefined && sx === -1 && sy === -1) {
			return undefined
		}
		const [vx, vy] = this.getViewportRect()
		return [vx + sx, vy + sy]
	}

	/**
	 * Projects a normalized image-space area `[x, y, width, height]` into CSS pixels
	 * relative to the host `<micr-io>` element (adding the tile viewport offset when inside a grid).
	 */
	getElementAreaRect(
		area: Models.Camera.View,
	): { x: number; y: number; width: number; height: number; corners: [number, number][] } | undefined {
		const box = this.getAreaScreenRect(area)
		if (!box) {
			return undefined
		}
		const [vx, vy] = this.getViewportRect()
		return {
			x: vx + box.x,
			y: vy + box.y,
			width: box.width,
			height: box.height,
			corners: box.corners.map(([cx, cy]) => [vx + cx, vy + cy]),
		}
	}

	/**
	 * Converts CSS pixel coordinates relative to the host `<micr-io>` element into
	 * normalized image coordinates `[x, y, scale, ...]`, accounting for grid tile offsets.
	 */
	getCooFromElement(elX: number, elY: number, noLimit = false): Float64Array {
		const [vx, vy] = this.getViewportRect()
		return this.getCoo(elX - vx, elY - vy, false, noLimit)
	}

	/**
	 * Sets the center of the screen to the specified image coordinates and scale instantly.
	 * @param x The target image X coordinate (0-1).
	 * @param y The target image Y coordinate (0-1).
	 * @param scale The target scale (optional, defaults to current scale).
	 */
	setCoo(x: number, y: number, scale?: number): void {
		if (!this.#canvas) {
			return
		}
		this.#canvas.camera.setCoo(x, y, scale ?? this.getScale())
		this.#image.engine.render()
	}

	// ─── Camera properties ─────────────────────────────────────────

	/** Gets the current camera zoom scale. */
	getScale = (): number => this.#canvas?.camera._scale || this.getCoo(0, 0)[2] || 1

	/** Gets the scale at which the image fully covers the viewport. */
	getCoverScale = (): number => this.#canvas?.camera._coverScale ?? 1

	/** Gets the minimum allowed camera zoom scale. */
	getMinScale = (): number => this.#canvas?.camera._minScale ?? 0.1

	/** Sets the minimum allowed camera zoom scale. */
	setMinScale(s: number): void {
		this.#canvas?._setMinScale(s)
	}

	/** Sets the minimum screen size ratio that the image must occupy, restricting zoom-out. */
	setMinScreenSize(s: number): void {
		if (!this.#image.album && this.#canvas) {
			this.#canvas.camera._minSize = Math.max(0, Math.min(1, s))
		}
	}

	/** Checks if the camera is zoomed in to the maximum allowed scale or beyond. */
	isZoomedIn = (): boolean =>
		Boolean(this._isZoomedInOverride ? this._isZoomedInOverride() : this.#canvas?._isZoomedIn())

	/** Checks if the camera is fully zoomed out. */
	isZoomedOut = (full = false): boolean =>
		Boolean(this._isZoomedInOverride ? !this._isZoomedInOverride() : this.#canvas?._isZoomedOut(full))

	/** Gets the current viewing direction (yaw) in 360 mode. @returns The current yaw in radians. */
	getDirection = (): number => this.#canvas?._camera360._yaw ?? 0

	/** Gets the current viewing pitch in 360 mode. @returns The current pitch in radians. */
	getPitch = (): number => this.#canvas?._camera360._pitch ?? 0

	/**
	 * Sets the viewing direction (yaw/pitch) in 360 mode.
	 * @param yaw The target yaw in radians.
	 * @param pitch The target pitch in radians (defaults to current pitch).
	 */
	setDirection(yaw: number, pitch?: number): void {
		if (!this.#canvas) {
			return
		}
		this.#canvas._setDirection(yaw, pitch ?? this.#canvas._camera360._pitch)
		this.#image.engine.render()
	}

	/**
	 * Updates the Y-axis sphere rotation (in radians) for 360° images,
	 * syncing compass / true-north alignment immediately and triggering a re-render.
	 * @param rad The target Y-axis rotation in radians.
	 */
	setRotationY(rad: number): void {
		this.rotationY = rad
		if (this.#canvas) {
			this.#canvas._rotationY = rad
			if (this.#canvas.is360) {
				this.#canvas._camera360.setRotationY(rad)
			}
			this.#canvas.view._changed = true
		}
		this.#image.engine.render()
	}

	// ─── View limit control ────────────────────────────────────────

	/**
	 * Sets a rectangular limit for camera navigation within the image.
	 * @param v The viewport limit [x, y, width, height] in image-relative coordinates.
	 */
	setLimit(v: Models.Camera.View): void {
		if (!this.#canvas) {
			return
		}
		const l = toCenterJSON(v)
		this.#canvas.view._setLimit(l.centerX, l.centerY, l.width, l.height)
		this.#image.engine.render()
	}

	/**
	 * Sets whether the camera view should be limited to always cover the viewport.
	 * @param b If true, limits the view to cover the screen.
	 */
	setCoverLimit(b: boolean): void {
		if (!this.#canvas) {
			return
		}
		this.#canvas._coverLimit = b
		this.#canvas._correctMinMax()
	}

	getCoverLimit = (): boolean => Boolean(this.#canvas?._coverLimit)

	/**
	 * Sets horizontal and vertical pan limits for 360 images as percentages of the full sphere.
	 * @param xPerc Horizontal limit percentage (0-100).
	 * @param yPerc Vertical limit percentage (0-100).
	 */
	set360RangeLimit(xPerc = 0, yPerc = 0): void {
		if (!this.#canvas) {
			return
		}
		this.#canvas._camera360._setLimits(xPerc, yPerc)
		this.#image.engine.render()
	}

	// ─── Animation control ─────────────────────────────────────────

	/** Stops any ongoing camera animation immediately. */
	stop(): void {
		this.#canvas?._aniStop()
	}
	/** Pauses the current camera animation. */
	pause(): void {
		this.#canvas?._aniPause()
	}
	/** Resumes a previously paused camera animation and triggers a render. */
	resume(): void {
		this.#canvas?._aniResume()
		this.#image.engine.render()
	}

	// ─── 360 / Omni / embed helpers ─────────────────────────────────

	/**
	 * Calculates a 4x4 transformation matrix for placing an object at specific coordinates
	 * with scale and rotation in 360 space. Used for CSS `matrix3d`.
	 * @param x The image X coordinate (0-1).
	 * @param y The image Y coordinate (0-1).
	 * @param scale The object scale multiplier.
	 * @param radius The object radius (distance from center, default 10). For Book3D images
	 * this is used as the element's content width in CSS pixels, so `scale` stays a fraction
	 * of the page width.
	 * @param rotX The object X rotation in radians.
	 * @param rotY The object Y rotation in radians.
	 * @param rotZ The object Z rotation in radians.
	 * @param transY Optional Y translation in 3D space.
	 * @param scaleX Optional non-uniform X scaling.
	 * @param scaleY Optional non-uniform Y scaling.
	 * @returns The resulting 4x4 matrix as a Float32Array.
	 */
	getMatrix(
		x: number,
		y: number,
		scale?: number,
		radius?: number,
		rotX?: number,
		rotY?: number,
		rotZ?: number,
		transY?: number,
		scaleX?: number,
		scaleY?: number,
		noCorrectNorth?: boolean,
	): Float32Array {
		if (this._getMatrixOverride) {
			return this._getMatrixOverride(x, y, scale || 1, rotX, rotY, rotZ, scaleX, scaleY, radius)
		}
		return (
			this.#canvas?._getMatrix(
				x,
				y,
				scale ?? 1,
				radius ?? 10,
				rotX || 0,
				rotY || 0,
				rotZ || 0,
				transY ?? 0,
				scaleX ?? 1,
				scaleY ?? 1,
				Boolean(noCorrectNorth),
			) ?? new Float32Array(16)
		)
	}

	/**
	 * Sets the rendering area for this image within the main canvas.
	 * Used for grid/embed layout effects. Animates by default.
	 * @param v The target area rectangle [x0, y0, width, height] relative to the main canvas (0-1).
	 * @param opts Options for setting the area.
	 */
	setArea(v: Models.Camera.View, opts: { direct?: boolean; noDispatch?: boolean; noRender?: boolean } = {}): void {
		this.#image.opts.area = v
		if (this.#image.opts.isEmbed && this.#image._placed) {
			// The parent canvas holds one engine Image per embed (embeds do not own a #canvas),
			// so this image's own engine Image is the direct target.
			this.#image.engine._getEngImage(this.#image)?._setArea(v[0], v[1], v[0] + v[2], v[1] + v[3])
		} else if (this.#canvas) {
			this.#canvas._setArea(v[0], v[1], v[0] + v[2], v[1] + v[3], Boolean(opts.direct), Boolean(opts.noDispatch))
		} else {
			return
		}
		if (!opts.noRender) {
			this.#image.engine.render()
		}
	}

	/** Sets the 3D rotation for an embedded image (used for placing embeds in 360 space). */
	setRotation(rotX = 0, rotY = 0, rotZ = 0): void {
		if (!this.#image.opts.isEmbed || !this.#image.engine.ready) {
			return
		}
		const engImage = this.#image.engine._getEngImage(this.#image)
		if (engImage) {
			engImage._rotX = rotX
			engImage._rotY = rotY
			engImage._rotZ = rotZ
		}
		this.#image.engine.render()
	}

	/** [Omni] Gets the current rotation angle in radians based on the active frame index. */
	getOmniRotation(): number {
		const { omni } = this.#image.$settings
		if (!omni || !this.#canvas) {
			return 0
		}
		if (this.#image.engine?.micrio?._engine?._sog) {
			return ((this.#image.state.$omniRotation ?? 0) * Math.PI) / 180
		}
		return ((this.#image.omni?.currentIndex ?? 0) / ((omni.frames ?? 1) / (omni.layers?.length ?? 1))) * Math.PI * 2
	}

	/** [Omni] Gets the frame index corresponding to a given rotation angle (radians).
	 * @internal
	 */
	_getOmniFrame(rot?: number): number | undefined {
		const { omni } = this.#image.$settings
		if (!omni || rot === undefined) {
			return undefined
		}
		return Math.floor((rot / (Math.PI * 2)) * (omni.frames / (omni.layers?.length ?? 1)))
	}

	/** [Omni] Gets the screen coordinates [x, y, scale, depth] for given 3D object coordinates. */
	getOmniXY(x: number, y: number, z: number): Float64Array {
		return this.#canvas?._camera2d._getXYOmniCoo(x, y, z).arr ?? new Float64Array(5)
	}

	// ─── Animation lifecycle (called by TileCanvas) ────────────────

	/**
	 * Called by the engine when the view changes (e.g., after panning, zooming, animation frame).
	 * Pushes the current view rectangle to the image's state store.
	 * @internal
	 */
	_viewChanged() {
		if (!this.#canvas) {
			return
		}
		const v = this.#canvas.view.arr
		this.#image.state.view.set([v[0] - v[2] / 2, v[1] - v[3] / 2, v[2], v[3]])
		// The element owns the coalesced `update` event, so the signal is raised here, where a
		// real element reference is available, rather than in the state subscription.
		this.#image.engine.micrio.state._touch('view')
	}

	// ─── Promise-based animations ──────────────────────────────────

	/** Sets the internal Promise resolve/reject functions for the current animation. @internal */
	#setAniPromises(ok: () => void, abort: () => void): void {
		this._aniDone = ok
		this._aniAbort = abort
	}

	/**
	 * Animates the camera smoothly to a target viewport.
	 * @param view The target viewport as a View [x0, y0, width, height].
	 * @param opts Optional animation settings.
	 * @returns A Promise that resolves when the animation completes, or rejects if aborted.
	 */
	flyToView(
		view: Models.Camera.View,
		opts: Models.Camera.AnimationOptions & {
			/** Set the starting animation progress percentage (0-1). */
			progress?: number
			/** Base the progress override on this starting view. */
			prevView?: Models.Camera.View
			/** If true, performs a "jump" animation (zooms out then in). */
			isJump?: boolean
			/** For Omni objects: the target image frame index to animate to. */
			omniIndex?: number
			/** For Omni objects: the target rotation in degrees (continuous renderers). */
			omniRotation?: number
			/** If true, respects the image's maximum zoom limit during animation. */
			limitZoom?: boolean
			/** If provided, adds a margin to the view. */
			margin?: [number, number]
		} = {},
	): Promise<void> {
		if (this._flyToViewOverride) {
			return this._flyToViewOverride(view, opts)
		}
		return new Promise((ok, abort) => {
			if (!this.#canvas) {
				abort(new Error('engine not ready'))
				return
			}
			let { centerX, centerY, width, height } = toCenterJSON(view)
			if (opts.margin?.length === 2) {
				centerX += opts.margin[0]
				centerY += opts.margin[1]
				width -= opts.margin[0] * 2
				height -= opts.margin[1] * 2
			}
			// When this image shares a parent canvas (e.g. an embed using useParentCamera),
			// remap view coordinates from the sub-image's [0,1] space to the parent canvas.
			if (this.#image.opts.useParentCamera) {
				const a = this.#image.opts.area
				if (a) {
					centerX = a[0] + centerX * a[2]
					centerY = a[1] + centerY * a[3]
					width *= a[2]
					height *= a[3]
				}
			}
			if (opts.prevView) {
				const pCV = toCenterJSON(opts.prevView)
				this.#canvas._ani._setStartView(pCV.centerX, pCV.centerY, pCV.width, pCV.height)
			}
			const { omni } = this.#image.$settings
			let { omniRotation, omniIndex } = opts
			if (omni?.frames) {
				const numLayers = omni.layers?.length ?? 1
				const npl = omni.frames / numLayers
				if (omniRotation === undefined) {
					if (omniIndex !== undefined) {
						omniRotation = (omniIndex / npl) * 360
					} else {
						// A viewport captured on an omni object carries the object rotation
						// after its rect; the fifth slot is the older fallback.
						let idx: number | undefined
						if (typeof view[5] === 'number') {
							idx = view[5]
						} else if (typeof view[4] === 'number') {
							idx = view[4]
						}
						if (idx !== undefined) {
							omniRotation = mod(idx / (Math.PI * 2)) * 360
						}
					}
				}
				if (omniIndex === undefined && omniRotation !== undefined) {
					omniIndex = Math.round((mod(omniRotation, 360) / 360) * npl)
				}
				if (omniIndex !== undefined) {
					omniIndex = mod(omniIndex, npl)
				}
			}
			const duration = this.#canvas.camera._flyTo(
				centerX,
				centerY,
				width,
				height,
				opts.duration ?? -1,
				opts.speed ?? -1,
				opts.progress ?? 0,
				Boolean(opts.isJump),
				Boolean(opts.limit),
				Boolean(opts.limitZoom),
				omniIndex ?? -1,
				getEasing(opts.timingFunction),
				omniRotation,
			)
			this.#image.engine.render()
			if (duration === 0) {
				ok()
			} else {
				this.#setAniPromises(ok, abort)
			}
		})
	}

	/**
	 * Animates the camera to a view showing the entire image (minimum zoom).
	 * @param opts Optional animation settings.
	 * @returns A Promise that resolves when the animation completes.
	 */
	flyToFullView(opts: Models.Camera.AnimationOptions = {}): Promise<void> {
		if (this._flyToFullViewOverride) {
			return this._flyToFullViewOverride(opts)
		}
		return this.flyToCoo([0.5, 0.5, this.getMinScale()], opts)
	}

	/**
	 * Animates the camera to a view where the image covers the viewport.
	 * @param opts Optional animation settings.
	 * @returns A Promise that resolves when the animation completes.
	 */
	flyToCoverView(opts: Models.Camera.AnimationOptions = {}): Promise<void> {
		const base = this.#image.$settings.focus ?? [0.5, 0.5]
		const focus: Models.Camera.Coords = [base[0], base[1]]
		focus[2] = this.getCoverScale()
		return this.flyToCoo(focus, opts)
	}

	/**
	 * Animates the camera to center on specific image coordinates and scale.
	 * @param coords The target coordinates [x, y, scale]. Scale is optional.
	 * @param opts Optional animation settings.
	 * @returns A Promise that resolves when the animation completes.
	 */
	flyToCoo(coords: Models.Camera.Coords, opts: Models.Camera.AnimationOptions = {}): Promise<void> {
		if (this._flyToCooOverride) {
			return this._flyToCooOverride(coords, opts)
		}
		return new Promise((ok, abort) => {
			if (!this.#canvas) {
				abort(new Error('engine not ready'))
				return
			}
			const fn = getEasing(opts.timingFunction)
			const duration = this.#canvas.camera.setCoo(
				coords[0],
				coords[1],
				coords[2] ?? this.getScale(),
				opts.duration ?? -1,
				opts.speed ?? -1,
				opts.limit ?? false,
				fn,
			)
			this.#image.engine.render()
			if (duration === 0) {
				ok()
			} else {
				this.#setAniPromises(ok, abort)
			}
		})
	}

	/**
	 * Performs an animated zoom centered on a specific screen point (or the current center).
	 * @param delta The amount to zoom (positive zooms out, negative zooms in).
	 * @param duration Forced duration in ms (0 for instant).
	 * @param x Screen pixel X-coordinate for zoom focus (optional, defaults to center).
	 * @param y Screen pixel Y-coordinate for zoom focus (optional, defaults to center).
	 * @param _speed Animation speed multiplier (optional).
	 * @param noLimit If true, allows zooming beyond image boundaries.
	 * @returns A Promise that resolves when the zoom animation completes.
	 */
	zoom(delta: number, duration = 0, x?: number, y?: number, _speed = 1, noLimit = false): Promise<void> {
		return new Promise((ok, abort) => {
			if (this._zoomOverride) {
				this._zoomOverride(delta)
			} else if (this.#canvas) {
				if (x === undefined || y === undefined) {
					const v = this.#canvas.view.arr
					const coo = this.getXY(v[0], v[1])
					if (x === undefined) {
						x = coo[0]
					}
					if (y === undefined) {
						y = coo[1]
					}
				}
				if (this.#image.album && !this.#image.album.hooked) {
					ok()
					return
				}
				duration = this.#canvas.camera._zoom(delta, x, y, duration, noLimit)
				this.#image.engine.render()
			}
			if (duration === 0) {
				ok()
			} else {
				this.#setAniPromises(ok, abort)
			}
		})
	}

	/**
	 * Zooms in by a specified factor.
	 * @param factor Zoom factor (e.g., 1 = standard zoom step).
	 * @param duration Animation duration in ms.
	 * @param speed Animation speed multiplier.
	 * @returns A Promise that resolves when the animation completes.
	 */
	zoomIn(factor = 1, duration = 250, speed = 1): Promise<void> {
		return this.zoom(-factor * 200, duration, undefined, undefined, speed).catch(() => {})
	}

	/**
	 * Zooms out by a specified factor.
	 * @param factor Zoom factor (e.g., 1 = standard zoom step).
	 * @param duration Animation duration in ms.
	 * @param speed Animation speed multiplier.
	 * @returns A Promise that resolves when the animation completes.
	 */
	zoomOut(factor = 1, duration = 250, speed = 1): Promise<void> {
		const c = this.#image.engine.micrio.canvas.viewport
		const rat = c.width / c.height
		const imgRat = this.#image.$info.width / this.#image.$info.height
		return this.zoom(factor * (400 / Math.max(1, rat / imgRat / 2)), duration, undefined, undefined, speed).catch(
			() => {},
		)
	}

	/**
	 * Pans the camera view by a relative pixel amount.
	 * @param x The horizontal pixel distance to pan.
	 * @param y The vertical pixel distance to pan.
	 * @param duration Animation duration in ms (0 for instant).
	 * @param opts Options: render (force render), noLimit (allow panning outside bounds).
	 */
	pan(x: number, y: number, duration = 0, opts: { render?: boolean; noLimit?: boolean } = {}): void {
		if (!this.#canvas) {
			return
		}
		this.#canvas.camera._pan(x, y, duration, Boolean(opts.noLimit))
		if (duration > 0 || opts.render) {
			this.#image.engine.render()
		}
	}

	/** Sets the camera zoom scale instantly. */
	setScale(s: number): void {
		const v = this.#canvas?.view.arr
		if (v) {
			this.setCoo(v[0], v[1], s)
		}
	}
}

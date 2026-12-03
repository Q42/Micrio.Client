import { PaperMesh, VERTEX_COUNT } from './geometry/paper-mesh'
import { CoverMesh } from './geometry/cover-mesh'
import { PaperRenderer } from './rendering/renderer'
import { InputHandler } from './input/input'
import { OrbitCamera } from './core/orbit-camera'
import { Vec3 } from './core/vec3'
import { Mat4 } from '$render/mat'
import { Frame } from '$core/frame'
import { createMachine, type Machine } from '$core/machine'
import { gotoInitial, reduceGoto, type GotoEvent, type GotoState } from './goto-state'
import { PageFlipAnimator } from './animation/page-flip'
import { BookSolver, type SolverSettings } from './physics/solver-sync'
import {
	PAGE_THICKNESS,
	PAGE_WIDTH,
	COVER_THICKNESS_MULTIPLIER,
	COVER_SCALE_X,
	COVER_SCALE_Y,
	SOLVER_ITERATIONS,
	SOLVER_SUBSTEPS,
	DISTANCE_COMPLIANCE,
	BENDING_COMPLIANCE,
	DAMPING,
	GOTO_DAMPING,
	GRAVITY,
	GRAVITY_ENABLED,
	DELTA_IDLE_THRESHOLD,
	USE_INDIVIDUAL_ASPECTS,
	VIEWPORT_MARGIN_PCT,
	DEFAULT_CAMERA_PHI,
	IIIF_BASE_URL,
	HARD_COVER,
	TILT_SHIFT_ENABLED,
	SEE_THROUGH_MARGINS,
	LIGHTING_PRESET,
	GRAB_ROW,
	GRAB_ROW_MAX_OFFSET,
	GOTO_GRAB_ROW_MAX_OFFSET,
	GOTO_STACK_MIN_DISTANCE,
	GOTO_STACK_PAGES_PER_STEP,
	GOTO_STACK_TAIL_PAGES,
} from './core/settings'
import { IIIFTextureManager } from './rendering/iiif-manager'
import type { PageClickResult, PageDragResult } from './core/types'
import type { Models } from '$types/models'
import { rayIntersectMeshes } from './geometry/raycast'
import {
	uvToWorldPosition,
	computeVisibleUvBounds,
	projectWorldToScreen,
	type UvWorldResult,
	type TexRegion,
} from './geometry/uv-project'
import { computeWeightFactor, computePageSpineY, applySpineDelta } from './animation/spine-sync'
import { computePageLayout, computeTexRegion } from './core/layout'
import { getPreset } from './rendering/lighting'
import { archive } from '$utils/archive'
import type { MicrioImage } from '$core/image'
import type { TextureBitmap } from '$render/textures'

/** Frees a decoded page bitmap once it has been uploaded to a texture. @internal */
function closePageBitmap(img: TextureBitmap | undefined): void {
	if (img !== undefined && globalThis.ImageBitmap !== undefined && img instanceof ImageBitmap) {
		img.close()
	}
}

interface TextureContext {
	pageIndex: number
	side: 0 | 1
	mesh: PaperMesh
	result: UvWorldResult
}

/** @internal */
export interface DrawnImage {
	/** The micrio image id. */
	id: string
	/**
	 * A rough axis-aligned rectangle `[u, v, w, h]` in the image's texture UV
	 * space (0..1) covering the part currently visible in the viewport. The
	 * full texture visible is `[0, 0, 1, 1]`.
	 */
	bounds: [number, number, number, number]
}

/** @internal */
export interface BookViewerOptions {
	/** The WebGL2 canvas to render into. Must be present in the document and sized by its host. */
	_canvas: HTMLCanvasElement
	/** The already-loaded book index JSON. */
	_images: Models.ImageInfo.ImageInfo[]
	/** Called whenever the current reading position changes. */
	_onPageChange?: (pageIdx: number) => void
	/** Called whenever a 3D page flip animation begins. */
	_onPageFlipStart?: (ev: Models.Book3D.PageFlipEvent) => void
	/** Called whenever the camera moves (rotate/zoom/pan, including smoothing). */
	_onViewChange?: (images: DrawnImage[]) => void
	/** Called after every frame that is drawn to the canvas, with the micrioIds of the images visible in the current spread (plus any page mid-flip), each with a rough `[u, v, w, h]` rectangle (in texture UV space 0..1) of the part visible in the viewport. */
	_onDraw?: (images: DrawnImage[]) => void
	_hardCover?: boolean
	_tiltShift?: boolean
	_lightingPreset?: string
	_useIndividualAspects?: boolean
	/** When true, page margins without a texture are discarded instead of drawn as
	 * transparent: they no longer block the pages behind them and you can see
	 * through to the underlying spread. */
	_seeThroughMargins?: boolean
	/** When false, the 90° rotate-view feature is disabled and its UI is hidden. Defaults to true. */
	_allowRotation?: boolean
	_startPageIdx?: number
	/** Base URL for the IIIF image server (hi-res streaming). */
	_iiifBaseUrl?: string
}

/** @internal */
export class BookViewer {
	readonly _ready: Promise<void>

	#hardCover: boolean
	#seeThroughMargins: boolean
	/** The resolved tilt-shift flag, re-applied to a renderer built for a restored WebGL context. */
	#tiltShift!: boolean
	/** The resolved lighting preset name, re-applied to a renderer built for a restored context. */
	#lightingPreset!: string
	/** When false, the 90° rotate-view feature is disabled and its UI is hidden. */
	#allowRotation: boolean
	/** Base URL for IIIF texture fetching (both hi-res streaming and fallback thumbnails). */
	#iiifBaseUrl: string
	/** Waiters for an in-flight `flyToFullView()` zoom-out animation. */
	#zoomOutWaiters: { resolve: () => void; timeout: ReturnType<typeof setTimeout> }[] = []

	/** Number of physical page meshes (`ceil(images.length / 2)`). */
	#pageCount = 0
	/** Number of navigable spreads (`pageIdxes.length`: includes the closed back cover for even image counts). */
	#spreadCount = 0
	#pageAspects: Float32Array = new Float32Array(0)
	#progressScratch: Float32Array = new Float32Array(0)

	/** When true, textures are rendered at their native aspect ratio within each page. */
	#useIndividualAspects = false
	/** Per-page front/back texture regions `[uMin, vMin, fU, fV]` in page UV space. */
	#frontRegions: Float32Array = new Float32Array(0)
	#backRegions: Float32Array = new Float32Array(0)

	#images: Models.ImageInfo.ImageInfo[] = []
	#imageIndexById = new Map<string, number>()

	/** True once the input/window listeners are attached, so `_stop` only detaches what exists. */
	#listenersReady = false

	/** The canvas the listeners were attached to. Kept because a restored context rebuilds the
	 *  renderer, and detaching from "the renderer's canvas" would then name a different one. */
	#listenerCanvas?: HTMLCanvasElement

	#meshes: PaperMesh[] = []
	#renderer!: PaperRenderer
	#inputHandler!: InputHandler
	#camera!: OrbitCamera
	#flipAnimator!: PageFlipAnimator
	#iiifManager: IIIFTextureManager | null = null
	#solver = new BookSolver()
	#initFrameTimer: ReturnType<typeof globalThis.setTimeout> | undefined

	#canvas: HTMLCanvasElement
	#onPageChange?: (pageIdx: number) => void
	#onPageFlipStart?: (ev: Models.Book3D.PageFlipEvent) => void
	#onViewChange?: (images: DrawnImage[]) => void
	#onDraw?: (images: DrawnImage[]) => void

	/** The last frame's on-screen image bounds, reused by `isZoomedIn`. */
	#lastDrawnImages: DrawnImage[] = []

	/** The pending `goto()` stepper callback, if a cascade is running. */
	#gotoStep: (() => void) | undefined
	/** Waiters for the in-flight goto run; resolved when the machine leaves it. */
	#gotoWaiters: { runId: number; resolve: () => void; timeout: ReturnType<typeof setTimeout> }[] = []
	#gotoMachine: Machine<GotoState, GotoEvent> = createMachine({
		initial: gotoInitial,
		context: undefined,
		reduce: reduceGoto,
		effect: ({ state, previous }) => {
			if (state.runId !== previous.runId || (state.phase === 'idle' && previous.phase !== 'idle')) {
				this.#flushGotoWaiters()
			}
		},
	})
	#selectedPage = 0
	#currentPage = 0
	#dragPageIndex = -1
	#dragStartCursorWorldX = 0
	#dragStartProgress = 0

	#solverSettings: SolverSettings = {
		_solverIterations: SOLVER_ITERATIONS,
		_substeps: SOLVER_SUBSTEPS,
		_distanceCompliance: DISTANCE_COMPLIANCE,
		_bendingCompliance: BENDING_COMPLIANCE,
		_damping: DAMPING,
		_gravity: GRAVITY,
		_gravityEnabled: GRAVITY_ENABLED,
	}

	#activePageSet = new Set<number>()
	#prevPositions: Float32Array[] = []

	#totalStackHeight = 0

	#lastTime = 0

	/** Time accumulated by `_step`, fed to the IIIF manager in place of a real clock. */
	#stepTime = 0

	/** True once `_stop()` ran: the viewer no longer takes frames. */
	#stopped = false

	constructor(options: BookViewerOptions) {
		this.#canvas = options._canvas
		this.#onPageChange = options._onPageChange
		this.#onPageFlipStart = options._onPageFlipStart
		this.#onViewChange = options._onViewChange
		this.#onDraw = options._onDraw
		this.#hardCover = options._hardCover ?? HARD_COVER
		this.#seeThroughMargins = options._seeThroughMargins ?? SEE_THROUGH_MARGINS
		this.#allowRotation = options._allowRotation ?? true
		this.#iiifBaseUrl = options._iiifBaseUrl ?? IIIF_BASE_URL

		this._ready = this.#init(options)
	}

	// ═══════════════════════════════════════════════════════════════
	// Public API
	// ═══════════════════════════════════════════════════════════════

	/** Settles every waiter from a superseded or settled `goto()` run. */
	#flushGotoWaiters(): void {
		if (this.#gotoWaiters.length === 0) {
			return
		}
		const waiters = this.#gotoWaiters
		this.#gotoWaiters = []
		for (const waiter of waiters) {
			clearTimeout(waiter.timeout)
			waiter.resolve()
		}
	}

	/** Releases a page the pointer is still dragging, before another navigation takes over. */
	#cancelDrag(): void {
		const idx = this.#dragPageIndex
		this.#dragPageIndex = -1
		if (idx < 0 || idx >= this.#pageCount) {
			return
		}
		this.#flipAnimator._cancelDrag(idx, this.#meshes[idx])
		this.#selectedPage = Math.min(this.#currentPage, this.#pageCount - 1)
	}

	goto(pageIdx: number, opts?: Models.Book3D.FlipOptions): Promise<void> {
		this.#cancelDrag()
		const idx = Math.max(0, Math.min(this.#spreadCount - 1, pageIdx))
		if (idx === this.#currentPage) {
			return Promise.resolve()
		}

		// A new target supersedes the old cascade: settle its callers now instead of
		// resolving them against the new target.
		this.#flushGotoWaiters()
		if (this.#gotoStep) {
			Frame.cancel(this.#gotoStep)
			this.#gotoStep = undefined
		}
		this.#gotoMachine.send({ type: 'goto', target: idx, current: this.#currentPage, pageCount: this.#spreadCount })
		const { runId } = this.#gotoMachine.$state

		const flipSpeed = opts?.flipSpeed ?? this.#flipAnimator?._flipSpeed ?? 0.6
		const estTimeoutMs = Math.max(
			3000,
			Math.round(
				(1500 / Math.max(0.15, flipSpeed)) * Math.max(1, Math.min(5, Math.abs(idx - this.#currentPage))) + 1500,
			),
		)

		const done = new Promise<void>((resolve) => {
			const waiter = {
				runId,
				resolve,
				timeout: setTimeout(() => {
					const index = this.#gotoWaiters.indexOf(waiter)
					if (index >= 0) {
						this.#gotoWaiters.splice(index, 1)
					}
					resolve()
				}, estTimeoutMs),
			}
			// Fallback so a pending goto never hangs (e.g. before the viewer is ready, or a
			// backgrounded tab).
			this.#gotoWaiters.push(waiter)
		})

		const direction = idx > this.#currentPage ? 1 : -1
		const fresh = !this.#flipAnimator._animating
		const distance = Math.abs(idx - this.#currentPage)
		// A long jump starts each page closer than one per frame, so the whole stack
		// is in flight sooner and the cascade ends sooner. Every page keeps its own
		// full flip, grab row and physics.
		const stack = distance >= GOTO_STACK_MIN_DISTANCE
		const pagesPerStep = stack ? GOTO_STACK_PAGES_PER_STEP : 1
		let remaining = distance
		let first = true

		const step = (): void => {
			if (remaining <= 0) {
				this.#gotoStep = undefined
				this.#gotoMachine.send({ type: 'settling', runId })
				// The settle check runs in the frame loop; keep one pending.
				this.#requestFrame()
				return
			}
			const maxOff = first && fresh ? GRAB_ROW_MAX_OFFSET : GOTO_GRAB_ROW_MAX_OFFSET
			// Never add a stack's worth of flips on the immediate step of a superseding
			// call: a scrub drag keeps its one-page-per-event responsiveness. The last
			// few pages also start one per frame, so the top page lands on a settled stack.
			const count = (first && !fresh) || remaining <= GOTO_STACK_TAIL_PAGES ? 1 : Math.min(remaining, pagesPerStep)
			for (let i = 0; i < count; i++) {
				// Each page draws its own grab row, so the group never turns as one rigid sheet.
				const grabRow = opts?.grabRow ?? GRAB_ROW + (Math.random() * 2 - 1) * maxOff
				if (direction > 0) {
					this._nextPage(grabRow, opts)
				} else {
					this._prevPage(grabRow, opts)
				}
			}
			first = false
			remaining -= count
			this.#gotoStep = step
			Frame.request(step)
		}
		this.#gotoStep = step
		step()

		return done
	}

	zoom(delta: number): void {
		this.#camera._zoom(delta)
		this.#requestFrame()
	}

	/**
	 * Computes the flat resting world-space position of `(u, v)` on `imageId` as it lies on its open spread
	 * (works even before that page has finished flipping, enabling continuous multi-spread camera splines).
	 */
	#resolveRestingPagePoint(imageId: string, u: number, v: number): Vec3 | null {
		const loc = this.#lookupImagePage(imageId)
		if (!loc) {
			return null
		}
		const { pageIndex, side } = loc
		const mesh = this.#meshes[pageIndex]
		const reg = this.#textureRegion(pageIndex, side)
		const gu = reg ? reg.uMin + u * reg.fU : u
		const gv = reg ? reg.vMin + v * reg.fV : v
		// Front (side 0) lies flat on the right (+X); back (side 1) flips 180° around the spine onto the left (-X).
		const wx = side === 0 ? gu * mesh._paperWidth : -(1 - gu) * mesh._paperWidth
		const wz = (gv - 0.5) * mesh._paperHeight
		return new Vec3(wx, 0, wz)
	}

	/**
	 * Resolves the exact viewport-clamped resting 3D camera pose for a normalized rect `view` on `imageId`
	 * without moving the camera. Uses live mesh geometry if the page is currently settled flat on screen,
	 * and resting spread geometry otherwise so upcoming spreads can be planned seamlessly ahead of page flips.
	 */
	resolveViewPose(
		imageId: string,
		view: Models.Camera.View,
		opts?: Omit<Models.Book3D.CameraFlyOptions, 'duration'>,
	): Models.Book3D.CameraPose | null {
		if (this.#stopped || this.#camera === undefined || this.#renderer === undefined || view.length < 4) {
			return null
		}
		const x0 = Math.max(0, Math.min(1, view[0]))
		const y0 = Math.max(0, Math.min(1, view[1]))
		const x1 = Math.max(x0 + 0.01, Math.min(1, view[0] + view[2]))
		const y1 = Math.max(y0 + 0.01, Math.min(1, view[1] + view[3]))
		const cu = (x0 + x1) / 2
		const cv = (y0 + y1) / 2

		const loc = this.#lookupImagePage(imageId)
		if (!loc) {
			return null
		}
		const progress = this.#flipAnimator === undefined ? 0 : this.#flipAnimator._getPageProgress(loc.pageIndex)
		const isSettled = loc.side === 0 ? progress < 0.02 : progress > 0.98
		const isVisibleSpread =
			loc.side === 0 ? loc.pageIndex === this.#currentPage : loc.pageIndex === this.#currentPage - 1

		let center: Vec3 | null = null
		let corners: Vec3[] | null = null
		if (isSettled && isVisibleSpread) {
			const centerCtx = this.#resolveTextureContext(imageId, cu, cv)
			const tlCtx = this.#resolveTextureContext(imageId, x0, y0)
			const trCtx = this.#resolveTextureContext(imageId, x1, y0)
			const blCtx = this.#resolveTextureContext(imageId, x0, y1)
			const brCtx = this.#resolveTextureContext(imageId, x1, y1)
			if (centerCtx && tlCtx && trCtx && blCtx && brCtx) {
				center = centerCtx.result._point
				corners = [tlCtx.result._point, trCtx.result._point, blCtx.result._point, brCtx.result._point]
			}
		}
		if (!center || !corners) {
			const c = this.#resolveRestingPagePoint(imageId, cu, cv)
			const tl = this.#resolveRestingPagePoint(imageId, x0, y0)
			const tr = this.#resolveRestingPagePoint(imageId, x1, y0)
			const bl = this.#resolveRestingPagePoint(imageId, x0, y1)
			const br = this.#resolveRestingPagePoint(imageId, x1, y1)
			if (!c || !tl || !tr || !bl || !br) {
				return null
			}
			center = c
			corners = [tl, tr, bl, br]
		}

		// Measure viewport extents along the camera's target horizontal (right) and vertical (upXZ) axes
		// so framing stays accurate even when the book is rotated or orbited.
		const theta = opts?.theta ?? this.#camera._theta
		const rx = Math.cos(theta)
		const rz = -Math.sin(theta)
		const ux = -Math.sin(theta)
		const uz = -Math.cos(theta)
		let minR = Infinity
		let maxR = -Infinity
		let minU = Infinity
		let maxU = -Infinity
		for (const p of corners) {
			const dx = p._x - center._x
			const dz = p._z - center._z
			const projR = dx * rx + dz * rz
			const projU = dx * ux + dz * uz
			if (projR < minR) {
				minR = projR
			}
			if (projR > maxR) {
				maxR = projR
			}
			if (projU < minU) {
				minU = projU
			}
			if (projU > maxU) {
				maxU = projU
			}
		}

		const boxW = Math.max(0.05, maxR - minR)
		const boxH = Math.max(0.05, maxU - minU)
		const canvasSize = this.#renderer._getCanvasSize()
		const aspect = canvasSize.width / Math.max(1, canvasSize.height)
		const halfTan = Math.tan(this.#camera._fov / 2)
		const padding = opts?.padding !== undefined && opts.padding > 0 ? opts.padding : 1.06
		const rW = (boxW * padding) / (2 * halfTan * Math.max(0.1, aspect))
		const rH = (boxH * padding) / (2 * halfTan)
		const radius = Math.max(this.#camera._minRadius, Math.min(this.#camera._maxRadius, Math.max(rW, rH)))

		const range = Math.max(1e-4, this.#camera._maxRadius - this.#camera._minRadius)
		const zoomRatio = Math.max(0, Math.min(1, 1 - (radius - this.#camera._minRadius) / range))
		const targetPhi = opts?.phi ?? DEFAULT_CAMERA_PHI + zoomRatio * (Math.PI * 0.49 - DEFAULT_CAMERA_PHI)

		const margin = Math.min(canvasSize.width, canvasSize.height) * VIEWPORT_MARGIN_PCT
		const clampedTarget = this.#camera._clampTargetForPose(
			center,
			radius,
			targetPhi,
			theta,
			(vp) => this.#renderer._getBoundingBoxScreenBounds(vp),
			canvasSize.width,
			canvasSize.height,
			margin,
		)

		return {
			target: { x: clampedTarget._x, y: clampedTarget._y, z: clampedTarget._z },
			radius,
			phi: targetPhi,
			theta,
		}
	}

	/** Resolves the viewport-clamped full-spread camera pose without moving the camera. */
	getFullSpreadPose(opts?: Omit<Models.Book3D.PoseOptions, 'duration'>): Models.Book3D.CameraPose | null {
		if (this.#stopped || this.#camera === undefined || this.#renderer === undefined) {
			return null
		}
		const radiusScale = opts?.radiusScale ?? 1
		const radius = Math.max(
			this.#camera._minRadius,
			Math.min(this.#camera._maxRadius, this.#camera._maxRadius * radiusScale),
		)
		const phi = opts?.phi ?? DEFAULT_CAMERA_PHI
		const theta = opts?.theta ?? 0
		const canvasSize = this.#renderer._getCanvasSize()
		const margin = Math.min(canvasSize.width, canvasSize.height) * VIEWPORT_MARGIN_PCT
		const clampedTarget = this.#camera._clampTargetForPose(
			new Vec3(0, 0, 0),
			radius,
			phi,
			theta,
			(vp) => this.#renderer._getBoundingBoxScreenBounds(vp),
			canvasSize.width,
			canvasSize.height,
			margin,
		)
		return {
			target: { x: clampedTarget._x, y: clampedTarget._y, z: clampedTarget._z },
			radius,
			phi,
			theta,
		}
	}

	/** Reads the live 3D camera pose. */
	getCameraPose(): Models.Book3D.CameraPose | null {
		if (this.#stopped || this.#camera === undefined) {
			return null
		}
		return this.#camera._getPose()
	}

	/** Applies an immediate 3D camera pose (for continuous external spline/timeline camera drivers). */
	setCameraPose(pose: Models.Book3D.CameraPose): void {
		if (this.#stopped || this.#camera === undefined) {
			return
		}
		this.#flushZoomOutWaiters()
		this.#camera._setPoseImmediate(
			new Vec3(pose.target.x, pose.target.y, pose.target.z),
			pose.radius,
			pose.phi,
			pose.theta,
		)
		this.#requestFrame()
	}

	/** Smoothly flies the 3D book camera to frame a normalized viewport `[x, y, w, h]` on `imageId`. */
	flyToView(imageId: string, view: Models.Camera.View, opts?: Models.Book3D.CameraFlyOptions): Promise<void> {
		const pose = this.resolveViewPose(imageId, view, opts)
		if (!pose || this.#camera === undefined) {
			return Promise.resolve()
		}
		const durationSec = opts?.duration !== undefined && opts.duration >= 0 ? opts.duration / 1000 : 0.65
		const manualZoom = pose.radius < this.#camera._maxRadius - 1e-4

		this.#flushZoomOutWaiters()
		this.#camera._flyTo(
			new Vec3(pose.target.x, pose.target.y, pose.target.z),
			pose.radius,
			pose.phi,
			durationSec,
			manualZoom,
			opts?.theta,
		)
		this.#requestFrame()
		return this.#awaitFlight(Math.max(1500, durationSec * 1000 + 800))
	}

	/** Smoothly flies the book camera to an explicit cinematic pose (e.g. oblique cover hero view). */
	flyToPose(opts: Models.Book3D.PoseOptions): Promise<void> {
		if (this.#stopped || this.#camera === undefined) {
			return Promise.resolve()
		}
		const durationSec = opts.duration !== undefined && opts.duration >= 0 ? opts.duration / 1000 : 0.9
		const radius =
			opts.radiusScale !== undefined
				? Math.max(
						this.#camera._minRadius,
						Math.min(this.#camera._maxRadius, this.#camera._maxRadius * opts.radiusScale),
					)
				: undefined
		this.#flushZoomOutWaiters()
		this.#camera._flyToPose({
			radius,
			phi: opts.phi,
			theta: opts.theta,
			duration: durationSec,
			manualZoom: radius !== undefined ? radius < this.#camera._maxRadius - 1e-4 : undefined,
		})
		this.#requestFrame()
		return this.#awaitFlight(Math.max(1500, durationSec * 1000 + 800))
	}

	/** Projects a normalized viewport rect `[x, y, w, h]` on `imageId` to live screen coordinates. */
	projectRect(imageId: string, view: Models.Camera.View): Models.Book3D.ProjectedRect | null {
		if (this.#stopped || this.#camera === undefined || this.#renderer === undefined || view.length < 4) {
			return null
		}
		const x0 = Math.max(0, Math.min(1, view[0]))
		const y0 = Math.max(0, Math.min(1, view[1]))
		const x1 = Math.max(x0 + 0.005, Math.min(1, view[0] + view[2]))
		const y1 = Math.max(y0 + 0.005, Math.min(1, view[1] + view[3]))
		const pts = [
			this.#textureToScreen(imageId, x0, y0),
			this.#textureToScreen(imageId, x1, y0),
			this.#textureToScreen(imageId, x0, y1),
			this.#textureToScreen(imageId, x1, y1),
		]
		if (pts.some((p) => !p)) {
			return null
		}
		let minX = Infinity
		let minY = Infinity
		let maxX = -Infinity
		let maxY = -Infinity
		let anyVisible = false
		for (const p of pts) {
			if (!p) {
				continue
			}
			if (p.facing && !p.obscured) {
				anyVisible = true
			}
			if (p.x < minX) {
				minX = p.x
			}
			if (p.y < minY) {
				minY = p.y
			}
			if (p.x > maxX) {
				maxX = p.x
			}
			if (p.y > maxY) {
				maxY = p.y
			}
		}
		return {
			x: minX,
			y: minY,
			width: Math.max(0, maxX - minX),
			height: Math.max(0, maxY - minY),
			visible: anyVisible,
		}
	}

	/** Smoothly zooms the book camera back to the full fit view. Resolves once settled. */
	flyToFullView(opts?: Models.Camera.AnimationOptions): Promise<void> {
		if (this.#stopped || this.#camera === undefined || !this.isZoomedIn()) {
			return Promise.resolve()
		}
		const durationSec = opts?.duration !== undefined && opts.duration >= 0 ? opts.duration / 1000 : 0.55
		this.#flushZoomOutWaiters()
		this.#camera._resetZoom(DEFAULT_CAMERA_PHI, durationSec)
		this.#requestFrame()
		return this.#awaitFlight(Math.max(1500, durationSec * 1000 + 800))
	}

	#awaitFlight(timeoutMs: number): Promise<void> {
		if (!this.#camera._isFlying()) {
			return Promise.resolve()
		}
		return new Promise<void>((resolve) => {
			const waiter = {
				resolve,
				timeout: setTimeout(() => {
					const idx = this.#zoomOutWaiters.indexOf(waiter)
					if (idx >= 0) {
						this.#zoomOutWaiters.splice(idx, 1)
					}
					resolve()
				}, timeoutMs),
			}
			this.#zoomOutWaiters.push(waiter)
		})
	}

	#flushZoomOutWaiters(): void {
		if (this.#zoomOutWaiters.length === 0) {
			return
		}
		const waiters = this.#zoomOutWaiters
		this.#zoomOutWaiters = []
		for (const waiter of waiters) {
			clearTimeout(waiter.timeout)
			waiter.resolve()
		}
	}

	/**
	 * Rotates the view by a 90° increment around the vertical axis: `1` turns
	 * the book to the right (clockwise), `-1` to the left (counter-clockwise).
	 */
	rotateView(direction: 1 | -1): void {
		this.#camera._rotateViewStep(direction)
		this.#requestFrame()
	}

	/** Whether the 90° rotate-view feature is enabled. */
	_allowRotation(): boolean {
		return this.#allowRotation
	}

	/**
	 * Returns whether the camera is zoomed in beyond the fit view. This is the
	 * complement of "the whole spread fits the viewport": when every currently
	 * visible image shows its full texture (`[0, 0, 1, 1]` bounds) the view is
	 * zoomed out, and any image cut off by the viewport means it is zoomed in.
	 * A page that is part of the current view but entirely out of the viewport
	 * (e.g. one page of a spread fills the screen while the other is off-screen)
	 * also counts as zoomed in. Based on the last rendered frame's on-screen
	 * bounds, so it stays accurate after zooming back out.
	 */
	isZoomedIn(): boolean {
		const drawn = this.#lastDrawnImages
		if (drawn.length === 0) {
			return false
		}

		// Any page of the current view (spread + mid-flip pages) that is missing
		// from the drawn set is completely out of the viewport, so the spread can
		// no longer fit — treat it as zoomed in.
		const expected = this.#getDrawnImages()
		if (expected.some((e) => !drawn.some((d) => d.id === e.id))) {
			return true
		}

		return !drawn.every((img) => {
			const [u, v, w, h] = img.bounds
			return u <= 1e-4 && v <= 1e-4 && Math.abs(w - 1) <= 1e-4 && Math.abs(h - 1) <= 1e-4
		})
	}

	setLightingPreset(name: string, opts?: Models.Book3D.LightingOptions): void {
		const p = getPreset(name)
		if (!p) {
			return
		}
		const params: Record<string, number> = {}
		for (const param of p.params) {
			params[param.key] = param.default
		}
		if (opts?.params) {
			Object.assign(params, opts.params)
		}
		this.#lightingPreset = name
		if (opts?.duration && opts.duration > 0) {
			this.#renderer._transitionLightingPreset(name, params, opts.duration)
		} else {
			this.#renderer._setLightingPreset(name, params)
		}
		this.#requestFrame()
	}

	setFlipSpeed(speed: number): void {
		if (this.#flipAnimator !== undefined) {
			this.#flipAnimator._flipSpeed = Math.max(0.15, Math.min(4, speed))
		}
	}

	setArcPeak(peak: number): void {
		if (this.#flipAnimator !== undefined) {
			this.#flipAnimator._arcPeak = Math.max(0.15, Math.min(1.6, peak))
		}
	}

	setTiltShift(enabled: boolean, opts?: Models.Book3D.TiltShiftOptions): void {
		this.#tiltShift = enabled
		if (this.#renderer !== undefined) {
			this.#renderer._setTiltShift(enabled, opts)
			this.#requestFrame()
		}
	}

	setCinematicDrift(enabled: boolean, opts?: Models.Book3D.DriftOptions): void {
		if (this.#camera !== undefined) {
			this.#camera._setCinematicDrift(enabled, opts)
			if (enabled) {
				this.#requestFrame()
			}
		}
	}

	/** Creates a clean public {@link Models.Book3D.Controller} facade backed by this viewer. @internal */
	_createController(): Models.Book3D.Controller {
		return {
			ready: this._ready,
			goto: (pageIdx, opts) => this.goto(pageIdx, opts),
			nextPage: (opts) => {
				this._nextPage(opts?.grabRow, opts)
			},
			prevPage: (opts) => {
				this._prevPage(opts?.grabRow, opts)
			},
			getCurrentPage: () => this._getCurrentPage(),
			getPageCount: () => this._getPageCount(),
			isZoomedIn: () => this.isZoomedIn(),
			flyToView: (imageId, view, opts) => this.flyToView(imageId, view, opts),
			flyToFullView: (opts) => this.flyToFullView(opts),
			flyToPose: (opts) => this.flyToPose(opts),
			resolveViewPose: (imageId, view, opts) => this.resolveViewPose(imageId, view, opts),
			getFullSpreadPose: (opts) => this.getFullSpreadPose(opts),
			getCameraPose: () => this.getCameraPose(),
			setCameraPose: (pose) => {
				this.setCameraPose(pose)
			},
			setLighting: (preset, opts) => {
				this.setLightingPreset(preset, opts)
			},
			setFlipSpeed: (speed) => {
				this.setFlipSpeed(speed)
			},
			setArcPeak: (peak) => {
				this.setArcPeak(peak)
			},
			setTiltShift: (enabled, opts) => {
				this.setTiltShift(enabled, opts)
			},
			setCinematicDrift: (enabled, opts) => {
				this.setCinematicDrift(enabled, opts)
			},
			projectRect: (imageId, view) => this.projectRect(imageId, view),
		}
	}

	/**
	 * Translates the relative texture coordinates (0..1) of an image to screen
	 * coordinates in CSS pixels, relative to the canvas top-left.
	 *
	 * Uses the mesh's live (animated/displaced) geometry and the current camera,
	 * so it is valid at any point in time, including mid page-flip.
	 *
	 * Also reports two visibility facts about that point:
	 * - `facing`: whether the image's face points toward the camera (false =
	 *   backside / facing downwards).
	 * - `obscured`: whether the image's face has turned away from the camera
	 *   (front-side images once the page is flipped > 0.75, back-side images
	 *   while it is flipped < 0.25), or whether another page's surface is in
	 *   front of this point on screen (depth test via raycast).
	 *
	 * @returns screen position plus page/side and visibility info, or null when
	 *          the image is unknown, the coordinate is outside [0,1], the canvas
	 *          has no size, or the point is behind the camera.
	 */
	#textureToScreen(
		imageId: string,
		u: number,
		v: number,
	): { x: number; y: number; pageIndex: number; side: 0 | 1; facing: boolean; obscured: boolean } | null {
		const ctx = this.#resolveTextureContext(imageId, u, v)
		if (!ctx) {
			return null
		}

		const proj = this.#projectTextureToScreen(ctx.result._point)
		if (!proj) {
			return null
		}

		const { facing, obscured } = this.#computeTextureVisibility(
			ctx.mesh,
			ctx.side,
			ctx.pageIndex,
			ctx.result,
			proj.screen,
		)

		return { x: proj.screen.x, y: proj.screen.y, pageIndex: ctx.pageIndex, side: ctx.side, facing, obscured }
	}

	/**
	 * Returns a column-major 4x4 matrix (Float32Array(16)) suitable as a CSS
	 * `matrix3d` transform. It places the element so it lies flat on the image
	 * at the given coordinate, seen through the viewer's camera: the local X
	 * axis runs along the image's u direction, local Y along its v direction,
	 * and local Z out of the displayed face, then everything is projected
	 * through the camera's view-projection matrix (so the element is foreshort-
	 * ened in perspective like the page it sits on).
	 *
	 * The anchor of the object maps exactly to the screen pixel position that
	 * `textureToScreen` returns for the image coordinate (x, y). After the
	 * perspective divide `m[12]/m[15] = screenX` and `m[13]/m[15] = screenY`;
	 * the matrix is normalized so `m[15] = 1`, making `m[12]`/`m[13]` the
	 * literal pixel coordinates relative to the screen center and `m[14] = 0`.
	 * The 4th row (`m[3]`, `m[7]`, `m[11]`) carries the perspective divide.
	 *
	 * `rotX/rotY/rotZ` rotate the object around its local axes and `scale` is
	 * the object's width as a fraction of the page it lies on (1 = the full page
	 * width), so the object always keeps its size relative to the page regardless
	 * of the element's CSS pixel size.
	 *
	 * Alongside the matrix it reports visibility facts, identical to
	 * `textureToScreen`:
	 * - `facing`: whether the image's face points toward the camera.
	 * - `obscured`: whether the image's face has turned away from the camera
	 *   (front-side images once the page is flipped > 0.5, back-side images
	 *   while it is flipped < 0.5), or whether another page's surface is in
	 *   front of this point on screen (depth test via raycast).
	 *
	 * @param imageId The micrio image id.
	 * @param x The image X coordinate (0-1).
	 * @param y The image Y coordinate (0-1).
	 * @param scale The embed width as a fraction of the page (1 = full page width).
	 * @param width The element's content width in CSS pixels; `scale` is converted
	 * to a world size relative to this, so the element spans `scale` of the page
	 * width no matter its pixel size. Defaults to 1 when unset.
	 * @param rotX The object X rotation in radians.
	 * @param rotY The object Y rotation in radians.
	 * @param rotZ The object Z rotation in radians.
	 * @param transY Optional Y translation in 3D space. Ignored.
	 * @param scaleX Optional non-uniform X scaling.
	 * @param scaleY Optional non-uniform Y scaling.
	 *
	 * @returns the matrix plus visibility facts, or null when the image is
	 *          unknown or the coordinate is outside [0, 1].
	 */
	#textureToMatrix(
		imageId: string,
		x: number,
		y: number,
		scale: number,
		width?: number,
		rotX?: number,
		rotY?: number,
		rotZ?: number,
		_transY?: number,
		scaleX?: number,
		scaleY?: number,
	): { matrix: Float32Array; facing: boolean; obscured: boolean } | null {
		// `width` is the element's content width in CSS pixels: `scale` is a
		// fraction of the page width, so the object's world width is
		// `scale·pageWidth` no matter how many CSS pixels the content has.
		const pxW = width && width > 0 ? width : 1

		const ctx = this.#resolveTextureContext(imageId, x, y)
		if (!ctx) {
			return null
		}

		const proj = this.#projectTextureToScreen(ctx.result._point)
		if (!proj) {
			return null
		}

		const { facing, obscured } = this.#computeTextureVisibility(
			ctx.mesh,
			ctx.side,
			ctx.pageIndex,
			ctx.result,
			proj.screen,
		)

		const { mesh } = ctx
		const n = ctx.result._normal
		const px = ctx.result._point._x,
			py = ctx.result._point._y,
			pz = ctx.result._point._z
		const { screen, viewProj, clientWidth, clientHeight } = proj

		// World-space surface frame at the anchor point: unit u/v tangents (the
		// directions the image's u/v axes run on the deformed mesh) and the
		// outward normal of the displayed face (back faces of a single-grid
		// PaperMesh point the other way).
		const tU = ctx.result._tangentU
		const tV = ctx.result._tangentV
		const lenU = Math.hypot(tU._x, tU._y, tU._z) || 1
		const lenV = Math.hypot(tV._x, tV._y, tV._z) || 1
		const ux = tU._x / lenU,
			uy = tU._y / lenU,
			uz = tU._z / lenU
		const vx = tV._x / lenV,
			vy = tV._y / lenV,
			vz = tV._z / lenV
		const outward = mesh instanceof CoverMesh || ctx.side === 0 ? 1 : -1
		const nx = n._x * outward,
			ny = n._y * outward,
			nz = n._z * outward

		// World units per full u-unit (the page width) on the deformed surface at
		// the anchor. `scale` is the embed's width as a fraction of the page (1 =
		// the full page width), divided by the content's CSS width in pixels, so
		// the object's world size is tied to the page: it scales with the page on
		// zoom and keeps its relative size on the page regardless of the screen
		// resolution or the element's pixel size. `scaleX`/`scaleY` remain
		// relative multipliers on top of that base size.

		// Rotations (X, then Y, then Z) and scale, in object-local space.
		const rx = rotX ?? 0,
			ry = rotY ?? 0,
			rz = rotZ ?? 0
		const sX = (scale * (scaleX ?? 1) * lenU) / pxW
		const sY = (scale * (scaleY ?? 1) * lenU) / pxW
		const sZ = (scale * lenU) / pxW

		// Full chain: object scale → object rotation → surface orientation →
		// world → clip → screen. Start with `mPlace · mOrient`, right-multiply
		// Rz · Ry · Rx · S, then left-multiply by `viewProj` and NDC→CSS scale.
		const mWorld = new Mat4(ux, uy, uz, 0, vx, vy, vz, 0, nx, ny, nz, 0, px, py, pz, 1)
		if (rz !== 0) {
			mWorld._rotateZ(rz)
		}
		if (ry !== 0) {
			mWorld._rotateY(ry)
		}
		if (rx !== 0) {
			mWorld._rotateX(rx)
		}
		mWorld._scale(sX, sY, sZ)
		mWorld._multiply(viewProj)

		const out = mWorld.arr
		const halfW = clientWidth * 0.5
		const negHalfH = -clientHeight * 0.5
		for (let c = 0; c < 16; c += 4) {
			out[c] *= halfW
			out[c + 1] *= negHalfH
		}

		// Normalize by the anchor's clip-space w so its matrix column maps to
		// exactly its screen pixel position: m[12] = screenX, m[13] = screenY
		// (relative to the screen center), m[15] = 1 (m[14] forced to 0), while
		// the bottom row m[3]/m[7]/m[11] still carries the perspective divide.
		const invW = 1 / out[15]
		for (let i = 0; i < 16; i++) {
			out[i] *= invW
		}
		out[12] = screen.x - clientWidth * 0.5
		out[13] = screen.y - clientHeight * 0.5
		out[14] = 0
		out[15] = 1

		return { matrix: out, facing, obscured }
	}

	// ═══════════════════════════════════════════════════════════════
	// Shared texture-coordinate helpers
	// ═══════════════════════════════════════════════════════════════

	#lookupImagePage(imageId: string): { pageIndex: number; side: 0 | 1 } | null {
		if (this.#images.length === 0 || this.#meshes.length === 0) {
			return null
		}
		const imageIndex = this.#imageIndexById.get(imageId)
		if (imageIndex === undefined) {
			return null
		}
		// Front texture of page p is images[2p], back texture is images[2p + 1].
		const pageIndex = Math.floor(imageIndex / 2)
		if (pageIndex >= this.#meshes.length) {
			return null
		}
		return { pageIndex, side: imageIndex % 2 === 0 ? 0 : 1 }
	}

	#resolveTextureContext(imageId: string, u: number, v: number): TextureContext | null {
		const loc = this.#lookupImagePage(imageId)
		if (!loc) {
			return null
		}
		const { pageIndex, side } = loc

		const mesh = this.#meshes[pageIndex]
		const result = uvToWorldPosition(mesh, u, v, side, this.#textureRegion(pageIndex, side))
		if (!result) {
			return null
		}

		return { pageIndex, side, mesh, result }
	}

	/**
	 * The page UV region in which the given page side's texture is displayed, or
	 * null when textures are stretched over the whole page (i.e. when individual
	 * aspects are disabled).
	 */
	#textureRegion(pageIndex: number, side: 0 | 1): TexRegion | null {
		if (!this.#useIndividualAspects) {
			return null
		}
		const arr = side === 0 ? this.#frontRegions : this.#backRegions
		const o = pageIndex * 4
		return { uMin: arr[o], vMin: arr[o + 1], fU: arr[o + 2], fV: arr[o + 3] }
	}

	#getViewProjection(): { viewProj: Mat4; clientWidth: number; clientHeight: number } | null {
		const canvas = this.#renderer._getCanvas()
		const { clientWidth, clientHeight } = canvas
		if (clientWidth <= 0 || clientHeight <= 0) {
			return null
		}

		const aspect = canvas.width / Math.max(1, canvas.height)
		const viewProj = this.#camera._getViewProjectionMatrix(aspect)
		return { viewProj, clientWidth, clientHeight }
	}

	#projectTextureToScreen(point: Vec3): {
		screen: { x: number; y: number }
		viewProj: Mat4
		clientWidth: number
		clientHeight: number
	} | null {
		const vp = this.#getViewProjection()
		if (!vp) {
			return null
		}

		const screen = projectWorldToScreen(point, vp.viewProj, vp.clientWidth, vp.clientHeight)
		if (!screen) {
			return null
		}

		return { screen, ...vp }
	}

	#computeTextureVisibility(
		mesh: PaperMesh,
		side: 0 | 1,
		pageIndex: number,
		result: UvWorldResult,
		screen: { x: number; y: number },
	): { facing: boolean; obscured: boolean } {
		const world = result._point
		const n = result._normal

		// Facing: does the face that displays this image point toward the camera?
		// A single-grid PaperMesh's back texture is on the reverse side of the
		// front normal; a CoverMesh's back face has its own outward normal.
		const eye = this.#camera._getEye()
		const dot = n._x * (eye._x - world._x) + n._y * (eye._y - world._y) + n._z * (eye._z - world._z)
		const facing = mesh instanceof CoverMesh || side === 0 ? dot > 0 : dot < 0

		// Obscured: a page's face that has turned away from the camera is not on
		// screen. Which face that is depends on the flip progress — at 0 (right
		// side) the front face points up, at 1 (left side) the back face points
		// up. So a front-side image is obscured once progress exceeds 0.5, and a
		// back-side image is obscured below 0.5. Otherwise check whether another
		// page's surface is in front of this point at its screen pixel (depth
		// test via raycast).
		const progress = this.#flipAnimator._getPageProgress(pageIndex)
		let obscured = side === 0 ? progress > 0.5 : progress < 0.5
		if (!obscured) {
			const { origin, direction } = this.#camera._getPickRay(screen.x, screen.y)
			const hit = rayIntersectMeshes(this.#meshes, origin, direction)
			// Ignore hits against the same page mesh (e.g. a rigid CoverMesh's opposite face).
			if (hit && hit._meshIndex !== pageIndex) {
				const tTarget =
					(world._x - origin._x) * direction._x +
					(world._y - origin._y) * direction._y +
					(world._z - origin._z) * direction._z
				if (hit._t < tTarget - 1e-4) {
					obscured = true
				}
			}
		}

		return { facing, obscured }
	}

	#gotoInstant(pageIdx: number): void {
		this.#currentPage = pageIdx
		this.#selectedPage = Math.min(pageIdx, this.#pageCount - 1)

		const progress = new Float32Array(this.#pageCount)
		for (let pi = 0; pi < this.#pageCount; pi++) {
			const isFlipped = pi < pageIdx
			progress[pi] = isFlipped ? 1 : 0
			this.#flipAnimator._setPageProgress(pi, progress[pi])
			if (isFlipped) {
				this.#flipAnimator._instantFlip(this.#meshes[pi], pi)
			} else {
				this.#meshes[pi]._positions.set(this.#meshes[pi]._restPositions)
				this.#meshes[pi]._velocities.fill(0)
			}

			this.#activePageSet.delete(pi)
		}

		const weightFactor = computeWeightFactor(progress, this.#pageCount)
		for (let pi = 0; pi < this.#pageCount; pi++) {
			const targetY = computePageSpineY(
				pi,
				progress[pi],
				weightFactor,
				this.#totalStackHeight,
				this.#pageCount,
				PAGE_THICKNESS,
			)
			this.#snapPageSpineY(pi, targetY, true, true)
			this.#renderer._updateVertexBuffer(pi, this.#meshes[pi])
			this.#renderer._updateNormalBuffer(pi, this.#meshes[pi])
		}

		this.#renderer._setFlipProgress(progress)

		this.#gotoMachine.send({ type: 'cancel' })
		this.#flushGotoWaiters()
		this.#onPageChange?.(this.#currentPage)
	}

	_getCurrentPage(): number {
		return this.#currentPage
	}

	_getPageCount(): number {
		return this.#spreadCount
	}

	/**
	 * Advances the viewer by one frame with an explicit delta, for tests: the
	 * production loop is a `requestAnimationFrame` callback, which a test cannot
	 * reach without driving real time. Returns whether the real loop would ask for
	 * another frame, so a harness can keep stepping until the book settles.
	 *
	 * The IIIF manager is fed the time this step-driven clock has accumulated, so
	 * its debounce and cross-fade timings advance with the frames.
	 * @internal
	 */
	_step(dtMs = 1000 / 60): boolean {
		if (this.#renderer === undefined) {
			return false
		}
		let dt = dtMs / 1000
		if (dt <= 0) {
			dt = 1 / 60
		}
		if (dt > 1 / 30) {
			dt = 1 / 30
		}
		this.#stepTime += dtMs
		return this.#update(dt, this.#stepTime)
	}

	/**
	 * Stops the viewer's render loop for good.
	 *
	 * A viewer requests frames through `Frame`, a module singleton, and a request
	 * is only ever removed by running its frame: a viewer that is thrown away
	 * mid-animation leaves its callback queued, and every later frame then runs
	 * that dead viewer's simulation again — and re-queues it. A host that discards
	 * a viewer (the gallery replacing one, tests tearing one down) has to stop it.
	 * @internal
	 */
	_stop(): void {
		this.#stopped = true
		if (this.#initFrameTimer !== undefined) {
			clearTimeout(this.#initFrameTimer)
			this.#initFrameTimer = undefined
		}
		Frame.cancel(this.#frame)
		// A `goto()` cascade has to stop with the viewer: every pending step calls
		// `_nextPage`/`_prevPage`, whose `#onPageChange` drives the gallery and therefore the
		// *replacement* viewer, dragging it to this one's page indices.
		if (this.#gotoStep) {
			Frame.cancel(this.#gotoStep)
			this.#gotoStep = undefined
		}
		this.#gotoMachine.send({ type: 'cancel' })
		// Resolve whoever is waiting on that cascade instead of leaving them on the 3 s fallback.
		this.#flushGotoWaiters()
		this.#flushZoomOutWaiters()
		this.#iiifManager?._destroy()
		this.#iiifManager = null
		if (this.#renderer !== undefined) {
			this.#renderer._destroy()
		}
		// A viewer that never got past WebGL setup has no listeners or handlers to detach.
		if (!this.#listenersReady) {
			return
		}
		// A discarded viewer must not keep handling input or window events: its pointers would
		// fight the viewer that replaced it on the same canvas, and the global listeners keep
		// the whole viewer (renderer, textures, meshes) reachable for the life of the page.
		this.#inputHandler._destroy()
		window.removeEventListener('resize', this.#onWindowResize)
		document.removeEventListener('visibilitychange', this.#onVisibilityChange)
		this.#listenerCanvas?.removeEventListener('webglcontextlost', this.#onContextLost)
		this.#listenerCanvas?.removeEventListener('webglcontextrestored', this.#onContextRestored)
	}

	_nextPage(grabRow?: number, opts?: Models.Book3D.FlipOptions): void {
		this.#cancelDrag()
		if (this.#flipAnimator !== undefined && this.#currentPage < this.#spreadCount - 1) {
			this.#inputHandler._operation = 'none'
			this.#selectedPage = this.#currentPage
			const useGrabRow = grabRow ?? this.#inputHandler._lastClickGrabRow ?? undefined
			this.#inputHandler._lastClickGrabRow = null
			this.#flipAnimator._flipLeft(this.#selectedPage, useGrabRow, opts)
			this.#onPageFlipStart?.({
				pageIndex: this.#selectedPage,
				direction: 1,
				speed: opts?.flipSpeed ?? this.#flipAnimator._flipSpeed,
				isCover: this.#hardCover && (this.#selectedPage === 0 || this.#selectedPage === this.#pageCount - 1),
			})
			this.#currentPage++
			this.#onPageChange?.(this.#currentPage)
			this.#requestFrame()
		}
	}

	_prevPage(grabRow?: number, opts?: Models.Book3D.FlipOptions): void {
		this.#cancelDrag()
		if (this.#flipAnimator !== undefined && this.#currentPage > 0) {
			this.#inputHandler._operation = 'none'
			this.#currentPage--
			this.#selectedPage = this.#currentPage
			const useGrabRow = grabRow ?? this.#inputHandler._lastClickGrabRow ?? undefined
			this.#inputHandler._lastClickGrabRow = null
			this.#flipAnimator._flipRight(this.#selectedPage, useGrabRow, opts)
			this.#onPageFlipStart?.({
				pageIndex: this.#selectedPage,
				direction: -1,
				speed: opts?.flipSpeed ?? this.#flipAnimator._flipSpeed,
				isCover: this.#hardCover && (this.#selectedPage === 0 || this.#selectedPage === this.#pageCount - 1),
			})
			this.#onPageChange?.(this.#currentPage)
			this.#requestFrame()
		}
	}

	// ═══════════════════════════════════════════════════════════════
	// Private internals
	// ═══════════════════════════════════════════════════════════════

	#requestFrame = (): void => {
		if (this.#stopped) {
			return
		}
		Frame.request(this.#frame)
	}

	async #init(options: BookViewerOptions): Promise<void> {
		const images = options._images
		if (images === undefined || images.length === 0) {
			throw new Error('BookViewer: no images in book index')
		}

		const { pageCnt, pageIdxes, totalImagePages, aspectsForInit, frontAspects, backAspects, avgAspect } =
			computePageLayout(images)
		this.#spreadCount = pageIdxes.length
		this.#images = images
		this.#imageIndexById.clear()
		for (let i = 0; i < images.length; i++) {
			if (!this.#imageIndexById.has(images[i].id)) {
				this.#imageIndexById.set(images[i].id, i)
			}
		}

		const ok = this.#initGeometry(pageCnt, aspectsForInit, options)
		if (!ok) {
			throw new Error('BookViewer: WebGL is not available in this browser.')
		}

		const useIndividual = options?._useIndividualAspects ?? USE_INDIVIDUAL_ASPECTS
		this.#useIndividualAspects = useIndividual
		// When individual aspects are off every page renders its texture stretched
		// over the whole page, so the region aspects collapse to the page aspect.
		const frontAspectSrc = useIndividual ? frontAspects : new Float32Array(pageCnt).fill(avgAspect)
		const backAspectSrc = useIndividual ? backAspects : new Float32Array(pageCnt).fill(avgAspect)
		this.#setupAspectRegions(pageCnt, frontAspectSrc, backAspectSrc, avgAspect)

		const startPageIdx = options._startPageIdx
		if (startPageIdx !== undefined && startPageIdx > 0 && startPageIdx < totalImagePages) {
			const pageIdx = Math.min(Math.ceil(startPageIdx / 2), this.#spreadCount - 1)
			this.#gotoInstant(pageIdx)
		}

		this.#solver._init(this.#meshes)

		await this.#loadPageTextures(images)
		if (this.#stopped) {
			return
		}

		this.#iiifManager = new IIIFTextureManager(this.#renderer, options._iiifBaseUrl)
		this.#iiifManager._onRequestFrame = () => {
			this.#requestFrame()
		}
		this.#iiifManager._init(images, this.#pageCount, pageIdxes)

		this.#onPageChange?.(this.#currentPage)

		this.#initFrameTimer = globalThis.setTimeout(() => {
			this.#initFrameTimer = undefined
			this.#requestFrame()
		}, 500)
	}

	#initGeometry(pageCnt: number, aspects: Float32Array, options: BookViewerOptions): boolean {
		this.#pageCount = pageCnt
		this.#pageAspects = aspects

		const canvas = this.#canvas

		let gl: WebGL2RenderingContext | null = canvas.getContext('webgl2', {
			alpha: true,
			premultipliedAlpha: true,
			antialias: true,
		})

		if (!gl) {
			console.warn('BookViewer: WebGL not available')
			return false
		}

		this.#camera = new OrbitCamera()
		this.#camera._target._set(0, 0, 0)
		this.#camera._theta = 0
		this.#camera._phi = DEFAULT_CAMERA_PHI
		this.#camera._radius = 2.2
		this.#camera._snap()

		let maxHeight = 0
		for (let i = 0; i < this.#pageCount; i++) {
			const h = PAGE_WIDTH * this.#pageAspects[i]
			if (h > maxHeight) {
				maxHeight = h
			}
		}

		this.#meshes.length = 0
		for (let i = 0; i < this.#pageCount; i++) {
			const yOff = (this.#pageCount - 1 - i) * PAGE_THICKNESS
			const asp = this.#pageAspects[i]
			if (this.#hardCover && (i === 0 || i === this.#pageCount - 1)) {
				// The book shares one page geometry, so a cover only has to
				// stretch vertically to sit proud of the tallest page
				const hScale = maxHeight / (PAGE_WIDTH * asp)
				const coverScaleX = COVER_SCALE_X
				const coverScaleY = Math.max(COVER_SCALE_Y, hScale)
				const cover = new CoverMesh(
					yOff,
					PAGE_WIDTH,
					asp,
					PAGE_THICKNESS * COVER_THICKNESS_MULTIPLIER,
					coverScaleX,
					coverScaleY,
				)
				this.#meshes.push(cover)
			} else {
				this.#meshes.push(new PaperMesh(yOff, PAGE_WIDTH, asp))
			}
		}

		this.#activePageSet.clear()
		this.#prevPositions.length = 0
		for (let i = 0; i < this.#pageCount; i++) {
			this.#prevPositions.push(new Float32Array(this.#meshes[i]._positions))
		}

		this.#totalStackHeight = this.#pageCount * PAGE_THICKNESS

		let minX = Infinity,
			minY = Infinity,
			minZ = Infinity
		let maxX = -Infinity,
			maxY = -Infinity,
			maxZ = -Infinity
		for (const m of this.#meshes) {
			const pos = m._restPositions
			for (let i = 0; i < pos.length; i += 3) {
				if (pos[i] < minX) {
					minX = pos[i]
				}
				if (pos[i] > maxX) {
					maxX = pos[i]
				}
				if (pos[i + 1] < minY) {
					minY = pos[i + 1]
				}
				if (pos[i + 1] > maxY) {
					maxY = pos[i + 1]
				}
				if (pos[i + 2] < minZ) {
					minZ = pos[i + 2]
				}
				if (pos[i + 2] > maxZ) {
					maxZ = pos[i + 2]
				}
			}
		}
		const absX = Math.max(Math.abs(minX), Math.abs(maxX))
		this.#camera._panBoundsMin = new Vec3(-absX, minY, minZ)
		this.#camera._panBoundsMax = new Vec3(absX, maxY, maxZ)

		this.#renderer = new PaperRenderer(gl)
		this.#tiltShift = options._tiltShift ?? TILT_SHIFT_ENABLED
		this.#lightingPreset = options._lightingPreset ?? LIGHTING_PRESET
		this.#renderer._tiltShiftEnabled = this.#tiltShift
		this.#renderer._seeThroughMargins = this.#seeThroughMargins
		this.#renderer._initialize(this.#meshes)
		this.#renderer._setBoundingBox(
			{ x: this.#camera._panBoundsMin._x, y: this.#camera._panBoundsMin._y, z: this.#camera._panBoundsMin._z },
			{ x: this.#camera._panBoundsMax._x, y: this.#camera._panBoundsMax._y, z: this.#camera._panBoundsMax._z },
		)
		this.#camera._setCanvasSize(canvas.clientWidth, canvas.clientHeight)

		{
			const margin = Math.min(canvas.clientWidth, canvas.clientHeight) * VIEWPORT_MARGIN_PCT
			this.#camera._initContainRadius({ minX, maxX, minZ, maxZ }, margin)
		}
		this.#flipAnimator = new PageFlipAnimator()
		this.#flipAnimator._initSlots(this.#pageCount)

		if (this.#hardCover) {
			this.#flipAnimator._hardCoverPages = new Set([0, this.#pageCount - 1])
		}

		this.#inputHandler = new InputHandler(canvas, this.#camera, this.#requestFrame)
		this.#inputHandler._isZoomedInFn = () => this.isZoomedIn()

		const preset = this.#lightingPreset
		this.setLightingPreset(preset)

		this.#applyBinding()
		this.#setupInputCallbacks()
		this.#setupResizeAndContextHandlers(canvas)

		document.addEventListener('visibilitychange', this.#onVisibilityChange)
		this.#listenersReady = true

		return true
	}

	/**
	 * Builds the per-page front/back texture regions. Front faces are read with
	 * the spine at sampled u = 0, so their image hugs the spine's near edge; back
	 * faces of single-grid pages are sampled mirrored (spine at sampled u = 1),
	 * so their image hugs the spine's far edge — the empty margin always ends up
	 * on the free edge. Hard cover back faces have their own grid and keep their
	 * native orientation.
	 */
	#setupAspectRegions(
		pageCnt: number,
		frontAspects: Float32Array,
		backAspects: Float32Array,
		pageAspect: number,
	): void {
		const front = new Float32Array(pageCnt * 4)
		const back = new Float32Array(pageCnt * 4)
		for (let p = 0; p < pageCnt; p++) {
			this.#setRegion(front, p, computeTexRegion(frontAspects[p], pageAspect, false))
			this.#setRegion(back, p, computeTexRegion(backAspects[p], pageAspect, true))
		}
		this.#frontRegions = front
		this.#backRegions = back
		this.#renderer._setAspectRegions(front, back)
	}

	#setRegion(arr: Float32Array, pageIndex: number, region: [number, number, number, number]): void {
		const o = pageIndex * 4
		arr[o] = region[0]
		arr[o + 1] = region[1]
		arr[o + 2] = region[2]
		arr[o + 3] = region[3]
	}

	#applyBinding(): void {
		for (const m of this.#meshes) {
			m._setBinding()
		}
		this.#flipAnimator._reset(this.#meshes)
	}

	#screenToTexture(imageId: string, sx: number, sy: number): { x: number; y: number } | null {
		const loc = this.#lookupImagePage(imageId)
		if (!loc) {
			return null
		}
		const { pageIndex, side } = loc
		const { origin, direction } = this.#camera._getPickRay(sx, sy)
		const hit = rayIntersectMeshes(this.#meshes, origin, direction)
		if (!hit || hit._meshIndex !== pageIndex) {
			return null
		}
		const isCover = this.#meshes[pageIndex] instanceof CoverMesh
		const uMapped = isCover || side === 0 ? hit._u : 1 - hit._u
		const r = this.#textureRegion(pageIndex, side)
		const x = r && r.fU > 0 ? (uMapped - r.uMin) / r.fU : uMapped
		const y = r && r.fV > 0 ? (hit._v - r.vMin) / r.fV : hit._v
		return { x, y }
	}

	_hookImageBook3d(img: MicrioImage) {
		if (img.camera._getMatrixOverride) {
			return
		}
		if (!img.camera._getXYDirectOverride) {
			const cooArr = new Float64Array(5)
			img.camera._getXYDirectOverride = (_x: number, _y: number) => {
				const out = this.#textureToScreen(img.id, _x, _y)
				const visible = out?.facing && !out.obscured
				cooArr[0] = visible ? out.x : -1
				cooArr[1] = visible ? out.y : -1
				return cooArr
			}
		}
		if (!img.camera._getCooDirectOverride) {
			const cooArr = new Float64Array(5)
			img.camera._getCooDirectOverride = (x: number, y: number, noLimit?: boolean) => {
				const out = this.#screenToTexture(img.id, x, y)
				if (!out) {
					cooArr[0] = -1
					cooArr[1] = -1
					return cooArr
				}
				cooArr[0] = noLimit ? out.x : Math.max(0, Math.min(1, out.x))
				cooArr[1] = noLimit ? out.y : Math.max(0, Math.min(1, out.y))
				cooArr[2] = 1
				return cooArr
			}
		}
		img.camera._getMatrixOverride = (
			x: number,
			y: number,
			scale: number,
			rotX?: number,
			rotY?: number,
			rotZ?: number,
			scaleX?: number,
			scaleY?: number,
			width?: number,
		) => {
			const out = this.#textureToMatrix(img.id, x, y, scale, width, rotX, rotY, rotZ, 0, scaleX, scaleY)
			return out && out.facing && !out.obscured ? out.matrix : new Float32Array()
		}
		img.camera._flyToViewOverride = (view, opts) => this.flyToView(img.id, view, opts)
		img.camera._flyToCooOverride = (coords, opts) =>
			this.flyToView(img.id, [Math.max(0, coords[0] - 0.15), Math.max(0, coords[1] - 0.15), 0.3, 0.3], opts)
		img.camera._flyToFullViewOverride = (opts) => this.flyToFullView(opts)
	}

	#setupInputCallbacks(): void {
		this.#inputHandler._onPrevPage = () => {
			this._prevPage()
		}
		this.#inputHandler._onNextPage = () => {
			this._nextPage()
		}
		this.#inputHandler._onPageClick = this.#handlePageClick
		this.#inputHandler._onWheelZoom = (sx, sy) => this.#handleZoomRaycast(sx, sy)

		this.#inputHandler._onPageDragStart = (startX, startY) => {
			const result = this.#raycastForDrag(startX, startY)
			if (!result) {
				return
			}

			const canvas = this.#renderer._getCanvas()
			const rect = canvas.getBoundingClientRect()
			const sx = startX - rect.left
			const sy = startY - rect.top
			const { origin, direction } = this.#camera._getPickRay(sx, sy)
			if (Math.abs(direction._y) >= 1e-8) {
				this.#dragStartCursorWorldX = origin._x + direction._x * (-origin._y / direction._y)
			} else {
				this.#dragStartCursorWorldX = 0
			}

			this.#dragPageIndex = result.pageIndex
			this.#dragStartProgress = this.#flipAnimator._getPageProgress(this.#dragPageIndex)
			this.#flipAnimator._beginDrag(this.#dragPageIndex, result.grabRow)
			this.#selectedPage = this.#dragPageIndex
			this.#activePageSet.add(this.#dragPageIndex)
			this.#requestFrame()
		}

		this.#inputHandler._onPageDragMove = (x, y) => {
			if (this.#dragPageIndex < 0 || this.#dragPageIndex >= this.#pageCount) {
				return
			}

			const canvas = this.#renderer._getCanvas()
			const rect = canvas.getBoundingClientRect()
			const sx = x - rect.left
			const sy = y - rect.top
			const { origin, direction } = this.#camera._getPickRay(sx, sy)

			if (Math.abs(direction._y) < 1e-8) {
				this.#requestFrame()
				return
			}
			const t = -origin._y / direction._y
			const worldX = origin._x + direction._x * t

			const mesh = this.#meshes[this.#dragPageIndex]
			const displacement = this.#dragStartCursorWorldX - worldX
			const totalDistance =
				displacement > 0
					? this.#dragStartCursorWorldX + mesh._paperWidth
					: mesh._paperWidth - this.#dragStartCursorWorldX
			const progress = this.#dragStartProgress + displacement / Math.max(0.01, totalDistance)
			this.#flipAnimator._setDragProgress(this.#dragPageIndex, Math.max(0, Math.min(1, progress)))
			this.#selectedPage = this.#dragPageIndex
			this.#requestFrame()
		}

		this.#inputHandler._onPageDragEnd = () => {
			// Clear `#dragPageIndex` before notifying `#onPageChange`: a host like
			// `MicrioGallery` responds synchronously by calling `goto(currentPage)`,
			// whose `#cancelDrag()` would otherwise abort the settle animation that
			// `_endDrag` just started and reset the page's progress to the wrong side.
			const dragPageIndex = this.#dragPageIndex
			this.#dragPageIndex = -1
			if (dragPageIndex < 0 || dragPageIndex >= this.#pageCount) {
				return
			}
			const progress = this.#flipAnimator._getPageProgress(dragPageIndex)

			const startedOnRight = this.#dragStartProgress <= 0.5
			const startedOnLeft = this.#dragStartProgress >= 0.5
			const crossedToLeft = startedOnRight && progress > 0.5
			const crossedToRight = startedOnLeft && progress < 0.5

			if (crossedToLeft && dragPageIndex === this.#currentPage && this.#currentPage < this.#spreadCount - 1) {
				this.#flipAnimator._endDrag(dragPageIndex, 1)
				this.#currentPage++
				this.#onPageChange?.(this.#currentPage)
			} else if (crossedToRight && dragPageIndex === this.#currentPage - 1 && this.#currentPage > 0) {
				this.#flipAnimator._endDrag(dragPageIndex, -1)
				this.#currentPage--
				this.#onPageChange?.(this.#currentPage)
			} else {
				this.#flipAnimator._endDrag(dragPageIndex, startedOnRight ? -1 : 1)
			}
			this.#requestFrame()
		}
	}

	#setupResizeAndContextHandlers(canvas: HTMLCanvasElement): void {
		this.#listenerCanvas = canvas
		window.addEventListener('resize', this.#onWindowResize)
		canvas.addEventListener('webglcontextlost', this.#onContextLost)
		canvas.addEventListener('webglcontextrestored', this.#onContextRestored)
	}

	/** Bound so `_stop` can detach it from `window`. @internal */
	#onWindowResize = (): void => {
		const canvas = this.#renderer._getCanvas()
		this.#renderer._resize()
		this.#camera._setCanvasSize(canvas.clientWidth, canvas.clientHeight)
		this.#requestFrame()
	}

	/** @internal */
	#onContextLost = (e: Event): void => {
		console.warn('WebGL context lost.')
		e.preventDefault()
	}

	/** @internal */
	#onContextRestored = (): void => {
		console.log('WebGL context restored.')
		const canvas = this.#renderer._getCanvas()
		const gl = canvas.getContext('webgl2', {
			alpha: true,
			premultipliedAlpha: true,
			antialias: true,
		})
		if (gl && this.#renderer !== undefined) {
			this.#restoreRenderer(gl)
		}
	}

	/**
	 * Rebuilds the renderer for a restored WebGL context.
	 *
	 * The restored context gives a brand-new `PaperRenderer` whose programs, buffers and textures
	 * all have to be created again, and none of the state `#initGeometry` installed on the old one
	 * survives a new instance: without re-applying it the pages fall back to the flat texture
	 * (permanently, since `#loadPageTextures` only runs from the load path), the bounding box stops
	 * clamping and the lighting/tilt-shift preset is gone. The page textures are re-uploaded and the
	 * IIIF manager is re-pointed at the new renderer with its downloaded levels dropped, because
	 * their GPU handles died with the old context.
	 * @internal
	 */
	#restoreRenderer(gl: WebGL2RenderingContext): void {
		this.#renderer = new PaperRenderer(gl)
		this.#renderer._tiltShiftEnabled = this.#tiltShift
		this.#renderer._seeThroughMargins = this.#seeThroughMargins
		this.#renderer._initialize(this.#meshes)
		const min = this.#camera._panBoundsMin
		const max = this.#camera._panBoundsMax
		if (min && max) {
			this.#renderer._setBoundingBox({ x: min._x, y: min._y, z: min._z }, { x: max._x, y: max._y, z: max._z })
		}
		if (this.#frontRegions.length > 0) {
			this.#renderer._setAspectRegions(this.#frontRegions, this.#backRegions)
		}
		this.setLightingPreset(this.#lightingPreset)
		void this.#loadPageTextures(this.#images)
		this.#iiifManager?._rebind(this.#renderer)
	}

	/** Bound so `_stop` can detach it from `document`. @internal */
	#onVisibilityChange = (): void => {
		if (document.hidden) {
			this.#lastTime = 0
		}
	}

	#raycastPage(screenX: number, screenY: number): PageDragResult | null {
		const canvas = this.#renderer._getCanvas()
		const rect = canvas.getBoundingClientRect()
		if (rect.width <= 0 || rect.height <= 0) {
			return null
		}
		const { origin, direction } = this.#camera._getPickRay(screenX - rect.left, screenY - rect.top)
		const hit = rayIntersectMeshes(this.#meshes, origin, direction)
		if (!hit) {
			return null
		}
		const mesh = this.#meshes[hit._meshIndex]
		const grabRow = Math.max(0, Math.min(1, 0.5 - hit._point._z / mesh._paperHeight))
		return {
			pageIndex: hit._meshIndex,
			grabRow,
			worldX: hit._point._x,
		}
	}

	#raycastForDrag(screenX: number, screenY: number): PageDragResult | null {
		const hit = this.#raycastPage(screenX, screenY)
		if (!hit) {
			return null
		}
		// Only the top-most turnable page on either side of the current spread may be dragged:
		// - right side: `#currentPage`, when another spread (including the closed back cover) follows
		// - left side: `#currentPage - 1`, when open past the front cover
		const canDragRight = hit.pageIndex === this.#currentPage && this.#currentPage < this.#spreadCount - 1
		const canDragLeft = hit.pageIndex === this.#currentPage - 1 && this.#currentPage > 0
		return canDragRight || canDragLeft ? hit : null
	}

	#handlePageClick = (screenX: number, screenY: number): PageClickResult | null => {
		const hit = this.#raycastPage(screenX, screenY)
		return hit ? { direction: hit.worldX < 0 ? 'prev' : 'next', grabRow: hit.grabRow } : null
	}

	#handleZoomRaycast(sx: number, sy: number): Vec3 | null {
		const { origin, direction } = this.#camera._getPickRay(sx, sy)
		const hit = rayIntersectMeshes(this.#meshes, origin, direction)
		return hit?._point ?? null
	}

	#getDrawnImages(): { id: string; pageIndex: number; side: 0 | 1 }[] {
		const drawn: { id: string; pageIndex: number; side: 0 | 1 }[] = []
		const seen = new Set<string>()
		const push = (pageIndex: number, side: 0 | 1): void => {
			if (pageIndex < 0 || pageIndex >= this.#pageCount) {
				return
			}
			const img = this.#images[pageIndex * 2 + side]
			if (img !== undefined && !seen.has(img.id)) {
				seen.add(img.id)
				drawn.push({ id: img.id, pageIndex, side })
			}
		}

		// The open spread: right page shows its front, left page its back.
		push(this.#currentPage, 0)
		push(this.#currentPage - 1, 1)

		// Any page mid-flip is in view and shows both sides while rotating. It
		// also still reveals part of the spread it's leaving: include the far
		// page of the outgoing spread (the page it is about to cover).
		for (let pi = 0; pi < this.#pageCount; pi++) {
			const progress = this.#flipAnimator._getPageProgress(pi)
			if (progress > 0 && progress < 1) {
				push(pi, 0)
				push(pi, 1)
				const dir = this.#flipAnimator._getPageDirection(pi)
				if (dir < 0) {
					push(pi + 1, 0) // flipping back: outgoing right page's front
				} else if (dir > 0) {
					push(pi - 1, 1) // flipping forward: outgoing left page's back
				} else {
					push(pi - 1, 1) // drag: direction unknown, include both neighbours
					push(pi + 1, 0)
				}
			}
		}

		return drawn
	}

	#getDrawnImageBounds(): DrawnImage[] {
		const vp = this.#getViewProjection()
		if (!vp) {
			return []
		}

		const out: DrawnImage[] = []
		for (const d of this.#getDrawnImages()) {
			const progress = this.#flipAnimator._getPageProgress(d.pageIndex)
			// Mid-flip pages only need rough bounds; the dense grid is for the settled spread.
			const steps = progress > 0 && progress < 1 ? 8 : 32
			const bounds = this.#computeImageVisibleUv(d.pageIndex, d.side, vp, steps)
			if (bounds) {
				out.push({ id: d.id, bounds })
			}
		}
		return out
	}

	// Samples the image's quad on a dense UV grid, projects each sample to the
	// screen and keeps the min/max UV of the samples that fall inside the
	// viewport. Returns null when nothing of the image is on screen.
	#computeImageVisibleUv(
		pageIndex: number,
		side: 0 | 1,
		vp: { viewProj: Mat4; clientWidth: number; clientHeight: number },
		steps: number,
	): [number, number, number, number] | null {
		return computeVisibleUvBounds(
			this.#meshes[pageIndex],
			side,
			this.#textureRegion(pageIndex, side),
			vp.viewProj,
			vp.clientWidth,
			vp.clientHeight,
			steps,
		)
	}

	#frame = (time: number): void => {
		if (this.#lastTime === 0) {
			this.#lastTime = time
		}
		let dt = (time - this.#lastTime) / 1000
		if (dt <= 0) {
			dt = 1 / 60
		}
		if (dt > 1 / 30) {
			dt = 1 / 30
		}
		this.#lastTime = time

		if (this.#update(dt, time)) {
			this.#requestFrame()
		}
	}

	/**
	 * One frame of book simulation and drawing. Returns whether another frame is
	 * wanted; the caller re-schedules (see `#frame` and `_step`).
	 */
	#update(dt: number, time: number): boolean {
		this.#flipAnimator._update(
			dt,
			this.#meshes,
			this.#selectedPage,
			this.#totalStackHeight,
			this.#pageCount,
			PAGE_THICKNESS,
		)

		if (this.#progressScratch.length !== this.#pageCount) {
			this.#progressScratch = new Float32Array(this.#pageCount)
		}
		const progress = this.#progressScratch
		for (let pi = 0; pi < this.#pageCount; pi++) {
			progress[pi] = this.#flipAnimator._getPageProgress(pi)
		}

		this.#renderer._setFlipProgress(progress)

		const weightFactor = computeWeightFactor(progress, this.#pageCount)

		this.#snapPassivePages(progress, weightFactor)
		this.#snapHardCovers(progress, weightFactor)
		this.#snapSettlingActivePages(progress, weightFactor)

		for (let pi = 0; pi < this.#pageCount; pi++) {
			if (this.#flipAnimator._isPageAnimating(pi)) {
				this.#activePageSet.add(pi)
			}
		}

		const gotoState = this.#gotoMachine.$state
		if (gotoState.phase === 'settling' && !this.#flipAnimator._animating && this.#activePageSet.size === 0) {
			this.#gotoMachine.send({ type: 'settled', runId: gotoState.runId })
		}

		this.#dispatchPhysics(dt, progress)
		this.#syncSolverResults()
		this.#updateRenderBuffersForActivePages()

		if (this.#iiifManager) {
			this.#iiifManager._onFrame(time, this.#currentPage, this.#camera._radius)
		}
		this.#camera._update(dt)
		this.#updateViewportClamp()
		if (this.#zoomOutWaiters.length > 0 && !this.#camera._isFlying()) {
			this.#flushZoomOutWaiters()
		}
		this.#renderer._render(this.#camera)
		const drawn = this.#getDrawnImageBounds()
		if (this.#onViewChange && this.#camera._isMoving()) {
			this.#onViewChange(drawn)
		}
		this.#lastDrawnImages = drawn
		if (this.#onDraw) {
			this.#onDraw(drawn)
		}

		const shouldContinue =
			this.#activePageSet.size > 0 ||
			this.#gotoMachine.$state.phase !== 'idle' ||
			this.#flipAnimator._animating ||
			(this.#inputHandler !== undefined && this.#inputHandler._operation !== 'none') ||
			this.#renderer._isLightingAnimated() ||
			this.#renderer._isLightingTransitioning() ||
			this.#camera._isMoving()

		return shouldContinue
	}
	#syncSolverResults(): void {
		if (!this.#solver._ready) {
			// Nothing can simulate these pages (a cover-only book has no paper mesh). Keep
			// them while a drag/flip still needs buffers, then release the frame loop.
			if (
				this.#dragPageIndex < 0 &&
				!this.#flipAnimator._animating &&
				(this.#inputHandler?._operation ?? 'none') === 'none'
			) {
				this.#activePageSet.clear()
			}
			return
		}

		for (const pi of this.#activePageSet) {
			const pos = this.#meshes[pi]._positions
			const prev = this.#prevPositions[pi]
			if (!this.#flipAnimator._isPageAnimating(pi) && !this.#flipAnimator._isPageDragging(pi)) {
				let maxDelta = 0
				for (let i = 0; i < pos.length; i++) {
					const d = Math.abs(pos[i] - prev[i])
					if (d > maxDelta) {
						maxDelta = d
					}
				}
				if (maxDelta < DELTA_IDLE_THRESHOLD) {
					this.#activePageSet.delete(pi)
				}
			}
			prev.set(pos)
		}
	}

	#snapPageSpineY(pi: number, targetY: number, updateRenderer: boolean, updatePrev: boolean): void {
		const m = this.#meshes[pi]
		// Align each rigid cover by its inner face (back face for front cover `pi === 0`,
		// front face for back cover) so cover board thickness always extends strictly outward
		// from the paper block and never pokes through adjacent interior pages.
		const currentY = m instanceof CoverMesh && pi === 0 ? m._positions[VERTEX_COUNT * 3 + 1] : m._positions[1]
		const delta = targetY - currentY
		if (Math.abs(delta) <= 0.0001) {
			return
		}

		applySpineDelta(m._positions, delta)

		if (updatePrev && this.#prevPositions[pi] !== undefined) {
			applySpineDelta(this.#prevPositions[pi], delta)
		}
		if (updateRenderer) {
			this.#renderer._updateVertexBuffer(pi, m)
			this.#renderer._updateNormalBuffer(pi, m)
		}
	}

	#snapPassivePages(progress: Float32Array, weightFactor: number): void {
		for (let pi = 0; pi < this.#pageCount; pi++) {
			if (this.#activePageSet.has(pi)) {
				continue
			}
			if (this.#flipAnimator._isPageAnimating(pi)) {
				continue
			}
			if (this.#hardCover && this.#flipAnimator._hardCoverPages.has(pi)) {
				continue
			}

			const targetY = computePageSpineY(
				pi,
				progress[pi],
				weightFactor,
				this.#totalStackHeight,
				this.#pageCount,
				PAGE_THICKNESS,
			)
			this.#snapPageSpineY(pi, targetY, true, true)
		}
	}

	#snapHardCovers(progress: Float32Array, weightFactor: number): void {
		if (!this.#hardCover) {
			return
		}
		for (const pi of this.#flipAnimator._hardCoverPages) {
			const targetY = computePageSpineY(
				pi,
				progress[pi],
				weightFactor,
				this.#totalStackHeight,
				this.#pageCount,
				PAGE_THICKNESS,
			)
			this.#snapPageSpineY(pi, targetY, true, false)
		}
	}

	#snapSettlingActivePages(progress: Float32Array, weightFactor: number): void {
		for (let pi = 0; pi < this.#pageCount; pi++) {
			if (!this.#activePageSet.has(pi)) {
				continue
			}
			if (this.#flipAnimator._isPageAnimating(pi)) {
				continue
			}
			if (this.#flipAnimator._isPageDragging(pi)) {
				continue
			}
			if (this.#hardCover && this.#flipAnimator._hardCoverPages.has(pi)) {
				continue
			}

			const targetY = computePageSpineY(
				pi,
				progress[pi],
				weightFactor,
				this.#totalStackHeight,
				this.#pageCount,
				PAGE_THICKNESS,
			)
			this.#snapPageSpineY(pi, targetY, false, true)
		}
	}

	#dispatchPhysics(dt: number, progress: Float32Array): void {
		if (!this.#solver._ready) {
			return
		}

		const activeIndices = Array.from(this.#activePageSet)
		if (activeIndices.length === 0) {
			return
		}

		// A riffle has many pages in flight at once; two substeps keep the bend stable
		// while cutting the solver cost by a third.
		const substeps = activeIndices.length > 24 ? 2 : this.#solverSettings._substeps
		const subDt = dt / substeps
		const gotoActive = this.#gotoMachine.$state.phase !== 'idle'
		this.#solverSettings._damping = DAMPING

		const turningPages: number[] = []
		const settledPages: number[] = []
		for (const pi of activeIndices) {
			if (this.#flipAnimator._isPageAnimating(pi) || this.#flipAnimator._isPageDragging(pi)) {
				turningPages.push(pi)
			} else {
				settledPages.push(pi)
			}
		}

		// During a goto, pages that are still turning stay lively. A page that has already
		// landed settles on the normal damping instead of bouncing for the rest of the riffle.
		if (!gotoActive || turningPages.length === 0) {
			this.#solver._dispatchSolve(
				subDt,
				activeIndices,
				substeps,
				this.#solverSettings,
				this.#meshes,
				progress,
				this.#totalStackHeight,
				this.#pageCount,
				PAGE_THICKNESS,
				activeIndices.length,
			)
			return
		}

		this.#solver._dispatchSolve(
			subDt,
			turningPages,
			substeps,
			{ ...this.#solverSettings, _damping: GOTO_DAMPING },
			this.#meshes,
			progress,
			this.#totalStackHeight,
			this.#pageCount,
			PAGE_THICKNESS,
			activeIndices.length,
		)
		if (settledPages.length > 0) {
			this.#solver._dispatchSolve(
				subDt,
				settledPages,
				substeps,
				this.#solverSettings,
				this.#meshes,
				progress,
				this.#totalStackHeight,
				this.#pageCount,
				PAGE_THICKNESS,
				activeIndices.length,
			)
		}
	}

	#updateRenderBuffersForActivePages(): void {
		for (const pi of this.#activePageSet) {
			this.#renderer._updateVertexBuffer(pi, this.#meshes[pi])
			this.#renderer._updateNormalBuffer(pi, this.#meshes[pi])
		}
	}

	#updateViewportClamp(): void {
		const canvasSize = this.#renderer._getCanvasSize()
		const viewProj = this.#camera._getViewProjectionMatrix(canvasSize.width / Math.max(1, canvasSize.height))
		const screenBounds = this.#renderer._getBoundingBoxScreenBounds(viewProj)
		if (screenBounds) {
			const margin = Math.min(canvasSize.width, canvasSize.height) * VIEWPORT_MARGIN_PCT
			this.#camera._clampViewport(screenBounds, canvasSize.width, canvasSize.height, margin)
		}
	}

	async #loadBaseBitmap(img: Models.ImageInfo.ImageInfo): Promise<TextureBitmap> {
		try {
			return await archive._getImageById(img.id)
		} catch {
			// Live draft / non-archived books (e.g. opened via `openGallery(bundles, config)`)
			// fall back to a compact IIIF thumbnail for base page textures.
			const tileId = img.tilesId || img.id
			const base = (img.iiifBase ?? this.#iiifBaseUrl).replace(/\/$/, '')
			const res = await fetch(`${base}/${tileId}/full/!256,/0/default.webp`)
			if (!res.ok) {
				throw new Error(`HTTP ${res.status}`)
			}
			return await createImageBitmap(await res.blob())
		}
	}

	async #loadPageTextures(images: Models.ImageInfo.ImageInfo[]): Promise<void> {
		const pageCnt = Math.ceil(images.length / 2)

		const pagePromises: Promise<void>[] = []
		for (let p = 0; p < pageCnt; p++) {
			const frontImg = images[p * 2]
			const backImg = images[p * 2 + 1]

			pagePromises.push(
				(async () => {
					let frontBitmap: TextureBitmap | undefined
					let backBitmap: TextureBitmap | undefined
					try {
						frontBitmap = await this.#loadBaseBitmap(frontImg)
						backBitmap = backImg !== undefined ? await this.#loadBaseBitmap(backImg) : frontBitmap
						if (!this.#stopped) {
							this.#renderer._setPageTextures(p, frontBitmap, backBitmap)
						}
					} catch (err) {
						console.warn(`Failed to load textures for page ${p}:`, err)
					} finally {
						// `_setPageTextures` uploads and drops the bitmap, so the decode has to be
						// released here or every page (and every context restore, which re-runs this)
						// leaks one. A missing back page shares the front bitmap: close it once.
						closePageBitmap(frontBitmap)
						if (backBitmap !== frontBitmap) {
							closePageBitmap(backBitmap)
						}
					}
				})(),
			)
		}

		await Promise.all(pagePromises)
	}
}

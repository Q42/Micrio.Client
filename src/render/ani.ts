/**
 * Manages camera and view animations (fly-to, zoom, jump).
 * @author Marcel Duin <marcel@micr.io>
 * @internal
 */

import type { Bicubic } from './easing'
import { easeInOut, longitudeDistance } from './easing'
import { View } from './shared'
import type { TileCanvas } from './tile-canvas'

/** Manages camera and view animations (fly-to, zoom). @internal */
export default class Ani {
	/** Flag indicating if a view animation (fly-to) is active. */
	#isView = false
	/** Starting view state for the animation. */
	readonly #vFrom: View
	/** Target view state for the animation. */
	readonly #vTo: View
	/** Stores the final target view requested (might differ from vTo during corrections). @internal */
	readonly _lastView: View

	/** Flag indicating if a zoom animation (perspective change in 360) is active. */
	#isZoom = false
	/** Flag indicating if the animation is a "jump" (zooms out then in). */
	#isJump = false
	/** Starting perspective value for zoom animation. */
	#zFrom = 0
	/** Target perspective value for zoom animation. */
	#zTo = 0
	/** Flag to disable perspective limits during zoom animation. */
	#zNoLimit = false
	/** Easing function used for the current animation. */
	#fn: Bicubic = easeInOut

	/** Timestamp when the animation started. */
	#started = 0
	/** Total duration of the animation in milliseconds. */
	#duration = 0

	/** Flag indicating if the animation is currently running (not paused). */
	#isRunning = false

	/** Flag indicating if the view should be limited during animation (usually false during animation). @internal */
	_limit = true
	/** Flag indicating if the animation is a fly-to type. @internal */
	_flying = false
	/** Flag indicating if the animation is correcting the view to stay within limits. @internal */
	_correcting = false

	/** Timestamp when the animation was paused. 0 if not paused. */
	#pausedAt = 0

	// Jump animation edge direction flags: 0=none, 1=expanding, 2=contracting
	#fL = 0
	#fT = 0
	#fR = 0
	#fB = 0
	/** Start point for the ease-in part of the jump animation curve. */
	#mI = 0
	/** Start point for the ease-out part of the jump animation curve. */
	#mO = 0

	/** Starting frame index for omni object rotation animation. */
	#omniStartIdx = -1
	/** Delta (number of frames) to rotate during omni animation. */
	#omniDelta = 0
	/** Starting rotation in degrees for seamless (SOG) animation. */
	#omniStartDeg = 0
	/** Delta in degrees for seamless (SOG) animation. */
	#omniDeltaDeg = 0
	/** Last frame pushed through the rotation look-ahead preloader. */
	#omniPreloadIdx = -1

	#canvas: TileCanvas

	constructor(canvas: TileCanvas) {
		this.#canvas = canvas
		this.#vFrom = new View(canvas)
		this.#vTo = new View(canvas)
		this._lastView = new View(canvas)
	}

	/** Pauses the current animation. */
	pause(): void {
		if (this.#pausedAt > 0) {
			return
		}
		this.#isRunning = false
		this.#pausedAt = performance.now()
	}

	/** Resumes a paused animation. */
	resume(): void {
		if (this.#pausedAt === 0 || this.#started === 0) {
			return
		}
		this.#started += performance.now() - this.#pausedAt
		this.#pausedAt = 0
		this.#isRunning = true
	}

	/** Stops the current animation completely and resets state. */
	stop(): void {
		// A paused animation still owns a pending promise in the camera; stopping without
		// aborting it left that flight orphaned and cleared the state `resume()` needs.
		if (this.#isRunning || this.#pausedAt > 0) {
			this.#canvas._aniAbort()
		}
		this.#started = 0
		this._limit = true
		this._flying = false
		this.#isRunning = false
		this.#isView = false
		this.#isZoom = false
		this._correcting = false
		this.#pausedAt = 0
	}

	/** Checks if a view animation is currently running. @internal */
	_isStarted(): boolean {
		return this.#isRunning && this.#isView
	}

	/**
	 * Starts or updates a "fly-to" animation to a target view rectangle.
	 * @internal
	 * @returns Calculated or provided animation duration in ms.
	 */
	_toView(
		toCenterX: number,
		toCenterY: number,
		toWidth: number,
		toHeight: number,
		dur: number,
		fn: Bicubic,
		opts: {
			speed?: number
			perc?: number
			isJump?: boolean
			limitViewport?: boolean
			omniIdx?: number
			omniDeg?: number
			correct?: boolean
		} = {},
	): number {
		const {
			speed = 0,
			perc = 0,
			isJump = false,
			limitViewport = false,
			omniIdx = -1,
			omniDeg = Number.NaN,
			correct = false,
		} = opts

		if (correct && this._correcting) {
			this._updateTarget(toCenterX, toCenterY, toWidth, toHeight, true)
			return dur
		}

		this._lastView.set(toCenterX, toCenterY, toWidth, toHeight)
		this.#vTo.set(toCenterX, toCenterY, toWidth, toHeight)

		const c = this.#canvas
		const v = c.view
		const t = this.#vTo
		const f = this.#vFrom

		// The target has to carry the canvas's live limit box: a page whose box spans more than
		// the image (a gallery spread) would otherwise be clamped by the View's default [0,1].
		t._setLimit(v._lCenterX, v._lCenterY, v._lWidth, v._lHeight)

		this.#isJump = isJump

		this.#fn = fn

		const { el } = c.main
		if (el._areaHeight !== 0) {
			const margin = toHeight / (1 - el._areaHeight / el.height)
			if (margin > 0) {
				toHeight += margin
			} else {
				toHeight -= margin
			}
			el._areaHeight = 0
		}
		if (el._areaWidth !== 0) {
			const margin = toWidth * (el._areaWidth / el.width)
			if (margin > 0) {
				toWidth += margin
			} else {
				toWidth -= margin
			}
			el._areaWidth = 0
		}

		const fromCenterX = v._centerX,
			fromCenterY = v._centerY,
			fromHeight = v.height,
			fromWidth = v.width
		f.set(fromCenterX, fromCenterY, fromWidth, fromHeight)

		if (c.is360) {
			toCenterX = fromCenterX + longitudeDistance(fromCenterX, toCenterX)
			t.set(toCenterX, toCenterY, toWidth, toHeight)
		}

		if (limitViewport) {
			t._correctAspectRatio()
			t._limit(false)
		}

		this.#fL = 0
		this.#fR = 0
		this.#fT = 0
		this.#fB = 0
		let durFact = 1

		if (this.#isJump) {
			if (!c.is360) {
				const cX = t._centerX,
					cY = t._centerY
				if (t.aspect > f.aspect) {
					const nh = t.width / f.aspect
					t.set(cX, cY, t.width, nh)
				} else {
					const nw = t.height * f.aspect
					t.set(cX, cY, nw, t.height)
				}
			}
			const fBottom = f.y1,
				fLeft = f.x0,
				fRight = f.x1,
				fTop = f.y0
			const tBottom = t.y1,
				tLeft = t.x0,
				tRight = t.x1,
				tTop = t.y0

			const eB = tBottom > fBottom,
				eL = tLeft < fLeft,
				eR = tRight > fRight,
				eT = tTop < fTop
			if ((eL || eT || eR || eB) && !(eL && eT && eR && eB)) {
				if (eL) {
					this.#fL = 1
				} else {
					this.#fL = tLeft > fLeft ? 2 : 0
				}
				if (eR) {
					this.#fR = 1
				} else {
					this.#fR = tRight < fRight ? 2 : 0
				}
				if (eT) {
					this.#fT = 1
				} else {
					this.#fT = tTop > fTop ? 2 : 0
				}
				if (eB) {
					this.#fB = 1
				} else {
					this.#fB = tBottom < fBottom ? 2 : 0
				}
				durFact = 1.5
			} else {
				t.set(toCenterX, toCenterY, toWidth, toHeight)
			}
		}

		if (correct) {
			t._limit(true, !limitViewport)
		}

		const resoFact = Math.max(10000, Math.min(15000, c._diagonal / 2))
		let dCenterX = Math.abs(fromCenterX - toCenterX)
		if (c.is360) {
			dCenterX = Math.min(dCenterX, 1 - dCenterX)
		}
		const dCenterY = Math.abs(fromCenterY - toCenterY)
		const dWidth = Math.abs(fromWidth - toWidth)
		const dHeight = Math.abs(fromHeight - toHeight)

		const isZoomIn = toWidth < fromWidth && toHeight < fromHeight
		const zoomWeight = isZoomIn ? 0.125 : 0.25
		const dst = (dCenterX + dCenterY + dWidth * zoomWeight + dHeight * zoomWeight) / 3
		this.#mI = Math.max(0.5, 0.8 - dst * (c.is360 ? 1 : 2))
		this.#mO = Math.max(0.05, Math.min(0.9, dst - (c.is360 ? 0.2 : 0.1)))
		this.#duration = dur < 0 ? (((dst * resoFact) / c._camSpeed) * durFact) / (speed <= 0 ? 1 : speed) : dur

		const numPerLayer = c.images.length / c._omniNumLayers
		this.#omniStartIdx = c._activeImageIdx
		this.#omniDelta = 0
		this.#omniPreloadIdx = -1
		this.#omniStartDeg = c._micrioImage?.state.$omniRotation ?? 0
		this.#omniDeltaDeg = 0
		if (c.main.micrio._engine._sog) {
			// Seamless mode animates the continuous rotation, not frame steps.
			if (Number.isFinite(omniDeg)) {
				// The hybrid overlay settles on the nearest photographed frame.
				// End the flight there too, so it does not visibly correct itself
				// once the camera stops.
				let targetDeg = omniDeg
				const omni = c._micrioImage?.$settings.omni
				if (c.main.micrio._engine._sogHybrid && omni) {
					const layers = Math.max(1, omni.layers?.length ?? 1)
					const frames = Math.max(1, omni.frames / layers)
					const normalized = ((targetDeg % 360) + 360) % 360
					targetDeg = ((Math.round((normalized / 360) * frames) % frames) / frames) * 360
				}
				let deltaDeg = targetDeg - this.#omniStartDeg
				while (deltaDeg > 180) {
					deltaDeg -= 360
				}
				while (deltaDeg < -180) {
					deltaDeg += 360
				}
				this.#omniDeltaDeg = deltaDeg
				if (Math.abs(deltaDeg) > 1e-6) {
					this.#duration += (Math.abs(deltaDeg) / 360) * 6000
				}
			}
		} else if (!Number.isNaN(omniIdx) && omniIdx >= 0 && omniIdx !== this.#omniStartIdx) {
			this.#omniDelta = omniIdx - this.#omniStartIdx
			if (this.#omniDelta < -numPerLayer / 2) {
				this.#omniDelta += numPerLayer
			}
			if (this.#omniDelta > numPerLayer / 2) {
				this.#omniDelta -= numPerLayer
			}
			this.#duration += (Math.abs(this.#omniDelta) / this.#canvas.images.length) * 6000
		}

		// Start loading the arc as soon as the rotation is known; `_step` keeps the
		// look-ahead window moving with the active frame from there.
		if (this.#omniDelta) {
			this.#omniPreloadIdx = this.#omniStartIdx
			this.#canvas._micrioImage?.omni?._preloadDirection(this.#omniStartIdx, this.#omniDelta > 0 ? 1 : -1)
		}

		this.stop()

		if (this.#duration === 0) {
			c._setView(t._centerX, t._centerY, t.width, t.height, false, true)
			this.#canvas._aniDone()
			return this.#duration
		}

		this.#isView = true
		this._limit = false
		this._flying = true
		this.#isZoom = false
		if (correct) {
			this._correcting = true
		}

		this.#started = performance.now() - perc * this.#duration
		this.#isRunning = true

		return this.#duration * (1 - perc)
	}

	/** Updates the target view of a running animation. Used for corrections. @internal */
	_updateTarget(toCenterX: number, toCenterY: number, toWidth: number, toHeight: number, limiting = false): void {
		const v = this.#canvas.view
		this.#vTo._setLimit(v._lCenterX, v._lCenterY, v._lWidth, v._lHeight)
		this.#vTo.set(toCenterX, toCenterY, toWidth, toHeight)
		if (limiting) {
			this.#vTo._limit(true)
		}
	}

	/**
	 * Starts a zoom animation (perspective change for 360).
	 * @returns Calculated or provided animation duration in ms.
	 */
	zoom(to: number, dur: number, speed: number, noLimit: boolean): number {
		this.stop()
		this.#isView = false
		this._flying = false
		this.#isZoom = true
		this.#zNoLimit = noLimit

		const c = this.#canvas
		const webgl = c._camera360

		this.#zFrom = webgl._perspective
		this.#zTo = this.#zFrom + to / ((webgl._scale * c._diagonal) / 20)
		if (!noLimit) {
			this.#zTo = Math.min(webgl._maxPerspective, Math.max(webgl._minPerspective, this.#zTo))
		}

		this.#started = performance.now()
		this.#isRunning = true

		this.#duration = dur >= 0 ? dur : (Math.abs(this.#zFrom - this.#zTo) * 1000) / speed
		return dur
	}

	/** Sets the starting view for progress calculation in flyTo animations. @internal */
	_setStartView(centerX: number, centerY: number, width: number, height: number, correctRatio = false): void {
		this.#vFrom.set(centerX, centerY, width, height, correctRatio)
		this.#vTo.set(centerX, centerY, width, height, correctRatio)
	}

	/**
	 * Calculates and applies the animation step for the current frame.
	 * @internal
	 * @returns Current animation progress (0-1).
	 */
	_step(): number {
		const p: number =
			this.#started === 0 ? 1 : Math.min(1, Math.max(0, (this.#canvas.main.now - this.#started) / this.#duration))
		const pE = this.#fn.get(p)

		if (this.#isRunning) {
			if (this.#isView) {
				const f = this.#vFrom,
					t = this.#vTo
				const i = this.#fn.get(Math.min(1, p / this.#mI)),
					mo = this.#mO,
					o = this.#fn.get(Math.max(0, (p - mo) / (1 - mo)))
				let n = 0

				n = this.#fL || this.#fR
				let easeX = pE
				if (n === 1) {
					easeX = i
				} else if (n) {
					easeX = o
				}
				let interpCenterX = f._centerX + (t._centerX - f._centerX) * easeX

				n = this.#fT || this.#fB
				let easeY = pE
				if (n === 1) {
					easeY = i
				} else if (n) {
					easeY = o
				}
				let interpCenterY = f._centerY + (t._centerY - f._centerY) * easeY
				const interpWidth = f.width + (t.width - f.width) * pE
				const interpHeight = f.height + (t.height - f.height) * pE

				if (this.#canvas.is360) {
					const deltaX = longitudeDistance(f._centerX, t._centerX)
					interpCenterX = f._centerX + deltaX * pE
				}

				this.#canvas._setView(interpCenterX, interpCenterY, interpWidth, interpHeight, false, true)

				if (this.#canvas.main.micrio._engine._sog) {
					if (this.#omniDeltaDeg) {
						const image = this.#canvas._micrioImage
						const deg = this.#omniStartDeg + this.#omniDeltaDeg * this.#fn.get(Math.min(1, p * 1.5))
						if (image?.omni) {
							image.omni.setRotation(deg)
						} else {
							image?.state.omniRotation.set(((deg % 360) + 360) % 360)
						}
					}
				} else if (this.#omniDelta) {
					let idx = this.#omniStartIdx + Math.trunc(this.#omniDelta * this.#fn.get(Math.min(1, p * 1.5)))
					const numPerLayer = this.#canvas.images.length / this.#canvas._omniNumLayers
					if (idx < 0) {
						idx += numPerLayer
					}
					if (idx >= numPerLayer) {
						idx -= numPerLayer
					}
					if (idx !== this.#omniPreloadIdx) {
						this.#omniPreloadIdx = idx
						this.#canvas._micrioImage?.omni?._preloadDirection(idx, this.#omniDelta > 0 ? 1 : -1)
					}
					this.#canvas._setActiveImage(idx, 0)
				}
			}

			if (this.#isZoom) {
				this.#canvas._camera360._setPerspective(this.#zFrom * (1 - pE) + this.#zTo * pE, this.#zNoLimit)
			}

			if (p >= 1) {
				this._lastView._copy(this.#canvas.view)
				this.#canvas._aniDone()
				this.stop()
			}
		}

		return p
	}
}

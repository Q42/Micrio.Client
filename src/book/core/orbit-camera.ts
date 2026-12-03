import { Vec3 } from './vec3'
import { Mat4 } from '$render/mat'

/** Writes a right-handed look-at view matrix into `out`. @internal */
export function lookAtMat4(
	out: Mat4,
	eyeX: number,
	eyeY: number,
	eyeZ: number,
	centerX: number,
	centerY: number,
	centerZ: number,
	upX: number,
	upY: number,
	upZ: number,
): void {
	const a = out.arr

	let fx = centerX - eyeX,
		fy = centerY - eyeY,
		fz = centerZ - eyeZ
	const fl = Math.hypot(fx, fy, fz) || 1
	fx /= fl
	fy /= fl
	fz /= fl

	let sx = fy * upZ - fz * upY
	let sy = fz * upX - fx * upZ
	let sz = fx * upY - fy * upX
	const sl = Math.hypot(sx, sy, sz) || 1
	sx /= sl
	sy /= sl
	sz /= sl

	const ux = sy * fz - sz * fy
	const uy = sz * fx - sx * fz
	const uz = sx * fy - sy * fx

	a[0] = sx
	a[1] = ux
	a[2] = -fx
	a[3] = 0
	a[4] = sy
	a[5] = uy
	a[6] = -fy
	a[7] = 0
	a[8] = sz
	a[9] = uz
	a[10] = -fz
	a[11] = 0
	a[12] = -(sx * eyeX + sy * eyeY + sz * eyeZ)
	a[13] = -(ux * eyeX + uy * eyeY + uz * eyeZ)
	a[14] = fx * eyeX + fy * eyeY + fz * eyeZ
	a[15] = 1
}

/** @internal */
export class OrbitCamera {
	_theta: number = Math.PI * 0.4
	_phi: number = Math.PI * 0.25
	_radius = 1.5
	_target: Vec3 = new Vec3(0, 0, 0)

	#targetTheta: number = this._theta
	#targetPhi: number = this._phi
	#targetRadius: number = this._radius
	#targetTarget: Vec3 = this._target._clone()

	_rotateSpeed = 0.005
	_zoomSpeed = 0.003

	_minRadius = 0.3
	_maxRadius = 5

	_panBoundsMin: Vec3 | null = null
	_panBoundsMax: Vec3 | null = null

	_freeCamMode = false

	_canPanLeft = true
	_canPanRight = true
	_canPanUp = true
	_canPanDown = true

	_manualZoomActive = false

	/** Last settled rest target & radius captured by `_clampViewport` at full book view,
	 *  so `_resetZoom()` flies directly to the perspective-centered fit with no post-flight jump. */
	#restTarget: Vec3 = new Vec3(0, 0, 0)
	#restRadius: number | null = null

	/** Active programmatic camera flight (`flyToView` / `flyToFullView` / `flyToPose`), cancelled on user input. */
	#flight: {
		startTheta: number
		endTheta: number
		animateTheta: boolean
		startPhi: number
		startRadius: number
		startTarget: Vec3
		endPhi: number
		endRadius: number
		endTarget: Vec3
		elapsed: number
		duration: number
		easeOut: boolean
	} | null = null

	/** Subtle continuous sinusoidal camera drift for cinematic storytelling playback. */
	#driftEnabled = false
	#driftAmpTheta = 0.025
	#driftAmpPhi = 0.012
	#driftSpeed = 0.45
	#driftTime = 0

	_isZoomedIn(): boolean {
		return this._canPanLeft || this._canPanRight || this._canPanUp || this._canPanDown
	}

	_fov: number = Math.PI * 0.25

	#canvasW = 1
	#canvasH = 1

	/** Reusable scratch vectors for camera orthonormal basis calculation. */
	#basisForward = new Vec3()
	#basisRight = new Vec3()
	#basisUp = new Vec3()
	#worldUp = new Vec3(0, 1, 0)
	#projMat = new Mat4()
	#vpMat = new Mat4()

	#computeBasis(): { eye: Vec3; forward: Vec3; right: Vec3; up: Vec3 } {
		const eye = this._getEye()
		const forward = this.#basisForward
		forward._set(this._target._x - eye._x, this._target._y - eye._y, this._target._z - eye._z)._normalize()
		const right = this.#basisRight
		right._copy(forward)._cross(this.#worldUp)._normalize()
		const up = this.#basisUp
		up._copy(right)._cross(forward)._normalize()
		return { eye, forward, right, up }
	}

	/** Computes `perspective · view` using this camera's `_fov` into `out` (or an internal scratch `Mat4`). */
	_getViewProjectionMatrix(aspect: number, out: Mat4 = this.#vpMat): Mat4 {
		const view = this._getViewMatrix()
		this.#projMat._perspective(this._fov, aspect, 0.1, 50)
		// $render/mat's Mat4._multiply(o) computes `this = o·this`, so build `proj·view`
		// by copying the view first and then multiplying by the projection.
		out._copy(view)
		out._multiply(this.#projMat)
		return out
	}

	_setCanvasSize(w: number, h: number): void {
		const nw = 0 | w
		const nh = 0 | h
		if (nw !== this.#canvasW || nh !== this.#canvasH) {
			this.#canvasW = nw
			this.#canvasH = nh
			this.#restRadius = null
		}
	}

	_initContainRadius(bounds: { minX: number; maxX: number; minZ: number; maxZ: number }, margin: number): void {
		const halfTan = Math.tan(this._fov / 2)
		const vw = this.#canvasW
		const vh = this.#canvasH
		const limitW = vw - 2 * margin
		const limitH = vh - 2 * margin
		const boxW = bounds.maxX - bounds.minX
		const boxH = bounds.maxZ - bounds.minZ
		const rW = limitW > 0 && boxW > 0 ? (boxW * vh) / (2 * limitW * halfTan) : this._minRadius
		const rH = limitH > 0 && boxH > 0 ? (boxH * vh) / (2 * limitH * halfTan) : this._minRadius
		this._maxRadius = Math.max(rW, rH, this._minRadius)
		this._radius = this._maxRadius
		this.#targetRadius = this._maxRadius
		this.#restRadius = this._maxRadius
		this.#restTarget._set(0, 0, 0)
		this._snap()
	}

	_snap(): void {
		this.#flight = null
		this.#targetTheta = this._theta
		this.#targetPhi = this._phi
		this.#targetRadius = this._radius
		this.#targetTarget._copy(this._target)
	}

	_isFlying(): boolean {
		return this.#flight !== null
	}

	/** Snapshot of the live camera pose for continuous external spline/timeline choreography. */
	_getPose(): { target: { x: number; y: number; z: number }; radius: number; phi: number; theta: number } {
		return {
			target: { x: this._target._x, y: this._target._y, z: this._target._z },
			radius: this._radius,
			phi: this._phi,
			theta: this._theta,
		}
	}

	/** Applies an immediate camera pose (cancels any active discrete flight and syncs damping targets). */
	_setPoseImmediate(target: Vec3, radius: number, phi: number, theta: number): void {
		this.#flight = null
		const clampedRadius = Math.max(this._minRadius, Math.min(this._maxRadius, radius))
		const clampedPhi = Math.max(0.08, Math.min(Math.PI * 0.495, phi))
		const tx =
			this._panBoundsMin && this._panBoundsMax
				? Math.max(this._panBoundsMin._x, Math.min(this._panBoundsMax._x, target._x))
				: target._x
		const ty =
			this._panBoundsMin && this._panBoundsMax
				? Math.max(this._panBoundsMin._y, Math.min(this._panBoundsMax._y, target._y))
				: target._y
		const tz =
			this._panBoundsMin && this._panBoundsMax
				? Math.max(this._panBoundsMin._z, Math.min(this._panBoundsMax._z, target._z))
				: target._z
		this._target._set(tx, ty, tz)
		this.#targetTarget._set(tx, ty, tz)
		this._radius = clampedRadius
		this.#targetRadius = clampedRadius
		this._phi = clampedPhi
		this.#targetPhi = clampedPhi
		this._theta = theta
		this.#targetTheta = theta
		this._manualZoomActive = clampedRadius < this._maxRadius - 1e-4
	}

	_setCinematicDrift(
		enabled: boolean,
		opts?: { amplitudeTheta?: number; amplitudePhi?: number; speed?: number },
	): void {
		this.#driftEnabled = enabled
		if (opts?.amplitudeTheta !== undefined) {
			this.#driftAmpTheta = opts.amplitudeTheta
		}
		if (opts?.amplitudePhi !== undefined) {
			this.#driftAmpPhi = opts.amplitudePhi
		}
		if (opts?.speed !== undefined) {
			this.#driftSpeed = opts.speed
		}
	}

	_isDriftEnabled(): boolean {
		return this.#driftEnabled
	}

	_cancelFlight(): void {
		this.#driftEnabled = false
		if (!this.#flight) {
			return
		}
		this.#flight = null
		this.#targetTheta = this._theta
		this.#targetPhi = this._phi
		this.#targetRadius = this._radius
		this.#targetTarget._copy(this._target)
	}

	/** Starts a smooth eased camera flight to `(target, radius, phi[, theta])` over `duration` seconds. */
	_flyTo(target: Vec3, radius: number, phi: number, duration = 0.65, manualZoom = true, theta?: number): void {
		const clampedRadius = Math.max(this._minRadius, Math.min(this._maxRadius, radius))
		const clampedPhi = Math.max(0.08, Math.min(Math.PI * 0.495, phi))
		const endTarget = target._clone()
		if (this._panBoundsMin && this._panBoundsMax) {
			endTarget._x = Math.max(this._panBoundsMin._x, Math.min(this._panBoundsMax._x, endTarget._x))
			endTarget._y = Math.max(this._panBoundsMin._y, Math.min(this._panBoundsMax._y, endTarget._y))
			endTarget._z = Math.max(this._panBoundsMin._z, Math.min(this._panBoundsMax._z, endTarget._z))
		}
		const animateTheta = theta !== undefined
		const endTheta = theta ?? this.#targetTheta
		this._manualZoomActive = manualZoom
		this.#targetTarget._copy(endTarget)
		this.#targetRadius = clampedRadius
		this.#targetPhi = clampedPhi
		if (animateTheta) {
			this.#targetTheta = endTheta
		}

		if (duration <= 0) {
			this.#flight = null
			this._target._copy(endTarget)
			this._radius = clampedRadius
			this._phi = clampedPhi
			if (animateTheta) {
				this._theta = endTheta
			}
			return
		}

		const wasFlying = this.#flight !== null
		this.#flight = {
			startTheta: this._theta,
			endTheta,
			animateTheta,
			startPhi: this._phi,
			startRadius: this._radius,
			startTarget: this._target._clone(),
			endPhi: clampedPhi,
			endRadius: clampedRadius,
			endTarget,
			elapsed: 0,
			duration,
			easeOut: wasFlying,
		}
	}

	/** Flies to an explicit 3D camera pose (useful for cover reveals and dramatic angles). */
	_flyToPose(opts: {
		target?: Vec3
		radius?: number
		phi?: number
		theta?: number
		duration?: number
		manualZoom?: boolean
	}): void {
		const target = opts.target ?? this.#restTarget
		const radius = opts.radius ?? this.#restRadius ?? this._maxRadius
		const phi = opts.phi ?? this._phi
		const duration = opts.duration ?? 0.9
		const manualZoom = opts.manualZoom ?? radius < this._maxRadius - 1e-4
		this._flyTo(target, radius, phi, duration, manualZoom, opts.theta)
	}

	_update(dt: number): void {
		if (this.#driftEnabled) {
			this.#driftTime += dt
		}
		if (this.#flight) {
			const f = this.#flight
			f.elapsed += dt
			const p = Math.min(1, f.elapsed / Math.max(1e-4, f.duration))
			// Smooth cubic ease-out when retargeting mid-flight (e.g. live slider scrub), ease-in-out from rest
			let e: number
			if (f.easeOut) {
				e = 1 - (1 - p) ** 3
			} else {
				e = p < 0.5 ? 4 * p * p * p : 1 - (-2 * p + 2) ** 3 / 2
			}
			this._phi = f.startPhi + (f.endPhi - f.startPhi) * e
			this._radius = f.startRadius + (f.endRadius - f.startRadius) * e
			this._target._x = f.startTarget._x + (f.endTarget._x - f.startTarget._x) * e
			this._target._y = f.startTarget._y + (f.endTarget._y - f.startTarget._y) * e
			this._target._z = f.startTarget._z + (f.endTarget._z - f.startTarget._z) * e
			if (f.animateTheta) {
				this._theta = f.startTheta + (f.endTheta - f.startTheta) * e
			} else {
				const t = 1 - Math.exp(-24 * dt)
				this._theta += (this.#targetTheta - this._theta) * t
			}
			if (p >= 1) {
				this.#flight = null
			}
			return
		}
		const speed = 24
		const t = 1 - Math.exp(-speed * dt)
		this._theta += (this.#targetTheta - this._theta) * t
		this._phi += (this.#targetPhi - this._phi) * t
		this._radius += (this.#targetRadius - this._radius) * t
		this._target._x += (this.#targetTarget._x - this._target._x) * t
		this._target._y += (this.#targetTarget._y - this._target._y) * t
		this._target._z += (this.#targetTarget._z - this._target._z) * t
		if (!this._freeCamMode) {
			this.#targetRadius = Math.min(this.#targetRadius, this._maxRadius)
			this._radius = Math.min(this._radius, this._maxRadius)
		}
	}

	_isMoving(): boolean {
		if (this.#flight || this.#driftEnabled) {
			return true
		}
		const eps = 1e-6
		return (
			Math.abs(this.#targetTheta - this._theta) > eps ||
			Math.abs(this.#targetPhi - this._phi) > eps ||
			Math.abs(this.#targetRadius - this._radius) > eps ||
			Math.abs(this.#targetTarget._x - this._target._x) > eps ||
			Math.abs(this.#targetTarget._y - this._target._y) > eps ||
			Math.abs(this.#targetTarget._z - this._target._z) > eps
		)
	}

	/** Squared zoom factor along the radius range, 0 when the range is degenerate. */
	#getZoomT(): number {
		const range = this._maxRadius - this._minRadius
		// `_initContainRadius` can leave maxRadius === minRadius for a box that is
		// small against the canvas; dividing by that range turned the eye into NaN
		const linearT = range > 0 ? (this._radius - this._minRadius) / range : 0
		return linearT * linearT
	}

	#getEffectivePhi(): number {
		if (this._freeCamMode) {
			return this._phi
		}
		const minPhi = ((1 - this.#getZoomT()) * Math.PI) / 3
		return Math.max(minPhi, this._phi)
	}

	_getEye(): Vec3 {
		const driftTheta = this.#driftEnabled ? Math.sin(this.#driftTime * this.#driftSpeed) * this.#driftAmpTheta : 0
		const driftPhi = this.#driftEnabled ? Math.cos(this.#driftTime * this.#driftSpeed * 0.73) * this.#driftAmpPhi : 0
		const theta = this._theta + driftTheta
		const phi = Math.max(0.08, Math.min(Math.PI * 0.495, this.#getEffectivePhi() + driftPhi))
		const cosPhi = Math.cos(phi)
		return new Vec3(
			this._target._x + this._radius * Math.sin(theta) * cosPhi,
			this._target._y + this._radius * Math.sin(phi),
			this._target._z + this._radius * Math.cos(theta) * cosPhi,
		)
	}

	_getViewMatrix(): Mat4 {
		const eye = this._getEye()
		const view = new Mat4()
		lookAtMat4(view, eye._x, eye._y, eye._z, this._target._x, this._target._y, this._target._z, 0, 1, 0)
		return view
	}

	_setFreeCamMode(on: boolean): void {
		this._freeCamMode = on
		if (!on) {
			const minPhi = ((1 - this.#getZoomT()) * Math.PI) / 3
			const clampedPhi = Math.max(minPhi, Math.min(Math.PI * 0.49, this._phi))
			this.#targetPhi = clampedPhi
			this.#targetRadius = Math.max(this._minRadius, Math.min(this._maxRadius, this._radius))
			this._manualZoomActive = true
		}
	}

	_rotate(deltaTheta: number, deltaPhi: number, clampPhi = true): void {
		this._cancelFlight()
		this.#targetTheta += deltaTheta * this._rotateSpeed
		this.#targetPhi += deltaPhi * this._rotateSpeed
		if (clampPhi) {
			this.#targetPhi = Math.max(0, Math.min(Math.PI * 0.49, this.#targetPhi))
		}
	}

	/**
	 * Rotates the view by a 90° step (`π/2`) around the vertical axis to either
	 * side: `+1` turns clockwise (right), `-1` counter-clockwise (left). The
	 * current target azimuth is snapped to the nearest 90° grid point first, so
	 * the view always rests on a 90° increment even after a free-drag orbit.
	 */
	_rotateViewStep(direction: 1 | -1): void {
		const quarter = Math.PI / 2
		const snapped = Math.round(this.#targetTheta / quarter) * quarter
		this.#targetTheta = snapped + direction * quarter
		this.#restRadius = null
	}

	_getPickRay(screenX: number, screenY: number): { origin: Vec3; direction: Vec3 } {
		const { eye, forward, right, up } = this.#computeBasis()

		const aspect = this.#canvasW / Math.max(1, this.#canvasH)
		const halfH = Math.tan(this._fov / 2)
		const halfW = halfH * aspect
		const haX = ((screenX / this.#canvasW) * 2 - 1) * halfW
		const haY = (1 - (screenY / this.#canvasH) * 2) * halfH

		const dx = forward._x + right._x * haX + up._x * haY
		const dy = forward._y + right._y * haX + up._y * haY
		const dz = forward._z + right._z * haX + up._z * haY
		const invLen = 1 / Math.hypot(dx, dy, dz)

		return {
			origin: eye,
			direction: new Vec3(dx * invLen, dy * invLen, dz * invLen),
		}
	}

	_resetZoom(defaultPhi: number, duration = 0.55): void {
		this._flyTo(this.#restTarget, this.#restRadius ?? this._maxRadius, defaultPhi, duration, false)
	}

	_zoom(delta: number, hitPoint?: Vec3): void {
		this._cancelFlight()
		const oldRadius = this.#targetRadius
		this.#targetRadius += delta * this._zoomSpeed
		this.#targetRadius = Math.max(this._minRadius, this.#targetRadius)
		if (!this._freeCamMode) {
			this.#targetRadius = Math.min(this._maxRadius, this.#targetRadius)
		}

		if (!this._freeCamMode) {
			if (this.#targetRadius < oldRadius) {
				this._manualZoomActive = true
				const t = 1 - this.#targetRadius / oldRadius
				this.#targetPhi += t * (Math.PI * 0.49 - this.#targetPhi)
			} else if (this.#targetRadius >= this._maxRadius) {
				this._manualZoomActive = false
			}
		}

		if (hitPoint) {
			const newRadius = this.#targetRadius
			if (oldRadius > 0 && newRadius > 0) {
				const scale = 1 - newRadius / oldRadius
				this.#targetTarget._x += (hitPoint._x - this.#targetTarget._x) * scale
				this.#targetTarget._y += (hitPoint._y - this.#targetTarget._y) * scale
				this.#targetTarget._z += (hitPoint._z - this.#targetTarget._z) * scale
				this.#clampTargetTarget()
			}
		}
	}

	_pan(deltaX: number, deltaY: number): void {
		this._cancelFlight()
		if (!this._canPanLeft && !this._canPanRight && !this._canPanUp && !this._canPanDown) {
			return
		}

		if (deltaX > 0 && !this._canPanRight) {
			deltaX = 0
		}
		if (deltaX < 0 && !this._canPanLeft) {
			deltaX = 0
		}
		if (deltaY > 0 && !this._canPanDown) {
			deltaY = 0
		}
		if (deltaY < 0 && !this._canPanUp) {
			deltaY = 0
		}

		const { right, up } = this.#computeBasis()

		const worldH = 2 * this._radius * Math.tan(this._fov / 2)
		const px = worldH / this.#canvasH

		const dx = -deltaX * px
		const dy = deltaY * px

		let xzX = up._x
		let xzZ = up._z
		const xzLen = Math.hypot(xzX, xzZ)
		if (xzLen > 1e-6) {
			xzX /= xzLen
			xzZ /= xzLen
		}

		this.#targetTarget._x += right._x * dx + xzX * dy
		this.#targetTarget._y += right._y * dx
		this.#targetTarget._z += right._z * dx + xzZ * dy

		this.#clampTargetTarget()
	}

	#clampTargetTarget(): void {
		if (!this._panBoundsMin || !this._panBoundsMax) {
			return
		}
		this.#targetTarget._x = Math.max(this._panBoundsMin._x, Math.min(this._panBoundsMax._x, this.#targetTarget._x))
		this.#targetTarget._y = Math.max(this._panBoundsMin._y, Math.min(this._panBoundsMax._y, this.#targetTarget._y))
		this.#targetTarget._z = Math.max(this._panBoundsMin._z, Math.min(this._panBoundsMax._z, this.#targetTarget._z))
	}

	_clampViewport(
		screenBounds: { minX: number; maxX: number; minY: number; maxY: number },
		viewportW: number,
		viewportH: number,
		margin: number,
	): void {
		const boxW = screenBounds.maxX - screenBounds.minX
		const boxH = screenBounds.maxY - screenBounds.minY

		const limitW = viewportW - 2 * margin
		const limitH = viewportH - 2 * margin

		if (boxW > limitW) {
			this._canPanRight = screenBounds.minX < margin
			this._canPanLeft = screenBounds.maxX > viewportW - margin
		} else {
			this._canPanRight = false
			this._canPanLeft = false
		}

		if (boxH > limitH) {
			this._canPanDown = screenBounds.minY < margin
			this._canPanUp = screenBounds.maxY > viewportH - margin
		} else {
			this._canPanDown = false
			this._canPanUp = false
		}

		const safetyFactor = 0.995
		const rW = limitW > 0 && boxW > 0 ? (this._radius * boxW) / (limitW * safetyFactor) : this._minRadius
		const rH = limitH > 0 && boxH > 0 ? (this._radius * boxH) / (limitH * safetyFactor) : this._minRadius
		this._maxRadius = Math.max(rW, rH, this._minRadius)

		// Do not override programmatic flight targets mid-animation; only track live `_maxRadius`
		// when no settled rest pose was recorded yet (e.g. after a resize or 90° rotation while zoomed in).
		if (this.#flight) {
			if (!this._manualZoomActive && !this._freeCamMode && this.#restRadius === null) {
				this.#flight.endRadius = this._maxRadius
				this.#targetRadius = this._maxRadius
			}
			return
		}

		if (!this._manualZoomActive && !this._freeCamMode) {
			this.#targetRadius = this._maxRadius
		}

		let rightPx = 0
		let upPx = 0

		if (boxW <= limitW) {
			rightPx = (screenBounds.minX + screenBounds.maxX) / 2 - viewportW / 2
		} else {
			if (screenBounds.minX > margin) {
				rightPx += screenBounds.minX - margin
			}
			if (screenBounds.maxX < viewportW - margin) {
				rightPx += screenBounds.maxX - viewportW + margin
			}
		}

		if (boxH <= limitH) {
			upPx = viewportH / 2 - (screenBounds.minY + screenBounds.maxY) / 2
		} else {
			if (screenBounds.minY > margin) {
				upPx += margin - screenBounds.minY
			}
			if (screenBounds.maxY < viewportH - margin) {
				upPx += viewportH - margin - screenBounds.maxY
			}
		}

		const { right, up } = this.#computeBasis()

		const worldH = 2 * this._radius * Math.tan(this._fov / 2)
		const px = worldH / this.#canvasH

		const rightWorld = rightPx * px
		const upWorld = upPx * px

		const toTTx = this.#targetTarget._x - this._target._x
		const toTTy = this.#targetTarget._y - this._target._y
		const toTTz = this.#targetTarget._z - this._target._z
		const ttRight = toTTx * right._x + toTTy * right._y + toTTz * right._z
		const ttUp = toTTx * up._x + toTTy * up._y + toTTz * up._z

		let dRight = 0
		let dUp = 0

		if (boxW <= limitW) {
			dRight = rightWorld - ttRight
		} else {
			const loRight = (screenBounds.minX - margin) * px
			const hiRight = (screenBounds.maxX - (viewportW - margin)) * px
			if (ttRight < loRight) {
				dRight = loRight - ttRight
			} else if (ttRight > hiRight) {
				dRight = hiRight - ttRight
			}
		}

		if (boxH <= limitH) {
			dUp = upWorld - ttUp
		} else {
			const loUp = (viewportH - margin - screenBounds.maxY) * px
			const hiUp = (margin - screenBounds.minY) * px
			if (ttUp < loUp) {
				dUp = loUp - ttUp
			} else if (ttUp > hiUp) {
				dUp = hiUp - ttUp
			}
		}

		if (dRight !== 0) {
			this.#targetTarget._add(new Vec3(right._x * dRight, right._y * dRight, right._z * dRight))
		}
		if (dUp !== 0) {
			this.#targetTarget._add(new Vec3(up._x * dUp, up._y * dUp, up._z * dUp))
		}
		this.#clampTargetTarget()

		if (!this._manualZoomActive && !this._freeCamMode) {
			this.#restTarget._copy(this.#targetTarget)
			this.#restRadius = this._maxRadius
		}
	}

	/**
	 * Pre-clamps a destination flight target against the exact viewport bounds at `(radius, phi, theta)`
	 * so `flyToView` glides directly to the settled resting position without overshooting and snapping back.
	 */
	_clampTargetForPose(
		target: Vec3,
		radius: number,
		phi: number,
		theta: number,
		getScreenBounds: (viewProj: Mat4) => { minX: number; maxX: number; minY: number; maxY: number } | null,
		viewportW: number,
		viewportH: number,
		margin: number,
	): Vec3 {
		const out = target._clone()
		if (viewportW <= 0 || viewportH <= 0) {
			return out
		}
		const savedTarget = this._target._clone()
		const savedRadius = this._radius
		const savedPhi = this._phi
		const savedTheta = this._theta
		const savedDrift = this.#driftEnabled
		const clampedRadius = Math.max(this._minRadius, Math.min(this._maxRadius, radius))
		const clampedPhi = Math.max(0.08, Math.min(Math.PI * 0.495, phi))
		const aspect = viewportW / Math.max(1, viewportH)
		const limitW = viewportW - 2 * margin
		const limitH = viewportH - 2 * margin
		const px = (2 * clampedRadius * Math.tan(this._fov / 2)) / Math.max(1, this.#canvasH)

		try {
			this._radius = clampedRadius
			this._phi = clampedPhi
			this._theta = theta
			this.#driftEnabled = false
			for (let iter = 0; iter < 3; iter++) {
				if (this._panBoundsMin && this._panBoundsMax) {
					out._x = Math.max(this._panBoundsMin._x, Math.min(this._panBoundsMax._x, out._x))
					out._y = Math.max(this._panBoundsMin._y, Math.min(this._panBoundsMax._y, out._y))
					out._z = Math.max(this._panBoundsMin._z, Math.min(this._panBoundsMax._z, out._z))
				}
				this._target._copy(out)
				const sb = getScreenBounds(this._getViewProjectionMatrix(aspect))
				if (!sb) {
					break
				}
				const boxW = sb.maxX - sb.minX
				const boxH = sb.maxY - sb.minY
				let rightPx = 0
				let upPx = 0
				if (boxW <= limitW) {
					rightPx = (sb.minX + sb.maxX) / 2 - viewportW / 2
				} else if (sb.minX > margin) {
					rightPx = sb.minX - margin
				} else if (sb.maxX < viewportW - margin) {
					rightPx = sb.maxX - (viewportW - margin)
				}
				if (boxH <= limitH) {
					upPx = viewportH / 2 - (sb.minY + sb.maxY) / 2
				} else if (sb.minY > margin) {
					upPx = margin - sb.minY
				} else if (sb.maxY < viewportH - margin) {
					upPx = viewportH - margin - sb.maxY
				}
				if (Math.abs(rightPx) < 0.25 && Math.abs(upPx) < 0.25) {
					break
				}
				const { right, up } = this.#computeBasis()
				const dRight = rightPx * px
				const dUp = upPx * px
				out._x += right._x * dRight + up._x * dUp
				out._y += right._y * dRight + up._y * dUp
				out._z += right._z * dRight + up._z * dUp
			}
		} finally {
			this._target._copy(savedTarget)
			this._radius = savedRadius
			this._phi = savedPhi
			this._theta = savedTheta
			this.#driftEnabled = savedDrift
		}
		return out
	}
}

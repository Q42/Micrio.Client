import { describe, expect, it } from 'vitest'
import { computeLighting, lerpLighting } from '$book/rendering/lighting'
import { PageFlipAnimator } from '$book/animation/page-flip'
import { PaperMesh } from '$book/geometry/paper-mesh'
import { OrbitCamera } from '$book/core/orbit-camera'
import { Vec3 } from '$book/core/vec3'

describe('Book3D cinematic primitives', () => {
	it('lerpLighting smoothly interpolates static and point-light presets', () => {
		const day = computeLighting('daylight', { timeOfDay: 12 }, 0)
		const candle = computeLighting('candlelight', { candleCount: 3, intensity: 0.8 }, 1.2)

		const mid = lerpLighting(day, candle, 0.5)
		expect(mid._numPointLights).toBe(candle._numPointLights)
		expect(mid._lightColor[0]).toBeCloseTo(day._lightColor[0] * 0.5, 4)
		expect(mid._pointLightIntensity[0]).toBeCloseTo(candle._pointLightIntensity[0] * 0.5, 4)

		const end = lerpLighting(day, candle, 1)
		expect(end._ambientColor[0]).toBeCloseTo(candle._ambientColor[0], 4)
		expect(end._pointLightIntensity[0]).toBeCloseTo(candle._pointLightIntensity[0], 4)
	})

	it('PageFlipAnimator respects custom flipSpeed and per-flip overrides', () => {
		const anim = new PageFlipAnimator()
		const meshes = [new PaperMesh(0, 1, 1.4), new PaperMesh(0.002, 1, 1.4)]
		anim._initSlots(2)
		anim._flipSpeed = 0.5

		anim._flipLeft(0, 0.35, { flipSpeed: 2, arcPeak: 0.4 })
		// At speed=2, duration = 0.6/2 = 0.3s; 10 steps of 1/30s = 0.333s finishes the flip
		for (let i = 0; i < 10; i++) {
			anim._update(1 / 30, meshes, 0, 0.004, 2, 0.0012)
		}
		expect(anim._getPageProgress(0)).toBe(1)

		// Slow per-flip override should still be mid-flip after 10 frames (duration = 0.6/0.3 = 2.0s)
		anim._flipLeft(1, 0.35, { flipSpeed: 0.3 })
		for (let i = 0; i < 10; i++) {
			anim._update(1 / 30, meshes, 1, 0.004, 2, 0.0012)
		}
		expect(anim._getPageProgress(1)).toBeGreaterThan(0)
		expect(anim._getPageProgress(1)).toBeLessThan(0.5)
	})

	it('OrbitCamera interpolates theta during flights and toggles cinematic drift cleanly', () => {
		const cam = new OrbitCamera()
		cam._setCanvasSize(1280, 720)
		cam._theta = 0
		cam._phi = 1.2
		cam._radius = 2
		cam._snap()

		cam._flyTo(new Vec3(0, 0, 0), 1.5, 1.4, 0.5, true, 0.4)
		cam._update(0.25)
		expect(cam._theta).toBeGreaterThan(0.1)
		expect(cam._theta).toBeLessThan(0.35)
		cam._update(0.25)
		expect(cam._theta).toBeCloseTo(0.4, 4)

		cam._setCinematicDrift(true, { amplitudeTheta: 0.05, amplitudePhi: 0.02, speed: 1 })
		expect(cam._isMoving()).toBe(true)
		const eye0 = cam._getEye()
		cam._update(0.5)
		const eye1 = cam._getEye()
		expect(eye1._x).not.toBeCloseTo(eye0._x, 4)

		// User input cancels drift
		cam._rotate(10, 0)
		expect(cam._isDriftEnabled()).toBe(false)
	})

	it('OrbitCamera _setPoseImmediate and _getPose sync live camera state cleanly', () => {
		const cam = new OrbitCamera()
		cam._setCanvasSize(1280, 720)
		cam._panBoundsMin = new Vec3(-1, -0.5, -0.7)
		cam._panBoundsMax = new Vec3(1, 0.5, 0.7)
		cam._initContainRadius({ minX: -1, maxX: 1, minZ: -0.7, maxZ: 0.7 }, 24)

		// Start a flight, then override immediately via spline pose driver
		cam._flyTo(new Vec3(0.5, 0, 0.2), 1, 1.3, 1, true, 0.2)
		expect(cam._isFlying()).toBe(true)

		cam._setPoseImmediate(new Vec3(0.35, 0, -0.15), 1.4, 1.25, -0.04)
		expect(cam._isFlying()).toBe(false)
		expect(cam._manualZoomActive).toBe(true)
		const pose = cam._getPose()
		expect(pose.target.x).toBeCloseTo(0.35, 5)
		expect(pose.target.z).toBeCloseTo(-0.15, 5)
		expect(pose.radius).toBeCloseTo(1.4, 5)
		expect(pose.phi).toBeCloseTo(1.25, 5)
		expect(pose.theta).toBeCloseTo(-0.04, 5)

		// Subsequent _update should hold steady without damping away
		cam._update(1 / 60)
		expect(cam._getPose().target.x).toBeCloseTo(0.35, 5)
	})
})

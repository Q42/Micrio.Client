import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MicrioImage } from '$core/image'
import type { Models } from '$types/models'
import { bookImage, mountBook, restoreFrameStub } from '../book-helpers'

afterEach(() => {
	restoreFrameStub()
	vi.restoreAllMocks()
	document.body.replaceChildren()
})

describe('BookViewer — pose resolution and camera flights', () => {
	it('resolves poses from live spread geometry and resting off-spread geometry', async () => {
		const book = await mountBook({
			images: [bookImage('p0'), bookImage('p1'), bookImage('p2'), bookImage('p3'), bookImage('p4'), bookImage('p5')],
			_startPageIdx: 2, // spread showing p1 (left back of page 0) and p2 (right front of page 1)
		})
		book.steps(5)

		// Visible spread (live mesh geometry)
		const liveRight = book.viewer.resolveViewPose('p2', [0.1, 0.2, 0.4, 0.4], { padding: 1.15, theta: 0.1 })
		expect(liveRight?.radius).toBeGreaterThan(0)
		expect(liveRight?.theta).toBeCloseTo(0.1, 5)

		const liveLeft = book.viewer.resolveViewPose('p1', [0.2, 0.2, 0.5, 0.5], { phi: 1.35 })
		expect(liveLeft?.phi).toBeCloseTo(1.35, 5)

		// Off-spread pages use resting spread geometry (front side 0 and back side 1)
		const futureFront = book.viewer.resolveViewPose('p4', [0.1, 0.1, 0.5, 0.5])
		const futureBack = book.viewer.resolveViewPose('p3', [0.1, 0.1, 0.5, 0.5])
		if (!futureFront || !futureBack) {
			throw new Error('expected off-spread poses')
		}
		expect(futureFront.target.x).toBeGreaterThanOrEqual(futureBack.target.x)

		// Invalid inputs return null
		expect(book.viewer.resolveViewPose('missing', [0, 0, 1, 1])).toBeNull()
		expect(book.viewer.resolveViewPose('p2', [0, 0, 1] as unknown as Models.Camera.View)).toBeNull()

		// Full spread pose & live camera pose get/set
		const full = book.viewer.getFullSpreadPose({ radiusScale: 0.9, phi: 1.25, theta: -0.05 })
		expect(full?.phi).toBeCloseTo(1.25, 5)
		expect(full?.theta).toBeCloseTo(-0.05, 5)

		const initial = book.viewer.getCameraPose()
		if (!initial) {
			throw new Error('expected initial camera pose')
		}

		const customPose: Models.Book3D.CameraPose = {
			target: { x: 0.1, y: 0, z: -0.05 },
			radius: initial.radius * 0.6,
			phi: 1.3,
			theta: 0.08,
		}
		book.viewer.setCameraPose(customPose)
		book.steps(2)
		const after = book.viewer.getCameraPose()
		expect(after?.radius).toBeCloseTo(customPose.radius, 3)
		expect(after?.phi).toBeCloseTo(customPose.phi, 3)
		expect(after?.theta).toBeCloseTo(customPose.theta, 3)

		// Stopped viewer returns null / no-ops safely
		book.destroy()
		expect(book.viewer.resolveViewPose('p2', [0, 0, 1, 1])).toBeNull()
		expect(book.viewer.getFullSpreadPose()).toBeNull()
		expect(book.viewer.getCameraPose()).toBeNull()
		book.viewer.setCameraPose(customPose)
	})

	it('flies to a view, projects a rect, flies to a pose, and flies back to full view', async () => {
		const book = await mountBook({
			images: [bookImage('p0'), bookImage('p1'), bookImage('p2'), bookImage('p3')],
			_startPageIdx: 2,
		})
		book.steps(30)

		// Project a normalized rect on the visible right page
		const rect = book.viewer.projectRect('p2', [0.2, 0.2, 0.5, 0.5])
		expect(rect?.width).toBeGreaterThan(0)
		expect(rect?.height).toBeGreaterThan(0)
		expect(rect?.visible).toBe(true)
		expect(book.viewer.projectRect('missing', [0, 0, 1, 1])).toBeNull()
		expect(book.viewer.projectRect('p2', [0, 0] as unknown as Models.Camera.View)).toBeNull()

		// Unknown image flyToView resolves immediately
		await expect(book.viewer.flyToView('missing', [0, 0, 1, 1])).resolves.toBeUndefined()

		// Zoom in to a sub-region on p2
		const flyView = book.viewer.flyToView('p2', [0.25, 0.25, 0.25, 0.25], { duration: 150 })
		book.steps(20)
		await flyView
		expect(book.viewer.isZoomedIn()).toBe(true)

		// Fly back to full fit view
		const flyFull = book.viewer.flyToFullView({ duration: 150 })
		book.steps(30)
		await flyFull

		// Calling flyToFullView again when already zoomed out resolves immediately
		await expect(book.viewer.flyToFullView()).resolves.toBeUndefined()

		// Fly to an explicit oblique cinematic pose
		const flyPose = book.viewer.flyToPose({ radiusScale: 0.85, phi: 1.15, theta: 0.15, duration: 150 })
		book.steps(20)
		await flyPose

		// Interrupting a flight with setCameraPose flushes waiting promises cleanly
		const interrupted = book.viewer.flyToPose({ phi: 1.4, duration: 800 })
		const restPose = book.viewer.getFullSpreadPose()
		if (!restPose) {
			throw new Error('expected rest pose')
		}
		book.viewer.setCameraPose(restPose)
		await expect(interrupted).resolves.toBeUndefined()

		// Stopped viewer resolves flights immediately and projectRect returns null
		book.destroy()
		expect(book.viewer.projectRect('p2', [0, 0, 1, 1])).toBeNull()
		await expect(book.viewer.flyToPose({ phi: 1.2 })).resolves.toBeUndefined()
		await expect(book.viewer.flyToFullView()).resolves.toBeUndefined()
	})
})

describe('BookViewer — cinematic controls, controller facade, and image hooks', () => {
	it('exposes the full Book3D.Controller facade and cinematic controls', async () => {
		const book = await mountBook({
			images: [bookImage('p0'), bookImage('p1'), bookImage('p2'), bookImage('p3'), bookImage('p4'), bookImage('p5')],
		})
		book.steps(30)

		const ctrl = book.viewer._createController()
		await ctrl.ready
		// 6 images = 3 leaves → 4 spreads (front cover, 2 open spreads, closed back cover)
		expect(ctrl.getPageCount()).toBe(4)
		expect(ctrl.getCurrentPage()).toBe(0)
		expect(ctrl.isZoomedIn()).toBe(false)

		// Cinematic setters + animated lighting cross-fade
		ctrl.setFlipSpeed(1.5)
		ctrl.setArcPeak(0.8)
		ctrl.setTiltShift(true, { focusCenter: 0.5, focusWidth: 0.3, blurRadius: 0.4, blurFalloff: 0.2 })
		ctrl.setCinematicDrift(true, { amplitudeTheta: 0.02, amplitudePhi: 0.01, speed: 0.5 })
		ctrl.setLighting('candlelight', { params: { intensity: 0.9 }, duration: 200 })
		book.steps(15)
		ctrl.setCinematicDrift(false)
		ctrl.setTiltShift(false)

		// Navigation via controller facade
		ctrl.nextPage({ flipSpeed: 2, arcPeak: 0.6 })
		book.steps(40)
		expect(ctrl.getCurrentPage()).toBe(1)

		ctrl.prevPage({ flipSpeed: 2 })
		book.steps(40)
		expect(ctrl.getCurrentPage()).toBe(0)

		const gotoPromise = ctrl.goto(1, { flipSpeed: 2 })
		book.steps(60)
		await gotoPromise
		expect(ctrl.getCurrentPage()).toBe(1)

		// Pose & projection methods through facade
		const spreadPose = ctrl.getFullSpreadPose()
		expect(spreadPose).not.toBeNull()
		const viewPose = ctrl.resolveViewPose('p2', [0.1, 0.1, 0.5, 0.5])
		if (!viewPose) {
			throw new Error('expected view pose')
		}
		expect(ctrl.projectRect('p2', [0.1, 0.1, 0.5, 0.5])).not.toBeNull()

		ctrl.setCameraPose(viewPose)
		book.steps(2)
		expect(ctrl.getCameraPose()?.radius).toBeCloseTo(viewPose.radius, 3)

		const flyV = ctrl.flyToView('p2', [0.2, 0.2, 0.3, 0.3], { duration: 0 })
		await flyV
		const flyP = ctrl.flyToPose({ phi: 1.2, duration: 0 })
		await flyP
		const flyF = ctrl.flyToFullView({ duration: 0 })
		await flyF

		book.destroy()
	})

	it('installs screen-to-texture and flight overrides in _hookImageBook3d', async () => {
		const book = await mountBook({
			images: [bookImage('p0'), bookImage('p1'), bookImage('p2'), bookImage('p3')],
			_startPageIdx: 2,
		})
		book.steps(15)

		const fakeImg = {
			id: 'p2',
			camera: {} as MicrioImage['camera'],
		} as unknown as MicrioImage

		book.viewer._hookImageBook3d(fakeImg)
		// Calling twice is idempotent
		book.viewer._hookImageBook3d(fakeImg)

		const {
			_getXYDirectOverride,
			_getCooDirectOverride,
			_flyToViewOverride,
			_flyToCooOverride,
			_flyToFullViewOverride,
		} = fakeImg.camera
		if (
			!_getXYDirectOverride ||
			!_getCooDirectOverride ||
			!_flyToViewOverride ||
			!_flyToCooOverride ||
			!_flyToFullViewOverride
		) {
			throw new Error('expected Book3D camera overrides')
		}

		// Project centre of p2 to screen, then invert via _getCooDirectOverride
		const xy = _getXYDirectOverride(0.5, 0.5)
		expect(xy[0]).toBeGreaterThan(0)
		expect(xy[1]).toBeGreaterThan(0)

		const coo = _getCooDirectOverride(xy[0], xy[1], false)
		expect(coo[0]).toBeGreaterThan(0.3)
		expect(coo[0]).toBeLessThan(0.7)
		expect(coo[1]).toBeGreaterThan(0.3)
		expect(coo[1]).toBeLessThan(0.7)
		expect(coo[2]).toBe(1)

		// noLimit=true returns unclamped value; off-book ray returns sentinel [-1, -1]
		const cooNoLimit = _getCooDirectOverride(xy[0], xy[1], true)
		expect(cooNoLimit[2]).toBe(1)
		const miss = _getCooDirectOverride(-500, -500)
		expect(miss[0]).toBe(-1)
		expect(miss[1]).toBe(-1)

		// Flight overrides delegate to BookViewer
		await _flyToViewOverride([0.2, 0.2, 0.4, 0.4], { duration: 0 })
		await _flyToCooOverride([0.5, 0.5], { duration: 0 })
		await _flyToFullViewOverride({ duration: 0 })

		book.destroy()
	})
})

describe('BookViewer — hardcover physics and WebGL context recovery', () => {
	it('flips hardcover boards and recovers from webglcontextlost/restored', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		const log = vi.spyOn(console, 'log').mockImplementation(() => {})

		const book = await mountBook({
			images: [bookImage('c0'), bookImage('c1'), bookImage('c2'), bookImage('c3'), bookImage('c4'), bookImage('c5')],
			_hardCover: true,
		})
		book.steps(10)

		// Open front hardcover and turn an interior page, then close back
		book.viewer._nextPage()
		book.steps(60)
		expect(book.viewer._getCurrentPage()).toBe(1)

		book.viewer._prevPage()
		book.steps(60)
		expect(book.viewer._getCurrentPage()).toBe(0)

		// WebGL context loss prevents default; restore rebuilds renderer state
		const lost = new Event('webglcontextlost', { cancelable: true })
		book.canvas.dispatchEvent(lost)
		expect(lost.defaultPrevented).toBe(true)
		expect(warn).toHaveBeenCalled()

		book.canvas.dispatchEvent(new Event('webglcontextrestored'))
		expect(log).toHaveBeenCalled()
		book.steps(5)

		// Visibility change when hidden resets lastTime cleanly
		Object.defineProperty(document, 'hidden', { configurable: true, value: true })
		document.dispatchEvent(new Event('visibilitychange'))
		Object.defineProperty(document, 'hidden', { configurable: true, value: false })

		book.destroy()
	})
})

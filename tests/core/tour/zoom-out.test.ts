import { describe, expect, it, vi } from 'vitest'
import { zoomOutBeforePageTransition } from '$tour/zoom-out'
import { OrbitCamera } from '$book/core/orbit-camera'
import type { HTMLMicrioElement } from '$core/element'
import type { Models } from '$types/models'

function makeTour(overrides: Partial<Models.ImageData.MarkerTour> = {}): Models.ImageData.MarkerTour {
	return {
		id: 't1',
		steps: ['m1,a', 'm2,b'],
		...overrides,
	}
}

describe('zoomOutBeforePageTransition', () => {
	it('is a no-op when zoomOutBeforeTransition is disabled', async () => {
		const zoomOut = vi.fn(() => Promise.resolve())
		const micrio = {
			gallery: {
				_willChangePage: () => true,
				_zoomOutCurrentPage: zoomOut,
			},
		} as unknown as HTMLMicrioElement

		await zoomOutBeforePageTransition(micrio, makeTour({ zoomOutBeforeTransition: false }), 'b')
		expect(zoomOut).not.toHaveBeenCalled()
	})

	it('zooms out the active gallery page when crossing to a different page', async () => {
		const zoomOut = vi.fn(() => Promise.resolve())
		const willChange = vi.fn(() => true)
		const micrio = {
			gallery: {
				_willChangePage: willChange,
				_zoomOutCurrentPage: zoomOut,
			},
		} as unknown as HTMLMicrioElement

		await zoomOutBeforePageTransition(micrio, makeTour({ zoomOutBeforeTransition: true }), 'b')
		expect(willChange).toHaveBeenCalledWith('b')
		expect(zoomOut).toHaveBeenCalledTimes(1)
	})

	it('skips zoom-out when staying on the same gallery page or spread', async () => {
		const zoomOut = vi.fn(() => Promise.resolve())
		const micrio = {
			gallery: {
				_willChangePage: () => false,
				_zoomOutCurrentPage: zoomOut,
			},
		} as unknown as HTMLMicrioElement

		await zoomOutBeforePageTransition(micrio, makeTour({ zoomOutBeforeTransition: true }), 'b')
		expect(zoomOut).not.toHaveBeenCalled()
	})

	it('zooms out standalone zoomed-in image before switching to a different image', async () => {
		const flyToFullView = vi.fn(() => Promise.resolve())
		const micrio = {
			$current: {
				id: 'a',
				camera: {
					isZoomedOut: () => false,
					flyToFullView,
				},
			},
		} as unknown as HTMLMicrioElement

		await zoomOutBeforePageTransition(micrio, makeTour({ zoomOutBeforeTransition: true }), 'b')
		expect(flyToFullView).toHaveBeenCalledTimes(1)
	})

	it('skips standalone zoom-out when already zoomed out or staying on same image', async () => {
		const flyToFullView = vi.fn(() => Promise.resolve())
		const micrio = {
			$current: {
				id: 'a',
				camera: {
					isZoomedOut: () => true,
					flyToFullView,
				},
			},
		} as unknown as HTMLMicrioElement

		await zoomOutBeforePageTransition(micrio, makeTour({ zoomOutBeforeTransition: true }), 'b')
		await zoomOutBeforePageTransition(micrio, makeTour({ zoomOutBeforeTransition: true }), 'a')
		expect(flyToFullView).not.toHaveBeenCalled()
	})
})

describe('OrbitCamera._resetZoom', () => {
	it('resets manual zoom and animates radius/target back to full book fit', () => {
		const cam = new OrbitCamera()
		cam._maxRadius = 3
		cam._radius = 1.2
		cam._manualZoomActive = true
		cam._target._set(0.4, 0, -0.3)
		cam._snap()

		cam._resetZoom(Math.PI * 0.42)
		expect(cam._manualZoomActive).toBe(false)
		expect(cam._isMoving()).toBe(true)

		for (let i = 0; i < 60; i++) {
			cam._update(1 / 30)
		}
		expect(cam._radius).toBeCloseTo(3, 2)
		expect(cam._target._x).toBeCloseTo(0, 2)
		expect(cam._target._z).toBeCloseTo(0, 2)
	})
})

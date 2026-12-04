import { afterEach, describe, expect, it } from 'vitest'
import type { Models } from '$types/models'
import { get } from '$core/store'
import { baseInfo, marker } from '../../fixtures/bundles'
import { mountViewer, waitFor, type Viewer } from '../../helpers/viewer'

const mounted: Viewer[] = []

afterEach(() => {
	for (const v of mounted.splice(0)) {
		v.destroy()
	}
})

function bundleItem(
	id: string,
	overrides: Partial<Models.ImageBundle.BundleImage> = {},
): Models.ImageBundle.BundleImage {
	return {
		id,
		info: baseInfo(id, { title: `Image ${id}` }),
		settings: {},
		data: {},
		...overrides,
	}
}

describe('HTMLMicrioElement.openGallery & Gallery controller APIs', () => {
	it('opens an in-memory switch gallery with pageOrder, synthesizes bundle markerTours, and navigates', async () => {
		const viewer = mountViewer({}, 'width: 800px; height: 600px; display: block;')
		mounted.push(viewer)

		// Empty items returns undefined
		expect(await viewer.el.openGallery([], { type: 'switch' })).toBeUndefined()

		const m1 = marker('og-m1', {
			i18n: { en: { title: 'Chapter One' } },
			view: [0.1, 0.1, 0.4, 0.4],
			data: { _meta: { gridView: true } },
			videoTour: { id: 'vt-m1', i18n: { en: { duration: 4 } } } as unknown as Models.ImageData.VideoTour,
		})
		const m2 = marker('og-m2', {
			view: [0.2, 0.2, 0.3, 0.3],
			i18n: {
				en: {
					title: '',
					audio: { src: 'x.mp3', duration: 3 } as unknown as Models.Assets.Audio,
				},
			},
		})

		const items: Models.ImageBundle.BundleImage[] = [
			bundleItem('ogA1', {
				data: {
					markers: [m1],
					markerTours: [
						{
							id: 'raw-tour',
							steps: ['og-m1', 'og-m2,ogB1', 'missing-marker,ogA1'],
							i18n: { en: { title: 'Raw Tour' } },
						},
						{
							id: 'empty-tour',
							steps: [],
							i18n: { en: { title: 'Empty' } },
						},
						{
							id: 'prebuilt-tour',
							steps: ['og-m1,ogA1'],
							stepInfo: [{ markerId: 'og-m1', micrioId: 'ogA1', duration: 2, chapter: 0 }],
							i18n: { en: { title: 'Prebuilt' } },
						},
					],
				},
			}),
			bundleItem('ogB1', { data: { markers: [m2] } }),
			bundleItem('ogC1'),
		]

		const gallery = await viewer.el.openGallery(items, {
			type: 'switch',
		})
		if (!gallery) {
			throw new Error('expected gallery')
		}
		expect(gallery.images.map((i) => i.id)).toEqual(['ogA1', 'ogB1', 'ogC1'])
		expect(gallery.getImage('ogA1')?.id).toBe('ogA1')
		expect(gallery.getImage('nope')).toBeUndefined()
		expect(gallery._getPageIndex('nope')).toBe(-1)

		// Raw marker tour had stepInfo synthesized with total duration = 4 + 3 = 7
		const rawTour = viewer.el.bundleTours?.find((t) => t.id === 'raw-tour')
		if (!rawTour?.stepInfo) {
			throw new Error('expected synthesized raw-tour')
		}
		expect(rawTour.stepInfo).toHaveLength(2)
		expect(rawTour.duration).toBe(7)
		expect(rawTour.stepInfo[0]?.gridView).toBe(true)

		// Navigation helpers next/prev & _openMarker on non-grid gallery
		gallery.next()
		gallery.prev()
		expect(gallery._openMarker('og-m1')).toBe(true)
		expect(gallery._openMarker('unknown-marker')).toBe(false)

		// Replacing an active gallery closes the prior gallery cleanly and opens a Grid gallery
		const gridGallery = await viewer.el.openGallery(
			[
				bundleItem('ogG1', { data: { markers: [marker('gm1', { i18n: { en: { title: 'Tile M1' } } })] } }),
				bundleItem('ogG2'),
			],
			{ type: 'grid', grid: { clickable: 'focus' } },
		)
		if (!gridGallery?.grid) {
			throw new Error('expected grid gallery')
		}
		const { grid } = gridGallery
		await waitFor(() => grid.currentImages.length === 2, 4000, 'grid gallery tiles')

		// Grid _openMarker focuses the owning tile and opens the marker
		expect(gridGallery._openMarker('gm1')).toBe(true)
		await waitFor(() => grid.$focussed?.id === 'ogG1', 4000, 'grid focus on ogG1')
		expect(gridGallery._willChangePage('ogG2')).toBe(true)
		expect(gridGallery._willChangePage('ogG1')).toBe(false)

		// Zoom in on focused tile and run _zoomOutCurrentPage
		const focused = grid.$focussed
		if (!focused) {
			throw new Error('expected focused tile')
		}
		focused.camera.setView([0.2, 0.2, 0.3, 0.3])
		await gridGallery._zoomOutCurrentPage()

		viewer.el.closeGallery()
		expect(viewer.el.gallery).toBeUndefined()
	})

	it('updates 360 space rotationY and bumps waypoint revision via setSpaceData and refreshWaypoints', async () => {
		const viewer = mountViewer({}, 'width: 800px; height: 600px; display: block;')
		mounted.push(viewer)

		const info360 = baseInfo('sp360a', { is360: true })
		const img = await viewer.el.open({ id: 'sp360a', info: info360, settings: {} })
		if (!img) {
			throw new Error('expected 360 image')
		}
		const mutableEl = viewer.el as unknown as { muted: boolean }
		expect(mutableEl.muted).toBe(false)
		mutableEl.muted = true
		expect(mutableEl.muted).toBe(true)
		mutableEl.muted = false
		expect(mutableEl.muted).toBe(false)

		const revBefore = get(viewer.el._spaceRevision)
		viewer.el.setSpaceData({
			id: 'space-1',
			images: [{ id: 'sp360a', rotationY: 1.5, coords: { x: 0, y: 0, z: 0 } }],
			links: [],
		} as unknown as Models.Spaces.Space)

		expect(img.camera.rotationY).toBe(1.5)
		expect(get(viewer.el._spaceRevision)).toBe(revBefore + 1)

		// Observed attributes: data-limited toggles canvas limit and RTL lang sets dir="rtl"
		viewer.el.dataset.limited = 'true'
		expect(img.canvas?._limited).toBe(true)
		viewer.el.setAttribute('lang', 'ar')
		expect(viewer.el.getAttribute('dir')).toBe('rtl')
		viewer.el.setAttribute('lang', 'en')
		expect(viewer.el.hasAttribute('dir')).toBe(false)
	})
})

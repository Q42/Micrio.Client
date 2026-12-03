import { afterEach, describe, expect, it, vi } from 'vitest'
import { restoreArchiveXhr } from '../../fixtures/grid'
import { albumOf, awaitAlbum, destroyAlbums, mountAlbum, press, scrubberTicks } from '../../fixtures/albums'
import type { AlbumOptions, OpenAlbum } from '../../fixtures/albums'
import { marker } from '../../fixtures/bundles'
import { markerTour } from '../../fixtures/tours'
import { waitFor } from '../../helpers/viewer'

/**
 * The switch album: every image embedded on the shared virtual canvas, placed
 * by `fitArea` (contain) into its spread slot, with the album API and keyboard
 * driving the active embed.
 */

afterEach(() => {
	destroyAlbums()
	restoreArchiveXhr()
})

async function openSwitch(count: number, opts: AlbumOptions = {}): Promise<OpenAlbum> {
	const mounted = mountAlbum({ ...opts, type: 'switch', count })
	return await awaitAlbum(mounted)
}

describe('switch album — layout', () => {
	it('opens on a virtual parent with all images embedded', async () => {
		const { viewer, ids } = await openSwitch(3)
		const { gallery } = viewer.el
		expect(gallery?._config.type).toBe('switch')
		expect(viewer.el.$current?.id).toBe('')
		expect(albumOf(viewer.el)?.numPages).toBe(3)
		expect(gallery?._images.map((i) => i.id)).toEqual(ids)
		expect(scrubberTicks(viewer.el)).toHaveLength(3)
		// The active embed is the first page's image
		expect(viewer.el.$current?.canvas?._activeImageIdx).toBe(0)
	})

	it('binds each child camera to the parent canvas so markers remap through its slot area', async () => {
		const { viewer } = await openSwitch(3)
		const { $current: parent } = viewer.el
		const { gallery } = viewer.el
		expect(parent?.camera).toBeDefined()
		for (const image of gallery?._images ?? []) {
			expect(image.camera).toBeDefined()
			expect(image.opts.isEmbed).toBe(true)
			expect(image.opts.useParentCamera).toBe(true)
		}
	})

	it('fits each image into the container while keeping its aspect', async () => {
		// The container is sized to the largest image (512x512), so a 512x256
		// image is letterboxed instead of stretched
		const { viewer } = await openSwitch(3, {
			index: (_id, i) => ({ width: 512, height: [256, 512, 256][i] }),
		})
		const areas = (viewer.el.gallery?._images ?? []).map((i) => i.opts.area)
		expect(areas[0]).toEqual([0, 0.25, 1, 0.5])
		expect(areas[1]).toEqual([0, 0, 1, 1])
		expect(areas[2]).toEqual([0, 0.25, 1, 0.5])
	})

	it('lays a spread out as a left and a right page', async () => {
		const { viewer } = await openSwitch(2, { isSpreads: true, coverPages: 0 })
		const [left, right] = viewer.el.gallery?._images ?? []
		// The left page ends on the centre line, the right one starts there
		expect(left?.opts.area?.[0]).toBeCloseTo(0, 6)
		expect((left?.opts.area?.[0] ?? 0) + (left?.opts.area?.[2] ?? 0)).toBeCloseTo(0.5, 6)
		expect(right?.opts.area?.[0]).toBeCloseTo(0.5, 6)
		expect(right?.opts.area?.[2]).toBeCloseTo(0.5, 6)
	})

	it('centres a lone cover and the last unpaired page', async () => {
		// 4 images, one cover: [0], [1,2], [3] — both single pages are centred
		const { viewer } = await openSwitch(4, { isSpreads: true, coverPages: 1 })
		const { gallery } = viewer.el
		expect(gallery?._getPageLayout().pages).toEqual([[0], [1, 2], [3]])
		expect(gallery?._images[0]?.opts.area).toEqual([0.25, 0, 0.5, 1])
		expect(gallery?._images[3]?.opts.area).toEqual([0.25, 0, 0.5, 1])
	})
})

describe('switch album — navigation', () => {
	it('switches the active embed through the album API', async () => {
		const { viewer } = await openSwitch(3)
		const album = albumOf(viewer.el)
		if (!album) {
			throw new Error('no album')
		}

		await album.goto(2)
		expect(album.currentIndex).toBe(2)
		expect(viewer.el.$current?.canvas?._activeImageIdx).toBe(2)

		album.prev()
		await waitFor(() => album.currentIndex === 1, 4000, 'the second page')
		expect(viewer.el.$current?.canvas?._activeImageIdx).toBe(1)

		album.next()
		await waitFor(() => album.currentIndex === 2, 4000, 'the third page')
	})

	it('moves to the first image of a spread page', async () => {
		const { viewer } = await openSwitch(4, { isSpreads: true, coverPages: 1 })
		const album = albumOf(viewer.el)
		if (!album) {
			throw new Error('no album')
		}

		await album.goto(1)
		expect(album.currentIndex).toBe(1)
		// The spread page [1,2] activates its first image
		expect(viewer.el.$current?.canvas?._activeImageIdx).toBe(1)

		// Navigating to the image index on the same page is a no-op for the page
		const image = await album.goto(2)
		expect(image?.id).toBe(viewer.el.gallery?._images[2]?.id)
		expect(album.currentIndex).toBe(1)
	})

	it('reports both page ids for a spread', async () => {
		const mounted = mountAlbum({ type: 'switch', count: 3, isSpreads: true, coverPages: 1 })
		const shown: string[][] = []
		mounted.viewer.el.addEventListener('gallery-show', (e) => {
			if (e instanceof CustomEvent) {
				shown.push(e.detail as string[])
			}
		})
		const { viewer, ids } = await awaitAlbum(mounted)

		expect(shown.at(-1)).toEqual([ids[0]])
		albumOf(viewer.el)?.next()
		await waitFor(() => albumOf(viewer.el)?.currentIndex === 1, 4000, 'the spread page')
		expect(shown.at(-1)).toEqual([ids[1], ids[2]])
	})

	it('navigates with the keyboard', async () => {
		const { viewer } = await openSwitch(3)
		const album = albumOf(viewer.el)
		if (!album) {
			throw new Error('no album')
		}

		press('ArrowRight')
		await waitFor(() => album.currentIndex === 1, 4000, 'the second page')
		press('End')
		await waitFor(() => album.currentIndex === 2, 4000, 'the last page')
		press('Home')
		await waitFor(() => album.currentIndex === 0, 4000, 'the first page')
	})

	it('renders markers on switch pages and zooms out before transitioning when zoomOutBeforeTransition is set', async () => {
		const { viewer, ids } = await openSwitch(3, { isSpreads: true, coverPages: 1 })
		const { gallery } = viewer.el
		const parent = viewer.el.$current
		if (!gallery || !parent) {
			throw new Error('no gallery')
		}

		// Attach markers to page 0 (cover) and spread pages 1 & 2
		gallery._images[0]?.data.set({
			markers: [marker('m0', { x: 0.4, y: 0.4, view: [0.2, 0.2, 0.4, 0.4] })],
		})
		gallery._images[1]?.data.set({
			markers: [marker('m1', { x: 0.5, y: 0.5, view: [0.25, 0.25, 0.4, 0.4] })],
		})
		gallery._images[2]?.data.set({
			markers: [marker('m2', { x: 0.6, y: 0.5, view: [0.3, 0.3, 0.4, 0.4] })],
		})

		await waitFor(() => viewer.el.querySelectorAll('micrio-marker').length > 0, 4000, 'switch page marker')

		const flyFullSpy = vi.spyOn(parent.camera, 'flyToFullView')
		const tour = markerTour({
			zoomOutBeforeTransition: true,
			steps: [`m0,${ids[0]}`, `m1,${ids[1]}`, `m2,${ids[2]}`],
			stepInfo: [
				{ markerId: 'm0', micrioId: ids[0] ?? '', duration: 0 },
				{ markerId: 'm1', micrioId: ids[1] ?? '', duration: 0 },
				{ markerId: 'm2', micrioId: ids[2] ?? '', duration: 0 },
			],
		})
		viewer.el.state.tour.set(tour)
		await waitFor(() => viewer.el.querySelector('micrio-tour') !== null, 4000, 'tour UI')

		// Zoom in on page 0 so the camera is not zoomed out
		parent.camera.setView([0.2, 0.2, 0.3, 0.3])
		await waitFor(() => !parent.camera.isZoomedOut(), 4000, 'zoomed in on page 0')

		// Advancing from page 0 -> page 1 (spread [1,2]) zooms out first before switching
		tour.next?.()
		await waitFor(() => albumOf(viewer.el)?.currentIndex === 1, 6000, 'spread page 1')
		expect(flyFullSpy).toHaveBeenCalledTimes(1)

		// Advancing from image 1 -> image 2 (same spread!) must NOT zoom out
		parent.camera.setView([0.1, 0.2, 0.3, 0.3])
		await waitFor(() => !parent.camera.isZoomedOut(), 4000, 'zoomed in on left half')
		tour.next?.()
		await waitFor(() => tour.currentStep === 2, 4000, 'step 2')
		expect(flyFullSpy).toHaveBeenCalledTimes(1)
	})
})

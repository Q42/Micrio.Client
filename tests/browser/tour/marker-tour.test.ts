import { describe, expect, it } from 'vitest'
import { get } from '$core/store'
import { marker } from '../../fixtures/bundles'
import { markerBundle, openMarkers, waitForPopup } from '../../fixtures/markers'
import { markerTour, tourBundle, videoTour } from '../../fixtures/tours'
import { mockJson } from '../../helpers/network'
import { mountTour, settle } from '../../helpers/tour'
import { waitFor } from '../../helpers/viewer'

/** The `<micrio-tour>` UI is created by the layout once the tour store is set. */
const tourEl = (viewer: Awaited<ReturnType<typeof mountTour>>) => viewer.el.querySelector('micrio-tour')

/** The real `<button>` a `<micrio-button>` renders, typed so `disabled` is readable. */
const button = (root: Element | null | undefined, selector: string): HTMLButtonElement | null =>
	root?.querySelector<HTMLButtonElement>(selector) ?? null

describe('marker tour UI', () => {
	it('renders the step controls once the tour starts', async () => {
		const tour = markerTour({ steps: ['m1', 'm2', 'm3'] })
		const viewer = await mountTour(tourBundle({ markerTours: [tour] }))
		viewer.el.state.tour.set(tour)
		await settle()

		const el = tourEl(viewer)
		expect(el).not.toBeNull()
		const aside = el?.querySelector('aside.marker-tour')
		expect(aside).not.toBeNull()
		expect(aside?.querySelectorAll('micrio-button').length).toBeGreaterThanOrEqual(3)
		viewer.destroy()
	})

	it('shows the 1-based step counter and disables the ends', async () => {
		const tour = markerTour({ steps: ['m1', 'm2', 'm3'] })
		const viewer = await mountTour(tourBundle({ markerTours: [tour] }))
		viewer.el.state.tour.set(tour)
		await settle()

		const aside = tourEl(viewer)?.querySelector('aside.marker-tour')
		expect(aside?.querySelector('span')?.textContent).toBe('1 / 3')

		const prev = button(aside, 'micrio-button.prev button')
		const next = button(aside, 'micrio-button.next button')
		expect(prev?.disabled).toBe(true)
		expect(next?.disabled).toBe(false)
		viewer.destroy()
	})

	it('advances and rewinds through the steps', async () => {
		const tour = markerTour({ steps: ['m1', 'm2', 'm3'] })
		const viewer = await mountTour(tourBundle({ markerTours: [tour] }))
		viewer.el.state.tour.set(tour)
		await settle()

		const counter = () => tourEl(viewer)?.querySelector('aside.marker-tour span')?.textContent
		const click = async (selector: string) => {
			button(tourEl(viewer), selector)?.click()
			await settle(3)
		}

		await click('micrio-button.next button')
		expect(counter()).toBe('2 / 3')
		expect(tour.currentStep).toBe(1)
		// The step's marker is the active one
		await waitFor(() => viewer.el.$current?.state.$marker?.id === 'm2', 4000, 'step 2 marker')

		await click('micrio-button.prev button')
		expect(counter()).toBe('1 / 3')
		expect(tour.currentStep).toBe(0)
		await waitFor(() => viewer.el.$current?.state.$marker?.id === 'm1', 4000, 'step 1 marker')
		viewer.destroy()
	})

	it('does not advance past the last step', async () => {
		const tour = markerTour({ steps: ['m1', 'm2'] })
		const viewer = await mountTour(tourBundle({ markerTours: [tour] }))
		viewer.el.state.tour.set(tour)
		await settle()

		tour.next?.()
		await settle(3)
		expect(tour.currentStep).toBe(1)
		const next = button(tourEl(viewer), 'micrio-button.next button')
		expect(next?.disabled).toBe(true)

		tour.next?.()
		await settle(2)
		expect(tour.currentStep).toBe(1)
		viewer.destroy()
	})

	it('does not rewind before the first step', async () => {
		const tour = markerTour({ steps: ['m1', 'm2'] })
		const viewer = await mountTour(tourBundle({ markerTours: [tour] }))
		viewer.el.state.tour.set(tour)
		await settle()

		tour.prev?.()
		await settle(2)
		expect(tour.currentStep).toBe(0)
		viewer.destroy()
	})

	it('honours initialStep when the tour starts', async () => {
		const tour = markerTour({ steps: ['m1', 'm2', 'm3'], initialStep: 2 })
		const viewer = await mountTour(tourBundle({ markerTours: [tour] }))
		viewer.el.state.tour.set(tour)
		await settle()

		expect(tour.currentStep).toBe(2)
		expect(tourEl(viewer)?.querySelector('aside.marker-tour span')?.textContent).toBe('3 / 3')
		viewer.destroy()
	})
})

describe('marker tour step transitions', () => {
	it('dismisses a linked step popup before moving to the next step', async () => {
		const target = markerBundle({ markers: [marker('t1')] })
		const main = markerBundle({
			markers: [marker('m1', { data: { micrioLink: { id: target.id } } }), marker('m2')],
			markerTours: [markerTour({ steps: ['m1', 'm2'] })],
		})
		mockJson(/bundle\.json/, { images: [main.bundle, target.bundle] })

		const opened = await openMarkers(main, { byId: true })
		const tour = main.markerTours[0]
		if (!tour) {
			throw new Error('missing marker tour')
		}
		opened.viewer.el.state.tour.set(tour)

		// The step's marker follows its link and leaves its popup on the linked image
		await waitFor(() => opened.viewer.el.$current?.id === target.id, 8000, 'the linked image')
		await waitForPopup(opened.viewer.el, 8000)

		tour.next?.()
		// The linked image has not been left yet, but the previous step's popup must be gone
		expect(get(opened.viewer.el.state.popup)).toBeUndefined()

		await waitFor(() => opened.viewer.el.$current?.id === main.id, 8000, 'the tour image')
		await waitFor(() => opened.viewer.el.$current?.state.$marker?.id === main.mid('m2'), 8000, 'step 2 marker')
		await waitForPopup(opened.viewer.el, 8000)
		opened.viewer.destroy()
	})

	it('opens the next popup when advancing from a popover step', async () => {
		const tour = markerTour({ steps: ['m1', 'm2'] })
		const bundle = tourBundle({
			markers: [marker('m1', { popupType: 'popover' }), marker('m2')],
			markerTours: [tour],
		})
		const viewer = await mountTour(bundle)
		viewer.el.state.tour.set(tour)
		await waitFor(
			() => viewer.el.querySelector<HTMLDialogElement>('micrio-popover dialog')?.open === true,
			4000,
			'step 1 popover',
		)

		viewer.el.querySelector<HTMLButtonElement>('micrio-popover dialog aside micrio-button.next button')?.click()
		await waitFor(() => get(viewer.el.state.popup)?.id === 'm2', 6000, 'step 2 popup')
		expect(viewer.el.$current?.state.$marker?.id).toBe('m2')
		viewer.destroy()
	})
})

describe('marker tour navigation from the markers', () => {
	it('follows a marker that belongs to the tour', async () => {
		const tour = markerTour({ steps: ['m1', 'm2', 'm3'] })
		const viewer = await mountTour(tourBundle({ markerTours: [tour] }))
		viewer.el.state.tour.set(tour)
		await waitFor(() => viewer.el.$current?.state.$marker?.id === 'm1', 4000, 'tour opens step 1')

		// Opening the third step's marker from outside the UI must move the tour to it
		viewer.el.$current?.state.marker.set('m3')
		await waitFor(() => tour.currentStep === 2, 4000, 'tour follows the marker')
		expect(tourEl(viewer)?.querySelector('aside.marker-tour span')?.textContent).toBe('3 / 3')
		viewer.destroy()
	})
})

/**
 * `_markers.tourControlsInPopup` moves the tour's aside out of `<micrio-tour>`
 * and into the marker popup, so the prev/next buttons sit next to the step's
 * content. The element that is empty in that mode is the tour element itself —
 * the controls live in the popup.
 */
describe('marker tour controls in the popup', () => {
	it('renders the step controls inside the popup when the setting is on', async () => {
		const tour = markerTour({ steps: ['m1', 'm2'] })
		const bundle = tourBundle({ markerTours: [tour], settings: { _markers: { tourControlsInPopup: true } } })
		const viewer = await mountTour(bundle)
		viewer.el.state.tour.set(tour)
		await waitFor(
			() => viewer.el.querySelector('micrio-marker-popup aside.marker-tour') !== null,
			4000,
			'popup tour controls',
		)

		const popupAside = viewer.el.querySelector('micrio-marker-popup aside.marker-tour')
		expect(popupAside).not.toBeNull()
		expect(popupAside?.querySelectorAll('micrio-button').length).toBeGreaterThanOrEqual(3)
		expect(button(popupAside, 'micrio-button.prev button')).not.toBeNull()
		expect(button(popupAside, 'micrio-button.next button')).not.toBeNull()
		// The popup mode puts the close button first, before the step buttons
		expect(popupAside?.firstElementChild?.classList.contains('close')).toBe(true)
		// and the tour element itself keeps no controls
		expect(tourEl(viewer)?.querySelector('aside.marker-tour')).toBeNull()
		viewer.destroy()
	})

	it('does not leave a stale aside behind when the tour moves to another step', async () => {
		const tour = markerTour({ steps: ['m1', 'm2'] })
		const bundle = tourBundle({ markerTours: [tour], settings: { _markers: { tourControlsInPopup: true } } })
		const viewer = await mountTour(bundle)
		viewer.el.state.tour.set(tour)
		await waitFor(() => viewer.el.querySelector('micrio-marker-popup aside.marker-tour') !== null, 4000, 'tour aside')

		tour.next?.()
		await waitFor(() => viewer.el.$current?.state.$marker?.id === 'm2', 4000, 'step 2 marker')
		const asides = viewer.el.querySelectorAll('micrio-marker-popup aside.marker-tour')
		expect(asides).toHaveLength(1)
		expect(asides[0]?.querySelector('span')?.textContent).toBe('2 / 2')
		viewer.destroy()
	})

	it('keeps the controls inside the tour element without the setting', async () => {
		const tour = markerTour({ steps: ['m1', 'm2'] })
		const viewer = await mountTour(tourBundle({ markerTours: [tour] }))
		viewer.el.state.tour.set(tour)
		await settle(3)

		expect(tourEl(viewer)?.querySelector('aside.marker-tour')).not.toBeNull()
		expect(viewer.el.querySelector('micrio-marker-popup aside.marker-tour')).toBeNull()
		viewer.destroy()
	})

	/**
	 * The setting is read from the tour state, but the popup can already be open
	 * when a tour starts on the marker it shows — that popup is not recreated, so
	 * nothing would re-render it into the controls layout unless it watches the
	 * tour state itself.
	 */
	it('moves the controls in when a tour starts on the marker whose popup is open', async () => {
		const tour = markerTour({ steps: ['m3', 'm1'] })
		const bundle = tourBundle({ markerTours: [tour], settings: { _markers: { tourControlsInPopup: true } } })
		const viewer = await mountTour(bundle)

		viewer.el.$current?.state.marker.set('m3')
		await waitFor(() => viewer.el.$current?.state.$marker?.id === 'm3', 4000, 'popup marker')
		await waitFor(() => viewer.el.querySelector('micrio-marker-popup') !== null, 4000, 'marker popup')
		expect(viewer.el.querySelector('micrio-marker-popup aside.marker-tour')).toBeNull()

		viewer.el.state.tour.set(tour)
		await waitFor(
			() => viewer.el.querySelector('micrio-marker-popup aside.marker-tour') !== null,
			4000,
			'popup tour controls',
		)
		expect(viewer.el.querySelectorAll('micrio-marker-popup aside.marker-tour')).toHaveLength(1)
		viewer.destroy()
	})
})

describe('marker tour closing', () => {
	it('stops the tour and clears the active step marker', async () => {
		const tour = markerTour({ steps: ['m1', 'm2'] })
		const viewer = await mountTour(tourBundle({ markerTours: [tour] }))
		viewer.el.state.tour.set(tour)
		await settle(3)
		await waitFor(() => viewer.el.$current?.state.$marker?.id === 'm1', 4000, 'step 1 marker')

		button(tourEl(viewer), 'micrio-button.close button')?.click()
		await settle(3)

		expect(get(viewer.el.state.tour)).toBeUndefined()
		await waitFor(() => viewer.el.$current?.state.$marker === undefined, 4000, 'marker cleared')
		viewer.destroy()
	})

	it('omits the close button for a tour that cannot be closed', async () => {
		const tour = markerTour({ steps: ['m1', 'm2'], cannotClose: true })
		const viewer = await mountTour(tourBundle({ markerTours: [tour] }))
		viewer.el.state.tour.set(tour)
		await settle()

		const aside = tourEl(viewer)?.querySelector('aside.marker-tour')
		expect(aside?.querySelector('micrio-button.close')).toBeNull()
		viewer.destroy()
	})
})

describe('marker tour video-tour steps', () => {
	it('keeps data-video-tour-active set across cross-image video-tour steps and clears it on a plain step or close', async () => {
		const vt1 = videoTour({ duration: 10 })
		const vt2 = videoTour({ duration: 10 })
		const main = markerBundle({
			markers: [marker('m1', { videoTour: vt1 }), marker('m2')],
		})
		const second = markerBundle({
			markers: [marker('s1', { videoTour: vt2 })],
		})
		const tour = markerTour({
			steps: [`${main.mid('m1')},${main.id}`, `${second.mid('s1')},${second.id}`, `${main.mid('m2')},${main.id}`],
			stepInfo: [
				{ markerId: main.mid('m1'), micrioId: main.id, duration: 10 },
				{ markerId: second.mid('s1'), micrioId: second.id, duration: 10 },
				{ markerId: main.mid('m2'), micrioId: main.id, duration: 0 },
			],
		})
		if (main.bundle.data) {
			main.bundle.data.markerTours = [tour]
		}
		mockJson(/bundle\.json/, { images: [main.bundle, second.bundle] })

		const opened = await openMarkers(main)
		const { el } = opened.viewer
		el.state.tour.set(tour)
		await waitFor(() => el.querySelector('micrio-tour') !== null, 4000, 'tour mounted')
		expect(el.dataset.videoTourActive).toBe('')

		// Watch the attribute across the cross-image step switch: it must never drop between two video-tour steps.
		let dropped = false
		const observer = new MutationObserver(() => {
			if (!('videoTourActive' in el.dataset)) {
				dropped = true
			}
		})
		observer.observe(el, { attributes: true, attributeFilter: ['data-video-tour-active'] })

		tour.next?.()
		await waitFor(() => el.$current?.id === second.id, 8000, 'second image')
		await waitFor(() => el.$current?.state.$marker?.id === second.mid('s1'), 8000, 'step 2 marker')
		await settle(4)
		observer.disconnect()

		expect(dropped).toBe(false)
		expect(el.dataset.videoTourActive).toBe('')

		// Stepping onto a plain marker step (no videoTour) clears the flag once the outgoing popup tears down.
		tour.next?.()
		await waitFor(() => el.$current?.id === main.id, 8000, 'return to main image')
		await waitFor(() => el.dataset.videoTourActive === undefined, 4000, 'videoTourActive cleared on plain step')

		// Stepping back to a video-tour step sets it again, and closing the tour clears it cleanly.
		tour.prev?.()
		await waitFor(() => el.$current?.id === second.id, 8000, 'back to second image')
		expect(el.dataset.videoTourActive).toBe('')

		el.state.tour.set(undefined)
		await waitFor(() => el.dataset.videoTourActive === undefined, 4000, 'videoTourActive cleared on tour close')
		opened.viewer.destroy()
	})
})

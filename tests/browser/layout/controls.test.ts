import { describe, expect, it } from 'vitest'
import { markerTour, openUi, uiBundle } from '../../fixtures/ui'
import { settle } from '../../helpers/tour'
import { waitFor } from '../../helpers/viewer'

/**
 * `<micrio-controls>` builds itself from the current image's settings — the language
 * switcher, social sharing and fullscreen come from `readInfo`, which is only reachable
 * through the settings subscription the `current` store re-establishes per image.
 */

/** The controls' language menu, which only exists while the image offers a culture switch. */
const langMenu = (el: Element) => el.querySelector('micrio-controls menu')

describe('controls — image settings', () => {
	it("follows the new image's settings while a marker tour is running", async () => {
		const first = uiBundle({ revision: { en: 1, nl: 1 } })
		const { viewer } = await openUi(first)
		await waitFor(() => langMenu(viewer.el) !== null, 4000, 'the language menu')

		// A tour that keeps a step on this image; the marker id resolves to nothing, so the
		// only thing it changes is that a marker tour is running.
		viewer.el.state.tour.set(markerTour(['ghost']))
		await settle(2)

		// A marker tour used to skip the new image's settings subscription entirely, so the
		// controls kept the *previous* image's culture switch.
		const second = uiBundle({ revision: { en: 1, nl: 1 }, settings: { ui: { controls: { cultureSwitch: false } } } })
		await viewer.open(second.bundle)
		await waitFor(() => langMenu(viewer.el) === null, 4000, 'the language menu to go')
		viewer.destroy()
	})

	it('keeps zoom controls and minimap hidden during a mobile marker tour even without a popup', async () => {
		const bundle = uiBundle({
			settings: { minimap: true, thumbSrc: 'https://example.test/thumb.jpg', fullscreen: true },
		})
		const { viewer } = await openUi(bundle)
		await waitFor(() => viewer.el.querySelector('micrio-zoom-buttons') !== null, 4000, 'zoom buttons')
		await waitFor(() => viewer.el.querySelector('micrio-minimap') !== null, 4000, 'minimap')

		viewer.el.canvas.isMobile.set(true)
		viewer.el.state.tour.set(markerTour(['ghost']))

		// While the tour is active (including during the flight between steps when `state.popup`
		// is cleared), zoom controls and minimap stay hidden on mobile instead of flickering in.
		await waitFor(() => viewer.el.querySelector('micrio-zoom-buttons') === null, 4000, 'zoom buttons hidden')
		await waitFor(() => viewer.el.querySelector('micrio-minimap') === null, 4000, 'minimap hidden')
		expect(viewer.el.querySelector('micrio-controls micrio-fullscreen')).not.toBeNull()

		viewer.el.state.tour.set(undefined)
		await waitFor(() => viewer.el.querySelector('micrio-zoom-buttons') !== null, 4000, 'zoom buttons restored')
		await waitFor(() => viewer.el.querySelector('micrio-minimap') !== null, 4000, 'minimap restored')
		viewer.destroy()
	})
})

import type { HTMLMicrioElement } from '$core/element'
import type { Models } from '$types/models'

/**
 * When a marker tour enables `zoomOutBeforeTransition` and the upcoming step
 * crosses to a different page/image, smoothly zooms the currently displayed
 * page/image out to its full view before the page transition runs.
 * @internal
 */
export async function zoomOutBeforePageTransition(
	micrio: HTMLMicrioElement,
	tour: Models.ImageData.MarkerTour | undefined,
	targetImageId: string | undefined,
): Promise<void> {
	if (!tour?.zoomOutBeforeTransition || !targetImageId) {
		return
	}
	if (micrio.gallery) {
		if (!micrio.gallery._willChangePage(targetImageId)) {
			return
		}
		await micrio.gallery._zoomOutCurrentPage().catch(() => {})
		return
	}
	const current = micrio.$current
	if (current && current.id !== targetImageId && !current.camera.isZoomedOut()) {
		await current.camera.flyToFullView().catch(() => {})
	}
}

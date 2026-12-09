import { afterEach, describe, expect, it, vi } from 'vitest'
import { get } from '$core/store'
import { archive } from '$utils/archive'
import { makeMdp, restoreArchiveXhr, stubArchiveXhr } from '../../fixtures/grid'
import { destroyOmni, omniFixture, openOmni } from '../../fixtures/omni'
import type { OpenOmni } from '../../fixtures/omni'
import type { Viewer } from '../../helpers/viewer'
import { mountViewer, waitFor } from '../../helpers/viewer'
import { settle } from '../../helpers/tour'

/**
 * Omni (3D rotatable object) viewing: the frame strip the UI builds, the dial,
 * the layer menu and the swipe gesture, plus what teardown resets.
 *
 * The suite stubs every `.css` import, so a component has **no box**: the dial's
 * `getBoundingClientRect` and `offsetWidth` are zero until a test gives it an inline `display`
 * and width. A `micrio-dial` also only writes its rotation offset while it is connected *and*
 * measurable, so `_setProps` has to be re-applied after sizing it — that is what `sizeDial`
 * below does, and why the offset assertions call it first.
 */

const extraViewers: Viewer[] = []

afterEach(() => {
	destroyOmni()
	for (const viewer of extraViewers.splice(0)) {
		viewer.destroy()
	}
	restoreArchiveXhr()
})

/**
 * Presses ArrowLeft and reports how many camera pans the key produced.
 *
 * The observable is the pan the keyboard handler would ask for: with `noKeys` there is no
 * handler to ask for one. Assumes the viewer was mounted alone — keyboard hooks live on
 * `document`, so a viewer left mounted by an earlier case answers the same keydown.
 */
async function pansOnArrowLeft(omni: OpenOmni): Promise<number> {
	const { camera } = omni.image
	const calls: unknown[] = []
	const original = camera.pan.bind(camera)
	camera.pan = (...args: Parameters<typeof original>) => {
		calls.push(args)
		original(...args)
	}
	omni.viewer.el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }))
	await settle(2)
	return calls.length
}

/** The dial and canvas drags capture the pointer, which a synthetic event cannot do. */
function stubCapture(viewer: Viewer): void {
	viewer.el.setPointerCapture = () => {}
	viewer.el.releasePointerCapture = () => {}
}

/**
 * Gives the dial a measurable width, so its rotation offset is observable, and
 * re-applies its props.
 *
 * The dial writes its offset from `offsetWidth`, and `createElement` sets props
 * *before* appending the element — so its initial rotation is only written once
 * it is connected and has a width.
 */
function sizeDial(omni: OpenOmni, width = 200): HTMLElement {
	const { dial } = omni
	if (!dial) {
		throw new Error('no dial')
	}
	dial.style.display = 'block'
	dial.style.width = `${width}px`
	;(dial as unknown as { _setProps?: (props: object) => void })._setProps?.({})
	return dial
}

function dialOffset(dial: HTMLElement): number {
	return Number.parseFloat(dial.style.getPropertyValue('--micrio-dial-offset'))
}

describe('omni — setup', () => {
	it('marks the image as omni and builds one engine frame per rotation frame', async () => {
		const omni = await openOmni({ frames: 24 })
		expect(omni.image._isOmni).toBe(true)
		expect(omni.image.$settings.omni?.frames).toBe(24)
		expect(omni.dial).not.toBeNull()
		// One embedded frame per rotation frame, with the first active
		expect(omni.image.canvas?.images).toHaveLength(24)
		expect(omni.image.canvas?._activeImageIdx).toBe(0)
		expect(omni.omni.currentIndex).toBe(0)
	})

	it('applies the omni camera settings to the canvas', async () => {
		const omni = await openOmni({ frames: 12, distance: 4, fieldOfView: 0.7, verticalAngle: 0.2, offsetX: 0.1 })
		const { canvas } = omni.image
		// The distance is negated: the camera sits in front of the object
		expect(canvas?._omniDistance).toBe(-4)
		expect(canvas?._omniFieldOfView).toBeCloseTo(0.7, 6)
		expect(canvas?._omniVerticalAngle).toBeCloseTo(0.2, 6)
		expect(canvas?._omniOffsetX).toBeCloseTo(0.1, 6)
	})

	it('hooks the swipe engine flags while the omni UI is live', async () => {
		const omni = await openOmni({ frames: 12 })
		expect(omni.viewer.el._engine._noPinchPan).toBe(true)
		expect(omni.viewer.el._engine._isSwipe).toBe(true)
	})

	it('projects an object coordinate onto the screen', async () => {
		// `getOmniXY` returns [x, y, scale, depth, w]; the object centre must project
		// to finite numbers (the marker layer positions from the same call)
		const omni = await openOmni({ frames: 12, distance: 4 })
		const xy = omni.image.camera.getOmniXY(0, 0, 0)
		expect(xy).toHaveLength(5)
		expect(Number.isFinite(xy[0])).toBe(true)
		expect(Number.isFinite(xy[1])).toBe(true)
	})

	it('builds the dial even when the bundle is older than v5', async () => {
		// `setup` only awaits the archive load for a v5+ bundle; the dial is built either way
		const omni = await openOmni({ frames: 12, version: '4.0' })
		expect(omni.dial).not.toBeNull()
		expect(omni.image.omni).toBe(omni.omni)
	})

	it('sets up omni from a bundle opened as an object', async () => {
		// `setup` reads the image (info + settings) itself, so the object path works
		// too — the archive load it awaits still needs the XHR stub
		const fixture = omniFixture({ frames: 12 })
		archive.db.clear()
		stubArchiveXhr(fixture.mdp)
		const viewer = mountViewer()
		extraViewers.push(viewer)
		await viewer.open(fixture.image)

		const image = viewer.el.$current
		await waitFor(() => image?.omni !== undefined, 6000, 'the omni UI')
		expect(image?.canvas?.images).toHaveLength(12)
		expect(viewer.el.querySelector('micrio-dial')).not.toBeNull()

		image?.omni?.goto(3)
		expect(image?.canvas?._activeImageIdx).toBe(3)
	})

	it('defaults v5+ omni objects to instant frame switching and archive mode without settings.gallery', async () => {
		const omni = await openOmni({ frames: 12 })
		expect(omni.image.$settings.gallery?.type).toBeUndefined()
		expect(omni.viewer.el._engine._hasArchive).toBe(true)

		omni.omni.goto(1)
		await settle(2)
		expect(omni.image.canvas?.images[0]?.opacity).toBe(0)
		expect(omni.image.canvas?.images[1]?.opacity).toBe(1)
	})
})

describe('omni — rotation', () => {
	it('turns to a frame and wraps around the ends', async () => {
		const omni = await openOmni({ frames: 36 })
		const dial = sizeDial(omni)

		omni.omni.goto(9)
		expect(omni.omni.currentIndex).toBe(9)
		expect(omni.image.canvas?._activeImageIdx).toBe(9)
		// The dial is driven from the frame: 9/36 turns = 90deg of a 200px dial
		expect(dialOffset(dial)).toBeCloseTo(-50, 3)

		// A negative frame wraps forward
		omni.omni.goto(-1)
		expect(omni.omni.currentIndex).toBe(35)
		expect(dialOffset(dial)).toBeCloseTo(-(350 / 360) * 200, 3)

		// Exactly one full turn is frame 0
		omni.omni.goto(36)
		expect(omni.omni.currentIndex).toBe(0)
	})

	it('turns on the first move of a shift-drag', async () => {
		const omni = await openOmni({ frames: 36 })
		stubCapture(omni.viewer)
		const canvas = omni.viewer.el.canvas.element

		canvas.dispatchEvent(
			new PointerEvent('pointerdown', {
				pointerId: 3,
				clientX: 400,
				clientY: 300,
				button: 0,
				shiftKey: true,
				bubbles: true,
			}),
		)
		expect(omni.viewer.el.dataset.panning).toBe('')

		// A single pointer keeps its pointerdown origin, so the threshold-crossing
		// move already computes a real delta
		omni.viewer.el.dispatchEvent(
			new PointerEvent('pointermove', { pointerId: 3, clientX: 200, clientY: 300, shiftKey: true, bubbles: true }),
		)
		expect(omni.omni.currentIndex).not.toBe(0)

		omni.viewer.el.dispatchEvent(new PointerEvent('pointerup', { pointerId: 3, clientX: 200, bubbles: true }))
		expect(omni.viewer.el.dataset.panning).toBeUndefined()
	})

	it('turns with a plain drag once the object is fully visible', async () => {
		// `#isFullWidth` is seeded from the current view, so a drag without shift
		// works from the start instead of waiting for the view to change
		const omni = await openOmni({ frames: 36 })
		stubCapture(omni.viewer)
		const canvas = omni.viewer.el.canvas.element

		canvas.dispatchEvent(
			new PointerEvent('pointerdown', { pointerId: 5, clientX: 400, clientY: 300, button: 0, bubbles: true }),
		)
		omni.viewer.el.dispatchEvent(
			new PointerEvent('pointermove', { pointerId: 5, clientX: 100, clientY: 300, bubbles: true }),
		)
		expect(omni.omni.currentIndex).not.toBe(0)

		omni.viewer.el.dispatchEvent(new PointerEvent('pointerup', { pointerId: 5, clientX: 100, bubbles: true }))
		expect(omni.viewer.el.dataset.panning).toBeUndefined()
	})

	it('turns while panning vertically when only the full width is visible', async () => {
		// The fixture's default zoom limit clamps any zoomed view at its own scale,
		// so raise it: the point here is a normally zoomed camera.
		const omni = await openOmni({ frames: 36, settings: { zoomLimit: 4 } })
		stubCapture(omni.viewer)
		const canvas = omni.viewer.el.canvas.element
		canvas.dispatchEvent(
			new WheelEvent('wheel', { deltaY: -120, clientX: 400, clientY: 200, bubbles: true, cancelable: true }),
		)
		await settle(4)
		// The full width is visible while the height overflows: a horizontal drag has
		// nothing to pan, so it turns the object, while the vertical part of the same
		// drag pans the cropped view.
		expect(omni.image.state.$view?.[2] ?? 0).toBeGreaterThanOrEqual(1)
		expect(omni.image.state.$view?.[3] ?? 1).toBeLessThan(1)

		const startIndex = omni.omni.currentIndex
		const startY = omni.image.camera.getView()[1]

		canvas.dispatchEvent(
			new PointerEvent('pointerdown', { pointerId: 6, clientX: 400, clientY: 300, button: 0, bubbles: true }),
		)
		// The first move starts the pan's delta bookkeeping; the second turns and pans
		omni.viewer.el.dispatchEvent(
			new PointerEvent('pointermove', { pointerId: 6, clientX: 390, clientY: 310, bubbles: true }),
		)
		omni.viewer.el.dispatchEvent(
			new PointerEvent('pointermove', { pointerId: 6, clientX: 300, clientY: 400, bubbles: true }),
		)

		expect(omni.omni.currentIndex).not.toBe(startIndex)
		expect(omni.image.camera.getView()[1]).not.toBeCloseTo(startY, 4)

		omni.viewer.el.dispatchEvent(
			new PointerEvent('pointerup', { pointerId: 6, clientX: 300, clientY: 400, bubbles: true }),
		)
	})

	it('ignores a three-pointer gesture', async () => {
		const omni = await openOmni({ frames: 36 })
		stubCapture(omni.viewer)
		const canvas = omni.viewer.el.canvas.element

		const down = (pointerId: number) =>
			canvas.dispatchEvent(
				new PointerEvent('pointerdown', {
					pointerId,
					clientX: 400,
					clientY: 300,
					button: 0,
					shiftKey: true,
					bubbles: true,
				}),
			)
		down(1)
		down(2)
		down(3)
		// The third pointer clears the gesture and unhooks the move listener
		omni.viewer.el.dispatchEvent(
			new PointerEvent('pointermove', { pointerId: 1, clientX: 50, clientY: 300, shiftKey: true, bubbles: true }),
		)
		expect(omni.omni.currentIndex).toBe(0)
	})
})

describe('omni — layers', () => {
	it('splits the frames across the layers and starts on layerStartIndex', async () => {
		const omni = await openOmni({ frames: 36, layers: 3, layerStartIndex: 1 })
		expect(omni.image.canvas?._omniNumLayers).toBe(3)
		expect(omni.image.canvas?.layer).toBe(1)
		expect(get(omni.image.state.layer)).toBe(1)
	})

	it('prints a layer menu that swaps the current layer in and out', async () => {
		const omni = await openOmni({ frames: 36, layers: 2, layerStartIndex: 1 })
		const menu = () => (omni.image.$data?.pages ?? []).find((p) => p.id?.startsWith('_omni-layers'))

		// The menu names the current layer and offers every other one
		expect(menu()?.id).toBe('_omni-layers-1')
		expect(menu()?.children?.map((p) => p.id)).toEqual(['omni-layer-0'])

		// Choosing a layer moves the object and reprints the menu for the new layer
		menu()?.children?.[0]?.action?.()
		expect(get(omni.image.state.layer)).toBe(0)
		await settle(2)
		expect(menu()?.id).toBe('_omni-layers-0')
		expect(menu()?.children?.map((p) => p.id)).toEqual(['omni-layer-1'])
	})

	it('keeps the dial on the frame when the layer changes', async () => {
		const omni = await openOmni({ frames: 36, layers: 2 })
		const dial = sizeDial(omni, 180)

		omni.omni.goto(9)
		expect(dialOffset(dial)).toBeCloseTo(-90, 3)

		// A layer change must not re-rotate the dial from the layer index: the frame
		// within the layer is unchanged
		omni.image.state.layer.set(1)
		expect(omni.image.canvas?.layer).toBe(1)
		expect(dialOffset(dial)).toBeCloseTo(-90, 3)

		omni.image.state.layer.set(0)
		expect(omni.image.canvas?.layer).toBe(0)
		expect(dialOffset(dial)).toBeCloseTo(-90, 3)
	})

	it('preloads base frames from the active layer when switching layers and rotating', async () => {
		const omni = await openOmni({ frames: 36, layers: 2 })
		// Drain initial layer-0 idle preloads before observing layer-1 preloads
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 120)
		})
		const requested = new Set<number>()
		const spy = vi.spyOn(omni.viewer.el._engine, '_getTexture').mockImplementation((_idx, src) => {
			const match = src ? /\/(\d+)\/\d+\/0[_-]0\./.exec(src) : null
			if (match) {
				requested.add(Number(match[1]))
			}
		})

		omni.image.state.layer.set(1)
		omni.omni.goto(3)

		// Layer 1 occupies frames 18..35; every neighbor across layer 1 must be preloaded
		await waitFor(
			() => requested.has(18) && requested.has(22) && requested.has(35),
			2000,
			'preloaded frames spanning layer 1 (18..35)',
		)
		for (const frameIdx of requested) {
			expect(frameIdx).toBeGreaterThanOrEqual(18)
			expect(frameIdx).toBeLessThan(36)
		}
		spy.mockRestore()
	})

	it('supports layer crossfade, curtain wipe, and opacity blend modes', async () => {
		const omni = await openOmni({ frames: 24, layers: 2, omni: { layerMode: 'wipe' } })
		expect(omni.viewer.el.querySelector('.micrio-omni-wipe-handle')).not.toBeNull()
		expect(get(omni.image.state.layerCompare)).toEqual({ mode: 'wipe', layerA: 0, layerB: 1, position: 0.5 })
		// Both layer frames at index 0 are active at full opacity for scissor wipe
		expect(omni.image.canvas?.images[0]?.opacity).toBe(1)
		expect(omni.image.canvas?.images[12]?.opacity).toBe(1)

		// Live-switching to blend mounts the blend slider and dissolves upper layer over full-opacity lower layer
		omni.image._settings.update((s) => ({ ...s, omni: s.omni ? { ...s.omni, layerMode: 'blend' } : s.omni }))
		await settle(2)
		const slider = omni.viewer.el.querySelector<HTMLInputElement>('.micrio-omni-blend input[type="range"]')
		expect(slider).not.toBeNull()
		if (slider) {
			slider.value = '30'
			slider.dispatchEvent(new Event('input'))
		}
		expect(omni.image.canvas?.images[0]?.opacity).toBe(1)
		expect(omni.image.canvas?.images[12]?.opacity).toBeCloseTo(0.3, 4)

		// Live-switching to crossfade clears compare UI and smoothly fades layer switch while keeping rotation instant
		omni.image._settings.update((s) => ({ ...s, omni: s.omni ? { ...s.omni, layerMode: 'crossfade' } : s.omni }))
		await settle(2)
		expect(omni.viewer.el.querySelector('.micrio-omni-blend')).toBeNull()
		expect(get(omni.image.state.layerCompare)).toBeUndefined()
		omni.image.state.layer.set(1)
		// Immediately after layer switch, lower stays 1 and upper starts fading up from 0 -> 1
		expect(omni.image.canvas?.images[0]?.opacity).toBe(1)
		expect(omni.image.canvas?.images[12]?._tOpacity).toBe(1)
		expect(omni.image.canvas?.images[12]?.opacity).toBeLessThan(1)
	})

	it('starts on the omni startIndex', async () => {
		const omni = await openOmni({ frames: 36, omni: { startIndex: 9 } })
		const dial = sizeDial(omni)
		expect(omni.omni.currentIndex).toBe(9)
		expect(omni.image.canvas?._activeImageIdx).toBe(9)
		expect(dialOffset(dial)).toBeCloseTo(-50, 3)

		// Out-of-range values wrap like `goto` does
		const wrapped = await openOmni({ frames: 36, omni: { startIndex: -1 } })
		expect(wrapped.omni.currentIndex).toBe(35)
	})

	it('hides the dial with noDial but keeps the object rotatable', async () => {
		const omni = await openOmni({ frames: 36, omni: { noDial: true } })
		expect(omni.viewer.el.querySelector('micrio-dial')).toBeNull()
		expect(omni.image.omni).toBe(omni.omni)

		// `goto` and the swipe gesture still work without the dial
		omni.omni.goto(3)
		expect(omni.image.canvas?._activeImageIdx).toBe(3)

		stubCapture(omni.viewer)
		omni.viewer.el.canvas.element.dispatchEvent(
			new PointerEvent('pointerdown', {
				pointerId: 4,
				clientX: 400,
				clientY: 300,
				button: 0,
				shiftKey: true,
				bubbles: true,
			}),
		)
		omni.viewer.el.dispatchEvent(
			new PointerEvent('pointermove', { pointerId: 4, clientX: 100, clientY: 300, shiftKey: true, bubbles: true }),
		)
		expect(omni.omni.currentIndex).not.toBe(3)
	})

	it('adds no layer menu for a single-layer object', async () => {
		const omni = await openOmni({ frames: 12 })
		expect(omni.image.$data?.pages?.some((p) => p.id?.startsWith('_omni-layers')) ?? false).toBe(false)
	})

	it('prints the degree readout only for showDegrees', async () => {
		// `showDegrees` is a live dashboard setting ("Show rotation degrees"), and the dial's
		// `degrees` prop is the only consumer: without it the dial is just the tick strip.
		const plain = await openOmni({ frames: 36 })
		expect(plain.dial?.querySelector('span')).toBeNull()

		const withDegrees = await openOmni({ frames: 36, omni: { showDegrees: true } })
		const dial = sizeDial(withDegrees)
		const readout = dial.querySelector('span')
		expect(readout).not.toBeNull()

		// The readout tracks the active frame (9/36 turns = 90deg)
		withDegrees.omni.goto(9)
		expect(readout?.textContent).toBe('90º')
	})

	it('follows a showDegrees toggle on the live image settings', async () => {
		// The settings page writes the flag onto the live image (mutating the object and calling
		// the settings store's `update`), so the omni has to re-read it rather than keep the value
		// it read at setup.
		const omni = await openOmni({ frames: 36 })
		const dial = sizeDial(omni)
		expect(dial.querySelector('span')).toBeNull()

		// The settings page mutates the settings object in place and hands it back to the store
		const setShowDegrees = (showDegrees: boolean) => {
			omni.image._settings.update((s) => {
				if (s.omni) {
					s.omni.showDegrees = showDegrees
				}
				return s
			})
		}

		setShowDegrees(true)
		await settle(2)
		expect(dial.querySelector('span')).not.toBeNull()

		setShowDegrees(false)
		await settle(2)
		expect(dial.querySelector('span')).toBeNull()
	})

	it('lets noKeys leave the keyboard to the host page', async () => {
		// `noKeys` is what the dashboard sets on its preview so arrow keys keep navigating the
		// editor. Both halves start from nothing, because a mounted viewer's key handler answers
		// the same keydown.
		destroyOmni()
		const hooked = await openOmni({ frames: 12, settings: { hookKeys: true } })
		expect(await pansOnArrowLeft(hooked)).toBe(1)

		destroyOmni()
		const quiet = await openOmni({ frames: 12, settings: { hookKeys: true }, omni: { noKeys: true } })
		expect(await pansOnArrowLeft(quiet)).toBe(0)
	})

	it('pins the legacy-only omni settings as inert', async () => {
		// `frontIndex` ("which frame is 0deg") and `twoAxes` (a separate two-axis drag UI) are
		// read nowhere in this client and exposed by no dashboard page — they are legacy fields
		// the server still sends. Asserted so that wiring one up has to change a test.
		const omni = await openOmni({ frames: 36, omni: { frontIndex: 5, twoAxes: true } })
		expect(omni.dial).not.toBeNull()
		expect(omni.omni.currentIndex).toBe(0)
	})
})

describe('omni — layer comparison, rotation, snapTo, and animations', () => {
	it('drives curtain-wipe compare mode via pointer drag, keyboard arrows, and live label updates', async () => {
		const omni = await openOmni({
			frames: 24,
			layers: 2,
			omni: { layerMode: 'wipe' },
		})

		const wrap = omni.viewer.el.querySelector<HTMLElement>('.micrio-omni-wipe')
		const handle = omni.viewer.el.querySelector<HTMLButtonElement>('.micrio-omni-wipe-handle')
		if (!wrap || !handle) {
			throw new Error('wipe elements missing')
		}
		expect(get(omni.image.state.layerCompare)?.mode).toBe('wipe')

		// Non-primary button is ignored
		handle.dispatchEvent(new PointerEvent('pointerdown', { button: 2, bubbles: true }))
		expect(handle.classList.contains('dragging')).toBe(false)

		// Dragging the handle updates split position and suspends viewer events during drag
		const rect = omni.viewer.el.getBoundingClientRect()
		handle.dispatchEvent(
			new PointerEvent('pointerdown', { button: 0, clientX: rect.left + rect.width * 0.5, bubbles: true }),
		)
		expect(handle.classList.contains('dragging')).toBe(true)
		expect(get(omni.viewer.el.events.enabled)).toBe(false)

		globalThis.dispatchEvent(new PointerEvent('pointermove', { clientX: rect.left + rect.width * 0.75 }))
		expect(get(omni.image.state.layerCompare)?.position).toBeCloseTo(0.75, 2)

		globalThis.dispatchEvent(new PointerEvent('pointerup'))
		expect(handle.classList.contains('dragging')).toBe(false)
		expect(get(omni.viewer.el.events.enabled)).toBe(true)

		// Keyboard arrows nudge split by ±0.05
		const beforeArrow = get(omni.image.state.layerCompare)?.position ?? 0
		handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
		expect(get(omni.image.state.layerCompare)?.position).toBeCloseTo(beforeArrow - 0.05, 4)
		handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
		expect(get(omni.image.state.layerCompare)?.position).toBeCloseTo(beforeArrow, 4)

		// Updating settings with same layerMode refreshes localized labels in-place
		omni.image._settings.update((s) => {
			if (s.omni?.layers) {
				s.omni.layers[0] = { i18n: { en: 'Visible' } }
				s.omni.layers[1] = { i18n: { en: 'Infrared' } }
			}
			return s
		})
		await settle(1)
		expect(wrap.querySelector('.micrio-omni-wipe-label.left')?.textContent).toBe('Visible')
		expect(wrap.querySelector('.micrio-omni-wipe-label.right')?.textContent).toBe('Infrared')
	})

	it('drives opacity-blend compare mode, stops pointer propagation, and switches back to switch mode', async () => {
		const omni = await openOmni({
			frames: 24,
			layers: 2,
			omni: { layerMode: 'blend' },
		})

		const bar = omni.viewer.el.querySelector<HTMLElement>('.micrio-omni-blend')
		const slider = bar?.querySelector<HTMLInputElement>('input[type="range"]')
		const pct = bar?.querySelector<HTMLElement>('.micrio-omni-blend-pct')
		if (!bar || !slider) {
			throw new Error('blend elements missing')
		}
		expect(get(omni.image.state.layerCompare)?.mode).toBe('blend')

		// Pointerdown on the blend bar must not bubble to canvas swipe handlers
		let bubbled = false
		omni.viewer.el.addEventListener('pointerdown', () => {
			bubbled = true
		})
		bar.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
		expect(bubbled).toBe(false)

		// Moving slider updates layerCompare position and percentage readout
		slider.value = '70'
		slider.dispatchEvent(new Event('input', { bubbles: true }))
		expect(get(omni.image.state.layerCompare)?.position).toBeCloseTo(0.7, 3)
		expect(pct?.textContent).toBe('70%')

		// Re-emitting same mode refreshes layer labels in-place
		omni.image._settings.update((s) => {
			if (s.omni?.layers) {
				s.omni.layers[0] = { i18n: { en: 'RGB' } }
				s.omni.layers[1] = { i18n: { en: 'X-Ray' } }
			}
			return s
		})
		await settle(1)
		const spans = bar.querySelectorAll('span')
		expect(spans[0]?.textContent).toBe('RGB')
		expect(spans[1]?.textContent).toBe('X-Ray')

		// Switching mode to 'switch' tears down compare UI and clears layerCompare
		omni.image._settings.update((s) => {
			if (s.omni) {
				s.omni.layerMode = 'switch'
			}
			return s
		})
		await settle(1)
		expect(omni.viewer.el.querySelector('.micrio-omni-blend')).toBeNull()
		expect(get(omni.image.state.layerCompare)).toBeUndefined()
	})

	it('supports setRotation, animateTo, snapTo after swipe, and two-pointer swipe release', async () => {
		const omni = await openOmni({ frames: 36, attrs: { 'data-swipe-snap': '0,9,18,27' } })
		stubCapture(omni.viewer)

		// setRotation snaps to nearest frame in legacy mode
		omni.omni.setRotation(90)
		expect(omni.omni.currentIndex).toBe(9)

		// animateTo smoothly transitions across frames (and cancels an in-flight animation)
		omni.omni.animateTo(18)
		omni.omni.animateTo(12)
		await waitFor(() => omni.omni.currentIndex === 12, 2000, 'animateTo reaches frame 12')

		// Swiping to a non-snap frame and releasing snaps via animateTo to nearest snapTo index
		const canvas = omni.viewer.el.canvas.element
		canvas.dispatchEvent(
			new PointerEvent('pointerdown', { pointerId: 10, clientX: 400, clientY: 300, button: 0, bubbles: true }),
		)
		// Second pointer exercises the 2-pointer threshold branch and primary-pointer early release
		canvas.dispatchEvent(
			new PointerEvent('pointerdown', { pointerId: 11, clientX: 420, clientY: 300, button: 0, bubbles: true }),
		)
		// Small move under threshold is ignored, large move crosses 0.15 * width threshold
		omni.viewer.el.dispatchEvent(
			new PointerEvent('pointermove', { pointerId: 10, clientX: 410, clientY: 300, bubbles: true }),
		)
		omni.viewer.el.dispatchEvent(
			new PointerEvent('pointermove', { pointerId: 10, clientX: 100, clientY: 300, bubbles: true }),
		)
		// Releasing primary pointer while secondary is still down cleanly ends the swipe
		omni.viewer.el.dispatchEvent(new PointerEvent('pointerup', { pointerId: 10, clientX: 100, bubbles: true }))
		expect(omni.viewer.el.dataset.panning).toBeUndefined()
		await waitFor(() => [0, 9, 18, 27].includes(omni.omni.currentIndex), 2000, 'snapTo settles on snap frame')
	})
})

describe('omni — bundled archive & IIIF fallback', () => {
	it('reads bundled omni base frames from base.bin and routes zoom tiles to IIIF', async () => {
		const fixture = omniFixture({ frames: 12, version: '7.0' })
		fixture.image.info.width = 4000
		fixture.image.info.height = 3000
		fixture.image.info.tileSize = 1024
		fixture.image.info.isBundle = true
		fixture.image.info.isWebP = true
		fixture.image.info.iiifBase = 'https://iiif.example.test'

		const mdp = makeMdp(
			Array.from({ length: 12 }, (_, j) => ({
				name: `${j}/2/0-0.webp`,
				data: new Uint8Array([1, 2, 3, 4]),
			})),
		)

		archive.db.clear()
		stubArchiveXhr(mdp)
		const viewer = mountViewer()
		extraViewers.push(viewer)
		await viewer.open(fixture.image)

		const image = viewer.el.$current
		await waitFor(() => image?.omni !== undefined, 6000, 'bundled omni UI')
		if (!image) {
			throw new Error('bundled omni image missing')
		}

		// 4000×3000 with tileSize=1024 has base level 2 (1000×750, 1×1 tile).
		expect(image._levels).toBe(2)
		const frame0 = image.canvas?.images[0]
		expect(frame0?._layers).toHaveLength(3)
		expect(frame0?._layers[2]?._cols).toBe(1)
		expect(frame0?._layers[2]?._rows).toBe(1)

		// Base-level lookup hits archive.db instead of generating an IIIF URL.
		const expectedKey = `${image._tileBase}${fixture.id}/0/2/0-0.webp`
		expect(archive.db.has(expectedKey)).toBe(true)
		expect(image._getTileSrc(2, 0, 0, 0)).toBe(expectedKey)
		expect(image._getTileSrc(2, 0, 0, 5)).toBe(`${image._tileBase}${fixture.id}/5/2/0-0.webp`)

		// Higher zoom levels (not stored in base.bin) route through IIIF for direct tiles.bin reads.
		expect(image._getTileSrc(0, 0, 0, 0)).toBe(
			`https://iiif.example.test/${fixture.id}/0/0,0,1024,1024/1024,1024/0/default.webp`,
		)
	})

	it('falls back to IIIF base tiles when bundled omni base.bin is missing', async () => {
		const fixture = omniFixture({ frames: 6, version: '7.0' })
		fixture.image.info.width = 4000
		fixture.image.info.height = 3000
		fixture.image.info.tileSize = 1024
		fixture.image.info.isBundle = true
		fixture.image.info.isWebP = true
		fixture.image.info.iiifBase = 'https://iiif.example.test'

		archive.db.clear()
		stubArchiveXhr(undefined, 404)
		const viewer = mountViewer()
		extraViewers.push(viewer)
		await viewer.open(fixture.image)

		const image = viewer.el.$current
		await waitFor(() => image?.omni !== undefined, 6000, 'bundled omni UI without archive')
		if (!image) {
			throw new Error('bundled omni image missing')
		}

		expect(image._getTileSrc(2, 0, 0, 0)).toBe(
			`https://iiif.example.test/${fixture.id}/0/0,0,4000,3000/1000,750/0/default.webp`,
		)
	})
})

describe('omni — teardown', () => {
	it('resets the swipe flags when the viewer is destroyed', async () => {
		const omni = await openOmni({ frames: 12 })
		expect(get(omni.image.state.layer)).toBe(0)

		destroyOmni()
		expect(omni.viewer.el.$current).toBeUndefined()
		expect(omni.viewer.el._engine._noPinchPan).toBe(false)
		expect(omni.viewer.el._engine._isSwipe).toBe(false)
		expect(omni.viewer.el.querySelector('micrio-dial')).toBeNull()
	})
})

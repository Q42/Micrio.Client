import { describe, expect, it, vi } from 'vitest'
import type { HTMLMicrioElement } from '$core/element'
import type { Models } from '$types/models'
import { writable } from '$core/store'
import {
	applyEmbedEditorChange,
	applyWaypointEditorChange,
	attachMarkerEditorBridge,
	interceptEditorSelect,
} from '$editor/bridge'

/** Minimal host element with an `editMode` store for editor bridge tests. */
function fakeMicrio(editModeInitial = false): {
	micrio: HTMLMicrioElement
	editMode: ReturnType<typeof writable<boolean>>
	host: HTMLDivElement
} {
	const host = document.createElement('div')
	const editMode = writable(editModeInitial)
	Object.defineProperty(host, 'editMode', { value: editMode })
	return { micrio: host as unknown as HTMLMicrioElement, editMode, host }
}

describe('editor bridge — interceptEditorSelect', () => {
	it('returns false and dispatches nothing when editMode is off', () => {
		const { micrio, host } = fakeMicrio(false)
		const seen: CustomEvent[] = []
		host.addEventListener('editor-marker-select', (e) => seen.push(e as CustomEvent))

		expect(interceptEditorSelect(micrio, 'marker', { id: 'm1' })).toBe(false)
		expect(seen).toHaveLength(0)
	})

	it('intercepts and dispatches a bubbling editor-*-select event when editMode is on', () => {
		const parent = document.createElement('div')
		const { micrio, host } = fakeMicrio(true)
		parent.append(host)

		const kinds = ['marker', 'embed', 'waypoint'] as const
		for (const kind of kinds) {
			const seen: CustomEvent[] = []
			parent.addEventListener(`editor-${kind}-select`, (e) => seen.push(e as CustomEvent))
			const payload = { id: `${kind}-1` }

			expect(interceptEditorSelect(micrio, kind, payload)).toBe(true)
			expect(seen).toHaveLength(1)
			expect(seen[0].bubbles).toBe(true)
			expect(seen[0].detail).toBe(payload)
		}
	})
})

describe('editor bridge — attachMarkerEditorBridge', () => {
	it('ignores plain Events and CustomEvents without an object detail', () => {
		const el = document.createElement('div')
		const { micrio } = fakeMicrio(true)
		const marker = { id: 'm1', x: 0.2, y: 0.3 } as Models.ImageData.Marker
		const onMoved = vi.fn()
		const detach = attachMarkerEditorBridge(el, marker, micrio, onMoved)

		el.dispatchEvent(new Event('change'))
		el.dispatchEvent(new CustomEvent('change', { detail: null }))
		el.dispatchEvent(new CustomEvent('change', { detail: 'bad' }))

		expect(onMoved).not.toHaveBeenCalled()
		expect(marker.x).toBe(0.2)
		detach()
	})

	it('patches marker placement and positionalAudio in-place and notifies audio-update', () => {
		const el = document.createElement('div')
		const { micrio, host } = fakeMicrio(true)
		const marker = {
			id: 'm1',
			x: 0.1,
			y: 0.2,
			radius: 0.5,
			rotation: 0,
			backside: false,
			positionalAudio: { src: 'a.mp3', volume: 0.5, radius: 1 },
		} as unknown as Models.ImageData.Marker
		const onMoved = vi.fn()
		const audioEvents: Event[] = []
		host.addEventListener('audio-update', (e) => audioEvents.push(e))

		const detach = attachMarkerEditorBridge(el, marker, micrio, onMoved)
		el.dispatchEvent(
			new CustomEvent('change', {
				detail: {
					x: 0.6,
					y: 0.7,
					radius: 0.9,
					rotation: 45,
					backside: true,
					positionalAudio: { volume: 0.8 },
				},
			}),
		)

		expect(marker.x).toBe(0.6)
		expect(marker.y).toBe(0.7)
		expect(marker.radius).toBe(0.9)
		expect(marker.rotation).toBe(45)
		expect(marker.backside).toBe(true)
		expect((marker.positionalAudio as unknown as { volume: number }).volume).toBe(0.8)
		expect(onMoved).toHaveBeenCalledTimes(1)
		expect(audioEvents).toHaveLength(1)

		// Cleanup stops further change events from mutating the marker.
		detach()
		el.dispatchEvent(new CustomEvent('change', { detail: { x: 0.99 } }))
		expect(marker.x).toBe(0.6)
		expect(onMoved).toHaveBeenCalledTimes(1)
	})

	it('skips onMoved for noMarker markers and skips audio-update without positionalAudio', () => {
		const el = document.createElement('div')
		const { micrio, host } = fakeMicrio(true)
		const marker = { id: 'm2', x: 0.1, y: 0.1, noMarker: true } as Models.ImageData.Marker
		const onMoved = vi.fn()
		const audioEvents: Event[] = []
		host.addEventListener('audio-update', (e) => audioEvents.push(e))

		const detach = attachMarkerEditorBridge(el, marker, micrio, onMoved)
		el.dispatchEvent(new CustomEvent('change', { detail: { x: 0.4, positionalAudio: { volume: 1 } } }))

		expect(marker.x).toBe(0.4)
		expect(onMoved).not.toHaveBeenCalled()
		expect(audioEvents).toHaveLength(0)
		detach()
	})
})

describe('editor bridge — applyEmbedEditorChange', () => {
	it('is a no-op when embed is undefined', () => {
		const el = document.createElement('div')
		const container = document.createElement('div')
		applyEmbedEditorChange(el, undefined, container, new CustomEvent('change', { detail: { opacity: 0.5 } }))
		expect(container.style.getPropertyValue('--opacity')).toBe('')
	})

	it('merges detail onto embed, updates container opacity, and syncs live video muted/loop', () => {
		const el = document.createElement('div')
		const video = document.createElement('video')
		video.muted = false
		video.loop = false
		el.append(video)
		const container = document.createElement('div')
		const embed = { opacity: 1, video: { muted: false, loop: false } } as unknown as Models.ImageData.Embed

		applyEmbedEditorChange(
			el,
			embed,
			container,
			new CustomEvent('change', { detail: { opacity: 0.4, video: { muted: true, loop: true } } }),
		)

		expect(embed.opacity).toBe(0.4)
		expect(container.style.getPropertyValue('--opacity')).toBe('0.4')
		expect(video.muted).toBe(true)
		expect(video.loop).toBe(true)

		// Plain Event does not overwrite embed but still applies current properties safely.
		applyEmbedEditorChange(el, embed, undefined, new Event('change'))
		expect(embed.opacity).toBe(0.4)
	})
})

describe('editor bridge — applyWaypointEditorChange', () => {
	it('requests a full render and preserves existing settings for non-CustomEvent or non-object detail', () => {
		const existing = { i18n: { en: { title: 'Room A' } } } as Models.Spaces.WayPointSettings
		const noIface: Models.Spaces.WaypointInterface | undefined = undefined
		expect(applyWaypointEditorChange(new Event('change'), existing, noIface)).toEqual({
			settings: existing,
			needsRender: true,
		})
		expect(applyWaypointEditorChange(new CustomEvent('change', { detail: null }), existing, noIface)).toEqual({
			settings: existing,
			needsRender: true,
		})
	})

	it('patches settings and interface coords without forcing a DOM re-render on move-only updates', () => {
		const iface = {
			coords: { x: 0, y: 0, z: 0 },
			settings: undefined,
		} as unknown as Models.Spaces.WaypointInterface

		// When existing settings are undefined, initializes `{ i18n: {} }` and syncs iface.
		const res1 = applyWaypointEditorChange(
			new CustomEvent('change', { detail: { coords: { x: 1, y: 2, z: 3 } } }),
			undefined,
			iface,
		)
		expect(res1.needsRender).toBe(false)
		expect(res1.settings?.coords).toEqual({ x: 1, y: 2, z: 3 })
		expect(iface.settings).toBe(res1.settings)
		expect(iface.coords).toEqual({ x: 1, y: 2, z: 3 })

		// Updating i18n or customIconIdx sets needsRender to true.
		const res2 = applyWaypointEditorChange(
			new CustomEvent('change', { detail: { i18n: { en: { title: 'Hall' } } } }),
			res1.settings,
			iface,
		)
		expect(res2.needsRender).toBe(true)

		const noIface: Models.Spaces.WaypointInterface | undefined = undefined
		const res3 = applyWaypointEditorChange(
			new CustomEvent('change', { detail: { customIconIdx: 2 } }),
			res2.settings,
			noIface,
		)
		expect(res3.needsRender).toBe(true)
	})
})

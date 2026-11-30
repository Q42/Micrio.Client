import type { Grid } from './grid'
import type { Models } from '$types/models'
import type { MicrioImage } from '$core/image'
import { GridActionType } from './actions'
import { get } from '$core/store'
import { parseGridEffectPayload } from './effects'

/** @internal */
export function switchToGrid(grid: Grid): void {
	const focus = grid.$focussed
	if (!focus) {
		return
	}
	const v = focus.camera.getView()
	grid
		.reset(0, true)
		.then(() => {
			if (focus.opts.area) {
				grid.image.camera.setView(focus.opts.area, { noLimit: true })
			}
			focus.camera.setView(v, { noLimit: true })
			grid.micrio.current.set(grid.image)
		})
		// An aborted layout animation rejects; that is expected and must stay handled
		.catch(() => {})
}

/** True for non-null objects; the starting point for narrowing event data. */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null
}

/** Narrows a `tour-event` payload to a tour event, checking the fields the grid reads. */
function isTourEvent(value: unknown): value is Models.ImageData.Event {
	if (!isRecord(value)) {
		return false
	}
	if (typeof value.start !== 'number' || typeof value.end !== 'number') {
		return false
	}
	return value.action === undefined || typeof value.action === 'string'
}

/**
 * Creates an event handler that listens for `tour-event` custom events
 * and dispatches grid actions prefixed with `grid:`.
 * @internal
 */
export function createTourEventHandler(grid: Grid): (e: Event) => void {
	return (e: Event): void => {
		if (!(e instanceof CustomEvent)) {
			return
		}
		const detail: unknown = e.detail
		if (!isTourEvent(detail) || !detail.action?.startsWith('grid:')) {
			return
		}
		if (detail.active) {
			handleAction(grid, detail.action.slice(5), detail.data, detail.end - detail.start)
		}
	}
}

/** One grid action handler: the action's data, its duration and the open marker's focus transition. */
type ActionHandler = (
	grid: Grid,
	data?: string,
	duration?: number,
	transition?: Models.Grid.MarkerFocusTransition,
) => void

const handlers: Record<number, ActionHandler> = {
	[GridActionType.focus]: (grid, data, duration, transition) => {
		const spl = data?.split('|').map((s) => s.trim())
		const name = spl?.[0] ?? ''
		const imgs = name
			.split(',')
			.map((i) => grid._imageMap.get(i.trim()))
			.filter((i): i is MicrioImage => i !== undefined)
		if (imgs.length === 1) {
			grid.gridFocus(imgs[0], { duration, transition }).catch(() => {})
		} else if (imgs.length > 0) {
			grid
				.set(
					imgs.map((i) => ({ id: i.id, size: [1] as [number, number?] })),
					{
						duration,
						horizontal: spl?.[1] === 'h',
					},
				)
				.catch(() => {})
		}
	},

	[GridActionType.flyTo]: (grid, data, duration) => {
		// Ids that are not part of the current layout are dropped: naming none of them has
		// to warn, and a mixed list must not pad the box out with unresolved defaults.
		const images = (data?.split(',') ?? [])
			.map((s) => grid._current.find((i) => i.id === s.trim()))
			.filter((i): i is MicrioImage => i !== undefined)
		if (images.length > 0) {
			let bottom = -Infinity,
				minX = Infinity,
				minY = Infinity,
				right = -Infinity
			for (const img of images) {
				const a = img.opts.area
				const x0 = a?.[0] ?? 0
				const y0 = a?.[1] ?? 0
				const x1 = x0 + (a?.[2] ?? 1)
				const y1 = y0 + (a?.[3] ?? 1)
				if (x0 < minX) {
					minX = x0
				}
				if (y0 < minY) {
					minY = y0
				}
				if (x1 > right) {
					right = x1
				}
				if (y1 > bottom) {
					bottom = y1
				}
			}
			grid.image.camera
				.flyToView([minX, minY, right - minX, bottom - minY], { duration: duration ? duration * 1000 : undefined })
				.catch(() => {})
		} else {
			console.warn('Given image IDs gave no current displayed images')
		}
	},

	[GridActionType.focusTagged]: (grid, data, duration) => {
		grid._flyToMarkers(data, duration).catch(() => {})
	},

	[GridActionType.focusWithTagged]: (grid, data, duration) => {
		grid._flyToMarkers(data, duration, true).catch(() => {})
	},

	[GridActionType.reset]: (grid, _data, duration) => {
		grid.reset(duration).catch(() => {})
	},

	[GridActionType.back]: (grid, _data, duration) => {
		grid.back(duration).catch(() => {})
	},

	[GridActionType.switchToGrid]: (grid) => {
		switchToGrid(grid)
	},

	[GridActionType.nextFadeDuration]: (grid, data) => {
		grid._nextCrossFadeDuration = Number(data)
	},

	[GridActionType.effect]: (grid, data, duration, transition) => {
		const parsed = parseGridEffectPayload(data)
		if (parsed === undefined) {
			console.warn('[Micrio Grid] Empty or invalid grid:effect payload:', data)
			return
		}
		const sourceImageId = grid.$focussed?.id ?? grid.micrio.$current?.id
		grid.runEffect(parsed, { duration, sourceImageId, focusTransition: transition }).catch(() => {})
	},

	[GridActionType.filterTourImages]: (grid, data, duration) => {
		const t = get(grid.micrio.state.tour)
		if (!t || !('steps' in t) || !t.stepInfo) {
			return
		}
		const seen = new Set<string>()
		const imgs: MicrioImage[] = []
		for (const s of t.stepInfo) {
			if (seen.has(s.micrioId)) {
				continue
			}
			seen.add(s.micrioId)
			const img = grid._imageMap.get(s.micrioId)
			if (img) {
				imgs.push(img)
			}
		}
		if (imgs.length > 0) {
			grid
				.set(
					imgs.map((i) => ({ id: i.id, size: [1] as [number, number?] })),
					{
						duration,
						horizontal: data === 'h',
					},
				)
				.catch(() => {})
		}
	},
}

/** True when `action` names a (non-numeric) member of {@link GridActionType}. */
function isGridActionName(action: string): action is keyof typeof GridActionType {
	return Object.hasOwn(GridActionType, action) && Number.isNaN(Number(action))
}

/**
 * Execute a grid action by type, optionally passing data and a duration.
 * Deduplicates repeated identical actions by tracking the last action key.
 * @internal
 */
export function handleAction(
	grid: Grid,
	action: GridActionType | string,
	data?: string,
	duration?: number,
	transition?: Models.Grid.MarkerFocusTransition,
): void {
	const type = typeof action === 'string' && isGridActionName(action) ? GridActionType[action] : action
	const key = type + (data ?? '')
	if (grid._lastAction === key) {
		return
	}
	const handler = typeof type === 'number' ? handlers[type] : undefined
	if (handler) {
		handler(grid, data, duration, transition)
	} else {
		console.warn('Warning: unknown grid tour event', action)
	}
	grid._lastAction = key
}

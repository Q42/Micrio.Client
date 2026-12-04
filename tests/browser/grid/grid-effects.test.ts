import { afterEach, describe, expect, it, vi } from 'vitest'
import { openGrid, restoreArchiveXhr } from '../../fixtures/grid'
import type { gridFixture } from '../../fixtures/grid'
import { cellButton, layoutIds, settleFrames } from '../../helpers/grid'
import { marker } from '../../fixtures/bundles'
import type { Viewer } from '../../helpers/viewer'
import { waitFor } from '../../helpers/viewer'
import { get } from '$core/store'
import { parseGridEffectPayload } from '$grid/effects'
import type { Models } from '$types/models'

afterEach(() => {
	restoreArchiveXhr()
})

const fast = (opts: Parameters<typeof gridFixture>[0] = {}) => ({
	...opts,
	grid: { clickable: 'focus' as const, ...opts.grid },
	settings: { ...opts.settings, grid: { transitionDuration: 0, ...(opts.settings?.grid as object) } },
})

async function openMarker(viewer: Viewer, imageId: string, id: string): Promise<void> {
	const image = viewer.el.gallery?._images.find((i) => i.id === imageId)
	const found = image?.$data?.markers?.find((m) => m.id === id)
	if (!image || !found) {
		throw new Error(`no marker ${id} on ${imageId}`)
	}
	image.state.marker.set(found)
	await waitFor(() => viewer.el.state.$marker?.id === id, 3000, `marker ${id}`)
	await settleFrames(2)
}

describe('grid effects', () => {
	it('executes a named visual mosaic layout effect with spans and empty spacers', async () => {
		const { viewer, grid, ids } = await openGrid(fast())
		const effect: Models.Grid.GridEffect = {
			id: 'eff-mosaic',
			name: '2x2 side by side',
			steps: [
				{
					type: 'layout',
					cells: [
						{ id: ids[0], size: [2, 2] },
						{ empty: true, size: [1] },
						{ id: ids[1], size: [2, 2] },
					],
					arrangement: 'columns',
					columns: 5,
					duration: 0,
				},
			],
		}
		grid.setEffects([effect])
		await grid.runEffect('eff-mosaic')

		expect(layoutIds(grid)).toEqual([ids[0], ids[1]])
		expect(cellButton(grid, ids[0] ?? '')?.style.gridArea).toContain('span 2 / span 2')
		expect(grid.querySelectorAll('button.grid-empty').length).toBe(1)
		expect(grid.getLayout().length).toBe(3)
		viewer.destroy()
	})

	it('combines multi-tag filtering with include, exclude, prepend, and $current resize rules', async () => {
		const { viewer, grid, ids } = await openGrid(
			fast({
				markers: {
					0: [marker('m0', { tags: ['boats'], view: [0.1, 0.1, 0.4, 0.4], popupType: 'none' })],
					1: [marker('m1', { tags: ['boats', 'architecture'], view: [0.2, 0.2, 0.3, 0.3], popupType: 'none' })],
					2: [marker('m2', { tags: ['architecture'], view: [0.3, 0.3, 0.3, 0.3], popupType: 'none' })],
				},
			}),
		)

		const effect: Models.Grid.GridEffect = {
			id: 'eff-combined',
			name: 'Boats + Hero',
			steps: [
				{
					type: 'layout',
					source: { mode: 'tags', tags: ['boats'], match: 'any', zoomToMarker: true },
					rules: [
						{ target: ids[3] ?? '', include: true, position: 'prepend', size: [2, 2] },
						{ target: ids[0] ?? '', exclude: true },
					],
					duration: 0,
				},
			],
		}
		await grid.runEffect(effect)

		expect(layoutIds(grid)).toEqual([ids[3], ids[1]])
		expect(cellButton(grid, ids[3] ?? '')?.style.gridArea).toContain('span 2 / span 2')

		// match: 'all' narrows strictly to images having both tags
		await grid.runEffect({
			id: 'eff-all-tags',
			name: 'Both tags',
			steps: [
				{
					type: 'layout',
					source: { mode: 'tags', tags: ['boats', 'architecture'], match: 'all' },
					duration: 0,
				},
			],
		})
		expect(layoutIds(grid)).toEqual([ids[1]])
		viewer.destroy()
	})

	it('resizes $current even when invoked from single-image focus', async () => {
		const { viewer, grid, ids } = await openGrid(fast())
		const target = grid.getImage(ids[1] ?? '')
		expect(target).toBeDefined()
		await grid.gridFocus(target, { duration: 0 })
		expect(grid.$focussed?.id).toBe(ids[1])

		await grid.runEffect(
			{
				id: 'eff-resize',
				name: 'Enlarge current 2x2',
				steps: [{ type: 'resize', imageId: '$current', size: [2, 2], duration: 0 }],
			},
			{ sourceImageId: ids[1] },
		)

		expect(grid.$focussed).toBeUndefined()
		expect(layoutIds(grid).length).toBe(ids.length)
		expect(cellButton(grid, ids[1] ?? '')?.style.gridArea).toContain('span 2 / span 2')
		viewer.destroy()
	})

	it('triggers a named GridEffect via tour-event grid:effect', async () => {
		const { viewer, grid, ids } = await openGrid(fast())
		grid.setEffects([
			{
				id: 'eff-tour',
				name: 'Pair',
				steps: [
					{
						type: 'layout',
						cells: [
							{ id: ids[0], size: [1] },
							{ id: ids[2], size: [1] },
						],
						arrangement: 'row',
					},
				],
			},
		])

		viewer.el.dispatchEvent(
			new CustomEvent('tour-event', {
				detail: { start: 1, end: 1, action: 'grid:effect', data: 'eff-tour', active: true },
			}),
		)

		await waitFor(() => layoutIds(grid).length === 2, 4000, 'tour-event grid:effect')
		expect(layoutIds(grid)).toEqual([ids[0], ids[2]])
		viewer.destroy()
	})

	it('triggers marker.data.gridEffect on open, handles gridEffectOnClose, and respects editMode', async () => {
		const { viewer, grid, ids } = await openGrid(
			fast({
				withIds: (all) => ({
					0: [
						marker('m-eff', {
							popupType: 'none',
							data: {
								gridEffect: 'eff-marker',
								gridEffectOnClose: 'reset',
							},
						}),
						marker('m-inline', {
							popupType: 'none',
							data: {
								gridEffect: {
									id: 'inline-1',
									name: 'Focus #2',
									steps: [{ type: 'focus', imageId: all[2] ?? '', duration: 0 }],
								},
							},
						}),
					],
				}),
			}),
		)
		const opening = layoutIds(grid)
		grid.setEffects([
			{
				id: 'eff-marker',
				name: 'Two tiles',
				steps: [
					{
						type: 'layout',
						cells: [
							{ id: ids[0], size: [2, 2] },
							{ id: ids[1], size: [1] },
						],
						duration: 0,
					},
				],
			},
		])

		// In editMode, opening a marker does NOT execute gridEffect
		viewer.el.editMode.set(true)
		await openMarker(viewer, ids[0] ?? '', 'm-eff')
		await settleFrames(3)
		expect(layoutIds(grid)).toEqual(opening)
		viewer.el.state.marker.set(undefined)
		viewer.el.editMode.set(false)

		// In normal viewer mode, opening runs the named gridEffect
		await openMarker(viewer, ids[0] ?? '', 'm-eff')
		await waitFor(() => layoutIds(grid).length === 2, 4000, 'marker gridEffect')
		expect(layoutIds(grid)).toEqual([ids[0], ids[1]])

		// Closing the marker runs gridEffectOnClose: 'reset'
		viewer.el.state.marker.set(undefined)
		await waitFor(() => layoutIds(grid).length === opening.length, 4000, 'marker gridEffectOnClose reset')
		expect(layoutIds(grid)).toEqual(opening)

		// Inline marker effect focuses target image
		await openMarker(viewer, ids[0] ?? '', 'm-inline')
		await waitFor(() => grid.$focussed?.id === ids[2], 4000, 'inline marker gridEffect focus')
		viewer.destroy()
	})

	it('cancels an in-flight multi-step effect when superseded by reset()', async () => {
		const { viewer, grid, ids } = await openGrid(fast())
		const opening = layoutIds(grid)

		const pending = grid.runEffect({
			id: 'eff-cancel',
			name: 'Delayed focus',
			steps: [
				{ type: 'layout', cells: [{ id: ids[0], size: [1] }], duration: 0 },
				{ type: 'delay', seconds: 0.25 },
				{ type: 'focus', imageId: ids[2] ?? '', duration: 0 },
			],
		})

		await waitFor(() => layoutIds(grid).length === 1, 2000, 'first step applied')
		await grid.reset(0)
		await pending
		await settleFrames(4)

		expect(grid.$focussed).toBeUndefined()
		expect(layoutIds(grid)).toEqual(opening)
		viewer.destroy()
	})

	it('opens immediately on startEffectId without animating or delaying', async () => {
		const startEffect: Models.Grid.GridEffect = {
			id: 'eff-start',
			name: 'Hero Start',
			steps: [
				{ type: 'delay', seconds: 5 },
				{
					type: 'layout',
					source: { mode: 'all' },
					rules: [{ target: '$first', size: [2, 2] }],
					transition: 'behind-delayed',
					duration: 4,
				},
			],
		}
		const t0 = performance.now()
		const { viewer, grid, ids } = await openGrid({
			grid: { clickable: 'focus' },
			settings: {
				grid: {
					transitionDuration: 2,
					effects: [startEffect],
					startEffectId: 'eff-start',
				},
			},
		})
		await waitFor(() => layoutIds(grid).length === ids.length, 3000, 'startEffectId layout')
		const elapsed = performance.now() - t0

		// Must open immediately without waiting for the 5s delay or 4s transition!
		expect(elapsed).toBeLessThan(2000)
		expect(cellButton(grid, ids[0] ?? '')?.style.gridArea).toContain('span 2 / span 2')
		viewer.destroy()
	})

	it('lets a tagged marker keep its own view AND trigger a tag-zoom gridEffect targeting that tag', async () => {
		const boatView1: Models.Camera.View = [0.05, 0.05, 0.2, 0.2]
		const boatView2: Models.Camera.View = [0.6, 0.6, 0.25, 0.25]
		const boatViewOther: Models.Camera.View = [0.2, 0.3, 0.3, 0.3]

		const { viewer, grid, ids } = await openGrid(
			fast({
				markers: {
					0: [
						marker('boat-1', { tags: ['boats'], view: boatView1, popupType: 'none' }),
						marker('boat-2', {
							tags: ['boats'],
							view: boatView2,
							popupType: 'none',
							data: { gridEffect: 'eff-boats-zoom' },
						}),
					],
					2: [marker('boat-other', { tags: ['boats'], view: boatViewOther, popupType: 'none' })],
				},
			}),
		)

		grid.setEffects([
			{
				id: 'eff-boats-zoom',
				name: 'Boats Spotlight',
				steps: [
					{
						type: 'layout',
						source: { mode: 'tags', tags: ['boats'], match: 'any', zoomToMarker: true },
						duration: 0,
					},
				],
			},
		])

		await openMarker(viewer, ids[0] ?? '', 'boat-2')
		await waitFor(() => layoutIds(grid).length === 2, 4000, 'boats tag-zoom effect')
		expect(layoutIds(grid)).toEqual([ids[0], ids[2]])

		// The layout entry on image 0 must prefer the clicked marker's view (`boatView2`) over `boatView1`
		const entry0 = grid.getLayout().find((e) => e.id === ids[0])
		expect(entry0 && 'view' in entry0 ? entry0.view : undefined).toEqual(boatView2)
		viewer.destroy()
	})

	it('surfaces toolbar pages, hoisted cross-image marker tours, and video tours in Grid overview', async () => {
		const { viewer } = await openGrid(
			fast({
				markers: {
					0: [marker('m-lead', { view: [0.1, 0.1, 0.4, 0.4] })],
					1: [marker('m-next', { view: [0.2, 0.2, 0.4, 0.4] })],
				},
				bundleTours: (ids) => [
					{
						id: 't-cross',
						i18n: { en: { title: 'Cross-Image Tour' } },
						steps: [`m-lead,${ids[0]}`, `m-next,${ids[1]}`],
						stepInfo: [
							{ markerId: 'm-lead', micrioId: ids[0] ?? '', duration: 0 },
							{ markerId: 'm-next', micrioId: ids[1] ?? '', duration: 0 },
						],
						initialStep: 0,
					},
				],
				tours: {
					0: [
						{
							id: 'vt-grid',
							i18n: { en: { title: 'Grid Showcase', duration: 10, timeline: [], events: [] } },
						},
					],
				},
				pages: [
					{
						id: 'p-about',
						i18n: { en: { title: 'About Exhibition', content: '<p>Curatorial intro</p>' } },
					},
				],
			}),
		)

		const toolbar = viewer.el.querySelector('micrio-toolbar')
		expect(toolbar).not.toBeNull()
		await waitFor(
			() => Boolean(toolbar?.querySelector('micrio-menu[data-title="about exhibition"]')),
			3000,
			'about page in grid toolbar',
		)
		expect(toolbar?.querySelector('micrio-menu[data-title="cross-image tour"]')).not.toBeNull()
		expect(toolbar?.querySelector('micrio-menu[data-title="grid showcase"]')).not.toBeNull()
		viewer.destroy()
	})

	it('auto-opens a Grid welcome screen and executes close, mtour, and gridEffect CTA buttons', async () => {
		const { viewer, grid, ids } = await openGrid(
			fast({
				markers: {
					0: [marker('m-start', { view: [0.1, 0.1, 0.4, 0.4] })],
					1: [marker('m-second', { view: [0.2, 0.2, 0.4, 0.4] })],
				},
				bundleTours: (gridIds) => [
					{
						id: 't-welcome',
						i18n: { en: { title: 'Guided Journey' } },
						steps: [`m-start,${gridIds[0]}`, `m-second,${gridIds[1]}`],
						stepInfo: [
							{ markerId: 'm-start', micrioId: gridIds[0] ?? '', duration: 0 },
							{ markerId: 'm-second', micrioId: gridIds[1] ?? '', duration: 0 },
						],
						initialStep: 0,
					},
				],
				pages: [
					{
						id: 'p-welcome',
						i18n: { en: { title: 'Welcome', content: '<p>Choose your path</p>' } },
						buttons: [
							{ i18nTitle: { en: 'Explore Freely' }, type: 'close' },
							{ i18nTitle: { en: 'Start Tour' }, type: 'mtour', action: 't-welcome' },
							{ i18nTitle: { en: 'Compare Pair' }, type: 'gridEffect', action: 'eff-pair' },
						],
					},
				],
				imageSettings: {
					0: { start: { type: 'page', id: 'p-welcome' } },
				},
			}),
		)

		grid.setEffects([
			{
				id: 'eff-pair',
				name: 'Compare Pair',
				steps: [
					{
						type: 'layout',
						cells: [
							{ id: ids[0], size: [1, 1] },
							{ id: ids[1], size: [1, 1] },
						],
						arrangement: 'row',
						duration: 0,
					},
				],
			},
		])

		// Welcome screen auto-opens on Grid load
		await waitFor(
			() => {
				const pop = get(viewer.el.state.popover)
				return Boolean(pop && 'contentPage' in pop && pop.contentPage?.id === 'p-welcome')
			},
			3000,
			'welcome popover on grid load',
		)

		const findCta = (label: string) =>
			Array.from(viewer.el.querySelectorAll('micrio-popover menu.right button')).find(
				(b) => b.textContent?.trim() === label,
			) as HTMLButtonElement | undefined

		// 1. Click "Compare Pair" (`gridEffect`)
		await waitFor(() => Boolean(findCta('Compare Pair')), 3000, 'Compare Pair CTA rendered')
		findCta('Compare Pair')?.click()
		await waitFor(() => layoutIds(grid).length === 2, 3000, 'gridEffect CTA button')
		expect(layoutIds(grid)).toEqual([ids[0], ids[1]])

		// 2. Re-open welcome page and click "Start Tour" (`mtour`)
		const welcomePage = viewer.el.$current?.$data?.pages?.find((p) => p.id === 'p-welcome')
		expect(welcomePage).toBeDefined()
		viewer.el.state.popover.set({ contentPage: welcomePage })
		await waitFor(() => Boolean(findCta('Start Tour')), 3000, 'reopened welcome screen')
		findCta('Start Tour')?.click()
		await waitFor(() => viewer.el.state.$tour?.id === 't-welcome', 3000, 'mtour CTA button')

		// Stop tour, focus lead tile, and confirm welcome screen does NOT re-trigger
		viewer.el.state.tour.set(undefined)
		await settleFrames(2)
		const lead = grid.getImage(ids[0] ?? '')
		await grid.gridFocus(lead, { duration: 0 })
		await settleFrames(3)
		expect(get(viewer.el.state.popover)).toBeUndefined()
		viewer.destroy()
	})

	it('focuses tiles, opens marker popups, and runs mid-tour gridView effects in a Grid marker tour', async () => {
		const { viewer, grid, ids } = await openGrid(
			fast({
				markers: {
					0: [
						marker('m-step-0', {
							view: [0.1, 0.1, 0.4, 0.4],
							popupType: 'popup',
							data: { noAnimate: true },
							i18n: { en: { title: 'Portrait Intro', body: '<p>Step 1 text</p>' } },
						}),
					],
					1: [
						marker('m-step-1', {
							view: [0.2, 0.2, 0.4, 0.4],
							popupType: 'popup',
							data: { noAnimate: true, gridTourTransition: 'slide-right' },
							i18n: { en: { title: 'Mill Detail', body: '<p>Step 2 text</p>' } },
						}),
					],
					2: [
						marker('m-step-grid', {
							view: [0, 0, 1, 1],
							popupType: 'popup',
							data: {
								gridEffect: 'eff-mid-tour-pair',
								_meta: { gridView: true },
							},
							i18n: { en: { title: 'Side-by-Side Comparison', body: '<p>Grid overview step</p>' } },
						}),
					],
				},
				bundleTours: (gridIds) => [
					{
						id: 't-grid-full',
						i18n: { en: { title: 'Full Grid Tour' } },
						steps: [`m-step-0,${gridIds[0]}`, `m-step-1,${gridIds[1]}`, `m-step-grid,${gridIds[2]}`],
						stepInfo: [
							{ markerId: 'm-step-0', micrioId: gridIds[0] ?? '', duration: 0, gridView: false },
							{ markerId: 'm-step-1', micrioId: gridIds[1] ?? '', duration: 0, gridView: false },
							{ markerId: 'm-step-grid', micrioId: gridIds[2] ?? '', duration: 0, gridView: true },
						],
						initialStep: 0,
					},
				],
			}),
		)

		grid.setEffects([
			{
				id: 'eff-mid-tour-pair',
				name: 'Mid-Tour Pair',
				steps: [
					{
						type: 'layout',
						cells: [
							{ id: ids[1], size: [1, 1] },
							{ id: ids[2], size: [1, 1] },
						],
						arrangement: 'row',
						duration: 0,
					},
				],
			},
		])

		const tour = viewer.el.bundleTours?.find((t) => t.id === 't-grid-full')
		expect(tour).toBeDefined()
		viewer.el.state.tour.set(tour)

		// Step 1 focuses ids[0] and opens its marker popup
		await waitFor(() => grid.$focussed?.id === ids[0], 3000, 'step 1 focuses tile 0')
		await waitFor(
			() => viewer.el.querySelector('micrio-marker-popup')?.textContent?.includes('Portrait Intro') ?? false,
			4000,
			'step 1 marker popup',
		)

		// Step 2 focuses ids[1] with transition and opens its marker popup
		tour?.next?.()
		await waitFor(() => grid.$focussed?.id === ids[1], 3000, 'step 2 focuses tile 1')
		await waitFor(
			() => viewer.el.querySelector('micrio-marker-popup')?.textContent?.includes('Mill Detail') ?? false,
			4000,
			'step 2 marker popup',
		)

		// Step 3 (`gridView: true`) returns to Grid view, runs `eff-mid-tour-pair`, and opens popup
		tour?.next?.()
		await waitFor(() => grid.$focussed === undefined && layoutIds(grid).length === 2, 4000, 'step 3 gridView effect')
		expect(layoutIds(grid)).toEqual([ids[1], ids[2]])
		await waitFor(
			() => viewer.el.querySelector('micrio-marker-popup')?.textContent?.includes('Side-by-Side Comparison') ?? false,
			4000,
			'step 3 gridView marker popup',
		)

		// Stopping the tour cleans up `_markersShown`
		viewer.el.state.tour.set(undefined)
		await settleFrames(2)
		expect(get(grid._markersShown)).toEqual([])
		viewer.destroy()
	})

	it('does not focus a grid cell underneath when clicking a Welcome Screen CTA button', async () => {
		const { viewer, grid, ids } = await openGrid(
			fast({
				grid: { clickable: 'focus', panZoom: 'grid' },
				settings: { hookKeys: true },
				pages: [
					{
						id: 'p-welcome-click',
						i18n: { en: { title: 'Welcome', content: '<p>Intro</p>' } },
						buttons: [{ i18nTitle: { en: 'Explore Freely' }, type: 'close' }],
					},
				],
				imageSettings: {
					0: { start: { type: 'page', id: 'p-welcome-click' } },
				},
			}),
		)

		const findExploreBtn = () =>
			Array.from(viewer.el.querySelectorAll('micrio-popover menu.right button')).find(
				(b) => b.textContent?.trim() === 'Explore Freely',
			) as HTMLButtonElement | undefined

		await waitFor(() => Boolean(findExploreBtn()), 3000, 'Explore Freely CTA rendered')
		const btn = findExploreBtn()
		if (!btn) {
			throw new Error('Explore Freely button not found')
		}
		const rect = btn.getBoundingClientRect()
		const cx = rect.left + rect.width / 2
		const cy = rect.top + rect.height / 2

		btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: cx, clientY: cy }))
		btn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: cx, clientY: cy }))
		btn.click()
		await settleFrames(4)

		expect(get(viewer.el.state.popover)).toBeUndefined()
		expect(grid.$focussed).toBeUndefined()
		expect(layoutIds(grid)).toHaveLength(ids.length)
		viewer.destroy()
	})

	it('shows a reset button on filtered sub-layouts and auto-resets on tour end or video tour start', async () => {
		const { viewer, grid, ids } = await openGrid(fast())
		const pairEffect: Models.Grid.GridEffect = {
			id: 'eff-sub-pair',
			name: 'Sub Pair',
			steps: [
				{
					type: 'layout',
					cells: [
						{ id: ids[0], size: [1, 1] },
						{ id: ids[1], size: [1, 1] },
					],
					arrangement: 'row',
					duration: 0,
				},
			],
		}
		grid.setEffects([pairEffect])

		// 1. Sub-layout shows reset button; clicking it returns to full opening layout
		await grid.runEffect('eff-sub-pair')
		expect(layoutIds(grid)).toEqual([ids[0], ids[1]])
		const resetBtn = viewer.el.querySelector<HTMLButtonElement>('micrio-button.grid-reset button')
		expect(resetBtn).not.toBeNull()
		resetBtn?.click()
		await waitFor(() => layoutIds(grid).length === ids.length, 3000, 'reset button restores full grid')
		expect(viewer.el.querySelector('micrio-button.grid-reset')).toBeNull()

		// 2. Starting a Grid video tour while in a filtered sub-layout auto-resets to full grid
		await grid.runEffect('eff-sub-pair')
		expect(layoutIds(grid)).toEqual([ids[0], ids[1]])
		viewer.el.state.tour.set({
			id: 'vt-showcase',
			i18n: { en: { title: 'Showcase', duration: 10, timeline: [], events: [] } },
		})
		await waitFor(() => layoutIds(grid).length === ids.length, 3000, 'video tour auto-resets sub-layout')

		// 3. Ending a tour while in a sub-layout auto-resets back to full grid
		await grid.runEffect('eff-sub-pair')
		expect(layoutIds(grid)).toEqual([ids[0], ids[1]])
		viewer.el.state.tour.set(undefined)
		await waitFor(() => layoutIds(grid).length === ids.length, 3000, 'tour end auto-resets grid')
		expect(grid._hasHistory).toBe(false)
		viewer.destroy()
	})

	it('parses named, inline JSON, and invalid grid:effect payloads', () => {
		const empty: string | undefined = undefined
		expect(parseGridEffectPayload(empty)).toBeUndefined()
		expect(parseGridEffectPayload('   ')).toBeUndefined()
		expect(parseGridEffectPayload('  eff-1  ')).toBe('eff-1')
		const inline = { id: 'e1', name: 'Inline', steps: [{ type: 'reset' }] }
		expect(parseGridEffectPayload(JSON.stringify(inline))).toEqual(inline)
		// Invalid JSON returns undefined; valid JSON not matching GridEffect falls back to raw string
		expect(parseGridEffectPayload('{not valid')).toBeUndefined()
		expect(parseGridEffectPayload('{"foo":1}')).toBe('{"foo":1}')
	})

	it('supports select, current, tour, and empty-tag sources, cell options, and rule positioning', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		const { viewer, grid, ids } = await openGrid(
			fast({
				markers: {
					0: [marker('mNoView', { tags: ['detail'], x: 0.2, y: 0.8, view: undefined, popupType: 'none' })],
					1: [marker('mWithView', { tags: ['detail'], view: [0.1, 0.1, 0.4, 0.4], popupType: 'none' })],
				},
			}),
		)

		// Mode A: explicit cells with from, z, cover, markerId (fallback rect without view), and unknown ID skipped
		await grid.runEffect({
			id: 'eff-cells-opts',
			name: 'Cell Options',
			steps: [
				{
					type: 'layout',
					cells: [
						{ id: ids[0], markerId: 'mNoView', from: '$first', z: 3, cover: true },
						{ id: 'nonexistent', size: [1] },
						{ id: ids[1], size: [2, 1], markerId: 'mWithView', cover: false },
					],
					transition: 'crossfade',
					duration: 0.01,
				},
			],
		})
		expect(layoutIds(grid)).toEqual([ids[0], ids[1]])

		// Mode B: select + rules (append existing, prepend existing, from/z/cover/markerId, unknown rule target ignored)
		await grid.runEffect({
			id: 'eff-select-rules',
			name: 'Select + Rules',
			steps: [
				{
					type: 'layout',
					source: { mode: 'select', ids: [ids[0], ids[1], ids[2], 'missing'] },
					rules: [
						{ target: ids[2], position: 'prepend', from: '$first', z: 2, cover: true },
						{ target: ids[0], position: 'append', markerId: 'mNoView' },
						{ target: ids[3], include: true, position: 'append' },
						{ target: 'missing', size: [2] },
					],
					duration: 0,
				},
			],
		})
		expect(layoutIds(grid)).toEqual([ids[2], ids[1], ids[0], ids[3]])

		// Mode B: current layout source
		await grid.runEffect({
			id: 'eff-current',
			name: 'Current',
			steps: [{ type: 'layout', source: { mode: 'current' }, duration: 0 }],
		})
		expect(layoutIds(grid)).toEqual([ids[2], ids[1], ids[0], ids[3]])

		// Mode B: tags with empty list matches all images
		await grid.runEffect({
			id: 'eff-empty-tags',
			name: 'Empty Tags',
			steps: [{ type: 'layout', source: { mode: 'tags', tags: [] }, duration: 0 }],
		})
		expect(layoutIds(grid)).toHaveLength(ids.length)

		// Mode B: tour source pulls unique micrioIds from active marker tour stepInfo
		viewer.el.state.tour.set({
			id: 'mt-grid',
			steps: [],
			stepInfo: [{ micrioId: ids[1] }, { micrioId: ids[2] }, { micrioId: ids[1] }],
		} as unknown as Models.ImageData.MarkerTour)
		await grid.runEffect({
			id: 'eff-tour',
			name: 'Tour Source',
			steps: [{ type: 'layout', source: { mode: 'tour' }, duration: 0 }],
		})
		expect(layoutIds(grid)).toEqual([ids[1], ids[2]])
		viewer.el.state.tour.set(undefined)
		await settleFrames(2)

		// Layout step matching 0 images warns and skips; focus with unknown image warns and skips
		await grid.runEffect({
			id: 'eff-empty-warns',
			name: 'Empty Warns',
			steps: [
				{ type: 'layout', source: { mode: 'select', ids: ['missing'] }, duration: 0 },
				{ type: 'focus', imageId: 'missing', duration: 0 },
			],
		})
		expect(warn).toHaveBeenCalled()
		warn.mockRestore()
		viewer.destroy()
	})

	it('executes flyTo, resize in overview, fadeDuration, delay, switchToGrid, back, and reset steps', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		const { viewer, grid, ids } = await openGrid(
			fast({
				markers: {
					0: [marker('mFly', { tags: ['hero'], view: [0.1, 0.1, 0.4, 0.4], popupType: 'none' })],
				},
			}),
		)

		// Resize while in overview (unfocused) — resizes existing entry and prepends an unmounted entry
		await grid.runEffect({
			id: 'eff-overview-resize',
			name: 'Overview Resize',
			steps: [
				{ type: 'layout', source: { mode: 'select', ids: [ids[0], ids[1]] }, duration: 0 },
				{ type: 'resize', imageId: ids[0], size: [2, 2], duration: 0 },
				{ type: 'resize', imageId: ids[2], size: [2, 1], duration: 0 },
				{ type: 'resize', imageId: 'missing', size: [2, 2], duration: 0 },
			],
		})
		expect(layoutIds(grid)).toEqual([ids[2], ids[0], ids[1]])

		// flyTo (instant and animated, by imageIds and by tags, plus empty warning)
		await grid.runEffect(
			{
				id: 'eff-flyto-instant',
				name: 'FlyTo Instant',
				steps: [{ type: 'flyTo', imageIds: [ids[0]], tags: ['hero'], duration: 0 }],
			},
			{ instant: true },
		)

		await grid.runEffect({
			id: 'eff-flyto-full',
			name: 'FlyTo + Choreography',
			steps: [
				{ type: 'fadeDuration', seconds: 0.05 },
				{ type: 'delay', seconds: 0.01 },
				{ type: 'flyTo', tags: ['hero'], duration: 0 },
				{ type: 'flyTo', imageIds: ['missing'], duration: 0 },
				{ type: 'switchToGrid' },
				{ type: 'back', duration: 0 },
				{ type: 'reset', duration: 0 },
			],
		})
		expect(warn).toHaveBeenCalled()
		warn.mockRestore()
		viewer.destroy()
	})

	it('exposes currentImages, addImage, showMarkers, getImageAtPoint, _getImageAt, resize, and serial tour pause/play', async () => {
		const { viewer, grid, ids } = await openGrid(fast({ settings: { initType: 'cover' } }))
		await settleFrames(3)

		// currentImages reflects displayed tiles
		expect(grid.currentImages.length).toBe(ids.length)

		// addImage registers a new bundle idempotently
		const added = grid.addImage({
			id: 'dynAdded1',
			info: { id: 'dynAdded1', width: 1000, height: 800, tileSize: 512, is360: false } as Models.ImageInfo.ImageInfo,
		})
		expect(added.id).toBe('dynAdded1')
		expect(grid.addImage({ id: 'dynAdded1', info: added.$info })).toBe(added)
		expect(grid.getImage('dynAdded1')).toBe(added)

		// showMarkers supports 'all', explicit array, and 'none'
		grid.showMarkers('all')
		expect(get(grid._markersShown).length).toBe(grid.images.length)
		grid.showMarkers([grid.images[0]])
		expect(get(grid._markersShown)).toEqual([grid.images[0]])
		grid.showMarkers('none')
		expect(get(grid._markersShown)).toEqual([])

		// getImageAtPoint hits a placed tile at its viewport centre and misses off-canvas coords
		const first = grid.currentImages[0]
		const [vx, vy, vw, vh] = first.camera.getViewportRect()
		const hit = grid.getImageAtPoint(vx + vw / 2, vy + vh / 2)
		expect(hit?.image.id).toBe(first.id)
		expect(grid.getImageAtPoint(-100, -100)).toBeUndefined()

		// _getImageAt resolves tile at client coordinates and respects focused image
		const hostRect = viewer.el.getBoundingClientRect()
		const at = grid._getImageAt(hostRect.left + vx + vw / 2, hostRect.top + vy + vh / 2)
		expect(at).toBeDefined()

		// Host resize re-measures layout and cover views
		viewer.el.style.width = '720px'
		viewer.el.style.height = '540px'
		viewer.el.dispatchEvent(new Event('resize'))
		// Second resize at same dimensions hits the unchanged-size guard
		viewer.el.dispatchEvent(new Event('resize'))

		// Serial tour pause/play forwards to child image cameras
		viewer.el.dispatchEvent(new Event('serialtour-pause'))
		viewer.el.dispatchEvent(new Event('serialtour-play'))

		viewer.destroy()
	})
})

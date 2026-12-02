import type { Models } from '$types/models'
import type { Engine } from '$render/engine'
import type { HTMLMicrioElement } from '$core/element'

import { MicrioImage } from '$core/image'
import { MicrioError } from '$core/error'
import { DataLoader } from '$utils/dataLoader'
import { archive } from '$utils/archive'
import { createElement } from '$utils/dom'
import { isRecord } from '$utils/object'
import { BASEPATH, BASEPATH_V5 } from '$core/globals'
import { Grid } from '$grid/grid'
import { computePageLayout } from '$book/core/layout'

/** The image indices of each logical page: cover pages alone, then pairs. Shared by the
 *  constructor (to mark spread followers) and `_getPageLayout`, so the two cannot disagree.
 */
function spreadPageIdxes(count: number, coverPages: number): number[][] {
	const pages: number[][] = []
	let i = 0
	for (; i < Math.min(coverPages, count); i++) {
		pages.push([i])
	}
	for (; i < count; i += 2) {
		const page = [i]
		if (i + 1 < count) {
			page.push(i + 1)
		}
		pages.push(page)
	}
	return pages
}

/** Fits an image within its slot area while maintaining aspect ratio (like `object-fit: contain`).
 *  The slot is defined in normalized coordinates [x, y, width, height] within a virtual container
 *  of `containerWidth`×`containerHeight` pixels. Returns a centered sub-area `[x, y, width, height]`
 *  that contains the image without stretching.
 */
function fitArea(
	slot: Models.Camera.View,
	containerWidth: number,
	containerHeight: number,
	imageWidth: number,
	imageHeight: number,
): Models.Camera.View {
	const [x, y, w, h] = slot
	const slotW = w * containerWidth
	const slotH = h * containerHeight
	const scale = Math.min(slotW / imageWidth, slotH / imageHeight)
	const renderW = (imageWidth * scale) / containerWidth
	const renderH = (imageHeight * scale) / containerHeight
	const cx = x + w / 2
	const cy = y + h / 2
	return [cx - renderW / 2, cy - renderH / 2, renderW, renderH]
}

/** The rectangle a spread's right-hand page occupies inside the left-hand page's image space.
 *  Both pages then share one pixel scale and meet flush at the spine, centred vertically. A
 *  swipe spread page renders both this way inside a single canvas, so it zooms as one entity.
 */
function spreadFollowerArea(
	leader: Models.ImageInfo.ImageInfo,
	follower: Models.ImageInfo.ImageInfo,
): Models.Camera.View {
	const rW = leader.width > 0 && follower.width > 0 ? follower.width / leader.width : 1
	const rH = leader.height > 0 && follower.height > 0 ? follower.height / leader.height : 1
	return [1, (1 - rH) / 2, rW, rH]
}

/** Compare two optional archive metadata values (strings or numbers), inverting for descending sorts. */
function compareOptional<T extends string | number>(a: T | undefined, b: T | undefined, invert: boolean): number {
	// Not `!a`: `0` and `''` are legitimate values.
	if (a === undefined || b === undefined || a === b) {
		return 0
	}
	const less = a < b ? -1 : 1
	return invert ? -less : less
}

/** True for arrays, but keeps the element type `unknown` (`Array.isArray` narrows to `any[]`). */
function isUnknownArray(value: unknown): value is unknown[] {
	return Array.isArray(value)
}

/** Narrows a custom-settings `grid.clickable` leaf to the values the grid understands. */
function toGridClickable(settings: unknown): 'focus' | 'zoom' | false | undefined {
	if (!isRecord(settings)) {
		return undefined
	}
	const { grid } = settings
	if (!isRecord(grid)) {
		return undefined
	}
	const { clickable } = grid
	return clickable === 'focus' || clickable === 'zoom' || clickable === false ? clickable : undefined
}

/** A IIIF canvas body: the image service plus the dimensions the gallery needs. */
interface IIIFCanvasBody {
	id: string
	width: number
	height: number
	format?: string
}

/**
 * Narrow one IIIF canvas `body` value to a usable source.
 *
 * Only an Image API `service` counts: Micrio renders tiled IIIF, so the body's own
 * representation URI is ignored and a body without a service is not a canvas at all.
 * Dimensions must be numbers for the same reason — they size the tile grid. This is
 * why the cookbook's minimal single-image manifest (a plain PNG body, no service)
 * cannot be opened; see the boundaries on {@link Gallery._fromIIIF}.
 */
function toIIIFCanvasBody(value: unknown): IIIFCanvasBody | undefined {
	if (!isRecord(value)) {
		return undefined
	}
	const service = isUnknownArray(value.service) ? value.service[0] : undefined
	if (!isRecord(service) || typeof service.id !== 'string') {
		return undefined
	}
	if (typeof value.width !== 'number' || typeof value.height !== 'number') {
		return undefined
	}
	return {
		id: service.id,
		width: value.width,
		height: value.height,
		format: typeof value.format === 'string' ? value.format : undefined,
	}
}

/**
 * Collects and enriches marker tours authored on any item in a gallery/bundle
 * (merging optional hoisted bundle tours and deduplicating by tour ID).
 */
function collectGalleryMarkerTours(
	items: readonly { id: string; data?: Models.ImageData.ImageData }[],
	extraTours?: readonly Models.ImageData.MarkerTour[],
): Models.ImageData.MarkerTour[] {
	const dataById = new Map<string, Models.ImageData.ImageData>()
	for (const item of items) {
		if (item.id && item.data) {
			dataById.set(item.id, item.data)
		}
	}
	const seen = new Set<string>()
	const collected: Models.ImageData.MarkerTour[] = []
	const pushTour = (tour: Models.ImageData.MarkerTour): void => {
		if (tour.id) {
			if (seen.has(tour.id)) {
				return
			}
			seen.add(tour.id)
		}
		collected.push(tour)
	}
	for (const extra of extraTours ?? []) {
		if (extra.steps?.length) {
			pushTour(extra)
		}
	}
	for (const item of items) {
		const ownerId = item.id
		for (const rawTour of item.data?.markerTours ?? []) {
			if (!rawTour.steps?.length) {
				continue
			}
			if (rawTour.stepInfo?.length) {
				pushTour(rawTour)
				continue
			}
			let chapter = -1
			const stepInfo: Models.ImageData.MarkerTourStepInfo[] = []
			const normalizedSteps: string[] = []
			for (const s of rawTour.steps) {
				const [markerId, rawImgId] = s.split(',')
				const micrioId = rawImgId || ownerId
				const marker =
					dataById.get(micrioId)?.markers?.find((m) => m.id === markerId) ??
					DataLoader._getBundleImageSync(micrioId)?.data?.markers?.find((m) => m.id === markerId)
				if (!marker) {
					continue
				}
				const anyLang = marker.i18n ? Object.values(marker.i18n)[0] : undefined
				if (anyLang?.title) {
					chapter = stepInfo.length
				}
				const vtLang = marker.videoTour?.i18n ? Object.values(marker.videoTour.i18n)[0] : undefined
				const duration = vtLang?.duration ?? anyLang?.audio?.duration ?? 0
				normalizedSteps.push(`${markerId},${micrioId}`)
				stepInfo.push({
					markerId,
					micrioId,
					duration,
					startView: marker.view,
					gridView: Boolean(marker.data?._meta?.gridView || marker.data?._meta?.gridAction),
					chapter,
				})
			}
			if (stepInfo.length > 0) {
				pushTour({
					...rawTour,
					steps: normalizedSteps,
					stepInfo,
					duration: stepInfo.reduce((sum, si) => sum + (si.duration || 0), 0),
					initialStep: 0,
				})
			}
		}
	}
	return collected
}

/** Manages a collection of gallery images with navigation (swipe, switch, grid, album). */
export class Gallery {
	/** @internal */
	readonly _config: Models.GalleryConfig
	/** @internal */
	readonly _images: MicrioImage[]

	#parent: MicrioImage | null = null
	#zoomOutHandler: (() => Promise<void>) | undefined
	#book3d: Models.Book3D.Controller | undefined

	/** @internal */
	readonly _items: Models.ImageInfo.ImageInfo[]

	/** Max width for the virtual container canvas (switch/omni galleries). */
	#containerWidth = 0
	/** Max height for the virtual container canvas (switch/omni galleries). */
	#containerHeight = 0

	/** Read-only list of all {@link MicrioImage} instances in this gallery. */
	get images(): readonly MicrioImage[] {
		return this._images
	}

	/** The synthetic parent {@link MicrioImage} hosting this gallery/grid canvas, if attached. */
	get hostImage(): MicrioImage | undefined {
		return this.#parent ?? undefined
	}

	/** The {@link Grid} controller for this gallery, when `type === 'grid'` and attached. */
	get grid(): Grid | undefined {
		return this.#parent?.grid
	}

	/** The 3D book cinematic controller for this gallery, when `type === 'book3d'` and mounted. */
	get book3d(): Models.Book3D.Controller | undefined {
		return this.#book3d
	}

	/** @internal Registers or clears the mounted 3D book controller facade. */
	_setBook3d(controller?: Models.Book3D.Controller): void {
		this.#book3d = controller
	}

	/** Finds a {@link MicrioImage} in this gallery by its Micrio ID. */
	getImage(id: string): MicrioImage | undefined {
		return this._images.find((img) => img.id === id)
	}

	/* @internal */
	constructor(
		items: Models.ImageInfo.ImageInfo[],
		engine: Engine,
		config: Models.GalleryConfig,
		bundles?: Models.ImageBundle.BundleImage[],
	) {
		this._items = items

		// Book3D albums are always laid out as a book: a single cover page
		// followed by image spreads.
		const isBook3d = config.type === 'book3d'
		this._config = isBook3d ? { ...config, isSpreads: true, coverPages: 1 } : config

		const isSwitch = config.type === 'switch'
		const { isSpreads } = this._config
		const coverPages = isSpreads ? (this._config.coverPages ?? 0) : 0

		// A swipe album's strip draws a spread page as ONE page canvas: the page's first image
		// owns that canvas and the rest are embeds of it, sharing its camera. Each follower gets
		// its rectangle in the leader's image space here, while the image list is still at hand.
		const spreadFollowers = new Map<number, number>()
		if (isSpreads && config.type === 'swipe') {
			for (const page of spreadPageIdxes(items.length, coverPages)) {
				const [leader, ...followers] = page
				for (const follower of followers) {
					spreadFollowers.set(follower, leader)
				}
			}
		}

		if (isSwitch) {
			this.#containerHeight = Math.max(...items.map((p) => p.height))
			this.#containerWidth = Math.max(...items.map((p) => p.width * (isSpreads ? 2 : 1)))
		}

		this._images = items.map((info, i) => {
			const bundle = bundles?.[i] ?? DataLoader._getBundleImageSync(info.id)
			const imageSettings = { ...config.settings }
			if (bundle?.settings) {
				Object.assign(imageSettings, bundle.settings)
			}

			// Propagate archive layer offset so child images adjust their level count
			// and generate thumbSrc URLs that match what the archive stores.
			if (config.archiveLayerOffset !== undefined) {
				const existing: unknown = imageSettings.gallery
				imageSettings.gallery = {
					...(isRecord(existing) ? existing : undefined),
					archive: true,
					archiveLayerOffset: config.archiveLayerOffset,
				}
			}

			const opts: Partial<MicrioImage['opts']> = {}
			const data = bundle?.data

			if (isSwitch) {
				opts.isEmbed = true
				opts.useParentCamera = true

				let slot: Models.Camera.View

				if (!isSpreads) {
					slot = [0, 0, 1, 1]
				} else {
					const rel = i - coverPages
					if (rel < 0 || (i === items.length - 1 && rel % 2 === 0)) {
						slot = [0.25, 0, 0.5, 1]
					} else if (rel % 2 === 0) {
						slot = [0, 0, 0.5, 1]
					} else {
						slot = [0.5, 0, 0.5, 1]
					}
				}

				let area = fitArea(slot, this.#containerWidth, this.#containerHeight, info.width, info.height)

				if (isSpreads) {
					if (slot[0] === 0.5) {
						area[0] = 0.5
					} else if (slot[0] === 0) {
						const w = area[2]
						area[0] = 0.5 - w
					}
				}

				opts.area = area
			} else if (spreadFollowers.has(i)) {
				// A swipe spread page: this image renders inside the page canvas its leader owns,
				// positioned in the leader's image space (flush at the spine, one shared scale).
				const leaderIndex = spreadFollowers.get(i)
				const leader = leaderIndex === undefined ? undefined : items[leaderIndex]
				if (leader !== undefined) {
					opts.isEmbed = true
					opts.useParentCamera = true
					opts.area = spreadFollowerArea(leader, info)
				} else {
					opts.area = [i, 0, 1, 1]
				}
			} else {
				opts.area = [i, 0, 1, 1]
			}

			return new MicrioImage(
				engine,
				{
					id: info.id,
					info,
					settings: imageSettings,
					data,
				},
				opts,
			)
		})
	}

	// --- Factory Methods ---

	/**
	 * Creates a gallery directly from in-memory {@link Models.ImageBundle.BundleImage} items
	 * without requiring a published `bundle.json`.
	 * @internal
	 */
	static _fromBundles(
		items: Models.ImageBundle.BundleImage[],
		engine: Engine,
		config: Models.GalleryConfig,
	): Gallery | null {
		if (items.length === 0) {
			return null
		}
		const infos = items.map((item) => ({ ...item.info, id: item.id || item.info.id }))
		return new Gallery(infos, engine, config, items)
	}

	/**
	 * Create a gallery from a IIIF Presentation API 3 manifest. Returns null for single-image
	 * manifests and raw Image API responses.
	 *
	 * The boundaries, pinned by `tests/browser/gallery/gallery-iiif.test.ts`:
	 *
	 * - Only a canvas body carrying an Image API `service` (with a string `id`, and numeric
	 *   `width`/`height`) is usable. The body's own URI is never read, so a manifest of plain
	 *   image URIs — the cookbook's minimal `recipe/0001-mvm-image` — has no canvases at all.
	 * - A manifest with zero usable canvases throws `NO_CANVASES` **before** the single-canvas
	 *   fallback in the element, so it renders `micrio-error` rather than one of its images.
	 * - Presentation 2 (`@type: 'sc:Manifest'`, or anything with `sequences`) throws
	 *   `IIIF_V2_UNSUPPORTED`. A raw Presentation 2 `info.json` is *not* that: it is an Image
	 *   API response and still opens (see `#handleIIIF` in `$core/element`).
	 * - A response that is neither a usable manifest nor an `info.json` with numeric dimensions
	 *   is rejected as `UNSUPPORTED_IIIF` instead of becoming a blank image.
	 * - Presentation 4's manifest-level `services` expansion is unread: the v4 spec still
	 *   requires `service` on the body.
	 * @internal
	 */
	static _fromIIIF(resp: unknown, engine: Engine): Gallery | null {
		if (!isRecord(resp)) {
			return null
		}
		if (resp['@type'] === 'sc:Manifest' || resp['sequences'] != null) {
			throw new MicrioError('IIIF_V2_UNSUPPORTED', {
				displayMessage: 'Only IIIF Presentation API 3 manifests are supported',
			})
		}

		if (resp.type === 'Manifest') {
			const canvases: IIIFCanvasBody[] = []
			const pages = Array.isArray(resp.items) ? resp.items : []
			for (const page of pages) {
				if (!isRecord(page)) {
					continue
				}
				const canvas = isUnknownArray(page.items) ? page.items[0] : undefined
				if (!isRecord(canvas)) {
					continue
				}
				const annotation = isUnknownArray(canvas.items) ? canvas.items[0] : undefined
				if (!isRecord(annotation)) {
					continue
				}
				const bodies = Array.isArray(annotation.body) ? annotation.body : [annotation.body]
				for (const body of bodies) {
					const b = toIIIFCanvasBody(body)
					if (b) {
						canvases.push(b)
					}
				}
			}

			if (canvases.length === 0) {
				throw new MicrioError('NO_CANVASES', { displayMessage: 'No valid IIIF canvases found in the manifest' })
			}

			const images = canvases.map((b): Models.ImageInfo.ImageInfo => ({
				id: b.id,
				path: b.id.replace(/\/[^/]*$/, ''),
				version: '',
				width: b.width,
				height: b.height,
				isWebP: b.format === 'image/webp',
				isPng: b.format === 'image/png',
				isIIIF: true,
			}))

			if (images.length === 1) {
				return null
			}

			return new Gallery(images, engine, { type: 'swipe', settings: {} })
		}

		return null
	}

	/** @internal */
	static _fromAssets(
		assets: Models.Assets.Image[],
		engine: Engine,
		micrio: HTMLMicrioElement,
		opts?: { startId?: string; basePath?: string },
	): Gallery {
		const path = opts?.basePath ?? micrio.$current?._dataPath ?? BASEPATH

		const items: Models.ImageInfo.ImageInfo[] = []
		for (const c of assets) {
			const id = c.micrioId ?? c.id
			if (!id) {
				continue
			}
			items.push({
				id,
				path,
				version: '',
				width: c.width,
				height: c.height,
				isDeepZoom: c.isDeepZoom,
				isPng: c.isPng,
				isWebP: c.isWebP,
			})
		}

		return new Gallery(items, engine, {
			type: 'swipe',
			startId: opts?.startId,
			settings: { skipMeta: true, noLogo: true },
		})
	}

	/** @internal */
	static async _fromAlbum(
		albumId: string,
		engine: Engine,
		opts?: { startId?: string; path?: string; onProgress?: (n: number) => void },
	): Promise<Gallery | null> {
		const aInfo = DataLoader._getAlbum(albumId)
		if (!aInfo) {
			return null
		}

		const path = opts?.path ?? DataLoader._getOrganisation()?.baseUrl ?? BASEPATH_V5

		if (aInfo.archive) {
			await archive.load(path, `g/${aInfo.archive}`, opts?.onProgress)
		}

		const config: Partial<Models.GalleryConfig> = {
			...aInfo,
			startId: opts?.startId ?? aInfo.startId,
		}
		if (aInfo.settings) {
			config.settings = { ...aInfo.settings }
		}

		if (aInfo.type === 'grid' && aInfo.archive) {
			const gridClickable = config.grid?.clickable ?? toGridClickable(config.settings)
			const settings: Record<string, unknown> = { zoomLimit: 15, minimap: false, ...config.settings }
			if ((gridClickable === 'focus' || gridClickable === 'zoom') && settings.hookKeys === undefined) {
				settings.hookKeys = true
			}
			config.settings = settings
		}

		const index = aInfo.archive ? await Gallery.#getArchiveIndex(aInfo.archive.split('.')[0], path) : undefined
		if (index) {
			config.archiveLayerOffset = index.delta
			// The caller's startId (the element's own id) only wins when the album
			// actually contains that image; otherwise the album's own setting is the
			// author's intent. `#renderGallery` clamps an unknown id to page 0.
			const known = new Set(index.images.map((image) => image.id))
			if (!opts?.startId || !known.has(opts.startId)) {
				config.startId = aInfo.startId ?? opts?.startId
			}
		}
		const { sort, pageOrder } = config
		if (index?.images) {
			if (sort) {
				index.images.sort(Gallery.#sortArchiveImages(sort))
			}
			if (pageOrder?.length) {
				const rank = new Map<string, number>()
				for (let idx = 0; idx < pageOrder.length; idx++) {
					rank.set(pageOrder[idx], idx)
				}
				index.images.sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity))
			}
		}
		const rawImages = index?.images ?? []

		const items = []
		for (const i of rawImages) {
			items.push({ ...i, path, version: '' })
		}
		return new Gallery(items, engine, {
			...config,
			type: config.type ?? 'swipe',
		})
	}

	// --- Static Helpers ---

	static #getArchiveIndex = (
		id: string,
		path: string,
	): Promise<{ delta?: number; images: Models.ImageInfo.ImageInfo[] }> =>
		archive.get<{ images: Models.ImageInfo.ImageInfo[] }>(`${path}${id}.json`)

	static #sortArchiveImages(
		sort: string | undefined,
	): (a: Models.ImageInfo.ImageInfo, b: Models.ImageInfo.ImageInfo) => number {
		switch (sort) {
			case 'random': {
				return () => Math.random() - 0.5
			}
			case 'name': {
				return (a, b) => compareOptional(a.title, b.title, false)
			}
			case '-name': {
				return (a, b) => compareOptional(a.title, b.title, true)
			}
			case '-created': {
				return (a, b) => compareOptional(a.created, b.created, true)
			}
			default: {
				return (a, b) => compareOptional(a.created, b.created, false)
			}
		}
	}

	// --- Page Layout (spread-aware) ---

	/** @internal Compute which image indices belong to each logical page.
	 *  For spread albums, cover pages are single-image pages and remaining images
	 *  are paired into spreads. For regular albums each image is its own page.
	 *  A book3d album uses the book's own layout, so the album and the viewer
	 *  agree on the page count (otherwise the gallery's extra page can never be
	 *  displayed: `BookViewer.goto` clamps it away). */
	_getPageLayout(): { pages: number[][]; numPages: number } {
		let pages: number[][]

		if (this._config.type === 'book3d') {
			pages = computePageLayout(this._images.map((image) => image.$info)).pageIdxes
		} else if (this._config.isSpreads) {
			pages = spreadPageIdxes(this._images.length, this._config.coverPages ?? 0)
		} else {
			pages = this._images.map((_, i) => [i])
		}

		return { pages, numPages: pages.length }
	}

	// --- Instance Methods ---

	/** @internal */
	_attach(parent: MicrioImage): void {
		this.#parent = parent

		if (this._config.type === 'grid') {
			const { micrio } = parent.engine
			const gridEl = createElement(Grid.tag, {
				setProps: { micrio, image: parent, gallery: this },
			})
			if (gridEl instanceof Grid) {
				parent.grid = gridEl
			}
		}

		// Book3D albums ship their own WebGL renderer on the shared `<canvas>`,
		// so the Micrio engine and WebGL stay uninitialized (and inert) while loaded.
		if (this._config.type === 'book3d') {
			parent.engine._book3d = true
		}
	}

	// --- Element Opening ---

	/** @internal Build gallery BundleImage and open the parent gallery image on the `<micr-io>` element. */
	async _openOn(micrio: HTMLMicrioElement): Promise<void> {
		const isSwitch = this._config.type === 'switch'
		const gallerySettings: Partial<Models.ImageInfo.Settings> = {
			view: [0, 0, 1, 1],
			gallery: { ...this._config },
			pinchZoomOutLimit: isSwitch ? true : undefined,
		}

		if (this._config.settings) {
			Object.assign(gallerySettings, this._config.settings)
		}

		// Surface album-level storytelling (tours, custom menu pages, welcome screen) on the
		// synthetic gallery host (`id === ''`) so `<micrio-toolbar>`, `<micrio-main>`, and
		// `<micrio-popover>` work seamlessly in Grid/Album views.
		// `micrio.bundleTours` is already populated by `MicrioImage` construction when a
		// published bundle carries hoisted `tours`; merge any per-item `markerTours` alongside it.
		const extraTours =
			micrio.bundleTours ?? (this._config.startId ? DataLoader._getBundleTours(this._config.startId) : undefined)
		const collectedTours = collectGalleryMarkerTours(
			this._images.map((img) => ({ id: img.id, data: img.$data })),
			extraTours,
		)
		if (collectedTours.length > 0) {
			micrio.bundleTours = collectedTours
		}

		const leadImage = this._images[0]
		const pages = leadImage?.$data?.pages?.length
			? leadImage.$data.pages
			: this._images.find((img) => img.$data?.pages?.length)?.$data?.pages
		const seenVideoTours = new Set<string>()
		const videoTours: Models.ImageData.VideoTour[] = []
		const revision: Record<string, number> = {}
		for (const img of this._images) {
			const d = img.$data
			if (!d) {
				continue
			}
			for (const vt of d.tours ?? []) {
				if (vt.id && seenVideoTours.has(vt.id)) {
					continue
				}
				if (vt.id) {
					seenVideoTours.add(vt.id)
				}
				videoTours.push(vt)
			}
			if (d.revision) {
				for (const [lang, ts] of Object.entries(d.revision)) {
					if (typeof ts === 'number' && (revision[lang] === undefined || ts > revision[lang])) {
						revision[lang] = ts
					}
				}
			}
		}
		const hostData: Models.ImageData.ImageData | undefined =
			pages?.length || videoTours.length > 0 || collectedTours.length > 0 || Object.keys(revision).length > 0
				? {
						...(Object.keys(revision).length > 0 ? { revision } : {}),
						...(pages?.length ? { pages } : {}),
						...(videoTours.length > 0 ? { tours: videoTours } : {}),
					}
				: undefined

		if (!gallerySettings.start) {
			const inheritedStart =
				leadImage?.$settings?.start ?? this._images.find((img) => img.$settings?.start)?.$settings?.start
			if (inheritedStart) {
				gallerySettings.start = inheritedStart
			}
		}

		const path = DataLoader._getOrganisation()?.baseUrl ?? BASEPATH_V5

		await micrio.open(
			{
				id: '',
				info: {
					id: '',
					path,
					version: '',
					width: isSwitch ? this.#containerWidth : micrio.offsetWidth * micrio.canvas.getRatio(),
					height: isSwitch ? this.#containerHeight : micrio.offsetHeight * micrio.canvas.getRatio(),
				},
				settings: gallerySettings,
				...(hostData ? { data: hostData } : {}),
			},
			{
				gallery: this,
			},
		)
	}

	// --- Navigation ---
	/** @internal Registers the active gallery UI's zoom-out handler for tour transitions. */
	_setZoomOutHandler(handler?: () => Promise<void>): void {
		this.#zoomOutHandler = handler
	}

	/** @internal Maps an image ID to its spread-aware logical page index, or `-1` if absent. */
	_getPageIndex(imageId: string): number {
		const imgIdx = this._images.findIndex((i) => i.id === imageId)
		if (imgIdx < 0) {
			return -1
		}
		return this._getPageLayout().pages.findIndex((p) => p.includes(imgIdx))
	}

	/** @internal True when navigating to `targetImageId` will cross to a different page/image. */
	_willChangePage(targetImageId: string): boolean {
		if (this._config.type === 'grid') {
			const focused = this.grid?.$focussed
			return Boolean(focused && focused.id !== targetImageId)
		}
		const targetPage = this._getPageIndex(targetImageId)
		const curPage = this.#parent?.album?.currentIndex
		return targetPage >= 0 && curPage !== undefined && targetPage !== curPage
	}

	/** @internal Smoothly zooms the currently active page/image back to its full view. */
	async _zoomOutCurrentPage(): Promise<void> {
		if (this.#zoomOutHandler) {
			await this.#zoomOutHandler()
			return
		}
		if (this._config.type === 'grid') {
			const focused = this.grid?.$focussed
			if (focused && !focused.camera.isZoomedOut()) {
				await focused.camera.flyToFullView()
			}
		}
	}

	/** @internal Opens a marker owned by a child image (focusing its tile first in Grid view). */
	_openMarker(markerId: string): boolean {
		const owner = this._images.find((img) => img.$data?.markers?.some((m) => m.id === markerId))
		if (!owner) {
			return false
		}
		if (this.grid) {
			void this.grid.gridFocus(owner).then(() => {
				owner.state.marker.set(markerId)
			})
		} else {
			owner.state.marker.set(markerId)
		}
		return true
	}

	gotoId = (id: string): Promise<MicrioImage | undefined> => this.goto(this._images.findIndex((i) => i.id === id))
	goto = (index: number): Promise<MicrioImage | undefined> =>
		this.#parent?.album?.goto(index) ?? Promise.resolve(this._images[index])
	next = (): void => this.#parent?.album?.next()
	prev = (): void => this.#parent?.album?.prev()
}

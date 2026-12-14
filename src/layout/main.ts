import { MicrioElement } from '$core/component'
import type { Models } from '$types/models'
import type { Writable } from '$core/store'
import type { MicrioImage } from '$core/image'
import type { HTMLMicrioElement } from '$core/element'
import type { Gallery } from '$gallery/controller'
import { get, skipFirst, tick, writable } from '$core/store'
import { Frame } from '$core/frame'
import { isSplitSecondary } from '$core/split'
import { DataLoader } from '$utils/dataLoader'
import { createElement } from '$utils/dom'
import { volumeFor } from '$utils/media-settings'
import '$ui/icon'
import '$core/element-ui'
import '$ui/button'
import '$ui/button-group'
import '$ui/progress-circle'
import '$layout/logo'
import '$layout/article'
import '$media/subtitles'
import '$layout/details'
import './error'
import '$layout/nav/controls'
import '$media/fullscreen'
import '$layout/nav/zoom-buttons'
import '$layout/logo-org'
import '$markers/waypoint'
import '$markers/marker-content'
import '$layout/menu'
import '$layout/toolbar'
import { MicrioAudioController } from '$audio/audio-controller'
import '$media/media'
import '$media/media-controls'
import '$markers/marker-popup'
import '$markers/marker'
import '$markers/markers'
import '$ui/dial'
import '$layout/nav/minimap'
import '$embed/embed'
import '$embed/image-embeds'
import '$tour/tour'
import '$layout/popover'
import '$gallery/gallery'
import '$tour/serial-tour'

/** Find a menu page by its ID within a nested menu structure */
function findPage(id: string, p: Models.ImageData.Menu[] | undefined): Models.ImageData.Menu | undefined {
	if (p) {
		for (let i = 0, t; i < p.length; i++) {
			if (p[i].id === id || (t = findPage(id, p[i].children))) {
				return t ?? p[i]
			}
		}
	}
	return undefined
}

/** Props for the main layout element @internal */
export interface MainProps {
	/** Whether to disable HTML content rendering */
	noHTML?: boolean
	/** Whether to hide the Micrio logo */
	noLogo?: boolean
	/** Current loading progress (0–1), hides when >= 1 */
	loadingProgress?: number
	/** An error message to display, or undefined to hide */
	error?: string | undefined
}
import './main.css'

/** Main layout custom element that orchestrates all UI layers (logo, controls, markers, popups, etc.) @internal */
export class MicrioMain extends MicrioElement<MainProps> {
	#info: Models.ImageInfo.ImageInfo | undefined
	#settings: Writable<Models.ImageInfo.Settings> | undefined
	#settingsUnsub: (() => void) | undefined
	#gridMarkersUnsub: (() => void) | undefined
	#dataUnsubs = new Map<MicrioImage, () => void>()
	#galleryShown: Gallery | undefined
	#omniImageShown: MicrioImage | undefined
	#firstInited = false
	/** The tour the currently shown tour element was built for. @internal */
	#tourShown: Models.ImageData.VideoTour | Models.ImageData.MarkerTour | undefined
	/** Image ids whose configured `start` action already ran, so a reconnect cannot replay it.
	 * An instance field rather than an `_onMount` local, which a reconnect resets. @internal
	 */
	#didStart: string[] = []
	#logoOrg: Models.ImageInfo.Organisation | undefined
	#activePopupMarkerId: string | undefined
	#markerElements = new Map<MicrioImage, HTMLElement>()
	#embedElements = new Map<MicrioImage, HTMLElement>()
	#audioController: MicrioAudioController | undefined
	/** The image the audio controller was built for: it captures that image's playlist and 360
	 *  geometry, so moving to another audio image needs a fresh one. */
	#audioImage: MicrioImage | undefined
	#destroyAudio(): void {
		this.#audioController?.destroy()
		this.#audioController = undefined
		this.#audioImage = undefined
	}

	#layers = [
		'logo',
		'orgLogo',
		'details',
		'toolbar',
		'grid',
		'gallery',
		'controls',
		'embeds',
		'markers',
		'popup',
		'tour',
		'popover',
		'minimap',
		'error',
		'progress',
	]

	#elements = new Map<string, HTMLElement | null>()

	#getBefore(key: string): Node | null {
		const idx = this.#layers.indexOf(key)
		for (let i = idx + 1; i < this.#layers.length; i++) {
			const el = this.#elements.get(this.#layers[i])
			if (el?.isConnected) {
				return el
			}
		}
		return null
	}

	#place(key: string, el: HTMLElement) {
		if (el.isConnected) {
			return
		}
		const before = this.#getBefore(key)
		if (before) {
			this.insertBefore(el, before)
		} else {
			this.append(el)
		}
	}

	/** Whether a custom element tag is registered in this build; unregistered (excluded) elements must not render. */
	#isRegistered(el: HTMLElement | string): boolean {
		const tag = typeof el === 'string' ? el : el.localName
		return !tag.includes('-') || Boolean(customElements.get(tag))
	}

	#show(key: string, condition: boolean, build: () => HTMLElement, update?: (el: HTMLElement) => void) {
		const existing = this.#elements.get(key)
		if (condition) {
			if (existing?.isConnected) {
				update?.(existing)
				return
			}
			existing?.remove()
			const el = build()
			if (!this.#isRegistered(el)) {
				return
			}
			this.#elements.set(key, el)
			this.#place(key, el)
		} else if (existing?.isConnected) {
			existing.remove()
			this.#elements.set(key, null)
		}
	}

	/** @internal */
	_onMount() {
		const micrio = this._getMicrio()
		if (!micrio) {
			return
		}

		// The element volumes follow the image's configured levels, so a muted video or
		// audio element plays at `mutedVolume` (silent by default) rather than being
		// hard-coded to 0 — and a playing one at `startVolume`.
		const volume = writable<number>(1)
		const syncVolume = () => {
			const { $current } = micrio
			const muted = get(micrio._isMuted)
			if ($current) {
				volume.set(volumeFor($current, muted))
			} else {
				volume.set(muted ? 0 : 1)
			}
		}
		syncVolume()
		this._provide('volume', volume)
		this._addCleanup(
			micrio._isMuted.subscribe(() => {
				syncVolume()
			}),
		)
		this._addCleanup(
			micrio.current.subscribe(() => {
				syncVolume()
			}),
		)
		this._addCleanup(() => this.#settingsUnsub?.())
		this._addCleanup(() => this.#gridMarkersUnsub?.())
		this._addCleanup(() => {
			this.#destroyAudio()
		})
		this._addCleanup(() => {
			for (const unsub of this.#dataUnsubs.values()) {
				unsub()
			}
			this.#dataUnsubs.clear()
		})

		const onlyMarkers = micrio.dataset.ui === 'markers'
		if (onlyMarkers) {
			this._props.noHTML = true
		}

		this._addCleanup(
			micrio.current.subscribe((c) => {
				if (!c) {
					return
				}
				this.#info = c.$info
				this.#settings = undefined

				this.#firstInited = true
				this.#settingsUnsub?.()
				this.#settings = c._settings
				this.#settingsUnsub = this.#settings?.subscribe(() => {
					this.#queueSync()
				})
				this.#gridMarkersUnsub?.()
				this.#gridMarkersUnsub = micrio.gallery?.grid?._markersShown.subscribe(
					skipFirst(() => {
						this.#queueSync()
					}),
				)
				this.#syncDataSubscriptions(micrio)
				if (!this.#logoOrg && DataLoader._getOrganisation()?.logo) {
					this.#logoOrg = DataLoader._getOrganisation()
				}
				this.#queueSync()

				if (this.isConnected) {
					this.#sync()
				}

				const d = c.$data
				const galleryId = c.$settings.gallery?.id
				const startKey = c.id || (galleryId ? `__gallery__:${galleryId}` : '__gallery__')
				if (d && !get(micrio.editMode) && this.#didStart.indexOf(startKey) < 0) {
					const autoStart = c.$settings.start
					const galleryHost = micrio.gallery?.hostImage
					let galleryStartKey: string | undefined
					if (galleryHost) {
						const hostGalleryId = galleryHost.$settings.gallery?.id
						galleryStartKey = hostGalleryId ? `__gallery__:${hostGalleryId}` : '__gallery__'
					}
					const inheritedFromGallery =
						Boolean(c.id) &&
						Boolean(autoStart) &&
						galleryStartKey !== undefined &&
						this.#didStart.includes(galleryStartKey) &&
						galleryHost?.$settings.start?.type === autoStart?.type &&
						galleryHost?.$settings.start?.id === autoStart?.id
					this.#didStart.push(startKey)
					if (autoStart && !inheritedFromGallery) {
						void tick()
							.then(tick)
							.then(() => {
								if (
									get(micrio.editMode) ||
									get(micrio.state.popover) ||
									get(micrio.state.marker) ||
									get(micrio.state.tour)
								) {
									return
								}
								switch (autoStart.type) {
									case 'marker': {
										if (c.id === '' && micrio.gallery?._openMarker(autoStart.id)) {
											break
										}
										c.state.marker.set(autoStart.id)
										break
									}
									case 'markerTour': {
										const mt = (micrio.bundleTours ?? []).concat(d.markerTours ?? []).find((t) => t.id === autoStart.id)
										if (mt) {
											mt.initialStep = 0
											mt.currentStep = 0
											micrio.state.tour.set(mt)
										}
										break
									}
									case 'tour': {
										const vt = d.tours?.find((t) => t.id === autoStart.id)
										if (vt) {
											micrio.state.tour.set(vt)
										}
										break
									}
									case 'page': {
										const page = findPage(autoStart.id, d.pages)
										if (page) {
											micrio.state.popover.set({ contentPage: page, showLangSelect: true })
										}
										break
									}
								}
							})
					}
				}
				this.#queueSync()
			}),
		)

		this._addCleanup(
			micrio._visible.subscribe(() => {
				this.#syncDataSubscriptions(micrio)
				this.#queueSync()
			}),
		)
		for (const store of [
			micrio.state.popup,
			micrio.state.popover,
			micrio.state.tour,
			micrio.state.marker,
			micrio._spaceRevision,
		]) {
			this._addCleanup(
				store.subscribe(() => {
					this.#queueSync()
				}),
			)
		}
		this._addCleanup(
			micrio._lang.subscribe(() => {
				this.#queueSync()
			}),
		)

		this.#queueSync()
	}

	/** @internal */
	protected _render() {
		this.#queueSync()
	}

	#syncDataSubscriptions(micrio: HTMLMicrioElement): void {
		const active = new Set<MicrioImage>(get(micrio._visible))
		if (micrio.$current) {
			active.add(micrio.$current)
		}
		for (const [img, unsub] of this.#dataUnsubs) {
			if (!active.has(img)) {
				unsub()
				this.#dataUnsubs.delete(img)
			}
		}
		for (const img of active) {
			if (!this.#dataUnsubs.has(img)) {
				this.#dataUnsubs.set(
					img,
					img.data.subscribe(
						skipFirst(() => {
							this.#queueSync()
						}),
					),
				)
			}
		}
	}

	#syncQueued = false
	#queueSync() {
		if (this.#syncQueued) {
			return
		}
		this.#syncQueued = true
		Frame.request(() => {
			this.#syncQueued = false
			if (this.isConnected) {
				this.#sync()
			}
		})
	}

	#sync() {
		const micrio = this._getMicrio()
		if (!micrio) {
			return
		}

		const $tour = get(micrio.state.tour)
		const $marker = get(micrio.state.marker)
		const $markerPopup = get(micrio.state.popup)
		const $popover = get(micrio.state.popover)
		const $info = this.#info
		const $settings = this.#settings ? get(this.#settings) : undefined
		const $data = micrio.$current ? get(micrio.$current.data) : undefined
		const { error } = this._props
		const loadingProgress = this._props.loadingProgress ?? 1
		const noHTML = this._props.noHTML ?? false
		const noLogo = this._props.noLogo ?? noHTML
		const isMobile = micrio.canvas.$isMobile

		const _360 = micrio.$current?._is360
		const video = _360 ? $settings?._360?.video : undefined
		const videoSrc = video?.src
		const isBook3d = micrio.$current?.album?.info?.type === 'book3d'
		this.classList.toggle('is3d', _360 || isBook3d)
		const positionalAudio = $data?.markers?.filter((m) => Boolean(m.positionalAudio))
		const hasAudio = Boolean($data?.music?.items.length) || Boolean(positionalAudio?.length)
		const hasTourOrMarker = $tour || $marker

		const showMarkers = !noHTML || micrio.dataset.ui === 'markers'
		const showLogo = !noLogo && (!$info || !noHTML) && !$settings?.noLogo && !$marker && !$markerPopup
		const showOrgLogo = !noHTML && showLogo && !$settings?.noOrgLogo && Boolean(this.#logoOrg) && !$popover
		const showControls = !noHTML && Boolean($info) && !$settings?.noControls
		const showDetails = !noHTML && !hasTourOrMarker && Boolean($settings?.showInfo)
		const showToolbar = !noHTML && this.#firstInited && !$settings?.noToolbar
		const showMinimap =
			!noHTML &&
			Boolean($info) &&
			$settings?.minimap !== false &&
			!$settings?.noControls &&
			Boolean(micrio.$current?.thumbSrc) &&
			!(($markerPopup || $tour) && isMobile)

		if (hasAudio && Boolean($data) && Boolean($info) && micrio.$current) {
			// Rebuilt when the viewer moves to a different audio image: otherwise the first image's
			// music keeps playing and the second image's never starts.
			if (this.#audioController && this.#audioImage !== micrio.$current) {
				this.#destroyAudio()
			}
			if (!this.#audioController) {
				this.#audioImage = micrio.$current
				this.#audioController = new MicrioAudioController(micrio, micrio.$current)
			}
		} else {
			this.#destroyAudio()
		}

		this.#show('logo', showLogo, () => createElement('micrio-logo'))

		this.#show(
			'details',
			showDetails && Boolean($data),
			() => createElement('micrio-details', { setProps: { info: $info, data: $data } }),
			// `#show` reuses a connected element, so a new image's info/data has to reach it.
			(el) => {
				if (el instanceof MicrioElement) {
					el._setProps?.({ info: $info, data: $data })
				}
			},
		)

		this.#show('toolbar', showToolbar, () => createElement('micrio-toolbar'))

		const $visible = get(micrio._visible)
		const $gridMarkersShown = micrio.gallery?.grid ? get(micrio.gallery.grid._markersShown) : []
		const markerImages =
			$gridMarkersShown.length > 0 ? Array.from(new Set([...$visible, ...$gridMarkersShown])) : $visible
		this.#syncImageLayer(
			this.#markerElements,
			'micrio-markers',
			'markers',
			markerImages,
			showMarkers,
			(i) =>
				(!i.opts?.isEmbed || Boolean(i.opts?.useParentCamera)) &&
				!isSplitSecondary(i) &&
				(Boolean(i.$data?.markers?.length) || Boolean(micrio.spaceData)),
		)

		this.#syncImageLayer(
			this.#embedElements,
			'micrio-image-embeds',
			'embeds',
			$visible,
			micrio.dataset.embeds !== 'false',
			(i) => Boolean(i.$data?.embeds?.length),
		)

		const controlsHasAudio = hasAudio || (videoSrc !== undefined && video !== undefined && !video.muted)
		this.#show(
			'controls',
			showControls,
			() => createElement('micrio-controls', { setProps: { hasAudio: controlsHasAudio } }),
			(el) => {
				if (el instanceof MicrioElement) {
					el._setProps?.({ hasAudio: controlsHasAudio })
				}
			},
		)

		this.#show('orgLogo', showOrgLogo && Boolean(this.#logoOrg), () =>
			createElement('micrio-logo-org', { setProps: { organisation: this.#logoOrg } }),
		)

		const grid = micrio.$current?.grid
		if (grid) {
			this.#place('grid', grid)
		}

		const omniImage = $settings?.omni ? micrio.$current : undefined
		if (micrio.gallery !== this.#galleryShown || omniImage !== this.#omniImageShown) {
			this.#elements.get('gallery')?.remove()
			this.#elements.set('gallery', null)
			this.#galleryShown = micrio.gallery
			this.#omniImageShown = omniImage
		}

		this.#show(
			'gallery',
			Boolean($settings?.omni) || Boolean(micrio.gallery?._config?.type !== 'grid' && micrio.gallery),
			() => createElement('micrio-gallery', { setProps: { controller: micrio.gallery } }),
		)

		this.#show(
			'minimap',
			showMinimap,
			() => createElement('micrio-minimap', { setProps: { image: micrio.$current } }),
			(el) => {
				if (el instanceof MicrioElement) {
					el._setProps?.({ image: micrio.$current })
				}
			},
		)

		// Marker popup — only created when micrio.state.popup is set (after flyTo completes)
		const $popupMarker = get(micrio.state.popup)
		const hasPopup = $popupMarker != null && $popupMarker.popupType !== 'popover'

		const existing = this.#elements.get('popup')

		if (hasPopup) {
			const shouldReplace =
				existing?.isConnected &&
				($popupMarker.id !== this.#activePopupMarkerId || existing.classList.contains('destroying'))
			if (shouldReplace) {
				existing.remove()
				this.#elements.set('popup', null)
			}
			this.#activePopupMarkerId = $popupMarker.id

			if (!this.#elements.get('popup')?.isConnected) {
				// The popup's marker may belong to an image that is no longer on screen: a
				// marker link opens the popup and then navigates away, and the popup's close
				// button compares against this image to bring the original one back. Resolve
				// the owner from the marker object itself, not from whatever is shown now.
				const popupImage =
					micrio._canvases.find((c) => c.$data?.markers?.includes($popupMarker)) ??
					micrio.gallery?._images.find((i) => i.$data?.markers?.includes($popupMarker)) ??
					MicrioElement._markerImages.get($popupMarker.id) ??
					micrio.$current
				this.#elements.set(
					'popup',
					createElement('micrio-marker-popup', {
						setProps: { marker: $popupMarker, image: popupImage },
						parent: this,
					}),
				)
			} else if (existing instanceof MicrioElement) {
				existing._setProps?.({ marker: $popupMarker })
			}
		} else if (!existing?.isConnected) {
			// Don't remove — let the popup animate out via its destroying class
			this.#elements.set('popup', null)
			this.#activePopupMarkerId = undefined
		}

		// `micrio-tour`/`micrio-serial-tour` wire their tour in `_onMount` and have no update path,
		// so a different tour object needs its own element: reusing the connected one would keep
		// the previous tour's media, controls and `next`/`prev` callbacks, and its tag can differ
		// too (a marker tour replacing the running video tour, e.g. from a content-page button).
		if ($tour !== this.#tourShown) {
			this.#elements.get('tour')?.remove()
			this.#elements.set('tour', null)
			this.#tourShown = $tour
		}

		this.#show('tour', Boolean($tour), () => {
			const isSerial = $tour && 'steps' in $tour && $tour.isSerialTour
			const tag = isSerial ? 'micrio-serial-tour' : 'micrio-tour'
			return createElement(tag, { setProps: { tour: $tour, noHTML } })
		})

		// A popover can be replaced while it is open (a page switching to a gallery, a
		// page action), and `#show` reuses the connected element, so the state has to
		// reach it through the update callback
		this.#show(
			'popover',
			Boolean($popover),
			() => createElement('micrio-popover', { setProps: { popover: $popover } }),
			(el) => {
				if (el instanceof MicrioElement) {
					el._setProps?.({ popover: $popover })
				}
			},
		)

		this.#show('error', Boolean(error), () => createElement('micrio-error', { setProps: { message: error } }))

		this.#show('progress', loadingProgress < 1, () =>
			createElement('micrio-progress-circle', { setProps: { progress: loadingProgress } }),
		)

		if (loadingProgress < 1) {
			const el = this.#elements.get('progress')
			if (el instanceof MicrioElement && el.isConnected) {
				el._setProps?.({ progress: loadingProgress })
			}
		}
	}

	#syncImageLayer(
		map: Map<MicrioImage, HTMLElement>,
		tag: string,
		layerKey: string,
		visible: MicrioImage[],
		enabled: boolean,
		hasContent: (img: MicrioImage) => boolean,
	) {
		const filtered = visible.filter((i): i is MicrioImage => hasContent(i))
		const visibleSet = new Set(filtered)

		for (const [img, el] of map) {
			if (!visibleSet.has(img)) {
				el.remove()
				map.delete(img)
			}
		}

		if (enabled && this.#isRegistered(tag)) {
			for (const img of filtered) {
				if (map.has(img)) {
					continue
				}
				const el = createElement(tag, { setProps: { image: img } })
				map.set(img, el)
				this.#placeAt(el, layerKey)
			}
		} else {
			for (const el of map.values()) {
				el.remove()
			}
			map.clear()
		}

		// The whole layer is the anchor, not just its first element: its elements are siblings,
		// so a later layer placed before any of them still lands after the ones before it.
		this.#elements.set(layerKey, [...map.values()].find((el) => el.isConnected) ?? null)
	}

	/** Inserts `el` into the `key` layer's slot, ahead of the next layer that is on screen. */
	#placeAt(el: HTMLElement, key: string) {
		const before = this.#getBefore(key)
		if (before) {
			this.insertBefore(el, before)
		} else {
			this.append(el)
		}
	}
}

customElements.define('micrio-main', MicrioMain)

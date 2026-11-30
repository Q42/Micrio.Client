import { MicrioElement } from '$core/component'
import type { Models } from '$types/models'
import type { MicrioImage } from '$core/image'
import { get, tick } from '$core/store'
import { getSpaceVector } from '$utils/space'
import { DataLoader } from '$utils/dataLoader'
import { createElement } from '$utils/dom'
import { openSplit, closeSplit, parseSplitLink, getSplitSecondary, isSplitSecondary } from '$core/split'
import { attachMarkerEditorBridge, interceptEditorSelect } from '$editor/bridge'

/** Props for the individual marker custom element. @internal */
export interface MarkerProps {
	/** The marker data to render. */
	marker: Models.ImageData.Marker
	/** The parent MicrioImage instance this marker belongs to. */
	image?: MicrioImage
	/** If true, the marker element is hidden but still tracks state. */
	forceHidden?: boolean
	/** Pre-computed screen-space coordinates keyed by marker ID. */
	coords?: Map<string, [number, number, number?, number?]>
	/** If true, this marker is visually overlapped by others (cluster mode). */
	overlapped?: boolean
	/** Number of markers a synthetic cluster marker stands for. */
	clusterCount?: number
}
import './marker.css'

/** Custom element representing a single interactive marker (default, link, media, or cluster type). */
class MicrioMarker extends MicrioElement<MarkerProps> {
	/** HTML tag name for this custom element. @internal */
	static tag = 'micrio-marker'

	#props: Partial<MarkerProps> = {}
	#opened = false
	#behindCam = false
	#x = 0
	#y = 0
	#scaleVal = 1
	#w = 0
	#fto: ReturnType<typeof setTimeout> | undefined
	// Omni arc visibility: target frame index and [start, end] frame range
	#omniIndex = 0
	/** Marker rotation in degrees (seamless mode). */
	#omniRotation = 0
	#omniArc: [number, number] | undefined

	/** @internal */
	_onMount() {
		const { marker, image, forceHidden = false, clusterCount } = this.#props
		const micrio = this._getMicrio()
		if (!micrio || !image || !marker) {
			return
		}

		const markerImages = MicrioElement._markerImages
		if (!markerImages.has(marker.id)) {
			markerImages.set(marker.id, image)
		}
		// The map is a fallback lookup for consumers that were not given the image, so an entry
		// is only worth keeping while a marker element for it exists: without this, every marker
		// id ever mounted (synthetic cluster ids included) pins its image for the page lifetime.
		this._addCleanup(() => {
			if (markerImages.get(marker.id) === image) {
				markerImages.delete(marker.id)
			}
		})

		const { events } = micrio
		const $_lang = get(micrio._lang)
		const markerSettings = image.$settings._markers ?? {}
		const data = marker.data ?? {}
		const noTitles =
			Boolean(markerSettings.noTitles) || (!markerSettings.showTitles && marker.data?.showTitle === false)
		const noToolTips = /[?&]micrioNoTooltips/.test(location.search)

		// --- Auto-start tour integration (_markers.autoStartTour) ---

		/** Whether a step string refers to this marker on this image. */
		const matchesStep = (s: string): boolean =>
			s === marker.id || s === `${marker.id},${image.id}` || s.startsWith(`${marker.id},`)
		/** Whether a marker tour has this marker as one of its steps. */
		const inTour = (t: Models.ImageData.MarkerTour): boolean => t.steps?.some(matchesStep) ?? false
		const findTourByRef = (ref: Models.ImageData.MarkerTourRef): Models.ImageData.MarkerTour | undefined =>
			(micrio.bundleTours ?? []).find((t) => t.id === ref.tourId) ??
			micrio._canvases.map((c) => c.$data?.markerTours?.find((t) => t.id === ref.tourId)).find((t) => Boolean(t)) ??
			micrio.gallery?._images
				.map((i) => i.$data?.markerTours?.find((t) => t.id === ref.tourId))
				.find((t) => Boolean(t)) ??
			DataLoader._getBundleImageSync(ref.micrioId)?.data?.markerTours?.find((t) => t.id === ref.tourId)

		/** Resolves the marker tour to auto-start when this marker is opened (checking `marker.tours` first). */
		const resolveAutoStartTour = (): Models.ImageData.MarkerTour | undefined => {
			if (!markerSettings.autoStartTour) {
				return undefined
			}
			for (const ref of marker.tours ?? []) {
				const found = findTourByRef(ref)
				if (found && inTour(found)) {
					return found
				}
			}
			return (
				micrio._canvases.map((c) => c.$data?.markerTours?.find(inTour)).find((t) => Boolean(t)) ??
				(micrio.bundleTours ?? []).find(inTour) ??
				micrio.gallery?._images.map((i) => i.$data?.markerTours?.find(inTour)).find((t) => Boolean(t))
			)
		}
		const getTourStepIndex = (t: Models.ImageData.MarkerTour | undefined): number | undefined => {
			if (!t) {
				return undefined
			}
			const exact = t.steps.findIndex((s) => s === marker.id || s === `${marker.id},${image.id}`)
			return exact >= 0 ? exact : t.steps.findIndex(matchesStep)
		}
		/** Always start the auto-start tour from step 0 instead of from this marker's step. */
		const startTourAtBeginning = Boolean(markerSettings.autoStartTourAtBeginning)
		/** This marker's custom grid action, temporarily suppressed when the tour restarts at step 0. */
		const gridAction = data._meta?.gridAction
		const { gridEffect } = data

		// For 3d books, no camera animations
		const isBook3d = micrio.$current?.album?.info?.type === 'book3d'
		let view = isBook3d ? undefined : marker.view

		// Derive marker view from video tour
		if (marker.videoTour) {
			const vt = marker.videoTour
			const timeline = vt.i18n?.[$_lang]?.timeline
			if (timeline?.length) {
				view = timeline[0].rect
			}
		}

		// A viewport captured on an omni object stores the object rotation it was
		// framed at; that angle belongs to the shot, not to the marker's placement.
		const viewRotation = view?.[5]
		const savedViewRotation =
			typeof viewRotation === 'number' && Number.isFinite(viewRotation) ? viewRotation : undefined
		const savedViewRotationDeg =
			savedViewRotation === undefined ? undefined : ((((savedViewRotation * 180) / Math.PI) % 360) + 360) % 360

		const cluster = marker.type === 'cluster'
		let icon: string | undefined
		if (!cluster) {
			if (marker.type === 'link' || marker.type === 'video' || marker.type === 'audio' || marker.type === 'image') {
				icon = marker.type
			} else if (marker.type === 'media') {
				icon = 'play'
			}
		}
		// A `customIconIdx` that no longer resolves (the icon was removed from the image)
		// falls back to the marker's own icon and then the image-wide one
		const indexedIcon =
			marker.data?.customIconIdx !== undefined
				? image.$settings._markers?.customIcons?.[marker.data.customIconIdx]
				: undefined
		const customIcon = indexedIcon ?? marker.data?.icon ?? markerSettings.markerIcon
		const hasIcon = Boolean(icon) || Boolean(customIcon)
		const defaultClass = hasIcon || marker.type === 'default'

		// Omni arc: precompute target frame and visible range from marker rotation/visibleArc
		const { omni } = image.$settings
		if (image._isOmni && omni) {
			const rot = (marker.rotation ?? 0) + (marker.backside ? Math.PI : 0)
			this.#omniRotation = ((((rot * 180) / Math.PI) % 360) + 360) % 360
			this.#omniIndex = image.camera._getOmniFrame(rot) ?? 0
			if (marker.visibleArc) {
				const a0 = image.camera._getOmniFrame(marker.visibleArc[0])
				const a1 = image.camera._getOmniFrame(marker.visibleArc[1])
				if (a0 != null && a1 != null) {
					this.#omniArc = [a0, a1]
				}
			}
		}

		/** Frames per turn of the object, for the angle deltas below. */
		const omniFrames = omni ? omni.frames / (omni.layers?.length ?? 1) : 0

		/** The shortest frame distance from the shown frame to this marker's frame. */
		const omniDelta = (): number => {
			// Seamless mode shows a continuous angle; legacy mode a discrete frame.
			const current = micrio._engine._sog
				? (image.state.$omniRotation / 360) * omniFrames
				: (image.omni?.currentIndex ?? 0)
			let delta = current - this.#omniIndex
			if (delta > omniFrames / 2) {
				delta -= omniFrames
			}
			if (delta < -omniFrames / 2) {
				delta += omniFrames
			}
			return delta
		}

		/**
		 * Whether this marker's angle is currently inside the viewed angle of the object:
		 * its own visibility arc, or the default front half of the object (±90°).
		 */
		const inOmniView = (): boolean => {
			if (!omniFrames) {
				return true
			}
			const [a0, a1] = this.#omniArc ?? [-omniFrames / 4, omniFrames / 4]
			const delta = omniDelta()
			return delta > a0 && delta < a1
		}

		const scales = Boolean(marker.data?.scales) || Boolean(image.$settings.markersScale)
		let lastMat = ''
		let lastX = Number.NaN
		let lastY = Number.NaN
		let lastScale = Number.NaN
		let lastBehind: boolean | undefined
		let lastMat3d: boolean | undefined
		const moved = () => {
			if (image._is360 && scales) {
				const mat = image.camera.getMatrix(marker.x, marker.y, 1, 1, 0, 0, 0).join(',')
				if (mat !== lastMat) {
					lastMat = mat
					this.style.setProperty('--mat', `matrix3d(${mat})`)
				}
				if (lastMat3d !== true) {
					lastMat3d = true
					this.classList.add('mat3d')
				}
			} else {
				const xy = image.camera._getXYDirect(marker.x, marker.y, {
					radius: marker.radius,
					rotation: marker.rotation,
				})
				;[this.#x, this.#y, this.#scaleVal, this.#w] = xy
				const obscured = (image._is360 && this.#w >= 0) || (this.#x === -1 && this.#y === -1)
				this.#behindCam = obscured
				if (image._isOmni && omni) {
					if (this.#omniArc && marker.rotation != null) {
						const delta = omniDelta()
						this.#behindCam = delta <= this.#omniArc[0] || delta >= this.#omniArc[1]
					} else if (omni.distance) {
						this.#behindCam = this.#w < 0
					}
				}
				if (this.#x !== lastX) {
					lastX = this.#x
					this.style.setProperty('--x', `${this.#x}px`)
				}
				if (this.#y !== lastY) {
					lastY = this.#y
					this.style.setProperty('--y', `${this.#y}px`)
				}
				if (scales && this.#scaleVal !== lastScale) {
					lastScale = this.#scaleVal
					this.style.setProperty('--scale', `${this.#scaleVal}`)
				}
				if (lastMat3d !== false) {
					lastMat3d = false
					this.classList.remove('mat3d')
				}
				if (lastBehind !== this.#behindCam) {
					lastBehind = this.#behindCam
					this.classList.toggle('behind', this.#behindCam)
				}
			}
		}

		const click = () => {
			if (interceptEditorSelect(micrio, 'marker', marker)) {
				return
			}
			if (marker.onclick) {
				marker.onclick(marker)
				return
			}
			if (image.$settings._markers?.noMarkerActions) {
				return
			}
			if (marker.type === 'cluster') {
				if (view && micrio.$current?.$info) {
					image.camera.flyToView(view, { limitZoom: true }).catch(() => {})
				}
			} else {
				image.state.marker.set(marker)
			}
		}

		const focus = () => {
			if (get(micrio.editMode) || image.$settings._markers?.noMarkerActions) {
				return
			}
			if (this.parentNode instanceof HTMLElement) {
				this.parentNode.scrollTo(0, 0)
			}
			clearTimeout(this.#fto)
			this.#fto = setTimeout(() => {
				const px = image.camera.getXY(marker.x, marker.y)
				if (
					!this.#opened &&
					(px[0] < 0 ||
						px[0] >= micrio.offsetWidth ||
						px[1] < 0 ||
						px[1] >= micrio.offsetHeight ||
						(image._is360 ? px[3] > 4 : false))
				) {
					image.camera.flyToCoo([marker.x, marker.y], { speed: 2, limit: true }).catch(() => {})
				}
			}, 150)
		}

		/**
		 * Aims an already-open split screen at the marker this marker's split link names.
		 * Returns true when that animation was started, so a caller can leave it alone.
		 */
		const flySplitToLink = (): boolean => {
			if (cluster || isSplitSecondary(image)) {
				return false
			}
			const parsed = parseSplitLink(data.micrioSplitLink)
			const existing = parsed ? getSplitSecondary(image) : undefined
			if (!parsed?.markerId || !existing || existing.id !== parsed.micrioId) {
				return false
			}
			const m = existing.$data?.markers?.find((mm) => mm.id === parsed.markerId)
			if (!m?.view) {
				return false
			}
			existing.camera.flyToView(m.view, { isJump: true }).catch(() => {})
			return true
		}

		/**
		 * @param restored True when a marker that was already open is being restored (the
		 * image was shown again) rather than opened, so its one-shot actions are skipped.
		 */
		const activated = async (restored = false) => {
			if (get(micrio.editMode)) {
				return
			}
			if (this.#opened) {
				if (!get(micrio.state.popup)) {
					image.state.marker.set(undefined)
				}
				return
			}
			this.#opened = true
			this.classList.add('opened')
			clearTimeout(this.#fto)
			if (image.$settings._markers?.noMarkerActions) {
				return
			}
			events._dispatch('marker-open', marker)
			const $tour = get(micrio.state.tour)
			// Stop a running tour that is not about this marker — but never this
			// marker's own video tour, which activating it again would otherwise
			// cancel (a video tour carries no `steps` to match against).
			if (
				$tour &&
				$tour !== marker.videoTour &&
				(!('steps' in $tour) || !$tour.steps?.some((s: string) => s.startsWith(marker.id)))
			) {
				micrio.state.tour.set(undefined)
			}

			// When the auto-start tour has to restart from its first step, don't fly to this
			// marker's own view first and suppress its grid action: the tour takes over.
			const autoStartTourNow = resolveAutoStartTour()
			const myTourStepNow = getTourStepIndex(autoStartTourNow)
			const immediatelyStartMyTourAtBeginning =
				autoStartTourNow !== undefined &&
				startTourAtBeginning &&
				myTourStepNow !== undefined &&
				myTourStepNow > 0 &&
				autoStartTourNow.id !== $tour?.id
			if (immediatelyStartMyTourAtBeginning) {
				if (data._meta) {
					delete data._meta.gridAction
				}
				if (data.gridEffect !== undefined) {
					delete data.gridEffect
				}
				setTimeout(() => {
					if (data._meta) {
						data._meta.gridAction = gridAction
					}
					if (gridEffect !== undefined) {
						data.gridEffect = gridEffect
					}
				}, 100)
			}

			await tick()
			// Switch to the marker's target omni layer when opening
			if (
				marker.imageLayer !== undefined &&
				marker.imageLayer >= 0 &&
				marker.imageLayer < (omni?.layers?.length ?? 1)
			) {
				image.state.layer.set(marker.imageLayer)
			}
			// Started before the primary camera moves, so both panes of a split animate at once
			const splitFlown = !immediatelyStartMyTourAtBeginning && flySplitToLink()
			// When a marker inside a Grid carries a `gridEffect`, let the Grid controller drive
			// framing so `marker.view` can remain set for tag-zoom presets without fighting the grid.
			const handledByGridEffect = data.gridEffect !== undefined && micrio.gallery?.grid !== undefined
			if (!immediatelyStartMyTourAtBeginning && !handledByGridEffect && view && !data.noAnimate && !marker.videoTour) {
				image.camera
					.flyToView(view, {
						omniIndex: image._isOmni && savedViewRotation === undefined ? this.#omniIndex : undefined,
						omniRotation:
							micrio._engine._sog && image._isOmni ? (savedViewRotationDeg ?? this.#omniRotation) : undefined,
						isJump: true,
					})
					.then(() => openContent(restored, splitFlown))
					.catch(() => {
						if (image.state.$marker === marker) {
							image._openedView = undefined
							image.state.marker.set(undefined)
						}
					})
			} else if (
				!view &&
				marker.rotation != null &&
				!immediatelyStartMyTourAtBeginning &&
				!data.noAnimate &&
				image._isOmni &&
				image.omni &&
				!inOmniView()
			) {
				// A marker without its own viewport leaves the camera where it is, so on an
				// omni object its content would open next to a marker that is turned out of
				// view. Turn the object to the marker's angle first, then open it.
				image.camera
					.flyToView(image.camera.getView(), {
						omniIndex: this.#omniIndex,
						omniRotation: micrio._engine._sog ? this.#omniRotation : undefined,
					})
					.then(() => openContent(restored, splitFlown))
					.catch(() => {
						if (image.state.$marker === marker) {
							image.state.marker.set(undefined)
						}
					})
			} else {
				void openContent(restored, splitFlown)
			}
		}

		const openContent = async (restored = false, splitFlown = false) => {
			if (cluster) {
				return
			}
			if (image.state.$marker !== marker) {
				if (!image.state.$marker) {
					return
				}
				image.state.marker.set(marker)
				return
			}
			if (get(micrio.editMode) || image.$settings._markers?.noMarkerActions) {
				return
			}

			let $tour = get(micrio.state.tour)
			events._dispatch('marker-opened', marker)

			// Auto-start this marker's tour, at this marker's step (or from the beginning)
			let autoStartMyTour = resolveAutoStartTour()
			if (!autoStartMyTour && !$tour && markerSettings.autoStartTour && marker.tours?.length) {
				await Promise.all(marker.tours.map((ref) => DataLoader._getBundleImage(ref.micrioId)))
				for (const ref of marker.tours) {
					const ownerTours = DataLoader._getBundleTours(ref.micrioId)
					if (ownerTours?.length && !micrio.bundleTours) {
						micrio.bundleTours = ownerTours
					}
					const found = findTourByRef(ref) ?? ownerTours?.find((t) => t.id === ref.tourId)
					if (found && inTour(found)) {
						autoStartMyTour = found
						break
					}
				}
			}
			const myTourStep = getTourStepIndex(autoStartMyTour)
			if (autoStartMyTour && !$tour) {
				const startStep = startTourAtBeginning ? 0 : Math.max(0, myTourStep ?? 0)
				autoStartMyTour.initialStep = startStep
				// `currentStep` is sticky between runs, so set it too, or the tour would resume elsewhere
				autoStartMyTour.currentStep = startStep
				const firstStep = autoStartMyTour.stepInfo?.[0]
				// Starting from the beginning while the first step lives on another image: go there first
				if (startTourAtBeginning && firstStep?.micrioId && firstStep.micrioId !== image.id) {
					const target = micrio._canvases.find((c) => c.id === firstStep.micrioId)
					if (target) {
						micrio.current.set(target)
					} else {
						micrio.open(firstStep.micrioId).catch(() => {})
					}
				}
				micrio.state.tour.set(autoStartMyTour)
				$tour = autoStartMyTour
				// The tour restarts at step 0, so this marker is not the step to show
				if (startTourAtBeginning && (myTourStep ?? 0) > 0) {
					image.state.marker.set(undefined)
					return
				}
				await tick()
			}

			// Resolve content for the *current* language — the language may have changed
			// since this element was mounted
			const content = marker.i18n?.[get(micrio._lang)]
			const noPopup =
				marker.popupType !== 'popup' ||
				(!content?.title &&
					!content?.body &&
					!content?.bodySecondary &&
					!content?.embedUrl &&
					!marker.images?.length &&
					!marker.videoTour)
			if (noPopup) {
				// no popup - handle popover or video tour
				if (marker.popupType === 'popover') {
					micrio.state.popover.set({ marker, image, markerTour: $tour && 'steps' in $tour ? $tour : undefined })
				} else if (marker.videoTour && !$tour) {
					micrio.state.tour.set(marker.videoTour)
					// The store notifies synchronously on subscribe, and marking it can
					// re-enter this path — so the unsubscriber must exist before the
					// subscription does (a `const` would be in its temporal dead zone)
					let unsub: (() => void) | undefined
					unsub = micrio.state.tour.subscribe((t) => {
						if (t) {
							return
						}
						unsub?.()
						// Only when this marker is still the open one: another marker's
						// `activated()` clears the tour as it opens, and closing whatever is open
						// would close the marker the user just clicked.
						if (image.state.$marker === marker) {
							image.state.marker.set(undefined)
						}
					})
					// The subscription outlives this element otherwise, and would clear a marker
					// (or keep this one alive) long after the marker layer was torn down.
					this._addCleanup(() => {
						unsub?.()
					})
				}
			} else {
				void tick().then(() => {
					micrio.state.popup.set(marker)
				})
			}

			const linkId = data.micrioLink?.id
			if (linkId && !restored) {
				void tick().then(() => {
					// The owner's marker is cleared as the link is followed, so returning to this
					// image does not follow the same link again (bouncing between two linked
					// images), and so the global marker store does not keep naming a marker on an
					// image the user has left. The popup is not part of this: it is the only thing
					// left describing the marker, so it is kept (the layout mounts it from
					// `state.popup` and its close button reads the popup's owner, not the store).
					if (!data.alwaysOpen && marker.popupType !== 'popover') {
						clearForLink()
					}
					void micrio.open(linkId, { vector: getSpaceVector(micrio, linkId)?.vector })
				})
			}

			const splitRaw = data.micrioSplitLink
			if (splitRaw && !isSplitSecondary(image)) {
				const parsed = parseSplitLink(splitRaw)
				if (parsed) {
					const existing = getSplitSecondary(image)
					if (existing && existing.id !== parsed.micrioId) {
						closeSplit(micrio, image)
						void tick().then(() => openSplit(micrio, image, parsed, { isPassive: parsed.follows }))
					} else if (!existing) {
						void openSplit(micrio, image, parsed, { isPassive: parsed.follows })
					} else if (!splitFlown) {
						flySplitToLink()
					}
				}
			}
		}

		/**
		 * Resolves the marker a state value points at. The image state accepts a marker id
		 * string as well as an object, so the close paths have to look the object up — a
		 * string is not "no marker".
		 */
		const markerFromState = (m: Models.ImageData.Marker | string | undefined): Models.ImageData.Marker | undefined =>
			typeof m === 'string' ? image.$data?.markers?.find((mm) => mm.id === m) : m

		/**
		 * The one close path. `keepPopup` leaves the popup describing a marker whose image
		 * was left (the link hand-off); `keepCamera` leaves a tour's camera alone.
		 */
		const close = (keepPopup = false, keepCamera = false) => {
			this.classList.remove('opened')
			events._dispatch('marker-closed', marker)
			this.#opened = false
			micrio.state.popover.set(undefined)
			if (!keepPopup) {
				micrio.state.popup.set(undefined)
			}
			if (!keepCamera && !get(micrio.state.tour)) {
				image.camera.stop()
			}
		}

		/**
		 * Clears this image's marker as its `micrioLink` is followed, without tearing down the
		 * popup that now describes it.
		 *
		 * The element's own subscription cannot do this: it reacts to the local clear with
		 * `close()`, which dismisses the popup, and the popup is what the linked image shows and
		 * what its close button brings the original image back with. Everything else the
		 * subscription would do for a clear still happens, so no other marker state is left
		 * pointing at this marker element.
		 */
		const clearForLink = () => {
			// Keep the popup and the camera: the popup is what the linked image shows, and the
			// tour/camera hand-off continues on the image being opened.
			close(true, true)
			image.state.marker.set(undefined)
		}

		/**
		 * Whether this marker was already open when the element mounted — its marker state
		 * outlives the element, so this image being shown again restores the marker instead
		 * of opening it.
		 */
		const restoredAtMount = image.state.$marker === marker

		// A marker with content of its own is only restored while that popup/popover is still
		// the open one: opening another marker (or closing it) while this image was away must
		// not bring the old marker back on the next visit, so it is dropped instead.
		if (
			restoredAtMount &&
			(marker.popupType === 'popup' || marker.popupType === 'popover') &&
			!data.alwaysOpen &&
			get(micrio.state.popup) !== marker &&
			get(micrio.state.popover)?.marker !== marker
		) {
			image.state.marker.set(undefined)
		}

		/**
		 * Cleared by the subscription's first emission. A restored marker must not run its
		 * one-shot actions again — above all its `micrioLink`, which would otherwise follow
		 * that link on every visit and bounce between two linked images forever.
		 */
		let restoring = true

		this._addCleanup(
			image.state.marker.subscribe((m) => {
				const restored = restoring && m === marker
				restoring = false
				if (typeof m === 'string' && m === marker.id) {
					image.state.marker.set(marker)
				} else if (m === marker) {
					void activated(restored)
				} else if (!data.alwaysOpen && m !== marker) {
					if (this.#opened) {
						// A marker tour clears its previous step before opening the next one, so
						// the incoming value is empty during that clear — the step the tour has
						// already moved on to names the next marker.
						const tourNow = get(micrio.state.tour)
						const markerTour = tourNow && 'steps' in tourNow ? tourNow : undefined
						const nextStep = markerTour?.stepInfo?.[markerTour.currentStep ?? 0]
						const nextMarker =
							markerFromState(m) ??
							(nextStep && nextStep.markerId !== marker.id ? DataLoader._getStepMarker(nextStep) : undefined)

						// Only manage split lifecycle if this marker itself has a split link
						if (data.micrioSplitLink) {
							const nextParsed = parseSplitLink(nextMarker?.data?.micrioSplitLink)
							const existing = getSplitSecondary(image)
							if (!nextParsed || !existing || nextParsed.micrioId !== existing.id) {
								closeSplit(micrio, image)
							}
						}

						// The popup is kept across a tour step pair when the image asks for it
						const stepId = nextMarker ? nextMarker.id : markerTour?.steps?.[markerTour.currentStep ?? 0]
						const isNextStep = Boolean(stepId && markerTour?.steps?.some((s) => s.startsWith(stepId)))
						close(Boolean(markerSettings.keepPopupsDuringTourTransitions) && isNextStep)
					} else if (m === undefined || m === '') {
						this.classList.remove('opened')
					}
					this.#opened = false
					if (!cluster && !get(micrio.state.tour)) {
						image.camera.stop()
					}
				}
			}),
		)

		if (!marker.noMarker) {
			this._addCleanup(
				image.state.view.subscribe(() => {
					moved()
				}),
			)
			if (micrio._engine._sog) {
				this._addCleanup(
					image.state.omniRotation.subscribe(() => {
						moved()
					}),
				)
			}
		}

		if (!forceHidden) {
			void tick().then(() => {
				const $popup = get(micrio.state.popup)
				const $tour = get(micrio.state.tour)
				if (this.#opened && !marker.noMarker && $popup && $popup !== marker && !$tour) {
					image.state.marker.set(undefined)
				} else if (data.alwaysOpen) {
					void openContent(restoredAtMount)
				}
			})
		}

		// Build DOM
		this.classList.toggle('cluster', cluster)
		this.classList.toggle('default', defaultClass)
		this.classList.toggle('has-icon', hasIcon)
		this.classList.toggle('has-custom-icon', Boolean(customIcon))

		if (!marker.htmlElement && !marker.noMarker) {
			const btn = createElement('button', {
				props: { id: marker.id },
				attrs: { 'data-scroll-through': '' },
				events: {
					click,
					focus,
					blur: () => {
						clearTimeout(this.#fto)
					},
					mouseenter: () => {
						micrio.state.markerHoverId.set(marker.id)
					},
					mouseleave: () => {
						micrio.state.markerHoverId.set(undefined)
					},
				},
				parent: this,
			})

			if (customIcon) {
				createElement('img', {
					props: {
						src: typeof customIcon === 'string' ? customIcon : customIcon.src,
						alt: '',
					},
					parent: btn,
				})
			} else if (icon) {
				createElement('micrio-icon', {
					setProps: { name: icon },
					parent: btn,
				})
			} else if (cluster) {
				// A cluster has no label (its CSS hides one), so the group size is the
				// button's text.
				btn.textContent = clusterCount !== undefined ? String(clusterCount) : ''
			}

			/**
			 * Marker labels and tooltips are translated, so (re)apply them for the
			 * active UI language — `marker.i18n` may have no entry for it at all.
			 */
			const applyLabel = () => {
				const content = marker.i18n?.[get(micrio._lang)]
				const text = content?.label || content?.title || ''
				if (!noToolTips && !cluster) {
					btn.title = text
				}
				let label = btn.querySelector('label')
				if (content && !noTitles && text) {
					if (!label) {
						label = createElement('label', {
							attrs: {
								for: marker.id,
								'data-scroll-through': '',
							},
							parent: btn,
						})
					}
					label.textContent = text
				} else if (label) {
					label.remove()
				}
			}
			applyLabel()

			this._watchLater(micrio._lang, applyLabel)
		}

		// `image.state.view.subscribe` above already called `moved()` synchronously on mount.
		this._addCleanup(attachMarkerEditorBridge(this, marker, micrio, moved))

		// Marker tags as classes
		if (marker.tags) {
			for (const c of marker.tags) {
				this.classList.add(c)
			}
		}
	}

	/** @internal */
	_setProps(props: Partial<MarkerProps>) {
		Object.assign(this.#props, props)
	}

	/** @internal */
	_onDestroy() {
		clearTimeout(this.#fto)
	}
}

customElements.define(MicrioMarker.tag, MicrioMarker)

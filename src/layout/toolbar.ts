import { MicrioElement } from '$core/component'
import type { Models } from '$types/models'
import { get } from '$core/store'
import { createElement } from '$utils/dom'
import { i18n } from '$core/i18n/strings'
import './menu'
import '$ui/button'
import './toolbar.css'
import { randomUUID } from '$utils/id'

/** Custom element rendering the top toolbar with navigation menus and tours */
class MicrioToolbar extends MicrioElement {
	#data: Models.ImageData.ImageData | undefined
	#dataUnsub: (() => void) | undefined
	#settingsUnsub: (() => void) | undefined
	#shown = false
	#isMobile = false
	#toggle = () => {
		this.#shown = !this.#shown
		this.#render()
	}

	/** @internal */
	_onMount() {
		const micrio = this._getMicrio()
		if (!micrio) {
			return
		}

		const { _lang } = micrio

		this.#isMobile = window.innerWidth <= 500
		const resize = () => {
			this.#isMobile = window.innerWidth <= 500
			if (!this.#isMobile) {
				this.#shown = false
			}
			this.#render()
		}

		this.#render()

		this._addCleanup(
			micrio.current.subscribe((c) => {
				if (!c) {
					return
				}
				this.#dataUnsub?.()
				this.#settingsUnsub?.()
				// The new image's data store only emits once its bundle data arrives, which
				// never happens for `skipMeta` images: without this the menus of the previous
				// image stay on screen.
				this.#data = undefined
				this.#dataUnsub = c.data.subscribe((d) => {
					this.#data = d
					this.#render()
				})
				this.#settingsUnsub = c._settings.subscribe(() => {
					this._syncDisplay?.()
				})
			}),
		)
		this._addCleanup(() => {
			this.#dataUnsub?.()
			this.#settingsUnsub?.()
		})

		this._addCleanup(
			micrio.state.tour.subscribe(() => {
				this.#render()
			}),
		)
		this._addCleanup(
			micrio.state.marker.subscribe(() => {
				this.#render()
			}),
		)
		this._addCleanup(
			micrio.state.popover.subscribe(() => {
				this.#render()
			}),
		)
		this._addCleanup(
			_lang.subscribe(() => {
				this.#render()
			}),
		)

		window.addEventListener('resize', resize)
		this._addCleanup(() => {
			window.removeEventListener('resize', resize)
		})
	}

	#render() {
		const micrio = this._getMicrio()
		if (!micrio) {
			return
		}
		const { _lang, state: micrioState } = micrio
		const $_lang = get(_lang)
		const hasTourLang = (t: Models.ImageData.Tour): boolean => Boolean(t.i18n?.[$_lang])
		const seenTourIds = new Set<string>()
		const markerTours = (micrio.bundleTours ?? []).concat(this.#data?.markerTours ?? []).filter((t) => {
			if (!hasTourLang(t)) {
				return false
			}
			if (t.id) {
				if (seenTourIds.has(t.id)) {
					return false
				}
				seenTourIds.add(t.id)
			}
			return true
		})
		const $tour = get(micrioState.tour)
		const $marker = get(micrioState.marker)
		const $popover = get(micrioState.popover)
		const $i18n = get(i18n)
		const originalId = micrio.$current?.id

		const hasPageLang = (p: Models.ImageData.Menu): boolean => Boolean(p.i18n?.[$_lang])
		const hidden = Boolean($tour) || Boolean($marker) || Boolean($popover)

		const hasMarkerTours = markerTours.length > 0
		const videoTours = this.#data?.tours?.filter(hasTourLang) ?? []
		const hasVideoTours = videoTours.length > 0
		const hasBothTourTypes = hasMarkerTours && hasVideoTours
		const mainPages = this.#data?.pages
			? this.#data.pages
					.filter((p) => !p.id?.startsWith('_') && hasPageLang(p))
					.concat(this.#data.pages.filter((p) => p.id?.startsWith('_')))
			: undefined
		const empty = !(mainPages?.length || hasMarkerTours || hasVideoTours)
		const pageIds = (mainPages || []).map((p) => p.id).join(',')
		const tourIds = `${markerTours.map((t) => t.id).join(',')}|${videoTours.map((t) => t.id).join(',')}`
		const key = [pageIds, tourIds, hidden, $_lang, this.#isMobile, this.#shown].join('::')
		if (!this._checkRenderKey(key)) {
			return
		}

		if (!this.#data && markerTours.length === 0) {
			// No data yet: clear the previous image's menus. This runs *after* the key check, so
			// the key of this empty state is stored — otherwise the data arriving with the same
			// page/tour ids as the stored key would suppress the render and leave it empty.
			this.replaceChildren()
			return
		}

		if (empty || hidden) {
			// The open sheet has no DOM in this phase; keeping `#shown` would make it reappear
			// the moment a tour/popover closes.
			this.#shown = false
			this.replaceChildren()
			return
		}

		this.replaceChildren()

		if (this.#isMobile && this.#shown) {
			createElement('div', {
				className: 'backdrop',
				events: { click: this.#toggle },
				parent: this,
			})
		}

		const menu = createElement('menu', {
			className: (this.#isMobile && this.#shown ? 'shown' : '') || undefined,
		})

		const closeSheet = () => {
			if (this.#isMobile) {
				this.#shown = false
				this.#render()
			}
		}

		if (mainPages) {
			for (const page of mainPages) {
				createElement('micrio-menu', {
					setProps: { menu: page, originalId, onclose: closeSheet },
					parent: menu,
				})
			}
		}

		const addTourMenu = <T extends { id?: string; i18n?: Record<string, { title?: string }> }>(
			id: string,
			title: string,
			tours: T[],
			onSelect: (t: T) => void,
		) => {
			createElement('micrio-menu', {
				setProps: {
					onclose: closeSheet,
					menu: {
						id,
						i18n: { [$_lang]: { title } },
						children: tours.map((t) => ({
							id: t.id ?? randomUUID(),
							i18n: { [$_lang]: { title: t.i18n?.[$_lang]?.title ?? '(Untitled)' } },
							action: () => {
								onSelect(t)
							},
						})),
					},
				},
				parent: menu,
			})
		}

		if (hasMarkerTours) {
			addTourMenu('marker-tours', hasBothTourTypes ? $i18n._markerTours : $i18n._tours, markerTours, (t) => {
				t.initialStep = 0
				t.currentStep = 0
				micrioState.tour.set(t)
			})
		}

		if (hasVideoTours) {
			addTourMenu('video-tours', hasBothTourTypes ? $i18n._videoTours : $i18n._tours, videoTours, (t) => {
				if (originalId !== undefined && micrio.$current !== undefined && micrio.$current.id !== originalId) {
					void micrio.open(originalId)
				}
				micrioState.tour.set(t)
			})
		}

		this.append(menu)
		this._syncDisplay?.()

		if (this.#isMobile) {
			createElement('micrio-button', {
				setProps: {
					title: $i18n._menuToggle,
					type: this.#shown ? 'close' : 'ellipsisVertical',
					className: `transparent${this.querySelector('menu.indent') ? ' indent' : ''}`,
					onclick: this.#toggle,
				},
				parent: this,
			})
		}
	}

	/** @internal */
	protected _syncDisplay() {
		const menuEl = this.querySelector('menu')
		if (menuEl) {
			const micrio = this._getMicrio()
			const indent = !(micrio?.$current?.$settings?.noLogo ?? false)
			menuEl.classList.toggle('indent', indent)
		}
	}
}

customElements.define('micrio-toolbar', MicrioToolbar)

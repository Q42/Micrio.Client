import { MicrioElement } from '$core/component'
import type { Models } from '$types/models'
import type { MicrioImage } from '$core/image'
import { get } from '$core/store'
import { createElement } from '$utils/dom'

/** Props for the marker content display element. @internal */
export interface MarkerContentProps {
	/** The marker data to render content for. */
	marker: Models.ImageData.Marker
	/** The image the marker belongs to. */
	image?: MicrioImage
	/** If true, embedded media (video) will not be rendered. */
	noEmbed?: boolean
	/** If true, marker images gallery will not be rendered. */
	noImages?: boolean
	/** If true, clicking images to open gallery is disabled. */
	noGallery?: boolean
	/** Callback when content triggers a close action (e.g. media ends in tour). */
	onclose?: () => void
}
import './marker-content.css'

/** Custom element that renders a marker's rich content (title, body, media, images, embeds). */
class MicrioMarkerContent extends MicrioElement<MarkerContentProps> {
	/** @internal */
	_title: HTMLElement | undefined

	#lastMarker: Models.ImageData.Marker | undefined

	/** @internal */
	protected _render() {
		const { marker, noEmbed = false, noImages = false, noGallery = false, onclose } = this._props
		if (!marker) {
			return
		}

		const micrio = this._getMicrio()
		const { image: propsImage, marker: markerData } = this._props
		const image = propsImage ?? (markerData?.id ? MicrioElement._markerImages.get(markerData.id) : undefined)
		if (!micrio || !image) {
			return
		}

		const $_lang = get(micrio._lang)
		const sameMarker = marker === this.#lastMarker
		this.#lastMarker = marker
		const key = `${marker.id}::${$_lang}::${noEmbed}::${noImages}::${noGallery}`
		if (!this._checkRenderKey(key) && sameMarker) {
			return
		}

		const $tour = get(micrio.state.tour)
		const isSerialTour = $tour && 'steps' in $tour && $tour.isSerialTour
		const settings = image.$settings._markers ?? {}
		const autoplayMedia = !settings.preventAutoPlay
		const content = marker.i18n?.[$_lang]
		const singleImage = marker.images?.length === 1
		const galleryEnabled = !marker.data?.preventImageOpen && !noGallery
		const isDev = image._tileBase?.includes('micrio.dev')

		const imageCaption = singleImage ? marker.images?.[0]?.i18n?.[$_lang]?.description : undefined

		const openGallery = (startId: string | undefined) => {
			if (!galleryEnabled) {
				return
			}
			micrio.state.popover.set({ gallery: marker.images, galleryStart: startId, image })
		}

		const getTitle = (asset: Models.Assets.Image) => asset.i18n?.[$_lang]?.title

		const mediaEnded = () => {
			if ($tour && 'steps' in $tour && ($tour.isSerialTour || settings.tourAutoProgress)) {
				onclose?.()
			}
		}

		if (!content) {
			this.replaceChildren()
			return
		}

		this.replaceChildren()

		// Title
		if (content.title) {
			const h1 = createElement('h1', {
				textContent: content.title,
				parent: this,
			})
			this._title = h1
		}

		// Primary Body (first)
		if (content.body && settings.primaryBodyFirst) {
			createElement('micrio-article', {
				setProps: { html: content.body },
				parent: this,
			})
		}

		// Audio/Video Tour media
		if (!isSerialTour && ((!content.embedUrl && marker.videoTour) || content.audio)) {
			const audio = marker.videoTour?.i18n?.[$_lang]?.audio ?? content?.audio
			const audioSrc = audio?.src
			createElement('micrio-media', {
				setProps: {
					src: audioSrc,
					image,
					uuid: marker.id,
					tour: marker.videoTour,
					// `preventAutoPlay` gates every media element, the audio included
					autoplay: autoplayMedia && Boolean(marker.audioAutoPlay || (!content.audio && marker.videoTour)),
					controls: !marker.videoTour || !content.embedUrl,
					onended: mediaEnded,
				},
				parent: this,
			})
		}

		// Marker Images
		const assets = marker.images
		if (!noImages && assets !== undefined && assets.length > 0) {
			const section = createElement('section')
			for (const asset of assets) {
				const btn = createElement('button', {
					props: {
						title: getTitle(asset) ?? '',
						disabled: !galleryEnabled,
					},
					events: galleryEnabled
						? {
								click: () => {
									openGallery(asset.micrioId)
								},
							}
						: undefined,
				})

				const figure = createElement('figure')
				const iiifBase = (
					this._getMicrio()?.$current?.$info?.iiifBase ?? `https://iiif.${isDev ? 'micrio.dev' : 'micr.io'}`
				).replace(/\/$/, '')
				createElement('img', {
					props: {
						alt: getTitle(asset) ?? '',
						src: asset.micrioId
							? `${iiifBase}/${asset.micrioId}/full/${singleImage ? `^${Math.min(asset.width, 640)},` : '^,320'}/0/default.webp`
							: asset.src,
					},
					parent: figure,
				})

				if (imageCaption) {
					createElement('figcaption', {
						textContent: imageCaption,
						parent: figure,
					})
				}
				btn.append(figure)
				section.append(btn)
			}
			this.append(section)
		}

		// Embed
		if (content.embedUrl && !noEmbed) {
			if (!content.audio && marker.videoTour) {
				createElement('micrio-media', {
					setProps: {
						image,
						className: 'hidden',
						uuid: marker.id,
						tour: marker.videoTour,
						autoplay: autoplayMedia,
						secondary: true,
					},
					parent: this,
				})
			}

			const pausedVideo =
				marker?.embedAutoPlay === false || !autoplayMedia || Boolean(content?.audio && marker?.audioAutoPlay)
			createElement('micrio-media', {
				setProps: {
					image,
					src: content.embedUrl,
					uuid: marker.id,
					width: 400,
					height: 240,
					controls: true,
					title: content.embedTitle,
					figcaption: content.embedDescription,
					autoplay: !pausedVideo,
					onended: mediaEnded,
				},
				parent: this,
			})
		}

		// Primary Body (not first)
		if (content.body && !settings.primaryBodyFirst) {
			createElement('micrio-article', {
				setProps: { html: content.body },
				parent: this,
			})
		}

		// Secondary Body
		if (content.bodySecondary) {
			createElement('micrio-article', {
				setProps: { html: content.bodySecondary },
				parent: this,
			})
		}
	}

	/** @internal */
	_onDestroy() {
		this.#lastMarker = undefined
	}
}

customElements.define('micrio-marker-content', MicrioMarkerContent)

import { createElement, IFRAME_ALLOW } from '$utils/dom'
import { MicrioElement } from '$core/component'
import type { HTMLMicrioElement } from '$core/element'
import type { Models } from '$types/models'
import type { MicrioImage } from '$core/image'
import { get } from '$core/store'
import { Browser } from '$utils/browser'
import { GLEmbedVideo } from '$media/embedvideo'
import { embedPresentation, type EmbedPresentation } from './presentation'
import { applyEmbedEditorChange, interceptEditorSelect } from '$editor/bridge'

/** Properties for configuring an embed element (image, video, iframe, or GL content). @internal */
export interface EmbedProps {
	/** The embed data from the image manifest. */
	embed: Models.ImageData.Embed
	/** The parent MicrioImage instance. */
	image: MicrioImage
	/** Optional associated marker used for click actions. */
	marker?: Models.ImageData.Marker
}
import './embed.css'
import { randomUUID } from '$utils/id'

/** Custom element that renders an embed (image, video, iframe, or GL-embedded Micrio image) positioned within a Micrio scene. */
class MicrioEmbed extends MicrioElement<EmbedProps> {
	#micrio!: HTMLMicrioElement
	#info!: Models.ImageInfo.ImageInfo
	#glImage?: MicrioImage
	#glVideo?: GLEmbedVideo
	#container?: HTMLElement
	/** True while the embed container is hidden through an inline `display` (360/book3d placement). */
	#hidden = false
	#videoEl?: HTMLVideoElement
	#figureEl?: HTMLElement
	/** The built content element (`img`/`button`/`iframe`/`video`) whose size follows the placement. */
	#contentEl?: HTMLElement
	/** Latest values received from the view/viewport store subscriptions. */
	#view?: Models.Camera.View
	#viewport?: Models.Camera.View
	#loopDelayTo: ReturnType<typeof setTimeout> | undefined
	/** Pending debounce for printing a book3d embed (waits for the view to settle). */
	#book3dPrintTo: ReturnType<typeof globalThis.setTimeout> | undefined
	/** True until the one-time book3d print delay after the embed is placed in the DOM has elapsed. */
	#book3dPendingPrint = false

	#is360 = false
	#autoplay = true
	#isSVG = false
	#isSmall = false
	#screenIsHDR = false
	#isBook3d = false
	#embedImageAsHtml = false
	#presentation: EmbedPresentation = { mode: 'html', rawVideo: false, noEvents: false }
	get #printGL(): boolean {
		return this.#presentation.mode !== 'html'
	}
	get #hasHtml(): boolean {
		return this.#presentation.mode !== 'gl'
	}
	get #isRawVideo(): boolean {
		return this.#presentation.rawVideo
	}
	get #noEvents(): boolean {
		return this.#presentation.noEvents
	}
	#href: string | undefined
	#hrefBlankTarget = false
	#paused = false
	#widthCapped = 0
	#hideWhenPaused = false

	#w = 0
	#h = 0
	#cX = 0
	#cY = 0
	#s = 1
	#rotX = 0
	#rotY = 0
	#rotZ = 0
	#scaleX = 1
	#scaleY = 1
	#x = 0
	#y = 0
	#scaleVal = 0
	/** True if `is360 || isBook3d`; static per embed. */
	#isMat = false
	/** Static matrix inputs computed once per placement. */
	#matrixScale = 1
	#contentWidth = 1
	/** Last written values, so unchanged properties are never rewritten. */
	#lastMatrix = ''
	#lastX = Number.NaN
	#lastY = Number.NaN
	#lastS = Number.NaN
	#lastOpacity = 1
	/** Last applied video-paused UI state. */
	#pausedUI = false
	#buttonStyle = ''
	/** Half of the content box, baked into the 360 matrix as the child's centring. */
	#halfW = 0
	#halfH = 0

	/** @internal */
	_onMount() {
		const { embed, image, marker } = this._props
		const micrio = this._getMicrio()
		if (!micrio || !embed || !image) {
			return
		}
		this.#micrio = micrio

		const info = image.$info
		this.#info = info

		if (!embed.uuid) {
			embed.uuid = randomUUID()
		}

		this.#is360 = image._is360
		this.#autoplay = embed.video?.autoplay ?? true

		const { grid } = image
		if (grid !== undefined) {
			this._watchLater(grid._focussed, () => {
				this.#syncGridInactive()
			})
			this._watchLater(grid._markersShown, () => {
				this.#syncGridInactive()
			})
		}

		this.#glImage = image._embeds.find((i) => i.uuid === embed.uuid || i.$info?.title === embed.uuid)
		if (this.#glImage !== undefined) {
			// A sub-image left over by a rebuild or a re-connect that still matches this embed
			// is claimed again; everything else the parent has orphaned is released below.
			image._adoptEmbed(this.#glImage)
		}
		image._releaseOrphans()

		this.#screenIsHDR = matchMedia('(dynamic-range: high)').matches || Browser.OSX

		this.#isSVG = embed.src?.toLowerCase().endsWith('.svg') ?? false
		this.#isSmall = embed.width && embed.height ? embed.width * embed.height < 1048576 : false

		const isIOS14 = /iPhone OS 14_/i.test(navigator.userAgent)
		// `data-embeds-inside-gl` render mode:
		// - 'auto' (default, same as omitting the attribute): platform and size
		//   heuristics decide — WebGL on capable/HDR setups, small images as <img>.
		// - 'true': force every GL-capable embed into WebGL, overriding those
		//   heuristics (small images rendered as <img>, non-HDR videos, the
		//   SVG/iOS14 fallbacks).
		// - 'false': force every embed to be rendered as HTML.
		// Embeds that can't be rendered in WebGL (iframes, src-only images, videos
		// with controls or alpha transparency) still fall back to HTML in any mode.
		const glAttrValue = this.#micrio.dataset.embedsInsideGl ?? image.$settings.embedsInsideGl
		const glMode: Models.Attributes.EmbedGLMode =
			glAttrValue === 'true' || glAttrValue === 'false' ? glAttrValue : 'auto'
		const forceGL = glMode === 'true'
		this.#embedImageAsHtml =
			glMode === 'false' ||
			// `_markers.embedsInHtml` only applies to the embeds a marker carries (its
			// clickable areas), not to the image's own embeds
			(Boolean(marker) && Boolean(image.$settings._markers?.embedsInHtml)) ||
			(glMode === 'auto' && (this.#isSVG || isIOS14 || (!this.#screenIsHDR && Boolean(embed.video))))

		// 3d books have their own WebGL renderer
		this.#isBook3d = this.#micrio.$current?.album?.info?.type === 'book3d'
		this.#isMat = this.#is360 || this.#isBook3d

		this.#presentation = embedPresentation({
			isBook3d: this.#isBook3d,
			imageAsHtml: this.#embedImageAsHtml,
			forceGL,
			isSmall: this.#isSmall,
			hasSrc: Boolean(embed.src),
			hasSubImage: Boolean(embed.micrioId),
			hasVideo: Boolean(embed.video),
			videoControls: Boolean(embed.video?.controls),
			videoTransparent: Boolean(embed.video?.transparent),
			clickAction: Boolean(embed.clickAction),
			frameSrc: Boolean(embed.frameSrc),
			hasMarker: Boolean(marker),
			editMode: get(this.#micrio.editMode),
		})
		this.#href = embed.clickAction === 'href' ? embed.clickTarget : undefined
		this.#hrefBlankTarget = Boolean(this.#href && embed.clickTargetBlank)
		this.#hideWhenPaused = Boolean(embed.hideWhenPaused)

		if (embed.video && !embed.video.controls) {
			embed.video.muted = true
		}

		this.#readPlacement()

		if (this.#hasHtml) {
			this.#buildDOM(embed, marker)
			this.#syncGridInactive()
		}

		if (this.#isBook3d && this.#hasHtml) {
			// Set the print delay once, at placement time: keep the embed hidden
			// for 500ms so it doesn't paint through pages being swiped past.
			this.#book3dPendingPrint = true
			this.#book3dPrintTo = setTimeout(() => {
				this.#book3dPrintTo = undefined
				this.#book3dPendingPrint = false
				this.#applyPosition()
			}, 500)
		}

		if (this.#printGL) {
			this.#printInsideGL()
		}

		const camOwner = image.camera?.image
		const moveSrc = camOwner !== undefined && camOwner !== image ? camOwner : image

		if (this.#hasHtml || Boolean(embed.video?.pauseWhenSmallerThan) || Boolean(embed.video?.pauseWhenLargerThan)) {
			this.#view = get(moveSrc.state.view)
			this.#viewport = get(moveSrc._viewport)
			this._watchLater(moveSrc.state.view, (v) => {
				this.#view = v
				this.#applyPosition()
			})
			this._watchLater(moveSrc._viewport, (v) => {
				this.#viewport = v
				this.#applyPosition()
			})
		}

		this.#applyPosition()
		this.addEventListener('change', this.#onChange)
	}

	/**
	 * Applies the grid's `inactive` state to the overlay. Run from the grid store
	 * subscriptions and again after `#buildDOM`, because the stores emit before the
	 * overlay exists.
	 */
	#syncGridInactive() {
		const { image } = this._props
		const grid = image?.grid
		if (!image || !grid) {
			return
		}
		const focused = get(grid._focussed)
		const inactive = focused !== undefined && focused !== image && get(grid._markersShown).indexOf(image) < 0
		this.#container?.classList.toggle('inactive', inactive)
	}

	#readPlacement() {
		const { embed } = this._props
		if (!embed) {
			return
		}
		const a = embed.area
		this.#w = a[2]
		this.#h = a[3]
		this.#cX = a[0] + this.#w / 2
		this.#cY = a[1] + this.#h / 2
		this.#s = embed.scale || 1
		this.#rotX = embed.rotX ?? 0
		this.#rotY = embed.rotY ?? 0
		this.#rotZ = embed.rotZ ?? 0
		this.#scaleX = embed.scaleX ?? 1
		this.#scaleY = embed.scaleY ?? 1

		// The video cap drives both the HTML <video> size (also for book3d, where
		// the style math below is skipped) and its rendered width, so it has to be
		// known before the early return. Malformed zero dimensions fall back to the
		// area width instead of dividing by zero.
		if (embed.video) {
			const { width: vw, height: vh } = embed.video
			if (vw > 0 && vh > 0) {
				this.#widthCapped =
					vw > vh
						? Math.min(vw, this.#w * this.#info.width, 2048)
						: Math.min(vh, this.#h * this.#info.height, 2048) / (vh / vw)
			} else {
				this.#widthCapped = this.#w * this.#info.width
			}
		}

		// Static inputs for the 360/book3d matrix — computed once per placement.
		this.#matrixScale = (!this.#isBook3d ? 1 : this.#w) * this.#s
		if (!this.#isBook3d) {
			this.#contentWidth = 1
		} else if (embed.frameSrc || embed.video) {
			this.#contentWidth = this.#w * this.#info.width
		} else if (embed.src) {
			this.#contentWidth = embed.width || this.#w * this.#info.width
		} else {
			this.#contentWidth = 100
		}

		if (this.#isBook3d) {
			return
		}

		// 360 placement projects around the sphere (the `π / 2` factor of the 360
		// projection); 2D placement does not.
		const fov = this.#is360 ? Math.PI / 2 : 1
		// `--scale` is only consumed by the 2D content transform: in 360 the content is
		// untransformed and the same scale is folded into the placement matrix below.
		// An `<img>` brings its own natural size, so it scales relative to the metadata
		// width. Everything else that honours `--scale` is a button — a fixed 100px
		// reference box (the stylesheet default) shaped by `--ratio` — whose scale is
		// therefore the area's width in image pixels over that box, independent of the
		// sub-image's own resolution.
		const isImage = !this.#printGL && !embed.frameSrc && !embed.video && Boolean(embed.src)
		const scale = isImage
			? this.#w * ((this.#info.width / (embed.width ?? 100) / this.#s) * fov)
			: (this.#w * this.#info.width * fov) / 100 / this.#s

		// 360: let the overlay carry the content's box and the matrix carry its scale, so
		// the content itself stays untransformed (`.matrix360 > *`). Chromium's flattened
		// hit test only maps a perspective `matrix3d` back to the drawn quad when the
		// transformed element also carries the box; with a transformed child — or a huge
		// local box against a tiny matrix scale — far-away screen points map into the
		// element and it becomes clickable in an invisible wedge elsewhere in the viewport.
		if (this.#is360) {
			if (embed.video && !this.#printGL) {
				// A capped video scales itself; fold that scale like the others.
				if (this.#widthCapped) {
					this.#matrixScale *= (this.#w * this.#info.width) / this.#widthCapped
				}
			} else if (!embed.frameSrc) {
				// A button or an `<img>`; an iframe is sized by its attributes.
				this.#matrixScale *= scale
			}
		}

		const styles = [`--ratio:${((this.#w / this.#h) * this.#info.width) / this.#info.height}`]
		if (!this.#is360) {
			styles.push(`--scale:${scale}`)
		}

		if (this.#isSVG && embed.height) {
			styles.push(`height:${embed.height}px`)
		}

		this.#buttonStyle = styles.join(';')
	}

	#buildDOM(embed: Models.ImageData.Embed, marker?: Models.ImageData.Marker) {
		// A re-connect runs _onMount again; clear any previous overlay so listeners and
		// elements are not duplicated.
		this.replaceChildren()
		this.#container = createElement(this.#href ? 'a' : 'div', {
			className:
				(this.#noEvents ? 'no-events' : '') +
					(this.#hideWhenPaused && !this.#printGL && Boolean(embed.video) ? ' hide-when-paused' : '') +
					(this.#is360 || this.#isBook3d ? ' embed3d' : '') +
					(this.#is360 ? ' matrix360' : '') || undefined,
			id: embed.id ? `e-${embed.id}` : undefined,
			props: this.#href ? { href: this.#href } : { role: 'figure' },
			attrs: this.#href && this.#hrefBlankTarget ? { target: '_blank' } : undefined,
			// Registered as the handler itself (not a wrapper closure) so `_onDestroy`
			// can actually detach it.
			events: { click: this.#click, keydown: this.#click },
			parent: this,
		})

		if (embed.video && !this.#printGL) {
			this.#buildVideoContent(embed)
		} else if (embed.frameSrc) {
			this.#buildIframeContent(embed)
		} else if (!this.#printGL && embed.src) {
			this.#contentEl = createElement('img', {
				props: { src: embed.src, alt: 'Embed' },
				attrs: { 'data-scroll-through': '' },
				// A natural-size image has no box until it decodes, so the 360 overlay
				// box (and the baked centring) follow its load as well.
				events: { load: this.#onContentLoad },
				parent: this.#container,
			})
			this.#applyContentSize()
		} else {
			const $_lang = get(this.#micrio._lang)
			const title = embed.title || marker?.i18n?.[$_lang]?.title
			this.#contentEl = createElement('button', {
				props: title ? { title } : undefined,
				attrs: { 'data-scroll-through': '', 'aria-label': 'embed-button' },
				parent: this.#container,
			})
			this.#applyContentSize()
		}

		this.#syncMatrixBox()
	}

	#onContentLoad = () => {
		this.#syncMatrixBox()
		this.#applyPosition()
	}

	/**
	 * Sizes the 360 overlay to its content and records the content's centre.
	 *
	 * The `matrix3d` is applied to the overlay, and Chromium's flattened hit test only
	 * maps that transform back to the drawn quad when the transformed element is also
	 * the one carrying the box: with the box on the child, screen points far outside
	 * the overlay map into it and it swallows clicks in an invisible wedge elsewhere in
	 * the viewport. So the overlay takes the content's box, and the child's centring
	 * translation is composed into the matrix (`#applyPosition`) instead of living in
	 * the child's `transform`.
	 */
	#syncMatrixBox() {
		const container = this.#container
		const child = container?.firstElementChild
		if (!container || !(child instanceof HTMLElement) || !this.#is360) {
			return
		}
		const w = child.offsetWidth
		const h = child.offsetHeight
		this.#halfW = w / 2
		this.#halfH = h / 2
		container.style.width = `${w}px`
		container.style.height = `${h}px`
	}

	/**
	 * Applies the placement-derived size (and, for a video, its rendered scale) to the
	 * built content element. Called once after building and again on an editor `change`,
	 * so an embed's size follows its data after mount as well — the single source of
	 * truth for content sizing.
	 */
	#applyContentSize() {
		const el = this.#contentEl
		const { embed } = this._props
		if (!el || !embed) {
			return
		}
		if (el instanceof HTMLVideoElement) {
			const { video } = embed
			if (!video || !this.#widthCapped) {
				return
			}
			// Malformed dimensions have no aspect to honour.
			const aspect = video.width > 0 && video.height > 0 ? video.width / video.height : 1
			el.width = Math.round(this.#widthCapped)
			el.height = Math.round(this.#widthCapped / aspect)
			const relScale = (this.#w * this.#info.width) / this.#widthCapped
			// 360 folds this scale into the matrix (`#readPlacement`), so the video
			// itself stays untransformed like the rest of the overlay's content.
			el.style.transform = this.#is360 || relScale === 1 ? '' : `scale(${relScale})`
			return
		}
		if (el instanceof HTMLIFrameElement) {
			el.width = String(Math.max(1, Math.round((this.#w * this.#info.width) / this.#s)))
			el.height = String(Math.max(1, Math.round((this.#h * this.#info.height) / this.#s)))
			el.style.setProperty('--scale', this.#is360 ? '1' : String(this.#s))
			return
		}
		el.style.cssText = this.#buttonStyle
		if (this.#isSVG && el instanceof HTMLImageElement) {
			if (embed.width !== undefined) {
				el.width = embed.width
			}
			if (embed.height !== undefined) {
				el.height = embed.height
			}
		}
	}

	#buildVideoContent(embed: Models.ImageData.Embed) {
		const { video } = embed
		if (!video) {
			return
		}
		const hasH265Fallback = Boolean(video.transparent && video.hasH265 && video.src?.endsWith('.webm'))
		const vid = createElement('video', {
			props: {
				...(hasH265Fallback ? {} : { src: video.src }),
				controls: video.controls,
				loop: video.loop && (!video.loopAfter || video.loopAfter <= 0),
				muted: video.muted,
				playsInline: true,
				crossOrigin: 'anonymous',
				preload: 'metadata',
			},
			children: hasH265Fallback
				? [
						createElement('source', {
							props: {
								src: video.src.replace('.webm', '.mp4'),
								type: 'video/mp4;codecs=hvc1',
							},
						}),
						createElement('source', {
							props: {
								src: video.src,
								type: 'video/webm',
							},
						}),
					]
				: undefined,
		})

		this.#figureEl = createElement('figure', {
			children: [vid],
			parent: this.#container,
		})
		this.#videoEl = vid
		this.#contentEl = vid
		this.#applyContentSize()

		if (embed.id && this._props.image) {
			this._props.image._setEmbedMediaElement(embed.id, vid)
		}

		if (video.loop && video.loopAfter != null && video.loopAfter > 0) {
			const { loopAfter } = video
			vid.loop = false
			const onEnded = () => {
				this.#loopDelayTo = setTimeout(() => {
					if (!this.#paused) {
						vid.play().catch(() => {})
					}
				}, loopAfter * 1000)
			}
			vid.addEventListener('ended', onEnded)
		}

		if (!this.#paused && this.#autoplay) {
			vid.play().catch(() => {})
		}
	}

	#buildIframeContent(embed: Models.ImageData.Embed) {
		const src = embed.frameSrc
		if (!src) {
			return
		}
		this.#contentEl = createElement('iframe', {
			parent: this.#container,
			props: { src },
			attrs: {
				frameborder: '0',
				allow: IFRAME_ALLOW,
				allowfullscreen: '',
			},
		})
		this.#applyContentSize()
	}

	#printInsideGL() {
		const { embed, image } = this._props
		if (!embed || !image) {
			return
		}

		const opacity = embed.hideWhenPaused ? 0.01 : (embed.opacity ?? 1)

		if (this.#glImage && (this.#glImage._placed || image._embeds.includes(this.#glImage))) {
			this.#glImage.camera.setArea(embed.area)
			this.#glImage.camera.setRotation(this.#rotX, this.#rotY, this.#rotZ)
			if (this.#glImage._placed) {
				image.engine._fadeImage(this.#glImage, opacity)
			}
		} else {
			this.#glImage = image.addEmbed(
				{
					...embed,
					id: embed.video ? embed.id : embed.micrioId,
					title: embed.uuid,
					// An embed may carry its own bucket/file target (other org,
					// self-hosted, `external/…`); the parent is only the default.
					path: embed.path ?? this.#info.tileBasePath ?? this.#info.path,
					iiifBase: embed.iiifBase ?? this.#info.iiifBase,
					isSingle: Boolean(embed.video) || Boolean(embed.isSingle),
					isVideo: Boolean(embed.video),
				},
				{
					_360: { rotX: this.#rotX, rotY: this.#rotY, rotZ: this.#rotZ, ...(this.#s !== 1 ? { scale: this.#s } : {}) },
				},
				embed.area,
				{ opacity, asImage: false },
			)
		}

		if (this.#isRawVideo) {
			this.#glVideo = new GLEmbedVideo(image.engine, this.#glImage, embed, this.#paused, () => {
				this.#applyPosition()
			})
		}

		image.engine.render()
	}

	#applyPosition() {
		const { embed, image } = this._props
		if (!embed || !image) {
			return
		}
		if (!this.#isBook3d && !image.engine.ready) {
			return
		}

		const hasPauseRange = Boolean(embed.video?.pauseWhenSmallerThan || embed.video?.pauseWhenLargerThan)
		let directW: number | undefined
		if (!this.#isMat || hasPauseRange) {
			const vp = this.#viewport
			const view = this.#view

			if (view && vp && vp[2] > 0 && vp[3] > 0 && view[2] > 0 && view[3] > 0) {
				this.#x = vp[0] + ((this.#cX - view[0]) / view[2]) * vp[2]
				this.#y = vp[1] + ((this.#cY - view[1]) / view[3]) * vp[3]
				this.#scaleVal = vp[2] / (view[2] * this.#info.width)
			} else {
				const coo = image.camera._getXYDirect(this.#cX, this.#cY)
				this.#x = coo[0]
				this.#y = coo[1]
				this.#scaleVal = coo[2]
				directW = coo[3]
			}
		}

		if (this.#container) {
			const c = this.#container,
				s = c.style

			if (this.#isBook3d && this.#book3dPendingPrint) {
				// Keep a book3d embed hidden until the one-time placement delay
				// elapses, so it doesn't print through pages flashing by during
				// a rapid swipe.
				if (!this.#hidden) {
					this.#hidden = true
					s.display = 'none'
				}
			} else if (this.#isMat) {
				// 360/book3d: recompute the matrix and write it straight to the
				// `transform` property (never `style.cssText`), skipping both the
				// write and the property recalculation when nothing changed.
				const m = image.camera.getMatrix(
					this.#cX,
					this.#cY,
					this.#matrixScale,
					this.#contentWidth,
					this.#rotX,
					this.#rotY,
					this.#rotZ,
					undefined,
					this.#scaleX,
					this.#scaleY,
				)
				// The 360 overlay *is* the content box (`#syncMatrixBox`), so the child's
				// centring translation — `translate(-50%, -50%)` in the untransformed
				// layout — is composed into the placement matrix instead.
				if (this.#is360) {
					for (let i = 0; i < 4; i++) {
						m[12 + i] = (m[12 + i] ?? 0) - this.#halfW * (m[i] ?? 0) - this.#halfH * (m[4 + i] ?? 0)
					}
				}
				const matrix = m.join(',')
				const hidden = !matrix
				if (hidden !== this.#hidden) {
					this.#hidden = hidden
					s.display = hidden ? 'none' : ''
				}
				if (!hidden && matrix !== this.#lastMatrix) {
					this.#lastMatrix = matrix
					s.transform = `matrix3d(${matrix})`
				}
				// 360: a point on the sphere behind the camera still projects, mirrored
				// through the eye, so the overlay would sit invisibly over the visible
				// scene and swallow its clicks. `_getXYDirect` reports that as a
				// non-negative depth `w` — the same test `<micrio-marker>` uses for its
				// own `behind` class.
				if (this.#is360) {
					const w = directW ?? image.camera._getXYDirect(this.#cX, this.#cY)[3]
					c.classList.toggle('behind', w >= 0)
				}
			} else {
				if (this.#hidden) {
					this.#hidden = false
					s.display = ''
				}
				// 2D: only the position/scale custom properties change. Compare the
				// cached numbers and only build/write a property when it changed.
				if (this.#x !== this.#lastX) {
					this.#lastX = this.#x
					s.setProperty('--x', `${this.#x}px`)
				}
				if (this.#y !== this.#lastY) {
					this.#lastY = this.#y
					s.setProperty('--y', `${this.#y}px`)
				}
				if (this.#scaleVal !== this.#lastS) {
					this.#lastS = this.#scaleVal
					s.setProperty('--s', `${this.#scaleVal}`)
				}
			}

			if (!(this.#isBook3d && this.#book3dPendingPrint)) {
				// Opacity is static per embed; only touch it when it actually changes.
				const opacity = embed.opacity !== undefined && embed.opacity !== 1 ? embed.opacity : 1
				if (opacity !== this.#lastOpacity) {
					this.#lastOpacity = opacity
					if (opacity !== 1) {
						s.setProperty('--opacity', `${opacity}`)
					} else {
						s.removeProperty('--opacity')
					}
				}
			}
		}

		if ((embed.video?.pauseWhenSmallerThan || embed.video?.pauseWhenLargerThan) && this.#w) {
			this.#paused = this.#shouldPause()
			const glVideo = this.#glVideo
			if (glVideo?._vid) {
				this.#applyVideoPaused(glVideo._vid, image, () => {
					glVideo._cancelTimeout()
				})
			}
			if (this.#videoEl) {
				if (this.#figureEl && this.#pausedUI !== this.#paused) {
					this.#pausedUI = this.#paused
					this.#figureEl.classList.toggle('paused', this.#paused)
				}
				this.#applyVideoPaused(this.#videoEl, image)
			}
		}
	}

	#applyVideoPaused(v: HTMLVideoElement, image: MicrioImage, beforePlay?: () => void) {
		if (this.#paused) {
			if (!v.paused) {
				v.pause()
			}
		} else if (v.paused) {
			beforePlay?.()
			if (image?.$settings?.embedRestartWhenShown) {
				v.currentTime = 0
			}
			v.play().catch(() => {})
		}
	}

	#shouldPause(): boolean {
		const { embed } = this._props
		if (!embed) {
			return !this.#autoplay
		}
		const vid = embed.video
		if (!vid?.pauseWhenSmallerThan && !vid?.pauseWhenLargerThan) {
			return !this.#autoplay
		}
		const { width, height } = this.#micrio.canvas.viewport
		// The canvas viewport is 0x0 until the element is resized; dividing by it
		// would make the screen size infinite and pause every pauseWhenLargerThan
		// video at startup.
		const screenSize =
			this.#scaleVal && width > 0 && height > 0
				? Math.max(
						(this.#w * this.#info.width * this.#scaleVal) / width,
						(this.#h * this.#info.height * this.#scaleVal) / height,
					)
				: 0
		return Boolean(
			(vid.pauseWhenSmallerThan && screenSize < vid.pauseWhenSmallerThan) ||
			(vid.pauseWhenLargerThan && screenSize > vid.pauseWhenLargerThan),
		)
	}

	#click = (e: Event) => {
		const { embed, image, marker } = this._props
		if (!embed) {
			return
		}
		if (get(this.#micrio.editMode)) {
			if (e.type === 'keydown' && e instanceof KeyboardEvent && e.key !== 'Enter' && e.key !== ' ') {
				return
			}
			e.preventDefault()
			e.stopPropagation()
			interceptEditorSelect(this.#micrio, 'embed', embed)
			return
		}
		const markerId = embed.clickAction === 'markerId' ? embed.clickTarget : marker?.id
		if (!markerId || !image || this.#href) {
			return
		}
		if (image.$settings._markers?.noMarkerActions) {
			return
		}
		image.state.marker.set(markerId)
	}

	#onChange = (e: Event) => {
		const { embed } = this._props
		applyEmbedEditorChange(this, embed, this.#container, e)
		this.#readPlacement()
		this.#applyContentSize()
		this.#syncMatrixBox()
		if (this.#glVideo?._vid && embed?.video) {
			if (typeof embed.video.muted === 'boolean') {
				this.#glVideo._vid.muted = embed.video.muted
			}
			if (typeof embed.video.loop === 'boolean' && !embed.video.loopAfter) {
				this.#glVideo._vid.loop = embed.video.loop
			}
		}
		// A WebGL embed is placed through its camera, not an overlay.
		const gl = this.#glImage
		if (gl !== undefined && embed !== undefined) {
			gl.camera.setArea(embed.area)
			gl.camera.setRotation(this.#rotX, this.#rotY, this.#rotZ)
			if (gl._placed && this._props.image) {
				const opacity = embed.hideWhenPaused && this.#paused ? 0 : (embed.opacity ?? 1)
				this._props.image.engine._fadeImage(gl, opacity)
			}
		}
		// Editor-driven change: apply immediately (outside the render frame).
		this.#applyPosition()
	}

	/** @internal */
	_onDestroy() {
		clearTimeout(this.#loopDelayTo)
		clearTimeout(this.#book3dPrintTo)
		// Stop an HTML <video> (the GL path is stopped by #glVideo._unmount below):
		// a detached media element otherwise keeps decoding and playing, and the
		// registry entry is dropped further down.
		this.#videoEl?.pause()
		this.#glVideo?._unmount()
		this.#glVideo = undefined

		const { embed, image } = this._props
		if (this.#glImage !== undefined && image !== undefined) {
			// Keep the sub-image on the parent so a rebuild or a re-connect that mounts this
			// embed again can re-adopt it; the next sweep releases it when nothing claims it.
			image._orphanEmbed(this.#glImage)
			this.#glImage = undefined
		}

		if (embed?.video && embed.id && image) {
			image._setEmbedMediaElement(embed.id)
		}

		this.removeEventListener('change', this.#onChange)
		if (this.#container) {
			this.#container.removeEventListener('click', this.#click)
			this.#container.removeEventListener('keydown', this.#click)
		}
	}
}

customElements.define('micrio-embed', MicrioEmbed)

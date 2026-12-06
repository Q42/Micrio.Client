import { MicrioElement } from '$core/component'
import type { MicrioImage } from '$core/image'
import type { Models } from '$types/models'
import { get } from '$core/store'
import { mod1 } from '$utils/math'
import { Browser } from '$utils/browser'
import { createElement } from '$utils/dom'

/** Props for the minimap element @internal */
export interface MinimapProps {
	/** The image to display the minimap for */
	image: MicrioImage
}
import './minimap.css'

/** Custom element rendering a draggable minimap overview of the image */
class MicrioMinimap extends MicrioElement<MinimapProps> {
	#props: Partial<MinimapProps> = {}
	#_ctx: CanvasRenderingContext2D | null = null
	#dragViewDims: { width: number; height: number } | undefined
	#mapRect: DOMRect | undefined
	#unsubView: (() => void) | undefined
	#to: ReturnType<typeof setTimeout> | undefined
	#thumbUrl: string | undefined
	/** Stops the drag installed by the current setup, so a replacement can remove it. */
	#stopDrag?: () => void

	/** @internal */
	_onMount() {
		this.#setup()
	}

	/** @internal */
	_setProps(props: Partial<MinimapProps>) {
		if (props.image !== undefined && props.image !== this.#props.image) {
			this.#props.image = props.image
			if (this.isConnected) {
				this.#teardownSetup()
				this.replaceChildren()
				this.#_ctx = null
				this.#setup()
			}
		}
	}

	#teardownSetup() {
		this.#unsubView?.()
		this.#unsubView = undefined
		this.#stopDrag?.()
		this.#stopDrag = undefined
		this.#mapRect = undefined
	}

	#setup() {
		const { image } = this.#props
		const micrio = this._getMicrio()
		if (!micrio || !image) {
			return
		}

		// A reconnect re-runs `_onMount`, so rebuild instead of appending a second canvas
		this.replaceChildren()

		const info = image.$info
		const { camera } = image
		const settings = image.$settings

		const maxWidth = settings.minimapWidth ?? 200
		const maxHeight = settings.minimapHeight ?? 160
		const aspect = info.width / info.height
		const width = maxWidth / aspect > maxHeight ? Math.round(maxHeight * aspect) : maxWidth
		const height = maxWidth / aspect <= maxHeight ? Math.round(maxWidth / aspect) : maxHeight
		const offset = -camera.rotationY / (Math.PI * 2)
		const isCrossOrigin = (() => {
			if (!image.thumbSrc) {
				return false
			}
			try {
				return new URL(image.thumbSrc, globalThis.location?.href).origin !== globalThis.location?.origin
			} catch {
				return false
			}
		})()
		const needsBlob = globalThis.crossOriginIsolated && isCrossOrigin
		let thumbSrc: string | undefined
		let thumbLoaded = false

		const ensureThumb = () => {
			if (thumbLoaded || !image.thumbSrc) {
				return
			}
			thumbLoaded = true
			if (!needsBlob) {
				;({ thumbSrc } = image)
				canvas.style.backgroundImage = `url('${thumbSrc}')`
				if (offset !== 0) {
					canvas.style.backgroundPositionX = `${width * offset}px`
				}
				return
			}
			void fetch(image.thumbSrc)
				.then((r) => r.blob())
				.then((b) => {
					// The thumbnail can arrive after this element was removed, in which case the
					// object URL would never be revoked by `_onDestroy` (already run).
					if (!this.isConnected) {
						return
					}
					if (this.#thumbUrl) {
						URL.revokeObjectURL(this.#thumbUrl)
					}
					this.#thumbUrl = URL.createObjectURL(b)
					thumbSrc = this.#thumbUrl
					canvas.style.backgroundImage = `url('${thumbSrc}')`
					if (offset !== 0) {
						canvas.style.backgroundPositionX = `${width * offset}px`
					}
					draw(get(image.state.view))
				})
		}

		const draw = (area: Models.Camera.View | undefined) => {
			if (!area || !this.#_ctx) {
				return
			}
			const zoomed = area[2] < 0.999 || area[3] < 0.999
			if (settings.alwaysShowMinimap || zoomed) {
				ensureThumb()
			}
			const ctx = this.#_ctx
			ctx.clearRect(0, 0, width, height)
			clearTimeout(this.#to)
			this.classList.remove('hidden')
			this.#to = setTimeout(() => {
				this.classList.add('hidden')
			}, 2500)

			const hasThumb = Boolean(image.thumbSrc || thumbSrc)
			if (info.is360) {
				if (hasThumb) {
					ctx.globalCompositeOperation = 'source-over'
					ctx.fillStyle = 'rgba(0,0,0,.45)'
					ctx.fillRect(0, 0, width, height)
					ctx.globalCompositeOperation = 'destination-out'
				}
				const cx = mod1(area[0] + area[2] / 2)
				const cy = Math.max(0, Math.min(1, area[1] + area[3] / 2))
				const px = Math.round(cx * width)
				const py = Math.round(cy * height)
				const hw = Math.max(1, Math.round((area[2] * width) / 2))
				ctx.fillStyle = hasThumb ? 'white' : 'rgba(255,255,255,.8)'
				ctx.fillRect(Math.round(px - hw), 0, hw * 2, height)
				const hh = Math.max(1, Math.round((area[3] * height) / 2))
				ctx.fillRect(0, Math.round(py - hh), width, hh * 2)
				ctx.beginPath()
				ctx.arc(px, py, 3, 0, Math.PI * 2)
				ctx.fill()
				if (hasThumb) {
					ctx.globalCompositeOperation = 'source-over'
				}
			} else {
				if (hasThumb) {
					ctx.globalCompositeOperation = 'source-over'
					ctx.fillStyle = 'rgba(0,0,0,.5)'
					ctx.fillRect(0, 0, width, height)
					ctx.globalCompositeOperation = 'destination-out'
				} else {
					ctx.fillStyle = 'rgba(0,0,0,.5)'
					ctx.fillRect(0, 0, width, height)
				}
				ctx.beginPath()
				ctx.fillStyle = 'white'
				ctx.rect(
					Math.floor(area[0] * width),
					Math.floor(area[1] * height),
					Math.ceil(area[2] * width),
					Math.ceil(area[3] * height),
				)
				if (hasThumb) {
					ctx.fill()
					ctx.globalCompositeOperation = 'source-over'
				}
				ctx.stroke()
			}
		}

		const wheel = (e: WheelEvent) => {
			camera.zoom(e.deltaY * (Browser.firefox ? 50 : 1)).catch(() => {})
		}

		const dStart = (e: MouseEvent) => {
			if (e.button !== 0) {
				return
			}
			globalThis.addEventListener('mousemove', dDraw)
			globalThis.addEventListener('mouseup', dStop)
			this.#mapRect = canvas.getBoundingClientRect()
			const cv = camera.getView()
			this.#dragViewDims = { width: cv[2], height: cv[3] }
			dDraw(e)
		}

		const dDraw = (e: MouseEvent) => {
			if (!this.#mapRect) {
				return
			}
			const x = Math.max(0, Math.min(1, (e.clientX - this.#mapRect.left) / this.#mapRect.width))
			const y = Math.max(0, Math.min(1, (e.clientY - this.#mapRect.top) / this.#mapRect.height))
			if (this.#dragViewDims) {
				camera.setView([
					x - this.#dragViewDims.width / 2,
					y - this.#dragViewDims.height / 2,
					this.#dragViewDims.width,
					this.#dragViewDims.height,
				])
			} else {
				camera.setCoo(x, y)
			}
		}

		const dStop = () => {
			globalThis.removeEventListener('mousemove', dDraw)
			globalThis.removeEventListener('mouseup', dStop)
			this.#dragViewDims = undefined
		}
		this.#stopDrag = dStop

		const canvas = createElement('canvas', {
			props: { width, height },
			className: settings.alwaysShowMinimap ? 'fixed' : undefined,
			parent: this,
		})
		canvas.addEventListener('mousedown', dStart)
		canvas.addEventListener('wheel', wheel, { passive: true })

		this.#_ctx = canvas.getContext('2d')
		if (this.#_ctx) {
			this.#_ctx.lineWidth = 1
			this.#_ctx.strokeStyle = 'white'
		}

		if (settings.alwaysShowMinimap) {
			ensureThumb()
		}

		this.#unsubView?.()
		this.#unsubView = image.state.view.subscribe(draw)
	}

	/** @internal */
	_onDestroy() {
		this.#teardownSetup()
		clearTimeout(this.#to)
		if (this.#thumbUrl) {
			URL.revokeObjectURL(this.#thumbUrl)
		}
		this.#thumbUrl = undefined
	}
}

customElements.define('micrio-minimap', MicrioMinimap)

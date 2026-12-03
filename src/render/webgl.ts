/**
 * The WebGL rendering module. Handles shader compilation, WebGL context setup,
 * texture management, and drawing operations called by the Engine module.
 * @author Marcel Duin <marcel@micr.io>
 */

import type { TextureBitmap } from './textures'
import type { HTMLMicrioElement } from '$core/element'

import { Engine } from './engine'
import { PostProcessor } from '$render/postprocess'
import { MicrioError, ErrorCodes } from '$core/error'
import { Frame } from '$core/frame'
import { segsX, segsY } from './constants'
import { createElement } from '$utils/dom'

import vertexShader from './shaders/main.vert.glsl?raw'
import fragmentShader from './shaders/main.frag.glsl?raw'

/** Watermark tile size. @internal */
const watermarkTileSize = 256

/** Watermark maximum size. @internal */
const watermarkMaxSizeW = 96
const watermarkMaxSizeH = 64

/**
 * The WebGL controller class. Manages the WebGL context, shaders, buffers,
 * textures, and drawing operations. Accessed via `micrio._webgl`.
 * @internal
 */
export class WebGL {
	/** The WebGL rendering context (can be WebGL1 or WebGL2), or `null` before {@link _init} and after {@link _dispose}. */
	gl: WebGLRenderingContext | WebGL2RenderingContext | null = null

	/** The active WebGL context; throws when accessed before {@link _init} or after {@link _dispose}. @internal */
	get #ctx(): WebGLRenderingContext | WebGL2RenderingContext {
		if (!this.gl) {
			throw new Error('WebGL context is not initialized')
		}
		return this.gl
	}

	/** The display window object (usually `self`). @internal */
	// oxlint-disable-next-line unicorn/prefer-global-this -- typed as Window for the WebGL display host
	_display: Window = window

	/** The main WebGL shader program for rendering tiles. @internal */
	#program!: WebGLProgram

	/** Uniform location for tile opacity. @internal */
	#opaLoc!: WebGLUniformLocation

	/** Uniform location for the 'noTexture' flag. @internal */
	#noTxtLoc!: WebGLUniformLocation

	/** Uniform locations for the screen-space alpha mask. @internal */
	#maskSizeLoc!: WebGLUniformLocation
	#maskEnabledLoc!: WebGLUniformLocation

	/** The mask texture, and the canvas it is uploaded from. @internal */
	#maskTexture: WebGLTexture | null = null
	#maskSource: TextureBitmap | undefined
	#maskDirty = false
	#maskEnabled = false
	/** Tracks the last-set mask flag, like the other uniform caches. */
	#lastMaskEnabled = -1

	/** Uniform location for the combined ModelViewProjection matrix (GLMatrix). @internal */
	_pmLoc!: WebGLUniformLocation

	/** Attribute location for texture coordinates. @internal */
	#txtAttr = -1

	/** WebGLBuffer for static 2D texture coordinates. @internal */
	#txtBuffer!: WebGLBuffer

	/** WebGLBuffer for static 360 sphere texture coordinates (created lazily on first 360 draw). @internal */
	#txtBuffer360: WebGLBuffer | null = null

	/** WebGLBuffer for dynamic vertex geometry (positions). @internal */
	#geomBuffer!: WebGLBuffer

	/** WebGLBuffer for static watermark quad vertices. @internal */
	#wmVertBuffer!: WebGLBuffer

	/** WebGLBuffer for watermark texture coordinates. @internal */
	#wmTxtBuffer!: WebGLBuffer

	/** Watermark texture. @internal */
	#wmTexture: WebGLTexture | null = null

	/** Watermark URL. @internal */
	#wmUrl: string | null = null

	/** The loaded watermark image, kept until there is a context to upload it to. @internal */
	#wmImage: HTMLImageElement | null = null

	/** Opacity asked for with the last watermark request, applied on upload. @internal */
	#wmRequestedOpacity: number | undefined = undefined

	/** True once the watermark image has loaded and only the upload is missing. @internal */
	#wmReady = false

	/** Whether the context loss/restore listeners have been attached to the canvas. @internal */
	#contextListenersAdded = false
	/** @internal */
	#onLost: ((e: Event) => void) | undefined
	/** @internal */
	#onRestored: (() => void) | undefined

	/** Watermark vertices (static full screen quad). @internal */
	#wmVerts: Float32Array = new Float32Array([-1, -1, 0, 1, -1, 0, -1, 1, 0, -1, 1, 0, 1, -1, 0, 1, 1, 0])

	/** Watermark UVs (dynamic). @internal */
	#wmUvs: Float32Array = new Float32Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])

	/** Identity matrix for watermark rendering. @internal */
	#wmMatrix: Float32Array = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])

	/** Watermark opacity @internal */
	#wmOpacity = 0.075

	/** Attribute location for vertex positions. @internal */
	#posAttr = -1

	/** Flag indicating if the previous draw call was for a 360 tile. @internal */
	#was360 = false

	/** Tracks last-set noTexture uniform value to avoid redundant GL calls. */
	#lastNoTexture = -1
	/** Tracks last-set opacity uniform value to avoid redundant GL calls. */
	#lastOpacity = -1

	/** Optional PostProcessor instance for applying fullscreen effects. @internal */
	_postprocessor?: PostProcessor

	/** Whether the main shader program linked on this context. */
	#mainProgramReady = false

	/**
	 * Creates the WebGL instance.
	 * @param micrio The main HTMLMicrioElement instance.
	 */
	readonly #micrio: HTMLMicrioElement

	constructor(micrio: HTMLMicrioElement) {
		this.#micrio = micrio
		// The Frame scheduler owns the single rAF; keep the display seam in sync.
		Frame._setDisplay(this._display)
	}

	/**
	 * Handles the loss of the GPU context: `gl` stays non-null otherwise, so nothing would ever
	 * re-initialise it and the viewer would simply stay blank.
	 * @internal
	 */
	#onContextLost(contextEvent: Event): void {
		// Without `preventDefault` the browser will not fire `webglcontextrestored`.
		contextEvent.preventDefault()
		console.warn('Micrio: WebGL context lost, waiting for it to be restored')
		this.gl = null
		// The uploaded texture died with the context. Dropping the handle is what makes the
		// restore's `_init` upload the watermark image it still has loaded (the `_dispose` path
		// keeps the same invariant) — otherwise every later frame would bind a dead texture.
		this.#wmTexture = null
		this.#maskTexture = null
		this.#maskDirty = true
	}

	/** Rebuilds the context-internal state once the browser restores the context. @internal */
	#onContextRestored(): void {
		if (!this.#micrio.isConnected) {
			return
		}
		try {
			this._init()
		} catch (e) {
			console.error('Micrio: could not restore the WebGL context', e)
			return
		}
		// Reported like a failed initial load: nothing is drawn, so staying silent would leave a
		// blank viewer that never finishes loading.
		const linkError = this._programLinkError()
		if (linkError) {
			this.#micrio._printError(linkError)
			return
		}
		// Every tile texture died with the context, so the engine re-uploads them into the new one
		this.#micrio._engine._resetTiles()
		this.#micrio._engine.render()
	}

	/** The error describing a failed main shader link, or `undefined` when it linked. @internal */
	_programLinkError(): MicrioError | undefined {
		if (this.#mainProgramReady) {
			return undefined
		}
		return new MicrioError(`Shader link error: ${this.#ctx.getProgramInfoLog(this.#program)}`, {
			code: ErrorCodes.WEBGL_SHADER_COMPILE,
		})
	}

	/** Initializes the WebGL context, compiles shaders, and sets up buffers/attributes. @internal */
	_init(): void {
		// Check for WebGL2 support
		const hasGL2 = 'WebGL2RenderingContext' in globalThis
		// Get WebGL context from the canvas (literal context ids select the typed getContext overloads)
		const glOptions: WebGLContextAttributes = {
			alpha: true, // Request alpha channel
			// premultipliedAlpha: false, // Default is true, might affect blending
			// preserveDrawingBuffer: true, // Needed for fadeBetween setting (legacy?) or explicit attribute
			preserveDrawingBuffer: Object.hasOwn(this.#micrio.dataset, 'preserveDrawingBuffer'),
			stencil: false, // Stencil buffer not needed
			antialias: false, // Antialiasing not needed (handled by rendering technique?)
			depth: false, // Depth buffer not needed
			desynchronized: false, // Performance hint
			// This flag breaks WebGL2 when having experimental WebGPU browser flags enabled
			// powerPreference: 'high-performance' // Request high performance GPU
		}
		const gl = hasGL2
			? this.#micrio.canvas.element.getContext('webgl2', glOptions)
			: this.#micrio.canvas.element.getContext('webgl', glOptions)

		// Check if context creation was successful
		if (
			!gl ||
			(hasGL2 ? !(gl instanceof globalThis.WebGL2RenderingContext) : !(gl instanceof globalThis.WebGLRenderingContext))
		) {
			throw new MicrioError('WebGL context creation failed', {
				code: ErrorCodes.WEBGL_UNSUPPORTED,
			})
		}

		this.gl = gl // Store the context

		// Registered here rather than per canvas: the element keeps the same canvas, and a lost
		// context would never be rebuilt without these.
		if (!this.#contextListenersAdded) {
			this.#contextListenersAdded = true
			const canvas = this.#micrio.canvas.element
			this.#onLost = (contextEvent) => {
				this.#onContextLost(contextEvent)
			}
			this.#onRestored = () => {
				this.#onContextRestored()
			}
			canvas.addEventListener('webglcontextlost', this.#onLost)
			canvas.addEventListener('webglcontextrestored', this.#onRestored)
		}

		// A watermark requested before this point has been fetched but not uploaded yet
		this.#uploadWatermark()

		// --- Shader Program Setup ---
		const program = gl.createProgram()
		if (!(program instanceof WebGLProgram)) {
			throw new MicrioError('Failed to create WebGL program', {
				code: ErrorCodes.WEBGL_SHADER_COMPILE,
			})
		}
		this.#program = program

		// Compile and attach shaders
		this._getShader(this.#program, gl.VERTEX_SHADER, vertexShader)
		this._getShader(this.#program, gl.FRAGMENT_SHADER, fragmentShader)
		// Link; attributions go to the caller, which reports them as a failed initialisation
		gl.linkProgram(this.#program)
		if (gl.getProgramParameter(this.#program, gl.LINK_STATUS) === true) {
			this.#mainProgramReady = true
		}
		gl.useProgram(this.#program) // Use the program

		// --- WebGL State Setup ---
		// Configure alpha blending (standard alpha blending with premultiplied alpha)
		gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
		gl.enable(gl.BLEND)
		gl.disable(gl.DEPTH_TEST) // Depth testing not needed for 2D tiles
		gl.clearColor(0, 0, 0, 0) // Set clear color to transparent black

		// --- Get Uniform Locations ---
		const opaLoc = gl.getUniformLocation(this.#program, 'opacity')
		if (opaLoc) {
			this.#opaLoc = opaLoc
		} else {
			throw new MicrioError('Failed to bind WebGL opacity uniform', { code: ErrorCodes.WEBGL_SHADER_COMPILE })
		}

		const pmLoc = gl.getUniformLocation(this.#program, 'GLMatrix')
		if (pmLoc) {
			this._pmLoc = pmLoc
		} else {
			throw new MicrioError('Failed to bind WebGL matrix uniform', { code: ErrorCodes.WEBGL_SHADER_COMPILE })
		}

		const noTxtLoc = gl.getUniformLocation(this.#program, 'noTexture')
		if (noTxtLoc) {
			this.#noTxtLoc = noTxtLoc
		} else {
			throw new MicrioError('Failed to bind WebGL texture uniform', { code: ErrorCodes.WEBGL_SHADER_COMPILE })
		}

		const maskLoc = gl.getUniformLocation(this.#program, 'uMask')
		const maskSizeLoc = gl.getUniformLocation(this.#program, 'uMaskSize')
		const maskEnabledLoc = gl.getUniformLocation(this.#program, 'maskEnabled')
		if (maskLoc && maskSizeLoc && maskEnabledLoc) {
			this.#maskSizeLoc = maskSizeLoc
			this.#maskEnabledLoc = maskEnabledLoc
			// The mask owns texture unit 1; tiles stay on unit 0.
			gl.uniform1i(maskLoc, 1)
		} else {
			throw new MicrioError('Failed to bind WebGL mask uniforms', { code: ErrorCodes.WEBGL_SHADER_COMPILE })
		}

		// --- Buffer Setup ---
		// Texture Coordinates Buffer (Static 2D; 360 buffer is created lazily on first 360 draw)
		this.#txtAttr = gl.getAttribLocation(this.#program, 'aTextureCoord')
		const txtBuffer = gl.createBuffer()
		if (txtBuffer != null) {
			this.#txtBuffer = txtBuffer
		} else {
			throw new MicrioError('Failed to create WebGL texture buffer', { code: ErrorCodes.WEBGL_OUT_OF_MEMORY })
		}
		gl.bindBuffer(gl.ARRAY_BUFFER, this.#txtBuffer)
		gl.bufferData(gl.ARRAY_BUFFER, Engine._textureBuffer, gl.STATIC_DRAW)

		// Watermark Vertex & Texture Coordinate Buffers (pre-allocated once)
		const wmVertBuffer = gl.createBuffer()
		const wmTxtBuffer = gl.createBuffer()
		if (wmVertBuffer != null && wmTxtBuffer != null) {
			this.#wmVertBuffer = wmVertBuffer
			this.#wmTxtBuffer = wmTxtBuffer
		} else {
			throw new MicrioError('Failed to create WebGL watermark buffer', { code: ErrorCodes.WEBGL_OUT_OF_MEMORY })
		}
		gl.bindBuffer(gl.ARRAY_BUFFER, this.#wmVertBuffer)
		gl.bufferData(gl.ARRAY_BUFFER, this.#wmVerts, gl.STATIC_DRAW)
		gl.bindBuffer(gl.ARRAY_BUFFER, this.#wmTxtBuffer)
		gl.bufferData(gl.ARRAY_BUFFER, this.#wmUvs.byteLength, gl.DYNAMIC_DRAW)

		// Vertex Position Buffer (Dynamic - allocated once to max size for bufferSubData)
		const geomBuffer = gl.createBuffer()
		if (geomBuffer != null) {
			this.#geomBuffer = geomBuffer
		} else {
			throw new MicrioError('Failed to create WebGL geometry buffer', { code: ErrorCodes.WEBGL_OUT_OF_MEMORY })
		}
		this.#posAttr = gl.getAttribLocation(this.#program, 'pos')
		gl.bindBuffer(gl.ARRAY_BUFFER, this.#geomBuffer)
		gl.bufferData(gl.ARRAY_BUFFER, this.#micrio._engine._vertexBuffer360.byteLength, gl.DYNAMIC_DRAW)

		// Link buffers to attributes initially
		this.#rebindBuffers()

		// Ensure texture unit 0 is active (hoisted from per-tile path)
		gl.activeTexture(gl.TEXTURE0)

		// Set initial viewport
		gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight)

		// Initialize post-processor if a fragment shader is provided in settings. Last, because its
		// constructor binds its own quad buffer: created before `#linkBuffers()` it left `pos` and
		// `aTextureCoord` pointing at that 4-vertex buffer, and every tile draw read out of range.
		const postprocessing = this.#micrio.$current?.$settings.postProcessingFragmentShader
		if (postprocessing) {
			// A restored context replaces the old GL objects; the instance itself is dead with them
			this._postprocessor?._dispose()
			this._postprocessor = new PostProcessor(gl, this.#micrio, postprocessing)
			this.#micrio._keepRendering = true // Force continuous rendering if postprocessing
		}
	}

	/** Rebinds tile attribute pointers without reallocating GPU buffers. @internal */
	#rebindBuffers(): void {
		const gl = this.#ctx
		gl.enableVertexAttribArray(this.#txtAttr)
		gl.bindBuffer(gl.ARRAY_BUFFER, this.#was360 && this.#txtBuffer360 ? this.#txtBuffer360 : this.#txtBuffer)
		gl.vertexAttribPointer(this.#txtAttr, 2, gl.FLOAT, false, 0, 0)

		gl.enableVertexAttribArray(this.#posAttr)
		gl.bindBuffer(gl.ARRAY_BUFFER, this.#geomBuffer)
		gl.vertexAttribPointer(this.#posAttr, 3, gl.FLOAT, false, 0, 0)
	}

	/**
	 * Disposes WebGL resources.
	 * @internal
	 * @param loseContext If true, attempts to lose the WebGL context entirely.
	 */
	_dispose(loseContext = false): void {
		const { gl } = this

		// Before the early return below: after a context loss `gl` is null, and `destroy()` would
		// then leave `webglcontextlost`/`webglcontextrestored` attached to the canvas — a restore
		// on a disposed (or re-attached) element would re-initialise it.
		if (loseContext && this.#contextListenersAdded) {
			const canvas = this.#micrio.canvas.element
			if (this.#onLost) {
				canvas.removeEventListener('webglcontextlost', this.#onLost)
			}
			if (this.#onRestored) {
				canvas.removeEventListener('webglcontextrestored', this.#onRestored)
			}
			this.#contextListenersAdded = false
		}

		if (!gl) {
			return
		} // Exit if context doesn't exist

		// Unbind buffers and textures
		gl.bindBuffer(gl.ARRAY_BUFFER, null)
		gl.bindTexture(gl.TEXTURE_2D, null)
		// Delete buffers
		gl.deleteBuffer(this.#txtBuffer)
		if (this.#txtBuffer360) {
			gl.deleteBuffer(this.#txtBuffer360)
			this.#txtBuffer360 = null
		}
		gl.deleteBuffer(this.#geomBuffer)
		gl.deleteBuffer(this.#wmVertBuffer)
		gl.deleteBuffer(this.#wmTxtBuffer)
		// Delete shader program
		gl.deleteProgram(this.#program)
		// Delete framebuffer/texture from postprocessor if it exists
		this._postprocessor?._dispose()
		this._postprocessor = undefined
		// Delete watermark texture. Its request is kept, so re-initialising the context
		// re-uploads the already-loaded image (the `#wmUrl` guard would otherwise skip it).
		if (this.#wmTexture) {
			gl.deleteTexture(this.#wmTexture)
			// The loaded image stays `#wmReady`, so a re-initialised context re-uploads it
			this.#wmTexture = null
		}
		// The mask texture died with the context; its source is kept so a restored
		// context re-uploads the last silhouette.
		if (this.#maskTexture) {
			gl.deleteTexture(this.#maskTexture)
			this.#maskTexture = null
		}
		this.#maskDirty = true

		// Attempt to lose context if requested
		if (loseContext) {
			const tryLose = gl.getExtension('WEBGL_lose_context')
			if (tryLose instanceof Object && typeof tryLose['loseContext'] === 'function') {
				tryLose['loseContext']()
			}
		}
		// `_init` re-uploads the watermark on a new context, so re-initialisation is expected.
		// These caches are what the new context has not actually been sent yet, so they have to
		// go back to their initial values or the first draws skip uniform uploads and the 360 UV
		// rebuffer.
		this.#was360 = false
		this.#lastNoTexture = -1
		this.#lastOpacity = -1
		this.#lastMaskEnabled = -1
		// Allow setting gl to null (instance is no longer usable after dispose)
		this.gl = null
	}

	/**
	 * Compiles a WebGL shader.
	 * @internal
	 * @param program The WebGLProgram to attach the shader to.
	 * @param type The shader type (gl.VERTEX_SHADER or gl.FRAGMENT_SHADER).
	 * @param source The shader source code string.
	 * @throws If shader creation or compilation fails.
	 */
	_getShader(program: WebGLProgram, type: number, source: string) {
		const gl = this.#ctx
		const shader = gl.createShader(type)
		if (!shader) {
			throw new Error(`Could not create WebGL shader (type: ${type})`)
		}
		gl.shaderSource(shader, source)
		gl.compileShader(shader)
		// Check compilation status
		if (gl.getShaderParameter(shader, gl.COMPILE_STATUS) !== true) {
			gl.deleteProgram(program)
			throw new MicrioError(`Shader compilation failed: ${gl.getShaderInfoLog(shader)}`, {
				code: ErrorCodes.WEBGL_SHADER_COMPILE,
			})
		}
		gl.attachShader(program, shader) // Attach compiled shader
		gl.deleteShader(shader) // Delete shader object after attaching
	}

	/**
	 * Creates or updates a WebGL texture.
	 * @internal
	 * @param img Optional source image/bitmap/video for the texture. If omitted, creates an empty texture.
	 * @param texture Optional existing WebGLTexture to update. If omitted, creates a new one.
	 * @param noSmoothing If true, uses NEAREST filtering for magnification (pixelated look).
	 * @returns The created or updated WebGLTexture.
	 * @throws If texture creation fails.
	 */
	_getTexture(img?: TextureBitmap, texture?: WebGLTexture, noSmoothing?: boolean): WebGLTexture {
		const gl = this.#ctx
		const t = texture ?? gl.createTexture() // Use existing or create new
		if (t == null) {
			throw new Error('Could not create WebGL texture')
		}

		gl.bindTexture(gl.TEXTURE_2D, t) // Bind the texture

		// Upload image data if provided
		if (img) {
			gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img)
		}

		// Set texture parameters
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE) // Prevent wrapping
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR) // Linear filtering for minification
		// Use NEAREST for magnification if noSmoothing is true, otherwise LINEAR
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, noSmoothing ? gl.NEAREST : gl.LINEAR)

		return t
	}

	/**
	 * Updates an existing WebGL texture with data from an image, bitmap, or video frame.
	 * Typically used for updating video textures each frame.
	 * @internal
	 * @param texture The WebGLTexture to update.
	 * @param img The source image/bitmap/video.
	 */
	_updateTexture(texture: WebGLTexture, img: TextureBitmap): void {
		const gl = this.#ctx
		gl.bindTexture(gl.TEXTURE_2D, texture)
		// Update texture data
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img)
		// Unbind texture (good practice)
		gl.bindTexture(gl.TEXTURE_2D, null)
	}

	/**
	 * Sets the canvas the screen-space alpha mask is copied from, or clears it.
	 * The upload happens on the next draw, so the caller does not need a context.
	 * @internal
	 */
	_setMask(source?: TextureBitmap): void {
		this.#maskSource = source
		this.#maskDirty = true
	}

	/**
	 * Enables or disables the alpha mask. Enabled with no source uses a fully
	 * transparent mask, so the photo is hidden until the SOG's first frame.
	 * @internal
	 */
	_setMaskEnabled(enabled: boolean): void {
		this.#maskEnabled = enabled
		if (enabled && !this.#maskSource) {
			this.#maskSource = createElement('canvas', { props: { width: 1, height: 1 } })
		}
		this.#lastMaskEnabled = -1
		this.#micrio._engine.render()
	}

	/** Uploads the mask if it changed and sets its uniform. @internal */
	#applyMask(): void {
		const { gl } = this
		if (!gl) {
			return
		}
		gl.useProgram(this.#program)
		if (this.#maskEnabled) {
			if (this.#maskSource && (this.#maskDirty || !this.#maskTexture)) {
				this.#uploadMask()
			}
			// The mask covers the canvas, not the tile: normalize the fragment
			// coordinate by the drawing buffer, so the mask texture spans the
			// whole screen whatever size its own canvas had.
			gl.uniform2f(this.#maskSizeLoc, gl.drawingBufferWidth, gl.drawingBufferHeight)
			if (this.#lastMaskEnabled !== 1) {
				gl.uniform1i(this.#maskEnabledLoc, 1)
				this.#lastMaskEnabled = 1
			}
		} else if (this.#lastMaskEnabled !== 0) {
			gl.uniform1i(this.#maskEnabledLoc, 0)
			this.#lastMaskEnabled = 0
		}
	}

	/** Uploads the current mask source into texture unit 1. @internal */
	#uploadMask(): void {
		const { gl } = this
		const source = this.#maskSource
		if (!gl || !source) {
			return
		}
		if (!this.#maskTexture) {
			this.#maskTexture = gl.createTexture()
		}
		gl.activeTexture(gl.TEXTURE1)
		gl.bindTexture(gl.TEXTURE_2D, this.#maskTexture)
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source)
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
		gl.activeTexture(gl.TEXTURE0)
		this.#maskDirty = false
	}

	/**
	 * Clears the visible buffer. The hybrid overlay uses this when it takes over:
	 * the photographic frame underneath is from another angle, and its soft
	 * splat edges would otherwise show through as a ghost.
	 * @internal
	 */
	_clear(): void {
		const { gl } = this
		if (!gl) {
			return
		}
		gl.bindFramebuffer(gl.FRAMEBUFFER, null)
		gl.clear(gl.COLOR_BUFFER_BIT)
	}

	/** Prepares for drawing a frame (binds framebuffer if postprocessing, clears canvas). @internal */
	_drawStart(): void {
		const gl = this.#ctx
		// Bind framebuffer if postprocessing is active
		if (this._postprocessor) {
			gl.bindFramebuffer(gl.FRAMEBUFFER, this._postprocessor._frameBuffer)
		}
		// The mask is a draw-wide uniform, so it is applied before clearing
		this.#applyMask()
		// Clear the drawing buffer
		gl.clear(gl.COLOR_BUFFER_BIT)
	}

	/** Finalizes frame drawing (renders postprocessing effect if active). @internal */
	_drawEnd(): void {
		// The context can be lost mid-frame; `#ctx` throws when it is, and the canvas draw path
		// returns early on a lost context, so this has to as well rather than error every frame
		// for the whole loss window.
		if (!this.gl) {
			return
		}
		// If postprocessor exists, render its effect to the screen
		if (this._postprocessor) {
			this._postprocessor._render()
			// Re-bind the main program and buffers for subsequent Micrio rendering if needed
			this.#ctx.useProgram(this.#program)
			this.#rebindBuffers()
		}
		if (this.#wmTexture) {
			this.#drawWatermark()
		}
	}

	/**
	 * Draws a single tile using the provided texture and opacity.
	 * Selects appropriate vertex/texture buffers based on whether it's a 360 tile.
	 * @internal
	 * @param texture The WebGLTexture for the tile (or undefined for placeholder).
	 * @param opacity The opacity of the tile (0-1).
	 * @param is360 True if rendering a 360 tile.
	 */
	_drawTile(texture?: WebGLTexture, opacity = 1, is360 = false): void {
		const gl = this.#ctx
		// Set uniforms only when values change
		const noTexture = texture ? 0 : 1
		if (noTexture !== this.#lastNoTexture) {
			gl.uniform1i(this.#noTxtLoc, noTexture)
			this.#lastNoTexture = noTexture
		}
		if (opacity !== this.#lastOpacity) {
			gl.uniform1f(this.#opaLoc, opacity)
			this.#lastOpacity = opacity
		}
		// Bind the texture if provided (texture unit 0 is already active from init)
		if (texture) {
			gl.bindTexture(gl.TEXTURE_2D, texture)
		}

		// Determine number of vertices based on 360 or standard quad
		const length = is360 ? 6 * segsX * segsY : 6

		// If switching between 360 and standard rendering, point tex-coord attribute at the static buffer
		if (is360 !== this.#was360) {
			let buf = this.#txtBuffer
			if (is360) {
				if (!this.#txtBuffer360) {
					this.#txtBuffer360 = gl.createBuffer()
					gl.bindBuffer(gl.ARRAY_BUFFER, this.#txtBuffer360)
					gl.bufferData(gl.ARRAY_BUFFER, Engine._textureBuffer360, gl.STATIC_DRAW)
				} else {
					gl.bindBuffer(gl.ARRAY_BUFFER, this.#txtBuffer360)
				}
				buf = this.#txtBuffer360 ?? this.#txtBuffer
			} else {
				gl.bindBuffer(gl.ARRAY_BUFFER, buf)
			}
			gl.vertexAttribPointer(this.#txtAttr, 2, gl.FLOAT, false, 0, 0)
			// Re-bind geometry buffer
			gl.bindBuffer(gl.ARRAY_BUFFER, this.#geomBuffer)
			this.#was360 = is360
		}

		// Update dynamic vertex buffer via bufferSubData (buffer already allocated with DYNAMIC_DRAW)
		gl.bufferSubData(
			gl.ARRAY_BUFFER,
			0,
			is360 ? this.#micrio._engine._vertexBuffer360 : this.#micrio._engine._vertexBuffer,
		)

		// Draw the geometry
		// For wireframe debugging:
		// gl.drawArrays(this.gl.LINE_STRIP, 0, length);
		gl.drawArrays(gl.TRIANGLES, 0, length)
	}

	/**
	 * Loads a watermark texture from a URL.
	 * @internal
	 * @param url The watermark image URL.
	 */
	_loadWatermark(url: string, wmOpacity?: number): void {
		if (url === this.#wmUrl) {
			// The URL is the identity, but its opacity may still have changed.
			if (wmOpacity !== undefined) {
				this.#wmRequestedOpacity = wmOpacity
				this.#wmOpacity = wmOpacity
			}
			return
		}
		// A different watermark owns the screen now: the old texture would make the upload
		// guard below skip the new image forever.
		if (this.#wmTexture) {
			this.gl?.deleteTexture(this.#wmTexture)
			this.#wmTexture = null
		}
		this.#wmUrl = url
		this.#wmRequestedOpacity = wmOpacity ?? this.#wmRequestedOpacity
		this.#wmImage = null
		this.#wmReady = false

		// The image is fetched whether or not the context exists yet: the element builds its
		// images *before* it initialises the canvas and its WebGL context, so the request that
		// arrives here is normally the only one there will be.
		const img = new Image()
		img.crossOrigin = 'anonymous'
		img.addEventListener('load', () => {
			// A newer URL won the race; this image belongs to a watermark that is no longer current.
			if (url !== this.#wmUrl) {
				return
			}
			this.#wmImage = img
			this.#wmReady = true
			this.#uploadWatermark()
		})
		img.src = url
	}

	/**
	 * Uploads the loaded watermark as a repeating texture, once there is a context to upload
	 * it to. Reached from the image's `load` handler and from `_init`, because either can come
	 * first.
	 */
	#uploadWatermark(): void {
		const { gl } = this
		const img = this.#wmImage
		if (!gl || !this.#wmReady || !img || this.#wmTexture) {
			return
		}

		const c = createElement('canvas', {
			props: { width: watermarkTileSize, height: watermarkTileSize },
		})
		const ctx = c.getContext('2d')
		if (!ctx) {
			return
		}

		if (this.#wmRequestedOpacity) {
			this.#wmOpacity = this.#wmRequestedOpacity
		}

		// Calculate dimensions to fit within bounds while maintaining aspect ratio
		const ratio = Math.min(watermarkMaxSizeW / img.width, watermarkMaxSizeH / img.height)
		const w = img.width * ratio
		const h = img.height * ratio

		// Draw centered
		ctx.drawImage(img, (watermarkTileSize - w) / 2, (watermarkTileSize - h) / 2, w, h)

		// Create texture from canvas. The guard at the top returns while a texture exists, so
		// there is never an old one to delete here.
		this.#wmTexture = this._getTexture(c) // getTexture supports HTMLCanvasElement

		// Configure repeating texture
		gl.bindTexture(gl.TEXTURE_2D, this.#wmTexture)
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT)
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT)
		// Restore to null binding
		gl.bindTexture(gl.TEXTURE_2D, null)

		this.#micrio._engine.render()
	}

	/**
	 * Draws a watermark on top of the canvas.
	 */
	#drawWatermark(): void {
		const gl = this.#ctx

		if (!this.#wmTexture) {
			return
		}

		// Use program
		gl.useProgram(this.#program)

		// The watermark is chrome, not part of the object, so the photo mask must
		// not clip it.
		const masked = this.#maskEnabled
		if (masked) {
			gl.uniform1i(this.#maskEnabledLoc, 0)
			this.#lastMaskEnabled = 0
		}

		// Set blending function for watermark
		gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)

		// Set identity matrix for screen-space rendering
		gl.uniformMatrix4fv(this._pmLoc, false, this.#wmMatrix)

		// Set texture
		gl.activeTexture(gl.TEXTURE0)
		gl.bindTexture(gl.TEXTURE_2D, this.#wmTexture)
		gl.uniform1i(this.#noTxtLoc, 0)
		gl.uniform1f(this.#opaLoc, this.#wmOpacity) // Slight transparency
		this.#lastNoTexture = 0
		this.#lastOpacity = this.#wmOpacity

		// UVs (Repeated based on 512px tiling)
		const w = gl.drawingBufferWidth / watermarkTileSize
		const h = gl.drawingBufferHeight / watermarkTileSize

		// Update UVs directly
		const u = this.#wmUvs
		u[1] = h
		u[2] = w
		u[3] = h
		u[8] = w
		u[9] = h
		u[10] = w

		// Use dedicated static watermark vertex buffer (never mutates `#geomBuffer`)
		gl.bindBuffer(gl.ARRAY_BUFFER, this.#wmVertBuffer)
		gl.vertexAttribPointer(this.#posAttr, 3, gl.FLOAT, false, 0, 0)

		// Update pre-allocated wmTxtBuffer UVs in place
		gl.bindBuffer(gl.ARRAY_BUFFER, this.#wmTxtBuffer)
		gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.#wmUvs)
		gl.vertexAttribPointer(this.#txtAttr, 2, gl.FLOAT, false, 0, 0)

		// Draw
		gl.drawArrays(gl.TRIANGLES, 0, 6)

		// Restore state
		gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA) // Restore default blending
		if (masked) {
			gl.uniform1i(this.#maskEnabledLoc, 1)
			this.#lastMaskEnabled = 1
		}
		this.#rebindBuffers()
	}
}

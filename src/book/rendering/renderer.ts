import type { PaperMesh } from '../geometry/paper-mesh'
import { Mat4 } from '$render/mat'
import type { OrbitCamera } from '../core/orbit-camera'
import {
	FRONT_COLOR,
	BACK_COLOR,
	TILT_SHIFT_ENABLED,
	TILT_SHIFT_FOCUS_CENTER,
	TILT_SHIFT_FOCUS_WIDTH,
	TILT_SHIFT_BLUR_RADIUS,
	TILT_SHIFT_BLUR_FALLOFF,
	PAGE_THICKNESS,
	ANIM_PAGE_DEPTH_OFFSET,
	LIGHTING_PRESET,
} from '../core/settings'
import { computeLighting, getPresets } from './lighting'
import { computeWeightFactor, computePageSpineY } from '../animation/spine-sync'
import { createGLProgram, setupTextureParams, createWhiteTexture } from './gl-utils'
import paperVertSrc from './shaders/paper.vert.glsl?raw'
import paperFragSrc from './shaders/paper.frag.glsl?raw'
import fullscreenVertSrc from './shaders/tilt-shift.vert.glsl?raw'
import blurHFragSrc from './shaders/blur-h.frag.glsl?raw'
import blurVFragSrc from './shaders/blur-v.frag.glsl?raw'
interface MeshData {
	_vao: WebGLVertexArrayObject
	_positionVBO: WebGLBuffer
	_normalVBO: WebGLBuffer
	_texCoordVBO: WebGLBuffer
	_indexEBO: WebGLBuffer
	_indexCount: number
	_pageIndex: number
}

interface FboAttachments {
	_fbo: WebGLFramebuffer
	_color: WebGLTexture
	_depth: WebGLRenderbuffer | null
}

interface PaperUniformLocations {
	_viewProj: WebGLUniformLocation | null
	_lightDir: WebGLUniformLocation | null
	_ambientColor: WebGLUniformLocation | null
	_lightColor: WebGLUniformLocation | null
	_frontColor: WebGLUniformLocation | null
	_backColor: WebGLUniformLocation | null
	_frontTexture: WebGLUniformLocation | null
	_backTexture: WebGLUniformLocation | null
	_frontHiResA: WebGLUniformLocation | null
	_frontHiResB: WebGLUniformLocation | null
	_backHiResA: WebGLUniformLocation | null
	_backHiResB: WebGLUniformLocation | null
	_frontBlendA: WebGLUniformLocation | null
	_frontBlendB: WebGLUniformLocation | null
	_backBlendA: WebGLUniformLocation | null
	_backBlendB: WebGLUniformLocation | null
	_numPointLights: WebGLUniformLocation | null
	_pointLightPos: WebGLUniformLocation | null
	_pointLightColor: WebGLUniformLocation | null
	_pointLightIntensity: WebGLUniformLocation | null
	_frontRegion: WebGLUniformLocation | null
	_backRegion: WebGLUniformLocation | null
	_seeThrough: WebGLUniformLocation | null
}

interface BlurHUniformLocations {
	_sceneTex: WebGLUniformLocation | null
	_texelSize: WebGLUniformLocation | null
	_blurRadius: WebGLUniformLocation | null
	_weights: WebGLUniformLocation | null
}

interface BlurVUniformLocations {
	_blurTex: WebGLUniformLocation | null
	_sharpTex: WebGLUniformLocation | null
	_texelSize: WebGLUniformLocation | null
	_focusCenter: WebGLUniformLocation | null
	_focusWidth: WebGLUniformLocation | null
	_blurRadius: WebGLUniformLocation | null
	_blurFalloff: WebGLUniformLocation | null
	_weights: WebGLUniformLocation | null
}

export class PaperRenderer {
	#gl: WebGL2RenderingContext

	#paperProgram!: WebGLProgram

	#paperULoc: PaperUniformLocations = {
		_viewProj: null,
		_lightDir: null,
		_ambientColor: null,
		_lightColor: null,
		_frontColor: null,
		_backColor: null,
		_frontTexture: null,
		_backTexture: null,
		_frontHiResA: null,
		_frontHiResB: null,
		_backHiResA: null,
		_backHiResB: null,
		_frontBlendA: null,
		_frontBlendB: null,
		_backBlendA: null,
		_backBlendB: null,
		_numPointLights: null,
		_pointLightPos: null,
		_pointLightColor: null,
		_pointLightIntensity: null,
		_frontRegion: null,
		_backRegion: null,
		_seeThrough: null,
	}

	#meshDatas: MeshData[] = []

	#frontTextures: WebGLTexture[] = []
	#backTextures: WebGLTexture[] = []
	#frontHiResATextures: (WebGLTexture | null)[] = []
	#frontHiResBTextures: (WebGLTexture | null)[] = []
	#backHiResATextures: (WebGLTexture | null)[] = []
	#backHiResBTextures: (WebGLTexture | null)[] = []
	#frontBlendA: Float32Array = new Float32Array(0)
	#frontBlendB: Float32Array = new Float32Array(0)
	#backBlendA: Float32Array = new Float32Array(0)
	#backBlendB: Float32Array = new Float32Array(0)
	#frontRegions: Float32Array = new Float32Array(0)
	#backRegions: Float32Array = new Float32Array(0)
	#whiteTexture: WebGLTexture

	#activePreset: string = LIGHTING_PRESET
	#presetParams: Record<string, number> = {}
	#pointLightPosData: Float32Array = new Float32Array(8 * 3)
	#pointLightColorData: Float32Array = new Float32Array(8 * 3)
	#pointLightIntensityData: Float32Array = new Float32Array(8)

	public _tiltShiftEnabled: boolean = TILT_SHIFT_ENABLED

	/** When true, page margins without a texture are discarded (see-through) instead of drawn as transparent, so pages behind remain visible. */
	public _seeThroughMargins = false

	#canvas: HTMLCanvasElement

	#blurHProgram!: WebGLProgram
	#blurHULoc: BlurHUniformLocations = {
		_sceneTex: null,
		_texelSize: null,
		_blurRadius: null,
		_weights: null,
	}

	#blurVProgram!: WebGLProgram
	#blurVULoc: BlurVUniformLocations = {
		_blurTex: null,
		_sharpTex: null,
		_texelSize: null,
		_focusCenter: null,
		_focusWidth: null,
		_blurRadius: null,
		_blurFalloff: null,
		_weights: null,
	}

	#quadVAO!: WebGLVertexArrayObject
	#quadVBO: WebGLBuffer | null = null
	#sceneFbo: FboAttachments | null = null
	#blurFbo: FboAttachments | null = null
	#flipProgress: Float32Array = new Float32Array(0)
	#blurWeights: Float32Array

	#bboxIsSet = false
	#bboxMin: Float32Array = new Float32Array(3)
	#bboxMax: Float32Array = new Float32Array(3)

	constructor(gl: WebGL2RenderingContext) {
		this.#gl = gl
		if (!(gl.canvas instanceof HTMLCanvasElement)) {
			throw new Error('WebGL2 context is not backed by an HTMLCanvasElement')
		}
		this.#canvas = gl.canvas
		this._resize()
		this.#whiteTexture = createWhiteTexture(gl)

		this.#blurWeights = this.#computeBlurWeights()

		const presets = getPresets()
		for (const p of presets) {
			if (p.name === LIGHTING_PRESET) {
				for (const param of p.params) {
					this.#presetParams[param.key] = param.default
				}
				break
			}
		}
	}

	_initialize(meshes: PaperMesh[]): void {
		const gl = this.#gl

		this.#paperProgram = createGLProgram(gl, paperVertSrc, paperFragSrc)

		const getUniform = (t: string, p: WebGLProgram = this.#paperProgram) => gl.getUniformLocation(p, t)

		this.#paperULoc._viewProj = getUniform('a')
		this.#paperULoc._lightDir = getUniform('A')
		this.#paperULoc._ambientColor = getUniform('B')
		this.#paperULoc._lightColor = getUniform('C')
		this.#paperULoc._frontColor = getUniform('D')
		this.#paperULoc._backColor = getUniform('E')
		this.#paperULoc._frontTexture = getUniform('F')
		this.#paperULoc._backTexture = getUniform('G')
		this.#paperULoc._frontHiResA = getUniform('H')
		this.#paperULoc._frontHiResB = getUniform('I')
		this.#paperULoc._backHiResA = getUniform('J')
		this.#paperULoc._backHiResB = getUniform('K')
		this.#paperULoc._frontBlendA = getUniform('L')
		this.#paperULoc._frontBlendB = getUniform('M')
		this.#paperULoc._backBlendA = getUniform('N')
		this.#paperULoc._backBlendB = getUniform('O')
		this.#paperULoc._numPointLights = getUniform('P')
		this.#paperULoc._pointLightPos = getUniform('Q[0]')
		this.#paperULoc._pointLightColor = getUniform('R[0]')
		this.#paperULoc._pointLightIntensity = getUniform('S[0]')
		this.#paperULoc._frontRegion = getUniform('T')
		this.#paperULoc._backRegion = getUniform('U')
		this.#paperULoc._seeThrough = getUniform('V')

		this.#meshDatas = meshes.map((m, i) => this.#createMeshData(m, i))

		const pageCount = meshes.length
		// Empty slots read back as `undefined`, which the draw path falls back to
		// the white texture for; they are filled in on first upload.
		this.#frontTextures.length = pageCount
		this.#backTextures.length = pageCount
		for (let p = 0; p < pageCount; p++) {
			this.#frontHiResATextures.push(null)
			this.#frontHiResBTextures.push(null)
			this.#backHiResATextures.push(null)
			this.#backHiResBTextures.push(null)
		}
		this.#frontBlendA = new Float32Array(pageCount)
		this.#frontBlendB = new Float32Array(pageCount)
		this.#backBlendA = new Float32Array(pageCount)
		this.#backBlendB = new Float32Array(pageCount)

		this.#frontRegions = new Float32Array(pageCount * 4)
		this.#backRegions = new Float32Array(pageCount * 4)
		for (let p = 0; p < pageCount; p++) {
			// Default region stretches the texture over the whole page.
			this.#frontRegions[p * 4 + 2] = 1
			this.#frontRegions[p * 4 + 3] = 1
			this.#backRegions[p * 4 + 2] = 1
			this.#backRegions[p * 4 + 3] = 1
		}

		gl.enable(gl.DEPTH_TEST)
		gl.depthFunc(gl.LESS)

		this.#blurHProgram = createGLProgram(gl, fullscreenVertSrc, blurHFragSrc)
		this.#blurHULoc._sceneTex = getUniform('A', this.#blurHProgram)
		this.#blurHULoc._texelSize = getUniform('B', this.#blurHProgram)
		this.#blurHULoc._blurRadius = getUniform('C', this.#blurHProgram)
		this.#blurHULoc._weights = getUniform('D[0]', this.#blurHProgram)

		this.#blurVProgram = createGLProgram(gl, fullscreenVertSrc, blurVFragSrc)
		this.#blurVULoc._blurTex = getUniform('A', this.#blurVProgram)
		this.#blurVULoc._sharpTex = getUniform('B', this.#blurVProgram)
		this.#blurVULoc._texelSize = getUniform('C', this.#blurVProgram)
		this.#blurVULoc._focusCenter = getUniform('D', this.#blurVProgram)
		this.#blurVULoc._focusWidth = getUniform('E', this.#blurVProgram)
		this.#blurVULoc._blurRadius = getUniform('F', this.#blurVProgram)
		this.#blurVULoc._blurFalloff = getUniform('G', this.#blurVProgram)
		this.#blurVULoc._weights = getUniform('H[0]', this.#blurVProgram)

		this.#quadVAO = this.#createFullscreenQuad()
	}

	_setPageTextures(pageIndex: number, frontBitmap: TexImageSource, backBitmap: TexImageSource): void {
		const gl = this.#gl

		{
			const tex = this.#frontTextures[pageIndex] !== undefined ? this.#frontTextures[pageIndex] : gl.createTexture()
			gl.bindTexture(gl.TEXTURE_2D, tex)
			gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frontBitmap)
			setupTextureParams(gl, tex)
			gl.generateMipmap(gl.TEXTURE_2D)
			if (this.#frontTextures[pageIndex] === undefined) {
				this.#frontTextures[pageIndex] = tex
			}
		}

		{
			const tex = this.#backTextures[pageIndex] !== undefined ? this.#backTextures[pageIndex] : gl.createTexture()
			gl.bindTexture(gl.TEXTURE_2D, tex)
			gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, backBitmap)
			setupTextureParams(gl, tex)
			gl.generateMipmap(gl.TEXTURE_2D)
			if (this.#backTextures[pageIndex] === undefined) {
				this.#backTextures[pageIndex] = tex
			}
		}

		gl.bindTexture(gl.TEXTURE_2D, null)
	}

	/** Selects the hi-res texture array for a page side (front/back) and slot (A/B). */
	#hiResTextures(side: 0 | 1, slot: 0 | 1): (WebGLTexture | null)[] {
		if (side === 0) {
			return slot === 0 ? this.#frontHiResATextures : this.#frontHiResBTextures
		}
		return slot === 0 ? this.#backHiResATextures : this.#backHiResBTextures
	}

	_setPageHiResTexture(pageIdx: number, side: 0 | 1, slot: 0 | 1, bitmap: ImageBitmap): void {
		const gl = this.#gl
		const arr = this.#hiResTextures(side, slot)

		if (arr[pageIdx]) {
			gl.deleteTexture(arr[pageIdx])
		}

		const tex = gl.createTexture()
		gl.bindTexture(gl.TEXTURE_2D, tex)
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap)
		setupTextureParams(gl, tex)
		gl.generateMipmap(gl.TEXTURE_2D)
		gl.bindTexture(gl.TEXTURE_2D, null)

		arr[pageIdx] = tex
	}

	_setPageBlend(
		pageIdx: number,
		frontBlendA: number,
		frontBlendB: number,
		backBlendA: number,
		backBlendB: number,
	): void {
		this.#frontBlendA[pageIdx] = frontBlendA
		this.#frontBlendB[pageIdx] = frontBlendB
		this.#backBlendA[pageIdx] = backBlendA
		this.#backBlendB[pageIdx] = backBlendB
	}

	/**
	 * Sets the per-page texture regions (see the fragment shader): each page's
	 * front/back texture only occupies a sub-rectangle `[uMin, vMin, fU, fV]` of
	 * the page UV space. Pass regions of `(0, 0, 1, 1)` to stretch textures over
	 * the whole page. Each array has `4 · pageCount` floats.
	 */
	_setAspectRegions(frontRegions: Float32Array, backRegions: Float32Array): void {
		this.#frontRegions = frontRegions
		this.#backRegions = backRegions
	}

	_evictPageHiRes(pageIdx: number, side: 0 | 1, slot: 0 | 1): void {
		const arr = this.#hiResTextures(side, slot)
		if (arr[pageIdx]) {
			this.#gl.deleteTexture(arr[pageIdx])
			arr[pageIdx] = null
		}
		if (side === 0) {
			if (slot === 0) {
				this.#frontBlendA[pageIdx] = 0
			} else {
				this.#frontBlendB[pageIdx] = 0
			}
		} else if (slot === 0) {
			this.#backBlendA[pageIdx] = 0
		} else {
			this.#backBlendB[pageIdx] = 0
		}
	}

	_getCanvas(): HTMLCanvasElement {
		return this.#canvas
	}

	_setLightingPreset(name: string, params: Record<string, number>): void {
		if (name && name !== this.#activePreset) {
			this.#activePreset = name
			this.#presetParams = { ...params }
		} else {
			this.#presetParams = { ...this.#presetParams, ...params }
		}
	}

	_isLightingAnimated(): boolean {
		const presets = getPresets()
		const p = presets.find((preset) => preset.name === this.#activePreset)
		return p?.isAnimated ?? false
	}

	#createMeshData(mesh: PaperMesh, pageIndex: number): MeshData {
		const gl = this.#gl
		const vao = gl.createVertexArray()
		gl.bindVertexArray(vao)

		const { ARRAY_BUFFER } = gl

		const posVBO = gl.createBuffer()
		gl.bindBuffer(ARRAY_BUFFER, posVBO)
		gl.bufferData(ARRAY_BUFFER, mesh._positions, gl.DYNAMIC_DRAW)
		gl.enableVertexAttribArray(0)
		gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0)

		const normVBO = gl.createBuffer()
		gl.bindBuffer(ARRAY_BUFFER, normVBO)
		const normals = mesh._computeNormals()
		gl.bufferData(ARRAY_BUFFER, normals, gl.DYNAMIC_DRAW)
		gl.enableVertexAttribArray(1)
		gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0)

		const texCoordVBO = gl.createBuffer()
		gl.bindBuffer(ARRAY_BUFFER, texCoordVBO)
		gl.bufferData(ARRAY_BUFFER, mesh._texCoords, gl.STATIC_DRAW)
		gl.enableVertexAttribArray(2)
		gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 0, 0)

		const indexEBO = gl.createBuffer()
		gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexEBO)
		gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh._indexBuffer, gl.STATIC_DRAW)

		gl.bindVertexArray(null)

		return {
			_vao: vao,
			_positionVBO: posVBO,
			_normalVBO: normVBO,
			_texCoordVBO: texCoordVBO,
			_indexEBO: indexEBO,
			_indexCount: mesh._indexBuffer.length,
			_pageIndex: pageIndex,
		}
	}

	#createFullscreenQuad(): WebGLVertexArrayObject {
		const gl = this.#gl
		const vao = gl.createVertexArray()
		gl.bindVertexArray(vao)

		const verts = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1])
		const vbo = gl.createBuffer()
		this.#quadVBO = vbo
		gl.bindBuffer(gl.ARRAY_BUFFER, vbo)
		gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW)
		gl.enableVertexAttribArray(0)
		gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)

		gl.bindVertexArray(null)
		return vao
	}

	#drawPage(md: MeshData): void {
		const gl = this.#gl
		const pageIdx = md._pageIndex

		const binds: [(WebGLTexture | null)[], WebGLUniformLocation | null][] = [
			[this.#frontTextures, this.#paperULoc._frontTexture],
			[this.#backTextures, this.#paperULoc._backTexture],
			[this.#frontHiResATextures, this.#paperULoc._frontHiResA],
			[this.#backHiResATextures, this.#paperULoc._backHiResA],
			[this.#frontHiResBTextures, this.#paperULoc._frontHiResB],
			[this.#backHiResBTextures, this.#paperULoc._backHiResB],
		]
		for (let i = 0; i < binds.length; i++) {
			gl.activeTexture(gl.TEXTURE0 + i)
			gl.bindTexture(gl.TEXTURE_2D, binds[i][0][pageIdx] ?? this.#whiteTexture)
			gl.uniform1i(binds[i][1], i)
		}

		gl.uniform1f(this.#paperULoc._frontBlendA, this.#frontBlendA[pageIdx])
		gl.uniform1f(this.#paperULoc._frontBlendB, this.#frontBlendB[pageIdx])
		gl.uniform1f(this.#paperULoc._backBlendA, this.#backBlendA[pageIdx])
		gl.uniform1f(this.#paperULoc._backBlendB, this.#backBlendB[pageIdx])

		const fr = pageIdx * 4
		gl.uniform4f(
			this.#paperULoc._frontRegion,
			this.#frontRegions[fr],
			this.#frontRegions[fr + 1],
			this.#frontRegions[fr + 2],
			this.#frontRegions[fr + 3],
		)
		gl.uniform4f(
			this.#paperULoc._backRegion,
			this.#backRegions[fr],
			this.#backRegions[fr + 1],
			this.#backRegions[fr + 2],
			this.#backRegions[fr + 3],
		)

		gl.bindVertexArray(md._vao)
		gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, md._indexEBO)
		gl.drawElements(gl.TRIANGLES, md._indexCount, gl.UNSIGNED_INT, 0)
	}

	/**
	 * Deletes the offscreen FBO attachments, if any. Called before they are recreated (a resize
	 * changes the target size) so the GPU objects are not leaked.
	 * @internal
	 */
	#deleteFbos(): void {
		const gl = this.#gl
		if (this.#sceneFbo) {
			gl.deleteTexture(this.#sceneFbo._color)
			if (this.#sceneFbo._depth) {
				gl.deleteRenderbuffer(this.#sceneFbo._depth)
			}
			gl.deleteFramebuffer(this.#sceneFbo._fbo)
		}
		if (this.#blurFbo) {
			gl.deleteTexture(this.#blurFbo._color)
			gl.deleteFramebuffer(this.#blurFbo._fbo)
		}
		this.#sceneFbo = null
		this.#blurFbo = null
	}

	#createFbo(): { scene: FboAttachments; blur: FboAttachments } {
		const gl = this.#gl
		const w = this.#canvas.width
		const h = this.#canvas.height

		// Both attachments are recreated from scratch, sized to the current canvas
		this.#deleteFbos()

		const color = gl.createTexture()
		gl.bindTexture(gl.TEXTURE_2D, color)
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)

		const depth = gl.createRenderbuffer()
		gl.bindRenderbuffer(gl.RENDERBUFFER, depth)
		gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h)

		const fbo = gl.createFramebuffer()
		gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
		gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, color, 0)
		gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth)

		const scene: FboAttachments = { _fbo: fbo, _color: color, _depth: depth }
		this.#sceneFbo = scene

		const blurColor = gl.createTexture()
		gl.bindTexture(gl.TEXTURE_2D, blurColor)
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)

		const blurFboObj = gl.createFramebuffer()
		gl.bindFramebuffer(gl.FRAMEBUFFER, blurFboObj)
		gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, blurColor, 0)

		gl.bindFramebuffer(gl.FRAMEBUFFER, null)
		gl.bindTexture(gl.TEXTURE_2D, null)
		gl.bindRenderbuffer(gl.RENDERBUFFER, null)

		const blur: FboAttachments = { _fbo: blurFboObj, _color: blurColor, _depth: null }
		this.#blurFbo = blur

		return { scene, blur }
	}

	/** Returns the offscreen FBO attachments, creating them on first use. */
	#ensureFbos(): { scene: FboAttachments; blur: FboAttachments } {
		if (this.#sceneFbo && this.#blurFbo) {
			return { scene: this.#sceneFbo, blur: this.#blurFbo }
		}
		return this.#createFbo()
	}

	_resize(): void {
		const gl = this.#gl
		const dpr = window.devicePixelRatio || 1
		const displayW = this.#canvas.clientWidth
		const displayH = this.#canvas.clientHeight
		this.#canvas.width = Math.floor(displayW * dpr)
		this.#canvas.height = Math.floor(displayH * dpr)
		gl.viewport(0, 0, this.#canvas.width, this.#canvas.height)
		// The attachments held the old, larger size, so they are deleted rather than dropped:
		// `#ensureFbos` recreates them for the new drawing buffer on the next draw.
		this.#deleteFbos()
	}

	_updateVertexBuffer(meshIndex: number, mesh: PaperMesh): void {
		if (meshIndex >= this.#meshDatas.length) {
			return
		}
		const gl = this.#gl
		const md = this.#meshDatas[meshIndex]
		gl.bindBuffer(gl.ARRAY_BUFFER, md._positionVBO)
		gl.bufferSubData(gl.ARRAY_BUFFER, 0, mesh._positions)
	}

	_updateNormalBuffer(meshIndex: number, mesh: PaperMesh): void {
		if (meshIndex >= this.#meshDatas.length) {
			return
		}
		const gl = this.#gl
		const md = this.#meshDatas[meshIndex]
		const normals = mesh._computeNormals()
		gl.bindBuffer(gl.ARRAY_BUFFER, md._normalVBO)
		gl.bufferSubData(gl.ARRAY_BUFFER, 0, normals)
	}

	_getBoundingBoxCorners(): Float32Array | null {
		if (!this.#bboxIsSet) {
			return null
		}
		const min = this.#bboxMin
		const max = this.#bboxMax
		const corners = new Float32Array(24)
		corners.set([min[0], min[1], min[2]]) // 0: ---
		corners.set([max[0], min[1], min[2]], 3) // 1: +--
		corners.set([max[0], min[1], max[2]], 6) // 2: ++-
		corners.set([min[0], min[1], max[2]], 9) // 3: -+-
		corners.set([min[0], max[1], min[2]], 12) // 4: --+
		corners.set([max[0], max[1], min[2]], 15) // 5: +-+
		corners.set([max[0], max[1], max[2]], 18) // 6: +++
		corners.set([min[0], max[1], max[2]], 21) // 7: -++
		return corners
	}

	_getCanvasSize(): { width: number; height: number } {
		return { width: this.#canvas.width, height: this.#canvas.height }
	}

	/**
	 * Projects the 8 bounding box corners to screen CSS pixel coordinates.
	 * Returns { minX, maxX, minY, maxY } or null if no corners are visible.
	 */
	_getBoundingBoxScreenBounds(viewProj: Mat4): { minX: number; maxX: number; minY: number; maxY: number } | null {
		const corners = this._getBoundingBoxCorners()
		if (!corners) {
			return null
		}
		const w = this.#canvas.width
		const h = this.#canvas.height
		let maxX = -Infinity,
			minX = Infinity
		let maxY = -Infinity,
			minY = Infinity
		let anyVisible = false
		const m = viewProj.arr
		for (let i = 0; i < 8; i++) {
			const wx = corners[i * 3]
			const wy = corners[i * 3 + 1]
			const wz = corners[i * 3 + 2]
			const clipX = m[0] * wx + m[4] * wy + m[8] * wz + m[12]
			const clipY = m[1] * wx + m[5] * wy + m[9] * wz + m[13]
			const clipW = m[3] * wx + m[7] * wy + m[11] * wz + m[15]
			if (clipW <= 0) {
				continue
			}
			anyVisible = true
			const ndcX = clipX / clipW
			const ndcY = clipY / clipW
			const sx = (ndcX * 0.5 + 0.5) * w
			const sy = (0.5 - ndcY * 0.5) * h
			if (sx < minX) {
				minX = sx
			}
			if (sx > maxX) {
				maxX = sx
			}
			if (sy < minY) {
				minY = sy
			}
			if (sy > maxY) {
				maxY = sy
			}
		}
		return anyVisible ? { minX, maxX, minY, maxY } : null
	}

	_setFlipProgress(progress: Float32Array): void {
		this.#flipProgress = progress
	}

	_setBoundingBox(min: { x: number; y: number; z: number }, max: { x: number; y: number; z: number }): void {
		this.#bboxIsSet = true
		this.#bboxMin.set([min.x, min.y, min.z])
		this.#bboxMax.set([max.x, max.y, max.z])
	}

	#computeDrawOrder(): MeshData[] {
		if (this.#flipProgress.length === 0) {
			return this.#meshDatas
		}

		const pageCount = this.#meshDatas.length
		const totalStackHeight = pageCount * PAGE_THICKNESS
		const weightFactor = computeWeightFactor(this.#flipProgress, pageCount)

		const pagesByY = this.#meshDatas.map((md) => {
			const pi = md._pageIndex
			const y = computePageSpineY(pi, this.#flipProgress[pi], weightFactor, totalStackHeight, pageCount, PAGE_THICKNESS)
			return { md, y }
		})

		pagesByY.sort((a, b) => b.y - a.y)
		return pagesByY.map((e) => e.md)
	}

	#computeBlurWeights(): Float32Array {
		const weights = new Float32Array(15)
		let sum = 0
		for (let i = -7; i <= 7; i++) {
			const w = Math.exp(-0.125 * i * i)
			weights[i + 7] = w
			sum += w
		}
		for (let i = 0; i < 15; i++) {
			weights[i] /= sum
		}
		return weights
	}

	_render(camera: OrbitCamera): void {
		const gl = this.#gl

		const view = camera._getViewMatrix()
		const aspect = this.#canvas.width / Math.max(1, this.#canvas.height)
		const proj = new Mat4()
		proj._perspective(Math.PI * 0.25, aspect, 0.1, 50)
		// $render/mat's Mat4._multiply(o) computes `this = o·this`, so build `proj·view`
		// by copying the view first and then multiplying by the projection.
		const viewProj = new Mat4()
		viewProj._copy(view)
		viewProj._multiply(proj)

		const time = performance.now() / 1000
		const lighting = computeLighting(this.#activePreset, this.#presetParams, time)

		gl.clearColor(0, 0, 0, 0)

		// Tilt-shift draws the scene offscreen first; resolve the attachments once
		// so both the scene bind and the two blur passes share the same ones.
		const fbos = this._tiltShiftEnabled ? this.#ensureFbos() : undefined
		if (fbos) {
			gl.bindFramebuffer(gl.FRAMEBUFFER, fbos.scene._fbo)
		}

		gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)

		gl.useProgram(this.#paperProgram)
		gl.uniformMatrix4fv(this.#paperULoc._viewProj, false, viewProj.arr)
		gl.uniform3f(this.#paperULoc._lightDir, lighting._lightDir[0], lighting._lightDir[1], lighting._lightDir[2])
		gl.uniform3f(
			this.#paperULoc._ambientColor,
			lighting._ambientColor[0],
			lighting._ambientColor[1],
			lighting._ambientColor[2],
		)
		gl.uniform3f(this.#paperULoc._lightColor, lighting._lightColor[0], lighting._lightColor[1], lighting._lightColor[2])
		gl.uniform3f(this.#paperULoc._frontColor, FRONT_COLOR[0], FRONT_COLOR[1], FRONT_COLOR[2])
		gl.uniform3f(this.#paperULoc._backColor, BACK_COLOR[0], BACK_COLOR[1], BACK_COLOR[2])

		gl.uniform1f(this.#paperULoc._seeThrough, this._seeThroughMargins ? 1 : 0)

		gl.uniform1i(this.#paperULoc._numPointLights, lighting._numPointLights)
		if (lighting._numPointLights > 0) {
			this.#pointLightPosData.set(lighting._pointLightPos)
			this.#pointLightColorData.set(lighting._pointLightColor)
			this.#pointLightIntensityData.set(lighting._pointLightIntensity)
		}
		gl.uniform3fv(this.#paperULoc._pointLightPos, this.#pointLightPosData)
		gl.uniform3fv(this.#paperULoc._pointLightColor, this.#pointLightColorData)
		gl.uniform1fv(this.#paperULoc._pointLightIntensity, this.#pointLightIntensityData)

		gl.disable(gl.CULL_FACE)

		const allPages = this.#computeDrawOrder()

		const isAnimating = (pi: number) =>
			this.#flipProgress.length > pi && this.#flipProgress[pi] > 0 && this.#flipProgress[pi] < 1

		const staticPages = allPages.filter((md) => !isAnimating(md._pageIndex))
		const animPages = allPages.filter((md) => isAnimating(md._pageIndex))

		// Static pages: front-to-back (no offset, early-Z eliminates overdraw)
		for (const page of staticPages) {
			this.#drawPage(page)
		}

		// Animating pages: back-to-front with polygon offset
		if (animPages.length > 0) {
			animPages.reverse() // ascending Y: bottom-to-top
			gl.enable(gl.POLYGON_OFFSET_FILL)

			for (let i = 0; i < animPages.length; i++) {
				gl.polygonOffset(0, -i * ANIM_PAGE_DEPTH_OFFSET)
				this.#drawPage(animPages[i])
			}

			gl.disable(gl.POLYGON_OFFSET_FILL)
		}

		gl.bindVertexArray(null)

		gl.disable(gl.POLYGON_OFFSET_FILL)

		if (fbos) {
			const texelX = 1 / this.#canvas.width
			const texelY = 1 / this.#canvas.height

			const range = camera._maxRadius - camera._minRadius
			const t = range > 0 ? (camera._radius - camera._minRadius) / range : 0
			const strength = Math.max(0.05, 1 - t)

			const blurRadius = TILT_SHIFT_BLUR_RADIUS * strength
			const blurFalloff = TILT_SHIFT_BLUR_FALLOFF * strength

			// Pass 1: horizontal separable blur → blurFbo
			gl.bindFramebuffer(gl.FRAMEBUFFER, fbos.blur._fbo)
			gl.clear(gl.COLOR_BUFFER_BIT)
			gl.disable(gl.DEPTH_TEST)

			gl.useProgram(this.#blurHProgram)
			gl.uniform1i(this.#blurHULoc._sceneTex, 0)
			gl.uniform2f(this.#blurHULoc._texelSize, texelX, texelY)
			gl.uniform1f(this.#blurHULoc._blurRadius, blurRadius)
			gl.uniform1fv(this.#blurHULoc._weights, this.#blurWeights)

			gl.activeTexture(gl.TEXTURE0)
			gl.bindTexture(gl.TEXTURE_2D, fbos.scene._color)

			gl.bindVertexArray(this.#quadVAO)
			gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

			// Pass 2: vertical separable blur + composite → screen
			gl.bindFramebuffer(gl.FRAMEBUFFER, null)
			gl.clear(gl.COLOR_BUFFER_BIT)

			gl.useProgram(this.#blurVProgram)
			gl.uniform1i(this.#blurVULoc._blurTex, 0)
			gl.uniform1i(this.#blurVULoc._sharpTex, 1)
			gl.uniform2f(this.#blurVULoc._texelSize, texelX, texelY)
			gl.uniform1f(this.#blurVULoc._focusCenter, TILT_SHIFT_FOCUS_CENTER)
			gl.uniform1f(this.#blurVULoc._focusWidth, TILT_SHIFT_FOCUS_WIDTH)
			gl.uniform1f(this.#blurVULoc._blurRadius, blurRadius)
			gl.uniform1f(this.#blurVULoc._blurFalloff, blurFalloff)
			gl.uniform1fv(this.#blurVULoc._weights, this.#blurWeights)

			gl.activeTexture(gl.TEXTURE0)
			gl.bindTexture(gl.TEXTURE_2D, fbos.blur._color)
			gl.activeTexture(gl.TEXTURE1)
			gl.bindTexture(gl.TEXTURE_2D, fbos.scene._color)

			gl.bindVertexArray(this.#quadVAO)
			gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

			gl.enable(gl.DEPTH_TEST)
		}

		gl.bindVertexArray(null)
	}

	/** Releases all WebGL programs, buffers, VAOs, FBOs, and textures owned by this renderer. @internal */
	_destroy(): void {
		const gl = this.#gl
		this.#deleteFbos()
		for (const md of this.#meshDatas) {
			gl.deleteBuffer(md._positionVBO)
			gl.deleteBuffer(md._normalVBO)
			gl.deleteBuffer(md._texCoordVBO)
			gl.deleteBuffer(md._indexEBO)
			gl.deleteVertexArray(md._vao)
		}
		this.#meshDatas.length = 0

		for (const list of [
			this.#frontTextures,
			this.#backTextures,
			this.#frontHiResATextures,
			this.#frontHiResBTextures,
			this.#backHiResATextures,
			this.#backHiResBTextures,
		]) {
			for (const tex of list) {
				if (tex && tex !== this.#whiteTexture) {
					gl.deleteTexture(tex)
				}
			}
			list.length = 0
		}

		gl.deleteTexture(this.#whiteTexture)
		if (this.#quadVBO) {
			gl.deleteBuffer(this.#quadVBO)
			this.#quadVBO = null
		}
		gl.deleteVertexArray(this.#quadVAO)
		gl.deleteProgram(this.#paperProgram)
		gl.deleteProgram(this.#blurHProgram)
		gl.deleteProgram(this.#blurVProgram)
	}
}

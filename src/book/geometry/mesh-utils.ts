import { GRID_COLS, GRID_ROWS } from '../core/settings'
/** @internal */
export { GRID_COLS, GRID_ROWS, VERTEX_COUNT } from '../core/settings'

/** @internal */
export interface EdgeConstraint {
	_i: number
	_j: number
	_restLength: number
}

/** @internal */
export interface BendingConstraint {
	_i: number
	_j: number
	_restLength: number
}

/** @internal */
export interface TriangleData {
	_indices: [number, number, number]
}

/** @internal */
export function buildIndexBuffer(triangles: TriangleData[]): Uint32Array {
	const buf = new Uint32Array(triangles.length * 3)
	for (let i = 0; i < triangles.length; i++) {
		const t = triangles[i]
		buf[i * 3] = t._indices[0]
		buf[i * 3 + 1] = t._indices[1]
		buf[i * 3 + 2] = t._indices[2]
	}
	return buf
}

/** @internal */
export function computeVertexNormals(
	positions: Float32Array,
	triangles: TriangleData[],
	vertexCount: number,
	out?: Float32Array,
): Float32Array {
	const normals = out && out.length === vertexCount * 3 ? out : new Float32Array(vertexCount * 3)
	if (out === normals) {
		normals.fill(0)
	}
	for (const tri of triangles) {
		const ind = tri._indices
		const i0 = ind[0] * 3
		const i1 = ind[1] * 3
		const i2 = ind[2] * 3
		const p0x = positions[i0]
		const p0y = positions[i0 + 1]
		const p0z = positions[i0 + 2]
		const e1x = positions[i1] - p0x
		const e1y = positions[i1 + 1] - p0y
		const e1z = positions[i1 + 2] - p0z
		const e2x = positions[i2] - p0x
		const e2y = positions[i2 + 1] - p0y
		const e2z = positions[i2 + 2] - p0z
		const nx = e1y * e2z - e1z * e2y
		const ny = e1z * e2x - e1x * e2z
		const nz = e1x * e2y - e1y * e2x
		normals[i0] += nx
		normals[i0 + 1] += ny
		normals[i0 + 2] += nz
		normals[i1] += nx
		normals[i1 + 1] += ny
		normals[i1 + 2] += nz
		normals[i2] += nx
		normals[i2 + 1] += ny
		normals[i2 + 2] += nz
	}
	for (let i = 0; i < vertexCount; i++) {
		const b = i * 3
		const nx = normals[b]
		const ny = normals[b + 1]
		const nz = normals[b + 2]
		// oxlint-disable-next-line unicorn/prefer-modern-math-apis -- hot per-vertex normal pass; Math.sqrt avoids 3-arg Math.hypot overhead
		const len = Math.sqrt(nx * nx + ny * ny + nz * nz)
		if (len > 1e-9) {
			const inv = 1 / len
			normals[b] = nx * inv
			normals[b + 1] = ny * inv
			normals[b + 2] = nz * inv
		}
	}
	return normals
}

/** @internal */
export function addEdgeConstraint(
	i: number,
	j: number,
	restPositions: Float32Array,
	added: Set<string>,
	constrs: EdgeConstraint[],
): void {
	const key = i < j ? `${i}-${j}` : `${j}-${i}`
	if (added.has(key)) {
		return
	}
	added.add(key)
	const i3 = i * 3,
		j3 = j * 3
	const dx = restPositions[i3] - restPositions[j3]
	const dy = restPositions[i3 + 1] - restPositions[j3 + 1]
	const dz = restPositions[i3 + 2] - restPositions[j3 + 2]
	const restLen = Math.hypot(dx, dy, dz)
	constrs.push({ _i: i, _j: j, _restLength: restLen })
}

/** @internal */
export function addGridConstraints(baseIdx: number, add: (i: number, j: number) => void): void {
	const idx = (c: number, r: number): number => baseIdx + r * GRID_COLS + c
	for (let r = 0; r < GRID_ROWS; r++) {
		for (let c = 0; c < GRID_COLS; c++) {
			const i = idx(c, r)
			if (c + 1 < GRID_COLS) {
				add(i, idx(c + 1, r))
			}
			if (r + 1 < GRID_ROWS) {
				add(i, idx(c, r + 1))
			}
			if (c + 1 < GRID_COLS && r + 1 < GRID_ROWS) {
				add(i, idx(c + 1, r + 1))
			}
			if (c - 1 >= 0 && r + 1 < GRID_ROWS) {
				add(i, idx(c - 1, r + 1))
			}
		}
	}
}

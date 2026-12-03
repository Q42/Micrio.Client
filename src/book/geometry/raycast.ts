import { Vec3 } from '../core/vec3'
import type { PaperMesh } from './paper-mesh'

/** @internal */
export interface RayHit {
	_t: number
	_point: Vec3
	_meshIndex: number
	_u: number
	_v: number
}

/** @internal */
export function rayIntersectMeshes(meshes: readonly PaperMesh[], origin: Vec3, direction: Vec3): RayHit | null {
	let closestT = Infinity
	let bestMeshIndex = -1
	let bestU = 0
	let bestV = 0

	for (let pi = 0; pi < meshes.length; pi++) {
		const mesh = meshes[pi]
		if (mesh === undefined) {
			continue
		}
		const pos = mesh._positions
		const uvs = mesh._texCoords
		const indices = mesh._indexBuffer

		for (let k = 0; k < indices.length; k += 3) {
			const i0 = indices[k]
			const i1 = indices[k + 1]
			const i2 = indices[k + 2]
			const v0x = pos[i0 * 3],
				v0y = pos[i0 * 3 + 1],
				v0z = pos[i0 * 3 + 2]
			const v1x = pos[i1 * 3],
				v1y = pos[i1 * 3 + 1],
				v1z = pos[i1 * 3 + 2]
			const v2x = pos[i2 * 3],
				v2y = pos[i2 * 3 + 1],
				v2z = pos[i2 * 3 + 2]

			const e1x = v1x - v0x,
				e1y = v1y - v0y,
				e1z = v1z - v0z
			const e2x = v2x - v0x,
				e2y = v2y - v0y,
				e2z = v2z - v0z

			const px = direction._y * e2z - direction._z * e2y
			const py = direction._z * e2x - direction._x * e2z
			const pz = direction._x * e2y - direction._y * e2x

			const det = e1x * px + e1y * py + e1z * pz
			if (Math.abs(det) < 1e-8) {
				continue
			}

			const invDet = 1 / det
			const tx = origin._x - v0x
			const ty = origin._y - v0y
			const tz = origin._z - v0z

			const u = (tx * px + ty * py + tz * pz) * invDet
			if (u < 0 || u > 1) {
				continue
			}

			const qx = ty * e1z - tz * e1y
			const qy = tz * e1x - tx * e1z
			const qz = tx * e1y - ty * e1x

			const v = (direction._x * qx + direction._y * qy + direction._z * qz) * invDet
			if (v < 0 || u + v > 1) {
				continue
			}

			const t = (e2x * qx + e2y * qy + e2z * qz) * invDet
			if (t <= 0 || t >= closestT) {
				continue
			}

			closestT = t
			bestMeshIndex = pi
			const w0 = 1 - u - v
			bestU = w0 * uvs[i0 * 2] + u * uvs[i1 * 2] + v * uvs[i2 * 2]
			bestV = w0 * uvs[i0 * 2 + 1] + u * uvs[i1 * 2 + 1] + v * uvs[i2 * 2 + 1]
		}
	}

	if (closestT === Infinity || bestMeshIndex < 0) {
		return null
	}
	return {
		_t: closestT,
		_point: new Vec3(
			origin._x + direction._x * closestT,
			origin._y + direction._y * closestT,
			origin._z + direction._z * closestT,
		),
		_meshIndex: bestMeshIndex,
		_u: bestU,
		_v: bestV,
	}
}

import * as THREE from 'three';

/*
 * Ray-traced visibility volume for the screen light.
 *
 * For every voxel centre p in the room and every screen cell i, trace rays from p to a
 * regular grid of SX × SY points on the cell and store the fraction that reach the light
 * unblocked: V_i(p) ∈ [0, 1]. The room is convex, so only the furniture can block, and
 * the furniture is described analytically (oriented boxes and ellipsoids), which makes
 * this a cheap fragment-shader ray tracer.
 *
 * bakeShadowVolume: 3 RGBA8 3D textures (cells 0–3, 4–7, 8–11) for a voxel grid. Rendered
 * slice-by-slice into a 2D target (rows = y + z·NY) in small chunks so a slow GPU never
 * stalls long enough to trip the Windows GPU watchdog, then read back once.
 * bakeShadowFloor: the same, but for a horizontal plane at much higher resolution (2D
 * textures), because the floor is where contact shadows are most visible.
 */

const MAX_OCC = 16;
const SX = 8, SY = 6; // rays per cell

/** Unit-shape → world matrix for a mesh's local bounding box (works for boxes and spheres). */
export function occluderFromMesh( mesh, type = 'box', shrink = 1 ) {

	mesh.updateWorldMatrix( true, false );
	mesh.geometry.computeBoundingBox();
	const bb = mesh.geometry.boundingBox;
	const c = bb.getCenter( new THREE.Vector3() );
	const h = bb.getSize( new THREE.Vector3() ).multiplyScalar( 0.5 * shrink );
	const m = new THREE.Matrix4().compose( c, new THREE.Quaternion(), h ).premultiply( mesh.matrixWorld );
	return { matrix: m, type };

}

/**
 * @param {THREE.WebGLRenderer} renderer
 * @param {Object} o
 * @param {Array<{matrix: THREE.Matrix4, type: 'box'|'sphere'}>} o.occluders
 * @param {THREE.Vector3[]} o.screenCorners - BL, BR, TR, TL (world), screen facing +Z
 * @param {number} o.cellsX
 * @param {number} o.cellsY
 * @param {THREE.Box3} o.bounds - volume to fill
 * @param {number} o.voxel - voxel size (m)
 * @param {(fraction: number) => void} [o.onProgress]
 */
export async function bakeShadowVolume( renderer, o ) {

	const size = o.bounds.getSize( new THREE.Vector3() );
	const NX = Math.ceil( size.x / o.voxel ), NY = Math.ceil( size.y / o.voxel ), NZ = Math.ceil( size.z / o.voxel );
	const cell = new THREE.Vector3( size.x / NX, size.y / NY, size.z / NZ );
	const datas = await trace( renderer, o, { mode: 0, min: o.bounds.min, cell, ny: NY, width: NX, rows: NY * NZ, chunk: NY * 4 } );
	const textures = datas.map( ( data ) => {
		const tex = new THREE.Data3DTexture( data, NX, NY, NZ ); // row = y + z·NY matches the 3D layout
		tex.format = THREE.RGBAFormat;
		tex.type = THREE.UnsignedByteType;
		tex.minFilter = tex.magFilter = THREE.LinearFilter;
		tex.wrapS = tex.wrapT = tex.wrapR = THREE.ClampToEdgeWrapping;
		tex.unpackAlignment = 1;
		tex.needsUpdate = true;
		return tex;
	} );
	return { textures, min: o.bounds.min.clone(), size, voxel: o.voxel, resolution: [ NX, NY, NZ ] };

}

/**
 * Same inputs as bakeShadowVolume, but traces a grid of points on the plane y = o.height
 * covering o.bounds in X/Z, every o.texel metres. Returns 2D textures (u = x, v = z).
 */
export async function bakeShadowFloor( renderer, o ) {

	const size = o.bounds.getSize( new THREE.Vector3() );
	const NX = Math.ceil( size.x / o.texel ), NZ = Math.ceil( size.z / o.texel );
	const cell = new THREE.Vector3( size.x / NX, 0, size.z / NZ );
	const min = new THREE.Vector3( o.bounds.min.x, o.height, o.bounds.min.z );
	const datas = await trace( renderer, o, { mode: 1, min, cell, ny: 1, width: NX, rows: NZ, chunk: 64 } );
	const textures = datas.map( ( data ) => {
		const tex = new THREE.DataTexture( data, NX, NZ );
		tex.minFilter = tex.magFilter = THREE.LinearFilter;
		tex.unpackAlignment = 1;
		tex.needsUpdate = true;
		return tex;
	} );
	return { textures, min: new THREE.Vector2( o.bounds.min.x, o.bounds.min.z ), size: new THREE.Vector2( size.x, size.z ), resolution: [ NX, NZ ] };

}

async function trace( renderer, { occluders, screenCorners, cellsX, cellsY, onProgress }, { mode, min, cell, ny, width, rows, chunk } ) {

	if ( cellsX * cellsY !== 12 ) throw new Error( 'shadowBake: expects 12 cells' );
	if ( occluders.length > MAX_OCC ) throw new Error( 'shadowBake: too many occluders' );
	const NX = width;
	const occInv = [], occType = [];
	for ( let i = 0; i < MAX_OCC; i ++ ) {
		const o = occluders[ i ];
		occInv.push( o ? o.matrix.clone().invert() : new THREE.Matrix4() );
		occType.push( o ? ( o.type === 'sphere' ? 1 : 0 ) : - 1 );
	}

	const [ bl, br, , tl ] = screenCorners;
	const material = new THREE.ShaderMaterial( {
		glslVersion: THREE.GLSL3,
		uniforms: {
			occInv: { value: occInv },
			occType: { value: occType },
			volMin: { value: min.clone() },
			voxelSize: { value: cell },
			ny: { value: ny },
			mode: { value: mode },
			scrBL: { value: bl.clone() },
			scrX: { value: br.clone().sub( bl ) },
			scrY: { value: tl.clone().sub( bl ) },
			group: { value: 0 },
		},
		vertexShader: /* glsl */`void main() { gl_Position = vec4( position.xy, 0.0, 1.0 ); }`,
		fragmentShader: /* glsl */`
			precision highp float;
			precision highp int;
			uniform mat4 occInv[ ${MAX_OCC} ];
			uniform int occType[ ${MAX_OCC} ];
			uniform vec3 volMin, voxelSize, scrBL, scrX, scrY;
			uniform int ny, group, mode; // mode 0: voxel grid, 1: floor plane (y = volMin.y)
			out vec4 outColor;

			// does the segment o + t·d, t ∈ (0, 1), hit any occluder?
			bool blocked( vec3 o, vec3 d ) {
				for ( int i = 0; i < ${MAX_OCC}; i ++ ) {
					int type = occType[ i ];
					if ( type < 0 ) break;
					vec3 lo = ( occInv[ i ] * vec4( o, 1.0 ) ).xyz;
					vec3 ld = ( occInv[ i ] * vec4( d, 0.0 ) ).xyz;
					if ( type == 0 ) { // unit box
						vec3 inv = 1.0 / ld;
						vec3 t0 = ( - 1.0 - lo ) * inv, t1 = ( 1.0 - lo ) * inv;
						vec3 tmin = min( t0, t1 ), tmax = max( t0, t1 );
						float a = max( max( tmin.x, tmin.y ), tmin.z );
						float b = min( min( tmax.x, tmax.y ), tmax.z );
						if ( b >= max( a, 1e-4 ) && a < 0.9999 ) return true;
					} else { // unit sphere
						float A = dot( ld, ld ), B = dot( lo, ld ), C = dot( lo, lo ) - 1.0;
						float disc = B * B - A * C;
						if ( disc >= 0.0 ) {
							float s = sqrt( disc );
							float ta = ( - B - s ) / A, tb = ( - B + s ) / A;
							if ( tb > 1e-4 && ta < 0.9999 ) return true;
						}
					}
				}
				return false;
			}

			void main() {
				int fx = int( gl_FragCoord.x ), fy = int( gl_FragCoord.y );
				vec3 p = mode == 0
					? volMin + ( vec3( fx, fy % ny, fy / ny ) + 0.5 ) * voxelSize
					: vec3( volMin.x + ( float( fx ) + 0.5 ) * voxelSize.x, volMin.y, volMin.z + ( float( fy ) + 0.5 ) * voxelSize.z );
				if ( p.z <= scrBL.z ) { outColor = vec4( 0.0 ); return; } // behind the screen

				vec4 result = vec4( 0.0 );
				for ( int c = 0; c < 4; c ++ ) {
					int idx = group * 4 + c;
					float cx = float( idx % ${cellsX} ), cy = float( idx / ${cellsX} );
					float vis = 0.0;
					for ( int sy = 0; sy < ${SY}; sy ++ ) {
						for ( int sx = 0; sx < ${SX}; sx ++ ) {
							float u = ( cx + ( float( sx ) + 0.5 ) / ${SX}.0 ) / ${cellsX}.0;
							float v = 1.0 - ( cy + ( float( sy ) + 0.5 ) / ${SY}.0 ) / ${cellsY}.0;
							vec3 s = scrBL + u * scrX + v * scrY;
							if ( ! blocked( p, s - p ) ) vis += 1.0;
						}
					}
					result[ c ] = vis / ${SX * SY}.0;
				}
				outColor = result;
			}`,
	} );

	const quadScene = new THREE.Scene();
	quadScene.add( new THREE.Mesh( new THREE.PlaneGeometry( 2, 2 ), material ) );
	const quadCam = new THREE.OrthographicCamera( - 1, 1, 1, - 1, 0, 1 );

	const target = new THREE.WebGLRenderTarget( NX, rows, { depthBuffer: false } );
	const prevTarget = renderer.getRenderTarget();
	const prevAutoClear = renderer.autoClear;
	renderer.autoClear = false;

	const CHUNK = chunk;
	const steps = 3 * Math.ceil( rows / CHUNK );
	let step = 0;
	const datas = [];

	try {

		for ( let g = 0; g < 3; g ++ ) {
			material.uniforms.group.value = g;
			for ( let y0 = 0; y0 < rows; y0 += CHUNK ) {
				target.scissor.set( 0, y0, NX, Math.min( CHUNK, rows - y0 ) );
				target.scissorTest = true;
				renderer.setRenderTarget( target );
				renderer.render( quadScene, quadCam );
				onProgress?.( ++ step / steps );
				await new Promise( requestAnimationFrame );
			}
			const data = new Uint8Array( NX * rows * 4 );
			renderer.readRenderTargetPixels( target, 0, 0, NX, rows, data );
			datas.push( data );
		}

	} finally {

		renderer.setRenderTarget( prevTarget );
		renderer.autoClear = prevAutoClear;
		target.dispose();
		material.dispose();

	}

	return datas;

}

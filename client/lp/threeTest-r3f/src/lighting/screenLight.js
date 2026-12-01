import * as THREE from 'three';

/*
 * A single *textured* rectangular area light for the video screen, with baked soft shadows.
 *
 * Light: instead of tiling the screen with N RectAreaLights (N full LTC evaluations per
 * pixel), we evaluate the LTC polygon integral once and colour it by a prefiltered lookup
 * of the video, following Heitz et al. 2016, "Real-Time Polygonal-Light Shading with
 * Linearly Transformed Cosines", section 5.3 (textured lights):
 *  - the shading point is projected onto the (LTC-transformed) light plane to get a uv,
 *  - the mip level grows with the distance / light-size ratio, so nearby points see a
 *    sharp image and distant points see the blurred average.
 * The same lookup is used for diffuse (identity LTC) and specular (GGX LTC).
 *
 * Shadows: the screen is split into LX × LY cells. A ray-traced visibility volume
 * (see shadowBake.js) stores, for every voxel, the fraction of each cell that is visible.
 * At shading time those 12 visibilities are weighted by each cell's current colour times
 * its unshadowed irradiance (point-light approximation), per RGB channel:
 *     shadow = Σ colour_i · E_i · V_i  /  Σ colour_i · E_i
 * and the textured light is multiplied by it. Blocking the red half of the screen
 * therefore leaves a green-tinted shadow.
 *
 * All maths is in world space so the same shader works for the probe-bake cube cameras.
 */

const FILTER_W = 512, FILTER_H = 256;

export class ScreenLight {

	/**
	 * @param {THREE.WebGLRenderer} renderer
	 * @param {THREE.Texture} videoTexture - sRGB video texture
	 * @param {THREE.Vector3} center - screen centre (world); the screen faces +Z
	 * @param {number} width
	 * @param {number} height
	 * @param {number} cellsX
	 * @param {number} cellsY
	 */
	constructor( renderer, videoTexture, center, width, height, cellsX, cellsY ) {

		this.renderer = renderer;
		this.cellsX = cellsX;
		this.cellsY = cellsY;
		this.width = width;
		this.height = height;

		// world corners, counter-clockwise seen from the room: BL, BR, TR, TL
		const hw = width / 2, hh = height / 2;
		this.corners = [
			new THREE.Vector3( center.x - hw, center.y - hh, center.z ),
			new THREE.Vector3( center.x + hw, center.y - hh, center.z ),
			new THREE.Vector3( center.x + hw, center.y + hh, center.z ),
			new THREE.Vector3( center.x - hw, center.y + hh, center.z ),
		];

		// cell centres, row-major from the top-left (matches the GI cell order)
		this.cellCenters = [];
		for ( let cy = 0; cy < cellsY; cy ++ ) for ( let cx = 0; cx < cellsX; cx ++ ) {
			this.cellCenters.push( new THREE.Vector3(
				center.x - hw + ( cx + 0.5 ) * width / cellsX,
				center.y + hh - ( cy + 0.5 ) * height / cellsY,
				center.z ) );
		}

		this.target = new THREE.WebGLRenderTarget( FILTER_W, FILTER_H, {
			type: THREE.HalfFloatType,
			depthBuffer: false,
			generateMipmaps: true,
			minFilter: THREE.LinearMipmapLinearFilter,
			magFilter: THREE.LinearFilter,
		} );

		this._camera = new THREE.OrthographicCamera( - 1, 1, 1, - 1, 0, 1 );
		this._quad = new THREE.Mesh( new THREE.PlaneGeometry( 2, 2 ) );
		this._scene = new THREE.Scene();
		this._scene.add( this._quad );

		const fullscreenVS = /* glsl */`
			varying vec2 vUv;
			void main() { vUv = uv; gl_Position = vec4( position.xy, 0.0, 1.0 ); }`;

		// 4 taps so large source videos don't alias when shrunk; output is linear
		this._copyMat = new THREE.ShaderMaterial( {
			uniforms: { map: { value: videoTexture } },
			vertexShader: fullscreenVS,
			fragmentShader: /* glsl */`
				uniform sampler2D map;
				varying vec2 vUv;
				void main() {
					vec2 o = 0.25 / vec2( ${FILTER_W}.0, ${FILTER_H}.0 );
					vec3 c = texture2D( map, vUv + vec2( - o.x, - o.y ) ).rgb + texture2D( map, vUv + vec2( o.x, - o.y ) ).rgb
					       + texture2D( map, vUv + vec2( - o.x, o.y ) ).rgb + texture2D( map, vUv + vec2( o.x, o.y ) ).rgb;
					gl_FragColor = vec4( c * 0.25, 1.0 );
				}`,
		} );

		// white inside one cell, black elsewhere: "the video" while baking per-cell transfer
		this._maskMat = new THREE.ShaderMaterial( {
			uniforms: { rect: { value: new THREE.Vector4() } },
			vertexShader: fullscreenVS,
			fragmentShader: /* glsl */`
				uniform vec4 rect; // u0 v0 u1 v1
				varying vec2 vUv;
				void main() {
					float inside = step( rect.x, vUv.x ) * step( vUv.x, rect.z ) * step( rect.y, vUv.y ) * step( vUv.y, rect.w );
					gl_FragColor = vec4( vec3( inside ), 1.0 );
				}`,
		} );

		const useFloat = renderer.extensions.has( 'OES_texture_float_linear' );
		const empty3D = new THREE.Data3DTexture( new Uint8Array( [ 255, 255, 255, 255 ] ), 1, 1, 1 );
		empty3D.needsUpdate = true;

		this.uniforms = {
			tlCorners: { value: this.corners },
			tlMap: { value: this.target.texture },
			tlIntensity: { value: 1 },
			tlLodBias: { value: 0 },
			tlLtc1: { value: useFloat ? THREE.UniformsLib.LTC_FLOAT_1 : THREE.UniformsLib.LTC_HALF_1 },
			tlLtc2: { value: useFloat ? THREE.UniformsLib.LTC_FLOAT_2 : THREE.UniformsLib.LTC_HALF_2 },
			// shadows
			tlShadow: { value: 0 },
			tlVis0: { value: empty3D },
			tlVis1: { value: empty3D },
			tlVis2: { value: empty3D },
			tlVolMin: { value: new THREE.Vector3() },
			tlVolSize: { value: new THREE.Vector3( 1, 1, 1 ) },
			tlNormalOffset: { value: 0.06 },
			tlFloor0: { value: null },
			tlFloor1: { value: null },
			tlFloor2: { value: null },
			tlFloorMin: { value: new THREE.Vector2() },
			tlFloorSize: { value: new THREE.Vector2( 1, 1 ) },
			tlCellPos: { value: this.cellCenters },
			tlCellColor: { value: this.cellCenters.map( () => new THREE.Color( 1, 1, 1 ) ) },
		};

	}

	/** Attach a baked visibility volume (see shadowBake.js). */
	setShadowVolume( vol ) {

		const u = this.uniforms;
		u.tlVis0.value = vol.textures[ 0 ];
		u.tlVis1.value = vol.textures[ 1 ];
		u.tlVis2.value = vol.textures[ 2 ];
		u.tlVolMin.value.copy( vol.min );
		u.tlVolSize.value.copy( vol.size );
		u.tlNormalOffset.value = vol.voxel * 0.6;
		u.tlShadow.value = 1;

	}

	/** Attach a baked high-res floor visibility map (used by materials with userData.tlFloor). */
	setFloorShadow( map ) {

		const u = this.uniforms;
		u.tlFloor0.value = map.textures[ 0 ];
		u.tlFloor1.value = map.textures[ 1 ];
		u.tlFloor2.value = map.textures[ 2 ];
		u.tlFloorMin.value.copy( map.min );
		u.tlFloorSize.value.copy( map.size );

	}

	/** Copy the current video frame into the filtered (mip-mapped) light texture. */
	update() {

		this._render( this._copyMat );

	}

	/** Make the light emit unit white from cell `index` only (used while baking). */
	showCellOnly( index ) {

		const cx = index % this.cellsX, cy = Math.floor( index / this.cellsX );
		this._maskMat.uniforms.rect.value.set(
			cx / this.cellsX, 1 - ( cy + 1 ) / this.cellsY,
			( cx + 1 ) / this.cellsX, 1 - cy / this.cellsY );
		this._render( this._maskMat );
		this.uniforms.tlCellColor.value.forEach( ( c, i ) => c.setScalar( i === index ? 1 : 0 ) );

	}

	_render( material ) {

		const r = this.renderer;
		const prev = r.getRenderTarget();
		this._quad.material = material;
		r.setRenderTarget( this.target );
		r.render( this._scene, this._camera );
		r.setRenderTarget( prev );

	}

	/** Patch a MeshStandardMaterial / MeshPhysicalMaterial shader (call from onBeforeCompile). */
	patchShader( shader, material ) {

		Object.assign( shader.uniforms, this.uniforms );
		const floor = material?.userData.tlFloor ? '#define TL_FLOOR\n' : '';
		shader.fragmentShader = floor + shader.fragmentShader
			.replace( '#include <lights_physical_pars_fragment>', '#include <lights_physical_pars_fragment>\n' + PARS )
			.replace( '#include <lights_fragment_end>', APPLY + '\n#include <lights_fragment_end>' );

	}

}

const PARS = /* glsl */`
uniform vec3 tlCorners[ 4 ];
uniform sampler2D tlMap;
uniform float tlIntensity;
uniform float tlLodBias;
uniform sampler2D tlLtc1;
uniform sampler2D tlLtc2;

uniform float tlShadow;
uniform highp sampler3D tlVis0;
uniform highp sampler3D tlVis1;
uniform highp sampler3D tlVis2;
uniform vec3 tlVolMin;
uniform vec3 tlVolSize;
uniform float tlNormalOffset;
uniform sampler2D tlFloor0;
uniform sampler2D tlFloor1;
uniform sampler2D tlFloor2;
uniform vec2 tlFloorMin;
uniform vec2 tlFloorSize;
uniform vec3 tlCellPos[ 12 ];
uniform vec3 tlCellColor[ 12 ];

// Heitz 2016, FetchDiffuseFilteredTexture: p1, p2, p4 are corners (BL, BR, TL) relative
// to the shading point, already transformed by the LTC.
vec3 TL_Fetch( vec3 p1, vec3 p2, vec3 p4 ) {

	vec3 V1 = p2 - p1;
	vec3 V2 = p4 - p1;
	vec3 planeOrtho = cross( V1, V2 );
	float planeAreaSquared = dot( planeOrtho, planeOrtho );
	float planeDistxPlaneArea = dot( planeOrtho, p1 );
	// orthogonal projection of the shading point onto the light plane
	vec3 P = planeDistxPlaneArea * planeOrtho / planeAreaSquared - p1;

	float dot_V1_V2 = dot( V1, V2 );
	float inv_dot_V1_V1 = 1.0 / dot( V1, V1 );
	vec3 V2_ = V2 - V1 * dot_V1_V2 * inv_dot_V1_V1;
	vec2 uv;
	uv.y = dot( V2_, P ) / dot( V2_, V2_ );
	uv.x = dot( V1, P ) * inv_dot_V1_V1 - dot_V1_V2 * inv_dot_V1_V1 * uv.y;

	// distance relative to light size → blur
	float d = abs( planeDistxPlaneArea ) / pow( planeAreaSquared, 0.75 );
	float lod = log2( ${FILTER_W}.0 * d ) + tlLodBias;

	return textureLod( tlMap, clamp( uv, 0.0, 1.0 ), max( lod, 0.0 ) ).rgb;

}

// LTC integral of the screen polygon, coloured by the filtered video. World space.
vec3 TL_Evaluate( vec3 N, vec3 V, vec3 P, mat3 mInv ) {

	vec3 c0 = tlCorners[ 0 ], c1 = tlCorners[ 1 ], c2 = tlCorners[ 2 ], c3 = tlCorners[ 3 ];
	if ( dot( cross( c1 - c0, c3 - c0 ), P - c0 ) < 0.0 ) return vec3( 0.0 ); // behind the screen

	vec3 T1 = normalize( V - N * dot( V, N ) );
	vec3 T2 = - cross( N, T1 );
	mat3 m = mInv * transpose( mat3( T1, T2, N ) );

	vec3 L0 = m * ( c0 - P ), L1 = m * ( c1 - P ), L2 = m * ( c2 - P ), L3 = m * ( c3 - P );
	vec3 tex = TL_Fetch( L0, L1, L3 );

	L0 = normalize( L0 ); L1 = normalize( L1 ); L2 = normalize( L2 ); L3 = normalize( L3 );
	vec3 f = LTC_EdgeVectorFormFactor( L0, L1 ) + LTC_EdgeVectorFormFactor( L1, L2 )
	       + LTC_EdgeVectorFormFactor( L2, L3 ) + LTC_EdgeVectorFormFactor( L3, L0 );

	return tex * LTC_ClippedSphereFormFactor( f );

}

// Colour-weighted visibility of the screen from P (see header). World space.
#define TL_ACC( I, VIS ) { \\
	vec3 L = tlCellPos[ I ] - P; float d2 = max( dot( L, L ), 0.04 ); L *= inversesqrt( d2 ); \\
	vec3 w = tlCellColor[ I ] * ( max( dot( N, L ), 0.0 ) * max( - L.z, 0.0 ) / d2 ); \\
	num += w * ( VIS ); den += w; }

vec3 TL_Shadow( vec3 P, vec3 N ) {

	#ifdef TL_FLOOR
		vec2 fuv = ( P.xz - tlFloorMin ) / tlFloorSize;
		vec4 a = texture( tlFloor0, fuv ), b = texture( tlFloor1, fuv ), c = texture( tlFloor2, fuv );
	#else
		vec3 uvw = ( P + N * tlNormalOffset - tlVolMin ) / tlVolSize;
		vec4 a = texture( tlVis0, uvw ), b = texture( tlVis1, uvw ), c = texture( tlVis2, uvw );
	#endif
	vec3 num = vec3( 0.0 ), den = vec3( 0.0 );
	TL_ACC( 0, a.x ) TL_ACC( 1, a.y ) TL_ACC( 2, a.z ) TL_ACC( 3, a.w )
	TL_ACC( 4, b.x ) TL_ACC( 5, b.y ) TL_ACC( 6, b.z ) TL_ACC( 7, b.w )
	TL_ACC( 8, c.x ) TL_ACC( 9, c.y ) TL_ACC( 10, c.z ) TL_ACC( 11, c.w )
	vec3 has = step( 1e-8, den );
	return mix( vec3( 1.0 ), num / max( den, 1e-8 ), has );

}
`;

const APPLY = /* glsl */`
if ( tlIntensity > 0.0 ) {

	// world-space shading frame (works for any camera, including the probe cube cameras)
	vec3 tlP = ( ( vec4( geometryPosition, 1.0 ) - viewMatrix[ 3 ] ) * viewMatrix ).xyz;
	vec3 tlN = transformNormalByInverseViewMatrix( geometryNormal, viewMatrix );
	vec3 tlV = transformDirectionByInverseViewMatrix( geometryViewDir, viewMatrix );

	vec2 tlUv = LTC_Uv( geometryNormal, geometryViewDir, material.roughness );
	vec4 tlT1 = texture2D( tlLtc1, tlUv );
	vec4 tlT2 = texture2D( tlLtc2, tlUv );
	mat3 tlInv = mat3( vec3( tlT1.x, 0, tlT1.y ), vec3( 0, 1, 0 ), vec3( tlT1.z, 0, tlT1.w ) );
	vec3 tlFresnel = material.specularColorBlended * tlT2.x + ( material.specularF90 - material.specularColorBlended ) * tlT2.y;

	vec3 tlShade = tlIntensity * ( tlShadow > 0.5 ? TL_Shadow( tlP, transformNormalByInverseViewMatrix( nonPerturbedNormal, viewMatrix ) ) : vec3( 1.0 ) );

	reflectedLight.directSpecular += tlShade * tlFresnel * TL_Evaluate( tlN, tlV, tlP, tlInv );
	reflectedLight.directDiffuse += tlShade * material.diffuseContribution * TL_Evaluate( tlN, tlV, tlP, mat3( 1.0 ) );

}
`;

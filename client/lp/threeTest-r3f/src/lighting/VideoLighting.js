import * as THREE from 'three';
import { RectAreaLightUniformsLib } from 'three/addons/lights/RectAreaLightUniformsLib.js';
import { LightProbeGridHelperWebGL } from 'three/addons/helpers/LightProbeGridHelperWebGL.js';
import { LightProbeGridWebGL } from './LightProbeGridWebGL.js';
import { ScreenLight } from './screenLight.js';
import { bakeShadowVolume, bakeShadowFloor, occluderFromMesh } from './shadowBake.js';

/*
 * The video-driven lighting engine. Plain three.js, no React: the R3F side only feeds it
 * meshes (occluders, objects to hide while baking) and calls bake() / update().
 *
 * Direct light:   one textured LTC area light (screenLight.js) sampling a mip-mapped copy of
 *                 the video, with ray-traced soft shadows (shadowBake.js): a 10 cm voxel
 *                 volume plus a 2.5 cm floor map store how much of each of the LX × LY screen
 *                 cells every point can see, weighted at runtime by the live cell colours.
 * Indirect light: a LightProbeGridWebGL (L2 SH irradiance volume). Light transport is linear
 *                 and the room is static, so at bake time the grid is baked once per screen
 *                 cell (that cell lit white, shadowed, N bounces) and the raw SH read back.
 *                 Each frame the grid is rebuilt as Σ colour_i ⊙ SH_i on the CPU and uploaded
 *                 as a tiny 3D texture: converged multi-bounce GI with zero lag.
 */

RectAreaLightUniformsLib.init(); // provides the LTC lookup tables

export class VideoLighting {

	/**
	 * @param {THREE.WebGLRenderer} renderer
	 * @param {THREE.Texture} videoTexture
	 * @param {Object} o
	 * @param {THREE.Box3} o.room - interior bounds
	 * @param {{ center: THREE.Vector3, width: number, height: number }} o.screen - faces +Z
	 * @param {number} o.cellsX
	 * @param {number} o.cellsY
	 * @param {number[]} o.probeRes - probes along x, y, z
	 */
	constructor( renderer, videoTexture, { room, screen, cellsX, cellsY, probeRes } ) {

		this.renderer = renderer;
		this.videoTexture = videoTexture;
		this.room = room.clone();
		this.cellsX = cellsX;
		this.cellsY = cellsY;
		this.cellCount = cellsX * cellsY;

		this.baking = true; // nothing is rendered until the first bake finishes
		this.occluders = new Set(); // { ref, type, shrink }
		this.bakeHidden = new Set(); // refs hidden while probes / shadows are captured

		this.screenLight = new ScreenLight( renderer, videoTexture, screen.center, screen.width, screen.height, cellsX, cellsY );

		// average linear colour per screen cell (smoothed): weights the GI and the shadows
		this.cellColors = Array.from( { length: this.cellCount }, () => new THREE.Color( 0, 0, 0 ) );
		this._cellTargets = Array.from( { length: this.cellCount }, () => new THREE.Color( 0, 0, 0 ) );

		this.ambient = new THREE.AmbientLight( 0xffffff, 0 );

		// display-time multiplier on the probe (bounce) irradiance
		this.giUniform = { value: 1 };
		this._litChunk = THREE.ShaderChunk.lights_fragment_begin.replace(
			/irradiance \+= getLightProbeGridIrradiance/g,
			'irradiance += giStrength * getLightProbeGridIrradiance'
		);

		this._setupProbes( probeRes );
		this._setupSampler();

	}

	// ------------------------------------------------------------ registration (from React)

	/** Patch a lit material so it receives the screen light, shadows and GI strength. */
	patchMaterial( material ) {

		if ( ! material.isMeshStandardMaterial || material.userData.vlPatched ) return;
		material.userData.vlPatched = true;
		const sl = this.screenLight, gi = this.giUniform, chunk = this._litChunk;
		material.onBeforeCompile = ( shader ) => {
			sl.patchShader( shader, material );
			shader.uniforms.giStrength = gi;
			shader.fragmentShader = 'uniform float giStrength;\n' +
				shader.fragmentShader.replace( '#include <lights_fragment_begin>', chunk );
		};
		material.needsUpdate = true;

	}

	/** Patch every lit material in a subtree (cheap; already-patched ones are skipped). */
	patchScene( root ) {

		root.traverse( ( o ) => {
			if ( ! o.material ) return;
			if ( Array.isArray( o.material ) ) o.material.forEach( ( m ) => this.patchMaterial( m ) );
			else this.patchMaterial( o.material );
		} );

	}

	// ------------------------------------------------------------ baking

	/**
	 * Trace shadows (first time only, or when forced) and bake the per-cell GI transfer.
	 * @param {THREE.Scene} scene
	 * @param {Object} o
	 * @param {number} o.bounces
	 * @param {boolean} [o.shadows] - re-trace shadows even if already traced
	 * @param {(status: { stage: string, progress: number }) => void} [o.onStatus]
	 */
	async bake( scene, { bounces, shadows = false, onStatus = () => {} } ) {

		if ( this._bakePromise ) return this._bakePromise;
		this.baking = true;
		this._bakePromise = ( async () => {
			try {
				const t0 = performance.now();
				if ( shadows || ! this._shadowsBaked ) {
					await this._bakeShadows( ( p ) => onStatus( { stage: 'Tracing shadows', progress: p } ) );
					console.log( `shadows traced in ${( performance.now() - t0 ).toFixed( 0 )} ms` );
				}
				await this._bakeTransport( scene, bounces, ( p ) => onStatus( { stage: 'Baking light transport', progress: p } ) );
				console.log( `lighting baked in ${( performance.now() - t0 ).toFixed( 0 )} ms` );
			} finally {
				this.baking = false;
				this._bakePromise = null;
			}
		} )();
		return this._bakePromise;

	}

	async _bakeShadows( onProgress ) {

		const occluders = [ ...this.occluders ]
			.filter( ( o ) => o.ref.current )
			.map( ( o ) => occluderFromMesh( o.ref.current, o.type, o.shrink ) );
		const setup = {
			occluders,
			screenCorners: this.screenLight.corners,
			cellsX: this.cellsX, cellsY: this.cellsY,
			bounds: this.room,
		};
		const vol = await bakeShadowVolume( this.renderer, { ...setup, voxel: 0.1, onProgress: ( f ) => onProgress( f * 0.5 ) } );
		this.screenLight.setShadowVolume( vol );
		const floor = await bakeShadowFloor( this.renderer, { ...setup, texel: 0.025, height: this.room.min.y + 0.005, onProgress: ( f ) => onProgress( 0.5 + f * 0.5 ) } );
		this.screenLight.setFloorShadow( floor );
		this._shadowsBaked = true;

	}

	async _bakeTransport( scene, bounces, onProgress ) {

		const hidden = [ ...this.bakeHidden ].map( ( r ) => r.current ).filter( Boolean ).concat( this.probeHelper );
		const wasVisible = hidden.map( ( o ) => o.visible );
		hidden.forEach( ( o ) => o.visible = false );
		const savedAmbient = this.ambient.intensity;
		const savedProbesVisible = this.probes.visible;
		this.ambient.intensity = 0;
		this.giUniform.value = 1; // physically based bounces in the bake
		this.probes.visible = true;
		this.screenLight.uniforms.tlIntensity.value = 1;
		this.patchScene( scene );

		try {
			const transfer = [];
			for ( let i = 0; i < this.cellCount; i ++ ) {
				this.screenLight.showCellOnly( i ); // unit white light from cell i only
				this.probes.bake( this.renderer, scene, { cubemapSize: 16, near: 0.05, far: 30, bounces } );
				transfer.push( this.probes.readSH( this.renderer ) );
				onProgress( ( i + 1 ) / this.cellCount );
				await new Promise( requestAnimationFrame );
			}
			this.transfer = transfer;
		} finally {
			hidden.forEach( ( o, i ) => o.visible = wasVisible[ i ] );
			this.ambient.intensity = savedAmbient;
			this.probes.visible = savedProbesVisible;
			this.probes.texture = this.atlasTex;
			this.probeHelper.update();
		}

	}

	// ------------------------------------------------------------ per frame

	/**
	 * @param {number} dt
	 * @param {{ lightIntensity: number, giStrength: number, gi: boolean, shadows: boolean,
	 *           ambient: number, smoothing: number, showProbes: boolean }} s
	 */
	update( dt, s ) {

		if ( this.baking ) return;

		this.giUniform.value = s.giStrength;
		this.probes.visible = s.gi;
		this.probeHelper.visible = s.showProbes;
		this.ambient.intensity = s.ambient;
		const u = this.screenLight.uniforms;
		u.tlShadow.value = s.shadows && this._shadowsBaked ? 1 : 0;
		u.tlIntensity.value = s.lightIntensity;

		this._sampleVideo();
		const a = s.smoothing > 0 ? 1 - Math.exp( - dt / s.smoothing ) : 1;
		for ( let i = 0; i < this.cellCount; i ++ ) {
			this.cellColors[ i ].lerp( this._cellTargets[ i ], a );
			u.tlCellColor.value[ i ].copy( this.cellColors[ i ] );
		}

		this._updateGI( s.lightIntensity );
		this.screenLight.update();

	}

	// ------------------------------------------------------------ internals

	_setupProbes( [ NX, NY, NZ ] ) {

		const size = this.room.getSize( new THREE.Vector3() );
		this.probeRes = [ NX, NY, NZ ];
		this.probeTotal = NX * NY * NZ;
		this.probes = new LightProbeGridWebGL( size.x, size.y, size.z, NX, NY, NZ );
		this.room.getCenter( this.probes.position );

		this.transfer = null;                                     // per cell: probeTotal × 9 coeffs × RGBA
		this._shSum = new Float32Array( this.probeTotal * 27 );   // per probe: 9 coeffs × RGB
		const depth = 7 * ( NZ + 2 );                             // LightProbeGridWebGL's atlas layout
		this._atlasData = new Float32Array( NX * NY * depth * 4 );
		const tex = new THREE.Data3DTexture( this._atlasData, NX, NY, depth );
		tex.format = THREE.RGBAFormat;
		tex.type = THREE.FloatType;
		tex.minFilter = tex.magFilter = THREE.LinearFilter;
		tex.unpackAlignment = 1;
		tex.needsUpdate = true;
		this.atlasTex = tex;

		this.probeHelper = new LightProbeGridHelperWebGL( this.probes, 0.08 );
		this.probeHelper.visible = false;

	}

	_updateGI( intensity ) {

		if ( ! this.transfer ) return;
		const [ NX, NY, NZ ] = this.probeRes;
		const sh = this._shSum, data = this._atlasData;
		sh.fill( 0 );
		const n = this.probeTotal * 9;
		for ( let i = 0; i < this.cellCount; i ++ ) {
			const c = this.cellColors[ i ];
			const r = c.r * intensity, g = c.g * intensity, b = c.b * intensity;
			if ( r + g + b === 0 ) continue;
			const T = this.transfer[ i ];
			for ( let j = 0; j < n; j ++ ) {
				sh[ j * 3 ] += T[ j * 4 ] * r;
				sh[ j * 3 + 1 ] += T[ j * 4 + 1 ] * g;
				sh[ j * 3 + 2 ] += T[ j * 4 + 2 ] * b;
			}
		}
		// Pack: 7 RGBA sub-volumes holding the 27 SH floats in order (c0.rgb c1.r | c1.gb c2.rg | …),
		// each padded by a copy of its edge slices.
		const slab = NZ + 2;
		for ( let iz = 0; iz < NZ; iz ++ ) for ( let iy = 0; iy < NY; iy ++ ) for ( let ix = 0; ix < NX; ix ++ ) {
			const base = ( ix + iy * NX + iz * NX * NY ) * 27;
			for ( let t = 0; t < 7; t ++ ) {
				const layer = t * slab + 1 + iz;
				for ( let comp = 0; comp < 4; comp ++ ) {
					const f = t * 4 + comp;
					const v = f < 27 ? sh[ base + f ] : 0;
					data[ ( ( layer * NY + iy ) * NX + ix ) * 4 + comp ] = v;
					if ( iz === 0 ) data[ ( ( ( layer - 1 ) * NY + iy ) * NX + ix ) * 4 + comp ] = v;
					if ( iz === NZ - 1 ) data[ ( ( ( layer + 1 ) * NY + iy ) * NX + ix ) * 4 + comp ] = v;
				}
			}
		}
		this.atlasTex.needsUpdate = true;

	}

	// Video → per-cell average colours on the GPU, read back asynchronously so the CPU never
	// stalls (a canvas getImageData here costs ~70 ms/frame on some machines).
	_setupSampler() {

		const LX = this.cellsX, LY = this.cellsY, TX = 24, TY = 16;
		this._sampleTarget = new THREE.WebGLRenderTarget( LX, LY, { type: THREE.FloatType, depthBuffer: false } );
		this._sampleScene = new THREE.Scene();
		this._sampleCam = new THREE.OrthographicCamera( - 1, 1, 1, - 1, 0, 1 );
		this._sampleScene.add( new THREE.Mesh( new THREE.PlaneGeometry( 2, 2 ), new THREE.ShaderMaterial( {
			uniforms: { map: { value: this.videoTexture } },
			vertexShader: /* glsl */`void main() { gl_Position = vec4( position.xy, 0.0, 1.0 ); }`,
			fragmentShader: /* glsl */`
				uniform sampler2D map;
				void main() {
					vec2 cell = floor( gl_FragCoord.xy );
					vec2 cellSize = 1.0 / vec2( ${LX}.0, ${LY}.0 );
					vec3 sum = vec3( 0.0 );
					for ( int y = 0; y < ${TY}; y ++ ) for ( int x = 0; x < ${TX}; x ++ ) {
						vec2 uv = ( cell + ( vec2( x, y ) + 0.5 ) / vec2( ${TX}.0, ${TY}.0 ) ) * cellSize;
						sum += textureLod( map, uv, 0.0 ).rgb;
					}
					gl_FragColor = vec4( sum / float( ${TX * TY} ), 1.0 );
				}`,
		} ) ) );
		this._samplePixels = new Float32Array( LX * LY * 4 );
		this._sampling = false;

	}

	_sampleVideo() {

		const video = this.videoTexture.image;
		if ( ! video || video.readyState < 2 || this._sampling ) return;
		const r = this.renderer, LX = this.cellsX, LY = this.cellsY;
		const prev = r.getRenderTarget();
		r.setRenderTarget( this._sampleTarget );
		r.render( this._sampleScene, this._sampleCam );
		r.setRenderTarget( prev );
		this._sampling = true;
		r.readRenderTargetPixelsAsync( this._sampleTarget, 0, 0, LX, LY, this._samplePixels ).then( () => {
			const px = this._samplePixels;
			for ( let row = 0; row < LY; row ++ ) {
				const cy = LY - 1 - row; // render-target rows start at the bottom of the video
				for ( let cx = 0; cx < LX; cx ++ ) {
					const i = ( row * LX + cx ) * 4;
					this._cellTargets[ cy * LX + cx ].setRGB( px[ i ], px[ i + 1 ], px[ i + 2 ] );
				}
			}
		} ).catch( () => {} ).finally( () => this._sampling = false );

	}

}

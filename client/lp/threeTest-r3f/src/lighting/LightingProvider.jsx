import { createContext, useContext, useEffect, useLayoutEffect, useMemo } from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import { VideoLighting } from './VideoLighting.js';
import { useStore } from '../store.js';
import { videoTexture } from '../video.js';
import { ROOM, SW, SH, SCY, SCREEN_Z, LX, LY, PROBE_RES } from '../constants.js';

const LightingContext = createContext( null );

/** The VideoLighting engine (e.g. for reading cellColors). */
export const useLighting = () => useContext( LightingContext );

/** Register a mesh as a shadow caster for the baked screen-light shadows. */
export function useOccluder( ref, type = 'box', shrink = 1 ) {

	const lighting = useLighting();
	useEffect( () => {
		const entry = { ref, type, shrink };
		lighting.occluders.add( entry );
		return () => lighting.occluders.delete( entry );
	}, [ lighting, ref, type, shrink ] );

}

/** Hide an object while probes are captured (emissive things whose light is already modelled). */
export function useBakeHidden( ref ) {

	const lighting = useLighting();
	useEffect( () => {
		lighting.bakeHidden.add( ref );
		return () => lighting.bakeHidden.delete( ref );
	}, [ lighting, ref ] );

}

/**
 * Owns the lighting engine and the frame's render.
 *
 * Ordering guarantees:
 *  - children's effects run before ours, so every occluder / bake-hidden mesh is registered
 *    by the time the bake starts;
 *  - materials are patched in a layout effect, i.e. before R3F's first frame compiles them,
 *    and re-checked every frame (cheap) so remounted meshes (HMR) are patched too;
 *  - this useFrame has priority 1, which makes R3F skip its own render: we render after all
 *    priority-0 callbacks (player, podium UI) have run, and not at all while baking.
 */
export function LightingProvider( { children } ) {

	const gl = useThree( ( s ) => s.gl );
	const scene = useThree( ( s ) => s.scene );

	const lighting = useMemo( () => new VideoLighting( gl, videoTexture, {
		room: ROOM,
		screen: { center: new THREE.Vector3( 0, SCY, SCREEN_Z ), width: SW, height: SH },
		cellsX: LX, cellsY: LY, probeRes: PROBE_RES,
	} ), [ gl ] );

	useLayoutEffect( () => lighting.patchScene( scene ), [ lighting, scene ] );

	// first bake, and a re-bake whenever the bounce count changes
	const bounces = useStore( ( s ) => s.settings.bakeBounces );
	useEffect( () => {
		let cancelled = false;
		useStore.setState( { bake: { stage: 'Preparing', progress: 0 } } );
		lighting.bake( scene, {
			bounces,
			onStatus: ( status ) => ! cancelled && useStore.setState( { bake: status } ),
		} ).then( () => ! cancelled && useStore.setState( { bake: null } ) );
		return () => { cancelled = true; };
	}, [ lighting, scene, bounces ] );

	useFrame( ( state, dt ) => {
		const { settings } = useStore.getState();
		state.gl.toneMappingExposure = settings.exposure;
		lighting.patchScene( state.scene );
		lighting.update( Math.min( dt, 0.1 ), settings );
		if ( ! lighting.baking ) state.gl.render( state.scene, state.camera );
	}, 1 );

	return (
		<LightingContext.Provider value={lighting}>
			<primitive object={lighting.probes} />
			<primitive object={lighting.probeHelper} />
			<primitive object={lighting.ambient} />
			{children}
		</LightingContext.Provider>
	);

}

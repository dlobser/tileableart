import { useEffect, useMemo, useRef } from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import { PointerLockControls } from '@react-three/drei';
import { useStore } from '../store.js';
import { seek, togglePlay } from '../video.js';
import { BENCH, D, EYE, OBSTACLES, SCY, W, WALL_Z } from '../constants.js';
import { hitTest } from './tabletUI.js';
import { sceneRefs } from './sceneRefs.js';

const PAD = 0.28; // player radius
// standing; sitting on the bench (slide along it only); sitting on the floor (scoot slowly)
const POSE = {
	stand: { eye: EYE, speed: 2.0, fast: 4.0 },
	bench: { eye: BENCH.seat + 0.72, speed: 0.8, fast: 0.8 },
	floor: { eye: 0.78, speed: 0.6, fast: 0.9 },
};
const BENCH_X = [ BENCH.x - BENCH.hw + 0.25, BENCH.x + BENCH.hw - 0.25 ];

const nearBench = ( p ) => Math.abs( p.x - BENCH.x ) < BENCH.hw + 0.2 && Math.abs( p.z - BENCH.z ) < BENCH.hd + PAD + 0.6;

export const START_POSITION = [ 0, EYE, 2.3 ]; // just in front of the bench

/**
 * First-person controller: pointer-lock look, WASD movement with simple XZ collision,
 * sit/stand on C, and aiming the centre dot at the podium tablet to click its buttons.
 * Everything per-frame lives in refs; only the hint / hover / lock flags go to the store.
 */
export function Player() {

	const camera = useThree( ( s ) => s.camera );
	const controls = useRef();
	const keys = useMemo( () => new Set(), [] );
	const state = useMemo( () => ( { pose: 'stand', velocity: new THREE.Vector3(), hit: null } ), [] );
	const raycaster = useMemo( () => Object.assign( new THREE.Raycaster(), { far: 3 } ), [] );

	useEffect( () => {
		camera.position.set( ...START_POSITION );
		camera.lookAt( 0, SCY, WALL_Z );
	}, [ camera ] );

	useEffect( () => {
		const locked = () => controls.current?.isLocked;
		const toggleSit = () => {
			const p = camera.position;
			if ( state.pose === 'stand' ) {
				if ( nearBench( p ) ) {
					state.pose = 'bench';
					p.x = THREE.MathUtils.clamp( p.x, ...BENCH_X );
					p.z = BENCH.z;
				} else {
					state.pose = 'floor';
				}
			} else {
				if ( state.pose === 'bench' ) { // stand up off whichever side we're facing
					const dir = camera.getWorldDirection( new THREE.Vector3() );
					p.z = BENCH.z + Math.sign( dir.z || - 1 ) * ( BENCH.hd + PAD + 0.05 );
				}
				state.pose = 'stand';
			}
			state.velocity.set( 0, 0, 0 );
		};
		const down = ( e ) => {
			keys.add( e.code );
			if ( e.code === 'KeyP' ) togglePlay();
			if ( e.code === 'KeyC' && locked() ) toggleSit();
		};
		const up = ( e ) => keys.delete( e.code );
		const blur = () => keys.clear();
		const click = ( e ) => {
			if ( ! locked() || e.button !== 0 || ! state.hit ) return;
			if ( state.hit.target === 'play' ) togglePlay();
			else if ( state.hit.target === 'bar' ) seek( state.hit.frac );
		};
		addEventListener( 'keydown', down );
		addEventListener( 'keyup', up );
		addEventListener( 'blur', blur );
		document.addEventListener( 'mousedown', click );
		return () => {
			removeEventListener( 'keydown', down );
			removeEventListener( 'keyup', up );
			removeEventListener( 'blur', blur );
			document.removeEventListener( 'mousedown', click );
		};
	}, [ camera, keys, state ] );

	const center = useMemo( () => new THREE.Vector2(), [] );

	// dev-only handle for automated tests / console poking
	useEffect( () => {
		if ( import.meta.env.DEV ) window.__player = { controls, state, camera, store: useStore, sceneRefs };
	}, [ camera, state ] );

	useFrame( ( _, delta ) => {
		const dt = Math.min( delta, 0.1 );
		const ctl = controls.current;
		const isLocked = !! ctl?.isLocked;
		const P = POSE[ state.pose ];

		// movement
		const speed = keys.has( 'ShiftLeft' ) || keys.has( 'ShiftRight' ) ? P.fast : P.speed;
		const f = ( keys.has( 'KeyW' ) || keys.has( 'ArrowUp' ) ? 1 : 0 ) - ( keys.has( 'KeyS' ) || keys.has( 'ArrowDown' ) ? 1 : 0 );
		const r = ( keys.has( 'KeyD' ) || keys.has( 'ArrowRight' ) ? 1 : 0 ) - ( keys.has( 'KeyA' ) || keys.has( 'ArrowLeft' ) ? 1 : 0 );
		const target = new THREE.Vector3( r, 0, f );
		if ( target.lengthSq() > 0 ) target.normalize().multiplyScalar( speed );
		if ( ! isLocked ) target.set( 0, 0, 0 );
		state.velocity.lerp( target, 1 - Math.exp( - dt * 10 ) );
		if ( ctl ) {
			ctl.moveForward( state.velocity.z * dt );
			ctl.moveRight( state.velocity.x * dt );
		}

		const p = camera.position;
		p.y += ( P.eye - p.y ) * ( 1 - Math.exp( - dt * 8 ) ); // ease between standing / sitting heights
		if ( state.pose === 'bench' ) {
			p.z = BENCH.z;
			p.x = THREE.MathUtils.clamp( p.x, ...BENCH_X );
		} else {
			p.x = THREE.MathUtils.clamp( p.x, - W / 2 + PAD, W / 2 - PAD );
			p.z = THREE.MathUtils.clamp( p.z, - D / 2 + PAD, D / 2 - PAD );
			for ( const o of OBSTACLES ) {
				const dx = p.x - o.x, dz = p.z - o.z;
				const px = o.hw + PAD - Math.abs( dx ), pz = o.hd + PAD - Math.abs( dz );
				if ( px > 0 && pz > 0 ) {
					if ( px < pz ) p.x += Math.sign( dx ) * px; else p.z += Math.sign( dz ) * pz;
				}
			}
		}

		// what the centre dot is on
		state.hit = null;
		if ( isLocked && sceneRefs.tablet ) {
			camera.updateMatrixWorld();
			raycaster.setFromCamera( center, camera );
			const hit = raycaster.intersectObject( sceneRefs.tablet, false )[ 0 ];
			if ( hit ) state.hit = hitTest( hit.uv );
		}

		// publish only when something changed (no per-frame React renders)
		const hover = state.hit ? state.hit.target : null;
		let hint;
		if ( state.pose === 'stand' ) hint = nearBench( p ) ? 'Press C to sit on the bench' : 'C to sit on the floor';
		else hint = state.pose === 'bench' ? 'C to stand up · A/D slide along the bench' : 'C to stand up';
		const s = useStore.getState();
		if ( s.hover !== hover || s.hint !== hint ) useStore.setState( { hover, hint } );
	} );

	return (
		<PointerLockControls
			ref={controls}
			selector="#overlay"
			onLock={() => useStore.setState( { locked: true } )}
			onUnlock={() => useStore.setState( { locked: false } )}
		/>
	);

}

import { useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import { useStore } from '../store.js';

/*
 * Dynamic resolution: drop the render scale while frames are slow, creep back up when there
 * is headroom. The frame is GPU-bound, so this is what keeps weaker GPUs smooth. The scale
 * goes through the store into <Canvas dpr>, so it changes at most every half second.
 */
export function AutoScale( { min = 0.5 } ) {

	const s = useRef( { dtAvg: 1 / 60, good: 0, settle: 1 } ).current;

	useFrame( ( _, dt ) => {
		const { settings, maxScale, bake, setSetting } = useStore.getState();
		if ( bake ) return; // bake frames say nothing about render cost
		s.dtAvg += ( dt - s.dtAvg ) * 0.1;
		s.settle -= dt;
		if ( ! settings.autoScale || s.settle > 0 ) return;
		let scale = settings.renderScale;
		if ( s.dtAvg > 1 / 50 && scale > min ) { scale = Math.max( min, scale * 0.85 ); s.good = 0; }
		else if ( s.dtAvg < 1 / 57 ) { s.good += dt; if ( s.good > 6 && scale < maxScale ) { scale = Math.min( maxScale, scale + 0.05 ); s.good = 0; } }
		else s.good = 0;
		if ( scale !== settings.renderScale ) {
			setSetting( 'renderScale', scale );
			s.settle = 0.5;
		}
	} );

	return null;

}

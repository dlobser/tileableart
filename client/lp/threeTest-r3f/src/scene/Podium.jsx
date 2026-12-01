import { useEffect, useMemo, useRef } from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import { RoundedBox } from '@react-three/drei';
import { useMaterials } from './materials.jsx';
import { useBakeHidden, useLighting, useOccluder } from '../lighting/LightingProvider.jsx';
import { useStore } from '../store.js';
import { video } from '../video.js';
import { LX, PODIUM } from '../constants.js';
import { drawTablet, UI_W, UI_H } from './tabletUI.js';
import { sceneRefs } from './sceneRefs.js';

function Tablet() {

	const lighting = useLighting();
	const maxAniso = useThree( ( s ) => s.gl.capabilities.getMaxAnisotropy() );
	const ref = useRef();
	useBakeHidden( ref ); // emissive UI
	useEffect( () => { sceneRefs.tablet = ref.current; return () => { sceneRefs.tablet = null; }; }, [] );

	const { ctx, texture } = useMemo( () => {
		const canvas = document.createElement( 'canvas' );
		canvas.width = UI_W; canvas.height = UI_H;
		const texture = new THREE.CanvasTexture( canvas );
		texture.colorSpace = THREE.SRGBColorSpace;
		texture.anisotropy = maxAniso;
		return { ctx: canvas.getContext( '2d' ), texture };
	}, [ maxAniso ] );

	// redraw at 30 Hz, reading state without re-rendering React
	const frame = useRef( 0 );
	useFrame( () => {
		if ( ( frame.current ++ & 1 ) !== 0 ) return;
		const { hover, video: v } = useStore.getState();
		drawTablet( ctx, { video, name: v.name, hover, cellColors: lighting.cellColors, cellsX: LX } );
		texture.needsUpdate = true;
	} );

	return (
		<mesh ref={ref} rotation-x={- Math.PI / 2} position-y={0.0345}>
			<planeGeometry args={[ 0.52, 0.325 ]} />
			<meshBasicMaterial map={texture} toneMapped={false} />
		</mesh>
	);

}

export function Podium() {

	const m = useMaterials();
	const { w, d, h, tilt } = PODIUM;
	const base = useRef(), body = useRef(), slab = useRef();
	useOccluder( base );
	useOccluder( body );
	useOccluder( slab );

	return (
		<group position={[ PODIUM.x, 0, PODIUM.z ]}>
			<RoundedBox ref={base} args={[ w + 0.1, 0.05, d + 0.1 ]} radius={0.012} smoothness={3} position-y={0.025} material={m.podium} />
			<RoundedBox ref={body} args={[ w, h, d ]} radius={0.025} smoothness={4} position-y={0.05 + h / 2} material={m.podium} />
			{/* walnut stripe on the user side */}
			<mesh material={m.walnut} position={[ 0, 0.05 + h / 2, d / 2 + 0.002 ]}>
				<boxGeometry args={[ 0.04, h * 0.8, 0.005 ]} />
			</mesh>
			{/* slanted top, user-side (+z) edge lower so the screen faces the user */}
			<group position-y={0.05 + h + 0.03} rotation-x={tilt}>
				<RoundedBox ref={slab} args={[ w + 0.08, 0.04, d + 0.12 ]} radius={0.012} smoothness={3} material={m.walnut} />
				<RoundedBox args={[ 0.56, 0.014, 0.37 ]} radius={0.006} smoothness={3} position-y={0.027} material={m.bezel} />
				<Tablet />
			</group>
		</group>
	);

}

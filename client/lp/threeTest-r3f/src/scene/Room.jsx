import { useMemo } from 'react';
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { useMaterials } from './materials.jsx';
import { W, H, D } from '../constants.js';

// Plane with UVs scaled so a texture tiles every `repeat` metres, placed in world space.
function plane( w, h, pos, rot, repeat ) {

	const g = new THREE.PlaneGeometry( w, h );
	if ( repeat ) {
		const uv = g.attributes.uv;
		for ( let i = 0; i < uv.count; i ++ ) uv.setXY( i, uv.getX( i ) * w / repeat, uv.getY( i ) * h / repeat );
	}
	return g.applyMatrix4( new THREE.Matrix4().compose( new THREE.Vector3( ...pos ), new THREE.Quaternion().setFromEuler( new THREE.Euler( ...rot ) ), new THREE.Vector3( 1, 1, 1 ) ) );

}

const box = ( w, h, d, x, y, z ) => new THREE.BoxGeometry( w, h, d ).translate( x, y, z );

export function Room() {

	const m = useMaterials();

	// merged geometry = fewer draw calls, which matters for the probe bake (6 renders per probe)
	const { walls, baseboards } = useMemo( () => {
		const BB = 0.12, BT = 0.018;
		return {
			walls: mergeGeometries( [
				plane( W, H, [ 0, H / 2, - D / 2 ], [ 0, 0, 0 ], 2.5 ),
				plane( W, H, [ 0, H / 2, D / 2 ], [ 0, Math.PI, 0 ], 2.5 ),
				plane( D, H, [ - W / 2, H / 2, 0 ], [ 0, Math.PI / 2, 0 ], 2.5 ),
				plane( D, H, [ W / 2, H / 2, 0 ], [ 0, - Math.PI / 2, 0 ], 2.5 ),
			] ),
			baseboards: mergeGeometries( [
				box( W, BB, BT, 0, BB / 2, - D / 2 + BT / 2 ),
				box( W, BB, BT, 0, BB / 2, D / 2 - BT / 2 ),
				box( BT, BB, D, - W / 2 + BT / 2, BB / 2, 0 ),
				box( BT, BB, D, W / 2 - BT / 2, BB / 2, 0 ),
			] ),
		};
	}, [] );

	return (
		<group>
			<mesh material={m.floor} rotation-x={- Math.PI / 2}>
				<planeGeometry args={[ W, D ]} />
			</mesh>
			<mesh material={m.ceiling} position-y={H} rotation-x={Math.PI / 2}>
				<planeGeometry args={[ W, D ]} />
			</mesh>
			<mesh material={m.wall} geometry={walls} />
			<mesh material={m.trim} geometry={baseboards} />
		</group>
	);

}

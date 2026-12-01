import { useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import { RoundedBox } from '@react-three/drei';
import { useMaterials } from './materials.jsx';
import { useOccluder } from '../lighting/LightingProvider.jsx';
import { BENCH, PLINTHS } from '../constants.js';

function Plinth( { x, z, children } ) {

	const m = useMaterials();
	const ref = useRef();
	useOccluder( ref );
	return (
		<group>
			<RoundedBox ref={ref} args={[ 0.5, 1.0, 0.5 ]} radius={0.015} smoothness={3} position={[ x, 0.5, z ]} material={m.white} />
			<group position={[ x, 1.32, z ]}>{children}</group>
		</group>
	);

}

function Sphere() {

	const m = useMaterials();
	const ref = useRef();
	useOccluder( ref, 'sphere' );
	return (
		<mesh ref={ref} material={m.glaze}>
			<sphereGeometry args={[ 0.3, 64, 32 ]} />
		</mesh>
	);

}

function Knot() {

	const m = useMaterials();
	const ref = useRef();
	useOccluder( ref, 'sphere', 0.85 ); // rough proxy; the baked shadow doesn't rotate with it
	useFrame( ( _, dt ) => { ref.current.rotation.y += dt * 0.3; } );
	return (
		<mesh ref={ref} material={m.glaze}>
			<torusKnotGeometry args={[ 0.17, 0.06, 200, 24 ]} />
		</mesh>
	);

}

function Bench() {

	const m = useMaterials();
	const ref = useRef();
	useOccluder( ref );
	return (
		<RoundedBox ref={ref} args={[ BENCH.hw * 2, BENCH.seat, BENCH.hd * 2 ]} radius={0.05} smoothness={4}
			position={[ BENCH.x, BENCH.seat / 2, BENCH.z ]} material={m.fabric} />
	);

}

export function Decor() {

	return (
		<group>
			<Plinth {...PLINTHS[ 0 ]}><Sphere /></Plinth>
			<Plinth {...PLINTHS[ 1 ]}><Knot /></Plinth>
			<Bench />
		</group>
	);

}

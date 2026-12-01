import * as THREE from 'three';

export const W = 10, H = 3.6, D = 12;                 // room size (m)
export const SW = 5.6, SH = SW * 9 / 16, SCY = 1.95;  // screen size and centre height
export const WALL_Z = - D / 2;
export const SCREEN_Z = WALL_Z + 0.061;
export const LX = 4, LY = 3;                          // screen cells driving GI and shadows
export const PROBE_RES = [ 6, 3, 7 ];
export const EYE = 1.65;

export const ROOM = new THREE.Box3( new THREE.Vector3( - W / 2, 0, - D / 2 ), new THREE.Vector3( W / 2, H, D / 2 ) );

export const PODIUM = { x: 0, z: - 2.0, w: 0.8, d: 0.46, h: 1.02, tilt: 0.32 };
export const BENCH = { x: 0, z: 3.4, hw: 1.2, hd: 0.275, seat: 0.42 };
export const PLINTHS = [ { x: - 3.4, z: - 1.2 }, { x: 3.4, z: - 1.2 } ];

// XZ collision boxes (half sizes)
export const OBSTACLES = [
	{ x: PODIUM.x, z: PODIUM.z, hw: PODIUM.w / 2 + 0.05, hd: PODIUM.d / 2 + 0.06 },
	...PLINTHS.map( ( p ) => ( { x: p.x, z: p.z, hw: 0.25, hd: 0.25 } ) ),
	{ x: BENCH.x, z: BENCH.z, hw: BENCH.hw, hd: BENCH.hd },
];

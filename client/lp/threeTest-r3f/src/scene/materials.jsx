import { createContext, useContext, useMemo } from 'react';
import * as THREE from 'three';
import { useThree } from '@react-three/fiber';
import { useTexture } from '@react-three/drei';
import { W, D } from '../constants.js';

const MaterialsContext = createContext( null );
export const useMaterials = () => useContext( MaterialsContext );

// Soft plaster noise for the walls (roughness + micro bump).
function plasterTexture( size = 512 ) {

	const c = document.createElement( 'canvas' );
	c.width = c.height = size;
	const g = c.getContext( '2d' );
	g.fillStyle = 'rgb(215,215,215)';
	g.fillRect( 0, 0, size, size );
	for ( let i = 0; i < 9000; i ++ ) {
		const v = 190 + Math.random() * 55 | 0;
		g.fillStyle = `rgba(${v},${v},${v},0.18)`;
		const r = 1 + Math.random() * 6;
		const x = Math.random() * size, y = Math.random() * size;
		for ( const ox of [ - size, 0, size ] ) for ( const oy of [ - size, 0, size ] ) { // wrap so it tiles
			g.beginPath(); g.arc( x + ox, y + oy, r, 0, Math.PI * 2 ); g.fill();
		}
	}
	const t = new THREE.CanvasTexture( c );
	t.wrapS = t.wrapT = THREE.RepeatWrapping;
	return t;

}

/**
 * Creates every material once (memoised) so React re-renders can never rebuild them;
 * a rebuilt material would recompile its shader and need re-patching by the lighting.
 */
export function MaterialsProvider( { children } ) {

	const maxAniso = useThree( ( s ) => s.gl.capabilities.getMaxAnisotropy() );
	const wood = useTexture( {
		map: import.meta.env.BASE_URL + 'textures/hardwood2_diffuse.jpg',
		roughnessMap: import.meta.env.BASE_URL + 'textures/hardwood2_roughness.jpg',
		bumpMap: import.meta.env.BASE_URL + 'textures/hardwood2_bump.jpg',
	} );

	const materials = useMemo( () => {

		for ( const [ key, t ] of Object.entries( wood ) ) {
			t.wrapS = t.wrapT = THREE.RepeatWrapping;
			t.repeat.set( W / 4, D / 2 );
			t.anisotropy = maxAniso;
			t.colorSpace = key === 'map' ? THREE.SRGBColorSpace : THREE.NoColorSpace;
			t.needsUpdate = true;
		}
		const plaster = plasterTexture();
		plaster.anisotropy = maxAniso;

		const floor = new THREE.MeshStandardMaterial( {
			...wood,
			bumpScale: 0.6,
			roughness: 0.55, // semi-shiny: scales the roughness map
		} );
		floor.userData.tlFloor = true; // uses the high-res floor shadow map

		return {
			floor,
			wall: new THREE.MeshStandardMaterial( {
				color: 0xdcd8d0,
				roughness: 0.8, // × plaster map (~0.85) → ~0.68: matte with a soft eggshell sheen
				roughnessMap: plaster,
				bumpMap: plaster,
				bumpScale: 0.15,
			} ),
			ceiling: new THREE.MeshStandardMaterial( { color: 0xf3f1ec, roughness: 0.95 } ),
			trim: new THREE.MeshStandardMaterial( { color: 0xf0eee9, roughness: 0.4 } ),
			bezel: new THREE.MeshStandardMaterial( { color: 0x0b0b0c, roughness: 0.3 } ),
			podium: new THREE.MeshStandardMaterial( { color: 0x26282c, roughness: 0.5 } ),
			walnut: new THREE.MeshStandardMaterial( { color: 0x4a2f1d, roughness: 0.35 } ),
			white: new THREE.MeshStandardMaterial( { color: 0xf2f2f2, roughness: 0.75 } ),
			glaze: new THREE.MeshStandardMaterial( { color: 0xffffff, roughness: 0.18 } ),
			fabric: new THREE.MeshStandardMaterial( { color: 0x8a8d94, roughness: 0.95 } ),
		};

	}, [ wood, maxAniso ] );

	return <MaterialsContext.Provider value={materials}>{children}</MaterialsContext.Provider>;

}

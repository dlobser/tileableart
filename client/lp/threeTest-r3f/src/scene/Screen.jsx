import { useRef } from 'react';
import { useMaterials } from './materials.jsx';
import { useBakeHidden } from '../lighting/LightingProvider.jsx';
import { videoTexture } from '../video.js';
import { SW, SH, SCY, WALL_Z, SCREEN_Z } from '../constants.js';

export function Screen() {

	const m = useMaterials();
	const screen = useRef();
	useBakeHidden( screen ); // its light is delivered by the screen light; capturing it would double count

	return (
		<group>
			<mesh material={m.bezel} position={[ 0, SCY, WALL_Z + 0.03 ]}>
				<boxGeometry args={[ SW + 0.14, SH + 0.14, 0.06 ]} />
			</mesh>
			<mesh ref={screen} position={[ 0, SCY, SCREEN_Z ]}>
				<planeGeometry args={[ SW, SH ]} />
				<meshBasicMaterial map={videoTexture} toneMapped={false} />
			</mesh>
		</group>
	);

}

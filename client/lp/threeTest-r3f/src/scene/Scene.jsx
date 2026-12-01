import { Stats } from '@react-three/drei';
import { MaterialsProvider } from './materials.jsx';
import { LightingProvider } from '../lighting/LightingProvider.jsx';
import { Room } from './Room.jsx';
import { Screen } from './Screen.jsx';
import { Podium } from './Podium.jsx';
import { Decor } from './Decor.jsx';
import { Player } from './Player.jsx';
import { AutoScale } from './AutoScale.jsx';

/*
 * Everything inside <LightingProvider> is lit by the video and baked into its shadows / GI.
 * The provider bakes once all of these have mounted, so adding a component here (and
 * registering its casters with useOccluder) is all it takes to include it in the bake.
 */
export function Scene() {

	return (
		<>
			<color attach="background" args={[ 'black' ]} />
			<MaterialsProvider>
				<LightingProvider>
					<Room />
					<Screen />
					<Podium />
					<Decor />
				</LightingProvider>
			</MaterialsProvider>
			<Player />
			<AutoScale />
			<Stats />
		</>
	);

}

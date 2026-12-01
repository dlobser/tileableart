import { Suspense } from 'react';
import * as THREE from 'three';
import { Canvas } from '@react-three/fiber';
import { useStore } from './store.js';
import { Scene } from './scene/Scene.jsx';
import { START_POSITION } from './scene/Player.jsx';
import { Overlay } from './ui/Overlay.jsx';
import { Crosshair, DropZone, Hint } from './ui/Hud.jsx';
import { SettingsPanel } from './ui/SettingsPanel.jsx';

function onCreated( { gl } ) {

	gl.toneMapping = THREE.NeutralToneMapping; // R3F defaults to ACES; Neutral keeps hues honest
	const ctx = gl.getContext();
	const info = ctx.getExtension( 'WEBGL_debug_renderer_info' );
	const raw = info ? ctx.getParameter( info.UNMASKED_RENDERER_WEBGL ) : 'unknown';
	useStore.setState( { gpu: {
		name: raw.replace( /^ANGLE \((.*?),\s*(.*?) \(0x.*$/, '$2' ),
		integrated: /intel|uhd|iris/i.test( raw ),
	} } );

}

export function App() {

	const dpr = useStore( ( s ) => s.settings.renderScale );

	return (
		<>
			<Canvas
				dpr={dpr}
				gl={{ antialias: true, powerPreference: 'high-performance' }}
				camera={{ fov: 65, near: 0.03, far: 60, position: START_POSITION }}
				onCreated={onCreated}
			>
				<Suspense fallback={null}>
					<Scene />
				</Suspense>
			</Canvas>
			<Crosshair />
			<Hint />
			<Overlay />
			<SettingsPanel />
			<DropZone />
		</>
	);

}

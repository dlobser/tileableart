import { useRef, useState } from 'react';
import { useStore } from '../store.js';
import { loadVideoFile, togglePlay } from '../video.js';

function Slider( { k, label, min, max, step, onUser } ) {

	const value = useStore( ( s ) => s.settings[ k ] );
	const setSetting = useStore( ( s ) => s.setSetting );
	return (
		<label className="row">
			<span>{label}</span>
			<input type="range" min={min} max={max} step={step} value={value}
				onChange={( e ) => { onUser?.(); setSetting( k, parseFloat( e.target.value ) ); }} />
			<output>{Number( value ).toFixed( step < 1 ? 2 : 0 )}</output>
		</label>
	);

}

function Toggle( { k, label } ) {

	const value = useStore( ( s ) => s.settings[ k ] );
	const setSetting = useStore( ( s ) => s.setSetting );
	return (
		<label className="row">
			<span>{label}</span>
			<input type="checkbox" checked={value} onChange={( e ) => setSetting( k, e.target.checked )} />
		</label>
	);

}

/** Lighting / video settings (replaces lil-gui). Collapsed by default. */
export function SettingsPanel() {

	const [ open, setOpen ] = useState( false );
	const maxScale = useStore( ( s ) => s.maxScale );
	const paused = useStore( ( s ) => s.video.paused );
	const setSetting = useStore( ( s ) => s.setSetting );
	const file = useRef();

	return (
		<div id="settings">
			<button className="title" onClick={() => setOpen( ! open )}>{open ? '▾' : '▸'} Lighting</button>
			{open && (
				<div className="body">
					<Slider k="lightIntensity" label="screen light" min={0} max={20} step={0.1} />
					<Slider k="giStrength" label="bounce strength" min={0} max={1.3} step={0.01} />
					<Toggle k="gi" label="GI (probes)" />
					<Toggle k="shadows" label="soft shadows" />
					<Slider k="ambient" label="ambient" min={0} max={0.3} step={0.005} />
					<Slider k="exposure" label="exposure" min={0.2} max={3} step={0.01} />
					<Slider k="smoothing" label="light smoothing (s)" min={0} max={0.5} step={0.01} />
					<Slider k="bakeBounces" label="bounces (re-bake)" min={0} max={8} step={1} />
					<Toggle k="showProbes" label="show probes" />
					<Slider k="renderScale" label="render scale" min={0.4} max={maxScale} step={0.05} onUser={() => setSetting( 'autoScale', false )} />
					<Toggle k="autoScale" label="auto render scale" />
					<div className="buttons">
						<button onClick={togglePlay}>{paused ? 'play' : 'pause'}</button>
						<button onClick={() => file.current.click()}>load video file…</button>
						<input ref={file} type="file" accept="video/*" hidden onChange={( e ) => loadVideoFile( e.target.files[ 0 ] )} />
					</div>
				</div>
			)}
		</div>
	);

}

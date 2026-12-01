import { useStore } from '../store.js';
import { video } from '../video.js';

/*
 * Start card. Always mounted (hidden by CSS while the pointer is locked), because the
 * pointer-lock controls attach their click-to-lock listener to #overlay once.
 */
export function Overlay() {

	const locked = useStore( ( s ) => s.locked );
	const bake = useStore( ( s ) => s.bake );
	const gpu = useStore( ( s ) => s.gpu );

	const startVideo = () => {
		if ( video.paused && video.currentTime === 0 ) video.play().catch( () => {} );
	};

	return (
		<div id="overlay" className={locked ? 'hidden' : ''} onClick={startVideo}>
			<div className="card">
				<h1>Video GI room</h1>
				<div>Click to look around</div>
				<div><kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> move · <kbd>Shift</kbd> walk faster · mouse look</div>
				<div>Aim the dot at the podium screen and click to play or pause, or click the bar to seek</div>
				<div><kbd>C</kbd> sit / stand (on the bench when you are next to it) · <kbd>P</kbd> play/pause · <kbd>Esc</kbd> release the mouse</div>
				<p className="muted">Drop any video file on the window to play it instead.</p>
				{bake && (
					<div className="bake">
						<div className="muted">{bake.stage}… {Math.round( bake.progress * 100 )}%</div>
						<div className="bar"><div style={{ width: `${bake.progress * 100}%` }} /></div>
					</div>
				)}
				{gpu.name && <div className="muted">GPU: {gpu.name}</div>}
				{gpu.integrated && (
					<div className="warn">
						<b>Running on integrated graphics.</b> For full speed, set your browser to “High performance” in
						Windows Settings → System → Display → Graphics, then restart it.
					</div>
				)}
			</div>
		</div>
	);

}

import { useEffect, useState } from 'react';
import { useStore } from '../store.js';
import { loadVideoFile } from '../video.js';

export function Crosshair() {

	const hot = useStore( ( s ) => !! s.hover );
	const locked = useStore( ( s ) => s.locked );
	return locked ? <div id="crosshair" className={hot ? 'hot' : ''} /> : null;

}

export function Hint() {

	const hint = useStore( ( s ) => s.hint );
	const locked = useStore( ( s ) => s.locked );
	return locked && hint ? <div id="hint">{hint}</div> : null;

}

/** Drop a video file anywhere on the window to play it. */
export function DropZone() {

	const [ dragging, setDragging ] = useState( false );
	useEffect( () => {
		const over = ( e ) => { e.preventDefault(); setDragging( true ); };
		const leave = () => setDragging( false );
		const drop = ( e ) => { e.preventDefault(); setDragging( false ); loadVideoFile( e.dataTransfer.files[ 0 ] ); };
		addEventListener( 'dragover', over );
		addEventListener( 'dragleave', leave );
		addEventListener( 'drop', drop );
		return () => {
			removeEventListener( 'dragover', over );
			removeEventListener( 'dragleave', leave );
			removeEventListener( 'drop', drop );
		};
	}, [] );
	return dragging ? <div id="drop">Drop video to play</div> : null;

}

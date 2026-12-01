import * as THREE from 'three';
import { useStore } from './store.js';

// One shared <video> + VideoTexture for the whole app.
export const video = document.createElement( 'video' );
video.src = import.meta.env.BASE_URL + 'video/gi_test.mp4';
video.loop = true;
video.muted = true;
video.playsInline = true;
video.crossOrigin = 'anonymous';

export const videoTexture = new THREE.VideoTexture( video );
videoTexture.colorSpace = THREE.SRGBColorSpace;

const publish = () => useStore.setState( ( s ) => ( {
	video: { ...s.video, paused: video.paused, time: video.currentTime, duration: video.duration || 0 },
} ) );
for ( const e of [ 'play', 'pause', 'timeupdate', 'durationchange', 'loadedmetadata', 'seeked' ] ) video.addEventListener( e, publish );

export function togglePlay() {

	if ( video.paused ) video.play().catch( () => {} ); else video.pause();

}

export function seek( fraction ) {

	if ( video.duration ) video.currentTime = fraction * video.duration;

}

export function loadVideoFile( file ) {

	if ( ! file || ! file.type.startsWith( 'video' ) ) return;
	video.src = URL.createObjectURL( file );
	useStore.setState( ( s ) => ( { video: { ...s.video, name: file.name } } ) );
	video.play().catch( () => {} );

}

video.play().catch( () => {} );

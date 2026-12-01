import { create } from 'zustand';

const MAX_SCALE = Math.min( window.devicePixelRatio, 2 );

/*
 * UI-facing state only. Values that change every frame (camera, light colours) never go
 * through here; the engine and the frame loop read settings with useStore.getState().
 */
export const useStore = create( ( set ) => ( {
	settings: {
		lightIntensity: 5,
		giStrength: 1,
		gi: true,
		shadows: true,
		bakeBounces: 3,
		ambient: 0,
		exposure: 1,
		smoothing: 0.05,
		showProbes: false,
		autoScale: true,
		renderScale: MAX_SCALE,
	},
	maxScale: MAX_SCALE,
	setSetting: ( key, value ) => set( ( s ) => ( { settings: { ...s.settings, [ key ]: value } } ) ),

	locked: false,
	bake: { stage: 'Loading', progress: 0 }, // null once baked
	gpu: { name: '', integrated: false },
	hint: '',
	hover: null, // 'play' | 'bar' | null, what the crosshair is on
	video: { paused: true, time: 0, duration: 0, name: 'gi_test.mp4' },
} ) );

export const setState = useStore.setState;

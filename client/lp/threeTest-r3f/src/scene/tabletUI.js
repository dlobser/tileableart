import * as THREE from 'three';

// Layout of the podium's touch screen (canvas pixels).
export const UI_W = 1024, UI_H = 640;
const BTN = { cx: 848, cy: 200, r: 112 };
const THUMB = { x: 32, y: 32, w: 640, h: 360 };
const BAR = { x: 32, y: 452, w: 960, h: 20 };

const fmt = ( t ) => isFinite( t ) ? `${Math.floor( t / 60 )}:${String( Math.floor( t % 60 ) ).padStart( 2, '0' )}` : '0:00';

/** What a hit at tablet uv lands on: { target: 'play' } | { target: 'bar', frac } | null */
export function hitTest( uv ) {

	const x = uv.x * UI_W, y = ( 1 - uv.y ) * UI_H;
	if ( Math.hypot( x - BTN.cx, y - BTN.cy ) < BTN.r ) return { target: 'play' };
	if ( x > THUMB.x && x < THUMB.x + THUMB.w && y > THUMB.y && y < THUMB.y + THUMB.h ) return { target: 'play' };
	if ( x > BAR.x - 10 && x < BAR.x + BAR.w + 10 && y > BAR.y - 30 && y < BAR.y + BAR.h + 30 ) {
		return { target: 'bar', frac: THREE.MathUtils.clamp( ( x - BAR.x ) / BAR.w, 0, 1 ) };
	}
	return null;

}

const _c = new THREE.Color();

/** Draw the tablet UI: live preview, play/pause, light swatches, progress, time, name. */
export function drawTablet( ui, { video, name, hover, cellColors, cellsX } ) {

	const rr = ( x, y, w, h, r ) => { ui.beginPath(); ui.roundRect( x, y, w, h, r ); };

	ui.fillStyle = '#0c0e12';
	ui.fillRect( 0, 0, UI_W, UI_H );

	ui.save();
	rr( THUMB.x, THUMB.y, THUMB.w, THUMB.h, 14 ); ui.clip();
	ui.fillStyle = '#000'; ui.fillRect( THUMB.x, THUMB.y, THUMB.w, THUMB.h );
	if ( video.readyState >= 2 ) ui.drawImage( video, THUMB.x, THUMB.y, THUMB.w, THUMB.h );
	if ( hover === 'play' ) { ui.fillStyle = 'rgba(0,0,0,.25)'; ui.fillRect( THUMB.x, THUMB.y, THUMB.w, THUMB.h ); }
	ui.restore();

	ui.beginPath(); ui.arc( BTN.cx, BTN.cy, BTN.r, 0, Math.PI * 2 );
	ui.fillStyle = hover === 'play' ? '#3d8bff' : '#1d2129'; ui.fill();
	ui.lineWidth = 4; ui.strokeStyle = '#3d8bff'; ui.stroke();
	ui.fillStyle = '#fff';
	if ( video.paused ) {
		ui.beginPath(); ui.moveTo( BTN.cx - 32, BTN.cy - 50 ); ui.lineTo( BTN.cx + 52, BTN.cy ); ui.lineTo( BTN.cx - 32, BTN.cy + 50 ); ui.closePath(); ui.fill();
	} else {
		rr( BTN.cx - 42, BTN.cy - 48, 28, 96, 6 ); ui.fill();
		rr( BTN.cx + 14, BTN.cy - 48, 28, 96, 6 ); ui.fill();
	}
	ui.font = '600 26px system-ui, sans-serif'; ui.textAlign = 'center';
	ui.fillStyle = '#9aa3b2'; ui.fillText( video.paused ? 'PLAY' : 'PAUSE', BTN.cx, BTN.cy + BTN.r + 42 );

	// what the room is being lit with
	const sw = 56, sx = BTN.cx - ( cellsX * sw ) / 2;
	cellColors.forEach( ( col, i ) => {
		_c.copy( col ).convertLinearToSRGB();
		ui.fillStyle = `rgb(${_c.r * 255 | 0},${_c.g * 255 | 0},${_c.b * 255 | 0})`;
		ui.fillRect( sx + ( i % cellsX ) * sw, 362 + Math.floor( i / cellsX ) * 9, sw - 4, 6 );
	} );

	const p = video.duration ? video.currentTime / video.duration : 0;
	rr( BAR.x, BAR.y, BAR.w, BAR.h, BAR.h / 2 ); ui.fillStyle = hover === 'bar' ? '#343a46' : '#262a33'; ui.fill();
	rr( BAR.x, BAR.y, Math.max( BAR.h, BAR.w * p ), BAR.h, BAR.h / 2 ); ui.fillStyle = '#3d8bff'; ui.fill();
	ui.beginPath(); ui.arc( BAR.x + BAR.w * p, BAR.y + BAR.h / 2, hover === 'bar' ? 20 : 15, 0, Math.PI * 2 ); ui.fillStyle = '#fff'; ui.fill();

	ui.textAlign = 'left'; ui.fillStyle = '#e8ebf0'; ui.font = '600 40px system-ui, sans-serif';
	ui.fillText( `${fmt( video.currentTime )} / ${fmt( video.duration )}`, 32, 548 );
	ui.fillStyle = '#7d8696'; ui.font = '28px system-ui, sans-serif';
	ui.fillText( name, 32, 600 );

}

#!/usr/bin/env bash
# Generates public/video/gi_test.mp4: a ~39s loop of abstract shapes/colours
# for exercising the video-driven global illumination.
set -euo pipefail
cd "$(dirname "$0")/.."

W=960; H=540; R=30; D=3
OUT=public/video/gi_test.mp4
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

i=0
seg() { # seg <lavfi graph>
  i=$((i+1))
  ffmpeg -loglevel error -y -f lavfi -i "$1" -t $D -r $R \
    -vf "scale=${W}:${H},format=yuv420p" -c:v libx264 -preset veryfast -crf 18 \
    "$TMP/$(printf %02d $i).mp4"
  echo "file '$(printf %02d $i).mp4'" >> "$TMP/list.txt"
}

BLACK="color=c=black:s=${W}x${H}:r=${R},format=rgb24"

seg "color=c=white:s=${W}x${H}:r=${R}"                                    # 1 full white
seg "color=c=black:s=${W}x${H}:r=${R}"                                    # 2 full black
seg "color=c=red:s=$((W/2))x${H}:r=${R}[a];color=c=0x00ff00:s=$((W/2))x${H}:r=${R}[b];[a][b]hstack"   # 3 red | green
seg "color=c=blue:s=${W}x$((H/2)):r=${R}[a];color=c=0xff8800:s=${W}x$((H/2)):r=${R}[b];[a][b]vstack"  # 4 blue / orange
# 5 red disc sweeping left -> right
seg "${BLACK},geq=r='255*lt(hypot(X-W*(0.1+0.8*T/3),Y-H/2),H*0.3)':g='0':b='0'"
# 6 rotating colour wheel
seg "${BLACK},geq=r='127.5*(1+sin(atan2(Y-H/2,X-W/2)+T*2))':g='127.5*(1+sin(atan2(Y-H/2,X-W/2)+T*2+2.094))':b='127.5*(1+sin(atan2(Y-H/2,X-W/2)+T*2+4.188))'"
# 7 full-frame hue cycle
seg "${BLACK},geq=r='127.5*(1+sin(2*PI*T/3))':g='127.5*(1+sin(2*PI*T/3+2.094))':b='127.5*(1+sin(2*PI*T/3+4.188))'"
# 8 scrolling magenta / cyan bars
seg "${BLACK},geq=r='255*gt(sin(X/60-T*4),0)':g='255*lte(sin(X/60-T*4),0)':b='255'"
# 9 white strobe / breathe
seg "${BLACK},geq=r='255*(0.5+0.5*sin(T*2*PI*0.75-PI/2))':g='255*(0.5+0.5*sin(T*2*PI*0.75-PI/2))':b='255*(0.5+0.5*sin(T*2*PI*0.75-PI/2))'"
# 10 three orbiting RGB blobs
seg "${BLACK},geq=r='255*exp(-(pow(X-W/2-W*0.3*cos(T*2),2)+pow(Y-H/2-H*0.3*sin(T*2),2))/(2*pow(H*0.15,2)))':g='255*exp(-(pow(X-W/2-W*0.3*cos(T*2+2.094),2)+pow(Y-H/2-H*0.3*sin(T*2+2.094),2))/(2*pow(H*0.15,2)))':b='255*exp(-(pow(X-W/2-W*0.3*cos(T*2+4.188),2)+pow(Y-H/2-H*0.3*sin(T*2+4.188),2))/(2*pow(H*0.15,2)))'"
# 11 animated soft gradients
seg "gradients=s=${W}x${H}:r=${R}:c0=0xff0055:c1=0x00ffaa:c2=0x2200ff:c3=0xffee00:nb_colors=4:speed=0.04"
# 12 warm sunset on top, cold teal on bottom, sliding horizon
seg "${BLACK},geq=r='255*lt(Y,H*(0.5+0.35*sin(T*2)))':g='120*lt(Y,H*(0.5+0.35*sin(T*2)))+200*gte(Y,H*(0.5+0.35*sin(T*2)))':b='220*gte(Y,H*(0.5+0.35*sin(T*2)))'"
# 13 mandelbrot zoom
seg "mandelbrot=s=${W}x${H}:r=${R}"

ffmpeg -loglevel error -y -f concat -safe 0 -i "$TMP/list.txt" -c copy -movflags +faststart "$OUT"
echo "wrote $OUT"
ffprobe -v error -show_entries format=duration -of csv=p=0 "$OUT"

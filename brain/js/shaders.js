// GLSL ES 3.00 sources.

const HASH = /* glsl */`
uint pcg(uint v) {
  uint s = v * 747796405u + 2891336453u;
  uint w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}
float u01(inout uint h) { h = pcg(h); return float(h >> 8u) * (1.0 / 16777216.0); }
`;

export const PARTICLE_VS = /* glsl */`#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
precision highp sampler3D;

uniform usampler2D uVox;   // (i,j,k,label) per labelled voxel, sorted by region
uniform sampler3D uInt;    // R8 intensity, LINEAR
uniform sampler3D uNrm;    // RGB8 axis fields, NEAREST
uniform sampler3D uTan;

uniform mat4 uView, uProj;
uniform vec3 uDims, uDirDims;
uniform vec2 uViewportPx;
uniform float uTanHalfFov;
uniform vec2 uDepthRef;    // (view depth of volume centre, bounding radius)
uniform vec2 uClip;        // normalised near/far
uniform vec3 uDof;         // focus, in-focus range, blur
uniform float uGSize;
uniform uint uSeed;
uniform int uShowFocus;

uniform int uRegion, uStart, uCount;
uniform vec3 uColA, uColB;
uniform float uColorMix, uColorVar, uOpacity;
uniform vec2 uWin;         // normalised [0,1] intensity window
uniform float uIDens, uISize, uIOpac;
uniform float uSizeMin, uSizeMax, uStretch, uAngleJit, uPosJit;
uniform int uOrient;       // 0 none, 1 tangent, 2 normal
uniform float uDepthBias;  // view units towards the camera, depth only (lets "both" particles sit on their own surface)
uniform int uLightOn;      // point lights: colour *= ambient + sum colour_i * irradiance_i (light map)
uniform sampler3D uLm;     // RGBA16F light map over the volume box, channel i = light i
uniform float uAmbient;
uniform vec3 uLCol[4];

out vec2 vUV;
out vec4 vCol;
flat out uint vId;
flat out float vSt;
${HASH}
const vec2 CORNERS[4] = vec2[4](vec2(-1.0, -1.0), vec2(1.0, -1.0), vec2(-1.0, 1.0), vec2(1.0, 1.0));

void cull() { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); vUV = vec2(0.0); vCol = vec4(0.0); vId = 0u; vSt = 1.0; }

void main() {
  uint h = pcg(uint(gl_InstanceID) ^ pcg(uSeed * 0x9E3779B9u + uint(uRegion) * 0x85EBCA6Bu));
  uint vi = uint(uStart) + (pcg(h ^ 0x68E31DA4u) % uint(uCount));
  uvec4 v = texelFetch(uVox, ivec2(int(vi & 4095u), int(vi >> 12u)), 0);

  vec3 jit = vec3(u01(h), u01(h), u01(h)) - 0.5;
  vec3 p = vec3(v.xyz) + 0.5 + jit * uPosJit;          // continuous voxel coords
  float I = texture(uInt, p / uDims).r;
  float t = (I - uWin.x) / max(uWin.y - uWin.x, 1e-4);
  if (t < 0.0) { cull(); return; }
  t = min(t, 1.0);
  if (u01(h) > mix(1.0, t, uIDens)) { cull(); return; }

  vec3 wp = vec3(p.x - 0.5 * uDims.x, p.z - 0.5 * uDims.z, -(p.y - 0.5 * uDims.y));
  vec4 vc = uView * vec4(wp, 1.0);
  float depth = -vc.z;
  float nd = (depth - (uDepthRef.x - uDepthRef.y)) / (2.0 * uDepthRef.y);
  if (nd < uClip.x || nd > uClip.y || depth <= 1e-3) { cull(); return; }

  // depth of field: random disc offset growing outside the in-focus slab
  float ex = max(0.0, abs(nd - uDof.x) - 0.5 * uDof.y);
  float da = u01(h) * 6.2831853, dr = sqrt(u01(h));
  vc.xy += vec2(cos(da), sin(da)) * dr * ex * uDof.z * uDepthRef.y;

  float s = mix(uSizeMin, uSizeMax, u01(h)) * uGSize * mix(1.0, t, uISize);

  float st = uStretch;
  vec2 ax;
  float r0 = u01(h);
  if (uOrient == 0) {
    float a0 = r0 * 3.14159265;
    ax = vec2(cos(a0), sin(a0));
  } else {
    ivec3 dc = clamp(ivec3(floor(p * uDirDims / uDims)), ivec3(0), ivec3(uDirDims) - 1);
    vec3 d = (uOrient == 1 ? texelFetch(uTan, dc, 0).rgb : texelFetch(uNrm, dc, 0).rgb) * 2.0 - 1.0;
    vec3 dw = vec3(d.x, d.z, -d.y);
    float dl = length(dw);
    vec3 dv = mat3(uView) * (dl > 1e-4 ? dw / dl : vec3(1.0, 0.0, 0.0));
    float L = length(dv.xy);
    ax = L > 1e-4 ? dv.xy / L : vec2(1.0, 0.0);
    st = 1.0 + (uStretch - 1.0) * clamp(L, 0.0, 1.0);   // foreshortened strokes become round
  }
  float ang = (u01(h) - 0.5) * uAngleJit * 3.14159265;
  float ca = cos(ang), sa = sin(ang);
  ax = vec2(ca * ax.x - sa * ax.y, sa * ax.x + ca * ax.y);
  vec2 pe = vec2(-ax.y, ax.x);
  float sq = sqrt(st);
  float hl = 0.5 * s * sq, hw = 0.5 * s / sq;

  // keep quads >= ~1.5px wide; fold the lost area into alpha (energy conserving)
  float pxPerUnit = uViewportPx.y / (2.0 * uTanHalfFov * depth);
  float minHalf = 0.75 / pxPerUnit;
  float aScale = 1.0;
  if (hl < minHalf) { aScale *= hl / minHalf; hl = minHalf; }
  if (hw < minHalf) { aScale *= hw / minHalf; hw = minHalf; }

  vec3 col = mix(uColA, uColB, clamp(t * uColorMix, 0.0, 1.0));
  vec3 rv = vec3(u01(h), u01(h), u01(h)) - 0.5;
  col = max(col * (1.0 + uColorVar * (rv.x + rv.y + rv.z) * 0.8) + uColorVar * 0.35 * rv, 0.0);
  if (uLightOn == 1) {
    vec4 L = texture(uLm, p / uDims);
    col *= uAmbient + uLCol[0] * L.x + uLCol[1] * L.y + uLCol[2] * L.z + uLCol[3] * L.w;
  }
  if (uShowFocus == 1 && abs(nd - uDof.x) <= 0.5 * max(uDof.y, 0.01)) col = mix(col, vec3(0.2, 1.0, 0.35), 0.75);
  float alpha = clamp(uOpacity * mix(1.0, t, uIOpac) * aScale, 0.0, 1.0);

  vec2 c = CORNERS[gl_VertexID];
  vc.xy += ax * (c.x * hl) + pe * (c.y * hw);
  gl_Position = uProj * vc;
  if (uDepthBias > 0.0) {
    vec4 pb = uProj * vec4(vc.xy, vc.z + uDepthBias, 1.0);
    gl_Position.z = pb.z / pb.w * gl_Position.w;
  }
  vUV = c;
  vCol = vec4(col, alpha);
  vId = h;
  vSt = st;
}
`;

export const PARTICLE_FS = /* glsl */`#version 300 es
precision highp float;
precision highp int;
in vec2 vUV;
in vec4 vCol;
flat in uint vId;
flat in float vSt;
uniform float uSoft, uBrush;
uniform int uMode;       // 0 add, 1 screen, 2 over (stochastic)
uniform uint uSeed;
out vec4 o;
${HASH}
void main() {
  float pw = mix(2.0, 6.0, uBrush);
  vec2 a = abs(vUV);
  float r = pow(pow(a.x, pw) + pow(a.y, pw), 1.0 / pw);
  if (r >= 1.0) discard;
  float e = 1.0 - smoothstep(1.0 - max(uSoft, 1e-3), 1.0, r);
  if (uBrush > 0.0) {
    uint h = vId ^ 0xA511E9B3u;
    float f1 = 2.0 + 5.0 * u01(h), f2 = 5.0 + 9.0 * u01(h);
    float p1 = 6.283 * u01(h), p2 = 6.283 * u01(h);
    // bristle streaks run along the stroke (u), varying across it (v)
    float s = 0.5 + 0.3 * sin(vUV.y * f1 * 3.14159 + p1) + 0.2 * sin(vUV.y * f2 * 3.14159 + p2);
    s = smoothstep(0.15, 0.85, s);
    float tail = 1.0 - 0.45 * smoothstep(-0.2, 1.0, vUV.x * (u01(h) > 0.5 ? 1.0 : -1.0));
    e *= mix(1.0, s * tail * 1.4, uBrush);
  }
  float alpha = clamp(vCol.a * e, 0.0, 1.0);
  if (uMode == 2) {
    uint fh = pcg(uint(gl_FragCoord.x) * 1973u + uint(gl_FragCoord.y) * 9277u + vId * 26699u + uSeed * 0x9E3779B9u);
    if (float(fh >> 8u) * (1.0 / 16777216.0) >= alpha) discard;
    o = vec4(vCol.rgb, 1.0);
  } else {
    o = vec4(vCol.rgb * alpha, alpha);
  }
}
`;

// Opaque isosurfaces (world-space positions/normals from the meshing worker).
export const SURFACE_VS = /* glsl */`#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNrm;
uniform mat4 uView, uProj;
uniform float uOffset;     // displacement along the vertex normal (voxels, + outward)
out vec3 vPos;
out vec3 vN;
out vec3 vW;               // world position (voxel units) and normal, for the point lights
out vec3 vWN;
void main() {
  vW = aPos + aNrm * uOffset;
  vWN = aNrm;
  vec4 vc = uView * vec4(vW, 1.0);
  vPos = vc.xyz;
  vN = mat3(uView) * aNrm;
  gl_Position = uProj * vc;
}
`;

export const SURFACE_FS = /* glsl */`#version 300 es
precision highp float;
precision highp sampler3D;
in vec3 vPos;
in vec3 vN;
in vec3 vW;
in vec3 vWN;
uniform vec3 uCol;
uniform vec2 uDepthRef;    // (view depth of volume centre, bounding radius)
uniform vec2 uClip;        // normalised near/far
uniform float uExposure;
uniform int uLightOn;
uniform sampler3D uLm;     // light map (see lighting.js)
uniform vec3 uDims;
uniform float uAmbient, uHeadlight;
uniform vec3 uLCol[4];
uniform vec4 uLW[4];       // light positions, world voxel units; w = enabled
out vec4 o;
void main() {
  float nd = (-vPos.z - (uDepthRef.x - uDepthRef.y)) / (2.0 * uDepthRef.y);
  if (nd < uClip.x || nd > uClip.y) discard;
  vec3 col;
  if (uLightOn == 1) {
    // point lights: irradiance from the light map sampled ~1.5 voxels off the surface (no self-shadowing),
    // wrapped N.L toward each light; plus an adjustable share of the camera headlight
    vec3 nw = normalize(vWN) * (gl_FrontFacing ? 1.0 : -1.0);
    vec3 q = vW + nw * 1.5;
    vec4 L = texture(uLm, vec3(q.x + 0.5 * uDims.x, -q.z + 0.5 * uDims.y, q.y + 0.5 * uDims.z) / uDims);
    vec3 lit = vec3(uAmbient);
    for (int i = 0; i < 4; i++) {
      if (uLW[i].w < 0.5) continue;
      float wrap = max((dot(nw, normalize(uLW[i].xyz - vW)) + 0.3) / 1.3, 0.0);
      lit += uLCol[i] * L[i] * wrap;
    }
    if (gl_FrontFacing) {
      vec3 n = normalize(vN), l = normalize(-vPos);
      float d = max(dot(n, l), 0.0);
      col = uCol * lit + uHeadlight * (uCol * (0.2 + 0.8 * d) + vec3(0.22) * pow(d, 40.0));
    } else {
      col = uCol * 0.5 * lit + uHeadlight * (uCol * 0.3 + 0.02);
    }
  } else if (gl_FrontFacing) {
    // camera headlight: lambert + ambient + a little specular (half vector = light = view direction)
    vec3 n = normalize(vN), l = normalize(-vPos);
    float d = max(dot(n, l), 0.0);
    col = uCol * (0.2 + 0.8 * d) + vec3(0.22) * pow(d, 40.0);
  } else {
    col = uCol * 0.3 + 0.02;   // inside of a clipped-open surface: darker, flat
  }
  // the display pass multiplies by exposure; surfaces are meant to look the same at any exposure
  o = vec4(col / max(uExposure, 1e-3), 1.0);
}
`;

export const FULLSCREEN_VS = /* glsl */`#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

export const COPY_FS = /* glsl */`#version 300 es
precision highp float;
uniform sampler2D uTex;
out vec4 o;
void main() { o = texelFetch(uTex, ivec2(gl_FragCoord.xy), 0); }
`;

export const DISPLAY_FS = /* glsl */`#version 300 es
precision highp float;
uniform sampler2D uAcc;
uniform float uExposure;
uniform vec3 uBg;
uniform int uTransparent;
out vec4 o;
void main() {
  vec4 a = texelFetch(uAcc, ivec2(gl_FragCoord.xy), 0);
  vec3 rgb = max(a.rgb * uExposure, 0.0);
  float cov = clamp(a.a, 0.0, 1.0);
  if (uTransparent == 1) {
    // un-premultiply for straight-alpha PNG
    o = cov > 1e-5 ? vec4(clamp(rgb / cov, 0.0, 1.0), cov) : vec4(0.0);
  } else {
    o = vec4(clamp(rgb + uBg * (1.0 - cov), 0.0, 1.0), 1.0);
  }
}
`;

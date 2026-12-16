// Convenience barrel for module C (UVs, painterly bake, PNG/GLB/OBJ export, software preview).
export { unwrapMeshes } from './unwrap.js';
export { bakeTexture, paintTouchups, DEFAULT_PAINT, PAINT_CONTROLS, STROKE_DIRECTIONS, mixPigment } from './paint.js';
export { encodePNG } from './png.js';
export { exportGLB, exportOBJ } from './export.js';
export { renderPreview } from './preview.js';
export { computeAO, buildShadowCatchers, DEFAULT_AO } from './ao.js';
export { computeTangents } from './tangents.js';
export { bakeVertexColors, VERTEX_COLOR_MODES } from './vertexbake.js';
export { buildLOD, planLODs, materializeLOD } from './lod.js';

// WebGL2 glyph renderer.
//
//   pass 1  scene      one full-screen draw: procedural night sky + floor, then the whole character
//                      grid (cell colours / glyph ids come from two tiny data textures, glyph shapes
//                      from the atlas). Output is linear HDR - emissive cells go far above 1.0.
//   pass 2  sprites    instanced additive quads: light halos, star glare, soft foreground snow.
//   pass 3  bloom      13-tap downsample chain + tent upsample.
//   pass 4  composite  scene + bloom -> filmic tone map -> vignette, grain, dither.
//
// The CPU side only fills flat typed arrays (see AsciiTreeEngine.plot), so the cost per frame does
// not depend on how many characters are on screen.

import { buildAtlas } from './glyphAtlas.js';

const BLOOM_LEVELS = 6;
export const MAX_SPRITES = 3072;
export const SPRITE_FLOATS = 8; // x, y, radius, kind, r, g, b, rotation

const VS_FULL = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const FS_SCENE = `#version 300 es
precision highp float;
precision highp int;

uniform sampler2D uCells;   // rgb = colour (sRGB), a = glyph id
uniform sampler2D uAux;     // r = glow, g = backing opacity
uniform sampler2D uCellsLin; // same textures through a bilinear sampler: soft object backing
uniform sampler2D uAuxLin;
uniform sampler2D uAtlas;
uniform vec2 uRes;
uniform vec2 uCell;
uniform vec2 uGrid;
uniform vec2 uOrigin;
uniform vec4 uAtlasInfo;    // pitchX, pitchY, pad, columns
uniform vec2 uAtlasSize;
uniform float uTime;
uniform float uScale;
uniform float uGroundY;
uniform float uCenterX;
uniform float uUnit;
uniform float uFloorGlow;
uniform float uAurora;
uniform float uSnow;
uniform float uFlash;
uniform vec3 uStar;         // x, y, intensity
uniform float uBeat;

out vec4 outColor;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x),
             mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), f.x), f.y);
}

float fbm(vec2 p) {
  float a = 0.5;
  float s = 0.0;
  for (int i = 0; i < 4; i++) {
    s += a * vnoise(p);
    p = p * 2.03 + 17.1;
    a *= 0.5;
  }
  return s;
}

vec3 background(vec2 p) {
  float horizon = uGroundY - uUnit * 0.33;
  float x = (p.x - uCenterX) / uUnit;
  vec3 col;

  if (p.y < horizon) {
    float t = clamp(p.y / horizon, 0.0, 1.0);
    vec3 top = vec3(0.0045, 0.0065, 0.019);
    vec3 mid = vec3(0.0075, 0.014, 0.036);
    vec3 haze = vec3(0.018, 0.036, 0.062);
    col = mix(top, mid, smoothstep(0.0, 0.7, t));
    col = mix(col, haze, pow(t, 4.0));

    // aurora curtains
    if (uAurora > 0.001) {
      float yy = (horizon - p.y) / uUnit;
      float n = fbm(vec2(x * 0.9 + uTime * 0.02, uTime * 0.035));
      float n2 = fbm(vec2(x * 2.6 - uTime * 0.03, 3.7 + uTime * 0.02));
      float centre = 1.42 + 0.26 * sin(x * 1.3 + uTime * 0.07) + 0.5 * (n - 0.5);
      float band = exp(-pow((yy - centre) / 0.36, 2.0));
      float rays = 0.55 + 0.45 * sin(x * 21.0 + n2 * 9.0 + uTime * 0.25);
      float drape = smoothstep(centre + 0.5, centre - 0.5, yy);
      vec3 a1 = vec3(0.03, 0.34, 0.2);
      vec3 a2 = vec3(0.12, 0.1, 0.36);
      vec3 aur = mix(a1, a2, smoothstep(-0.6, 0.9, x + (n2 - 0.5) * 1.4));
      col += aur * band * rays * (0.35 + 0.65 * drape) * 0.16 * uAurora;

      float centre2 = 0.82 + 0.16 * sin(x * 0.9 - uTime * 0.05 + 2.0) + 0.3 * (n2 - 0.5);
      float band2 = exp(-pow((yy - centre2) / 0.2, 2.0));
      col += vec3(0.02, 0.2, 0.22) * band2 * (0.6 + 0.4 * rays) * 0.07 * uAurora;
    }

    // stars
    float fade = smoothstep(horizon, horizon - uUnit * 0.5, p.y);
    for (int layer = 0; layer < 2; layer++) {
      float size = (layer == 0 ? 26.0 : 54.0) * uScale;
      vec2 g = p / size + float(layer) * 13.7;
      vec2 id = floor(g);
      float h = hash21(id);
      float thresh = layer == 0 ? 0.62 : 0.8;
      if (h > thresh) {
        vec2 o = vec2(hash21(id + 3.1), hash21(id + 7.9)) * 0.8 + 0.1;
        vec2 d = (fract(g) - o) * size;
        float bright = (h - thresh) / (1.0 - thresh);
        float tw = 0.55 + 0.45 * sin(uTime * (0.6 + 2.2 * hash21(id + 5.3)) + 6.283 * hash21(id + 9.7));
        float rad = (layer == 0 ? 0.75 : 1.15) * uScale;
        float s = exp(-dot(d, d) / (rad * rad)) * bright * tw;
        if (layer == 1) {
          // faint cross on the bigger stars
          float arm = 5.0 * uScale;
          s += (exp(-abs(d.y) / (0.35 * uScale)) * exp(-abs(d.x) / arm)
              + exp(-abs(d.x) / (0.35 * uScale)) * exp(-abs(d.y) / arm)) * bright * tw * 0.35;
        }
        vec3 tint = mix(vec3(0.75, 0.86, 1.0), vec3(1.0, 0.9, 0.72), hash21(id + 1.7));
        col += tint * s * fade * (layer == 0 ? 0.45 : 1.1);
      }
    }

    // warm bloom of light around the lit star
    if (uStar.z > 0.001) {
      vec2 sd = (p - uStar.xy) / uUnit;
      col += vec3(1.0, 0.72, 0.36) * exp(-dot(sd, sd) * 2.4) * 0.05 * uStar.z;
    }
  } else {
    // floor: dark ice that fades into the horizon haze
    float t = clamp((p.y - horizon) / max(1.0, uRes.y - horizon), 0.0, 1.0);
    vec3 haze = vec3(0.016, 0.032, 0.058);
    vec3 ice = vec3(0.004, 0.0075, 0.017);
    col = mix(haze, ice, smoothstep(0.0, 0.45, t));
    col += vec3(0.03, 0.042, 0.065) * uSnow * (0.3 + 0.7 * smoothstep(0.0, 0.25, t)) * 0.5;
  }

  // soft band of mist on the horizon
  float mist = exp(-pow((p.y - horizon) / (uUnit * 0.09), 2.0));
  col += vec3(0.02, 0.035, 0.055) * mist * (0.6 + 0.4 * fbm(vec2(x * 1.5 + uTime * 0.02, 1.0)));

  // pool of warm light under the tree
  if (uFloorGlow > 0.001) {
    vec2 q = vec2(x / 1.1, (p.y - uGroundY) / uUnit / 0.3);
    float pool = exp(-dot(q, q) * 1.8);
    col += vec3(1.0, 0.7, 0.3) * pool * 0.05 * uFloorGlow * (1.0 + 0.5 * uBeat);
  }
  return col;
}

void main() {
  vec2 p = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y);
  vec3 col = background(p);

  vec2 gp = (p - uOrigin) / uCell;
  vec2 cellId = floor(gp);

  // Opaque objects (tree body, gifts...) hide the sky behind them. The backing is interpolated
  // between cell centres so silhouettes are smooth instead of a staircase of cells.
  vec2 suv = gp / uGrid;
  float backing = texture(uAuxLin, suv).g;
  if (backing > 0.002) {
    vec3 backCol = pow(texture(uCellsLin, suv).rgb, vec3(2.2));
    col = mix(col, col * 0.1 + backCol * 0.05, backing);
  }

  if (cellId.x >= 0.0 && cellId.y >= 0.0 && cellId.x < uGrid.x && cellId.y < uGrid.y) {
    ivec2 ci = ivec2(cellId);
    vec4 c = texelFetch(uCells, ci, 0);
    int gi = int(c.a * 255.0 + 0.5);
    if (gi > 0) {
      float glow = texelFetch(uAux, ci, 0).r;
      vec2 f = gp - cellId;
      int cols = int(uAtlasInfo.w);
      vec2 ac = vec2(float(gi % cols), float(gi / cols));
      vec2 uv = (ac * uAtlasInfo.xy + uAtlasInfo.z + f * uCell) / uAtlasSize;
      float cov = texture(uAtlas, uv).r;

      vec3 lin = pow(c.rgb, vec3(2.2));

      // emissive cells light their own cell softly, which gives the bloom something to grab
      vec2 d = (f - 0.5) * vec2(1.0, uCell.y / uCell.x);
      col += lin * glow * glow * 0.9 * exp(-dot(d, d) * 5.0);

      col = mix(col, lin * (1.0 + glow * glow * 7.0), cov);
    }
  }

  col += vec3(1.0, 0.93, 0.8) * uFlash;
  outColor = vec4(col, 1.0);
}`;

const VS_SPRITE = `#version 300 es
layout(location = 0) in vec4 aPos;    // x, y, radius, kind
layout(location = 1) in vec4 aColor;  // r, g, b, rotation
uniform vec2 uRes;
out vec2 vLocal;
out vec3 vColor;
out float vRot;
flat out int vKind;
void main() {
  vec2 corner = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1)) * 2.0 - 1.0;
  vec2 px = aPos.xy + corner * aPos.z;
  vLocal = corner;
  vColor = aColor.rgb;
  vRot = aColor.a;
  vKind = int(aPos.w + 0.5);
  gl_Position = vec4(px.x / uRes.x * 2.0 - 1.0, 1.0 - px.y / uRes.y * 2.0, 0.0, 1.0);
}`;

const FS_SPRITE = `#version 300 es
precision highp float;
in vec2 vLocal;
in vec3 vColor;
in float vRot;
flat in int vKind;
out vec4 outColor;

vec2 rot(vec2 v, float a) {
  float c = cos(a);
  float s = sin(a);
  return vec2(v.x * c - v.y * s, v.x * s + v.y * c);
}

void main() {
  float r = length(vLocal);
  float a = 0.0;
  if (vKind == 0) {
    // soft halo
    a = exp(-r * r * 4.6) - 0.01;
  } else if (vKind == 1) {
    // star glare: core, halo, long cross rays and short diagonals
    vec2 q = rot(vLocal, vRot);
    float core = exp(-r * r * 140.0) * 1.1;
    float halo = exp(-r * r * 7.0) * 0.22;
    float rayH = exp(-abs(q.y) * 95.0) * exp(-abs(q.x) * 3.4);
    float rayV = exp(-abs(q.x) * 95.0) * exp(-abs(q.y) * 2.5);
    vec2 d = rot(q, 0.7853982);
    float rayD = (exp(-abs(d.y) * 110.0) * exp(-abs(d.x) * 7.5) + exp(-abs(d.x) * 110.0) * exp(-abs(d.y) * 7.5)) * 0.5;
    a = (core + halo + rayH + rayV + rayD) * smoothstep(1.0, 0.6, r);
  } else if (vKind == 2) {
    // out-of-focus snowflake
    a = smoothstep(1.0, 0.7, r) * (0.5 + 0.5 * smoothstep(0.2, 0.95, r));
  } else {
    // tight glint
    a = exp(-r * r * 16.0) - 0.0001;
  }
  outColor = vec4(vColor * max(a, 0.0), 1.0);
}`;

const FS_DOWN = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform vec2 uTexel;       // 1 / source size
uniform float uPrefilter;  // 1 on the first pass
in vec2 vUv;
out vec4 outColor;

vec3 bright(vec3 c) {
  float br = max(c.r, max(c.g, c.b));
  float knee = 0.45;
  float threshold = 0.62;
  float soft = clamp(br - threshold + knee, 0.0, 2.0 * knee);
  soft = soft * soft / (4.0 * knee);
  float k = max(soft, br - threshold) / max(br, 1e-4);
  // clamp fireflies so a single very hot cell cannot flash the whole frame
  return min(c * k, vec3(12.0));
}

vec3 tap(vec2 o) {
  vec3 c = texture(uTex, vUv + o * uTexel).rgb;
  return uPrefilter > 0.5 ? bright(c) : c;
}

void main() {
  vec3 a = tap(vec2(-2.0, -2.0));
  vec3 b = tap(vec2(0.0, -2.0));
  vec3 c = tap(vec2(2.0, -2.0));
  vec3 d = tap(vec2(-2.0, 0.0));
  vec3 e = tap(vec2(0.0, 0.0));
  vec3 f = tap(vec2(2.0, 0.0));
  vec3 g = tap(vec2(-2.0, 2.0));
  vec3 h = tap(vec2(0.0, 2.0));
  vec3 i = tap(vec2(2.0, 2.0));
  vec3 j = tap(vec2(-1.0, -1.0));
  vec3 k = tap(vec2(1.0, -1.0));
  vec3 l = tap(vec2(-1.0, 1.0));
  vec3 m = tap(vec2(1.0, 1.0));
  vec3 col = e * 0.125 + (a + c + g + i) * 0.03125 + (b + d + f + h) * 0.0625 + (j + k + l + m) * 0.125;
  outColor = vec4(col, 1.0);
}`;

const FS_UP = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform vec2 uTexel;
in vec2 vUv;
out vec4 outColor;
void main() {
  vec2 o = uTexel;
  vec3 c = texture(uTex, vUv).rgb * 4.0;
  c += (texture(uTex, vUv + vec2(o.x, 0.0)).rgb + texture(uTex, vUv - vec2(o.x, 0.0)).rgb
      + texture(uTex, vUv + vec2(0.0, o.y)).rgb + texture(uTex, vUv - vec2(0.0, o.y)).rgb) * 2.0;
  c += texture(uTex, vUv + o).rgb + texture(uTex, vUv - o).rgb
     + texture(uTex, vUv + vec2(o.x, -o.y)).rgb + texture(uTex, vUv + vec2(-o.x, o.y)).rgb;
  outColor = vec4(c / 16.0, 1.0);
}`;

const FS_COMPOSITE = `#version 300 es
precision highp float;
uniform sampler2D uScene;
uniform sampler2D uBloom;
uniform vec2 uRes;
uniform float uTime;
uniform float uBloomGain;
uniform float uExposure;
in vec2 vUv;
out vec4 outColor;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

vec3 filmic(vec3 x) {
  // ACES fit (Narkowicz)
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}

void main() {
  vec3 scene = texture(uScene, vUv).rgb;
  vec3 bloom = texture(uBloom, vUv).rgb;
  vec3 col = scene + bloom * uBloomGain;

  vec2 q = vUv - vec2(0.5, 0.54);
  q.x *= uRes.x / uRes.y;
  float vig = smoothstep(1.05, 0.25, length(q));
  col *= mix(0.38, 1.0, vig);

  col = filmic(col * uExposure);
  col = pow(col, vec3(1.0 / 2.2));

  float n = hash21(gl_FragCoord.xy + fract(uTime) * 61.0) - 0.5;
  col += n * (1.6 / 255.0);
  outColor = vec4(col, 1.0);
}`;

function compile(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`Shader compile failed: ${log}`);
  }
  return shader;
}

function link(gl, vsSource, fsSource) {
  const program = gl.createProgram();
  const vs = compile(gl, gl.VERTEX_SHADER, vsSource);
  const fs = compile(gl, gl.FRAGMENT_SHADER, fsSource);
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(`Program link failed: ${gl.getProgramInfoLog(program)}`);
  }
  const uniforms = {};
  const n = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) {
    const info = gl.getActiveUniform(program, i);
    uniforms[info.name] = gl.getUniformLocation(program, info.name);
  }
  return { program, uniforms };
}

export class GlyphRendererGL {
  // Returns a renderer, or null when WebGL2 is unavailable
  static create(canvas) {
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false
    });
    if (!gl) return null;
    try {
      return new GlyphRendererGL(canvas, gl);
    } catch (err) {
      console.warn('WebGL2 renderer unavailable, falling back to Canvas 2D:', err);
      // This canvas now owns a WebGL context and can never hand out a 2D one
      canvas.dataset.glTainted = '1';
      return null;
    }
  }

  constructor(canvas, gl) {
    this.kind = 'webgl2';
    this.canvas = canvas;
    this.gl = gl;
    this.layout = null;
    this.lost = false;

    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this.lost = true;
    });
    canvas.addEventListener('webglcontextrestored', () => {
      this.lost = false;
      this.init();
      if (this.layout) this.resize(this.layout);
    });

    this.init();
  }

  init() {
    const gl = this.gl;
    // Half-float render targets carry the HDR light; without them fall back to 8-bit (no highlights > 1)
    this.hdr = !!gl.getExtension('EXT_color_buffer_float') || !!gl.getExtension('EXT_color_buffer_half_float');

    this.pScene = link(gl, VS_FULL, FS_SCENE);
    this.pSprite = link(gl, VS_SPRITE, FS_SPRITE);
    this.pDown = link(gl, VS_FULL, FS_DOWN);
    this.pUp = link(gl, VS_FULL, FS_UP);
    this.pComposite = link(gl, VS_FULL, FS_COMPOSITE);

    this.emptyVao = gl.createVertexArray();

    this.spriteVao = gl.createVertexArray();
    this.spriteBuf = gl.createBuffer();
    gl.bindVertexArray(this.spriteVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.spriteBuf);
    gl.bufferData(gl.ARRAY_BUFFER, MAX_SPRITES * SPRITE_FLOATS * 4, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, SPRITE_FLOATS * 4, 0);
    gl.vertexAttribDivisor(0, 1);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, SPRITE_FLOATS * 4, 16);
    gl.vertexAttribDivisor(1, 1);
    gl.bindVertexArray(null);

    this.cellTex = this.dataTexture();
    this.auxTex = this.dataTexture();
    this.linearSampler = gl.createSampler();
    gl.samplerParameteri(this.linearSampler, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.samplerParameteri(this.linearSampler, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.samplerParameteri(this.linearSampler, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.samplerParameteri(this.linearSampler, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.atlasTex = gl.createTexture();
    this.sceneTarget = null;
    this.bloomTargets = [];

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  }

  dataTexture() {
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  makeTarget(w, h) {
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    if (this.hdr) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error('Render target incomplete');
    }
    return { tex, fbo, w, h };
  }

  freeTarget(target) {
    if (!target) return;
    this.gl.deleteTexture(target.tex);
    this.gl.deleteFramebuffer(target.fbo);
  }

  // layout: { W, H, cols, rows, cellW, cellH, originX, originY, scale }
  resize(layout) {
    this.layout = layout;
    if (this.lost) return;
    const gl = this.gl;
    const { W, H, cols, rows, cellW, cellH } = layout;

    this.freeTarget(this.sceneTarget);
    this.bloomTargets.forEach((t) => this.freeTarget(t));
    this.sceneTarget = this.makeTarget(W, H);
    this.bloomTargets = [];
    let w = W;
    let h = H;
    for (let i = 0; i < BLOOM_LEVELS; i++) {
      w = Math.max(2, w >> 1);
      h = Math.max(2, h >> 1);
      this.bloomTargets.push(this.makeTarget(w, h));
    }

    gl.bindTexture(gl.TEXTURE_2D, this.cellTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, cols, rows, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindTexture(gl.TEXTURE_2D, this.auxTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG8, cols, rows, 0, gl.RG, gl.UNSIGNED_BYTE, null);

    const atlas = buildAtlas(cellW, cellH);
    this.atlas = atlas;
    gl.bindTexture(gl.TEXTURE_2D, this.atlasTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlas.canvas);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  // frame: { cells, aux, sprites, spriteCount, time, groundY, centerX, unit,
  //          floorGlow, aurora, snow, flash, beat, starX, starY, starLight }
  render(frame) {
    if (this.lost || !this.sceneTarget) return;
    const gl = this.gl;
    const { W, H, cols, rows, cellW, cellH, originX, originY, scale } = this.layout;
    const atlas = this.atlas;

    // --- data upload
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.cellTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, cols, rows, gl.RGBA, gl.UNSIGNED_BYTE, frame.cells);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.auxTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, cols, rows, gl.RG, gl.UNSIGNED_BYTE, frame.aux);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.atlasTex);
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, this.cellTex);
    gl.bindSampler(3, this.linearSampler);
    gl.activeTexture(gl.TEXTURE4);
    gl.bindTexture(gl.TEXTURE_2D, this.auxTex);
    gl.bindSampler(4, this.linearSampler);

    // --- pass 1: scene
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.sceneTarget.fbo);
    gl.viewport(0, 0, W, H);
    gl.disable(gl.BLEND);
    gl.bindVertexArray(this.emptyVao);
    const s = this.pScene;
    gl.useProgram(s.program);
    const u = s.uniforms;
    gl.uniform1i(u.uCells, 0);
    gl.uniform1i(u.uAux, 1);
    gl.uniform1i(u.uAtlas, 2);
    gl.uniform1i(u.uCellsLin, 3);
    gl.uniform1i(u.uAuxLin, 4);
    gl.uniform2f(u.uRes, W, H);
    gl.uniform2f(u.uCell, cellW, cellH);
    gl.uniform2f(u.uGrid, cols, rows);
    gl.uniform2f(u.uOrigin, originX, originY);
    gl.uniform4f(u.uAtlasInfo, atlas.pitchX, atlas.pitchY, atlas.pad, atlas.cols);
    gl.uniform2f(u.uAtlasSize, atlas.canvas.width, atlas.canvas.height);
    gl.uniform1f(u.uTime, frame.time % 3600);
    gl.uniform1f(u.uScale, scale);
    gl.uniform1f(u.uGroundY, frame.groundY);
    gl.uniform1f(u.uCenterX, frame.centerX);
    gl.uniform1f(u.uUnit, frame.unit);
    gl.uniform1f(u.uFloorGlow, frame.floorGlow);
    gl.uniform1f(u.uAurora, frame.aurora);
    gl.uniform1f(u.uSnow, frame.snow);
    gl.uniform1f(u.uFlash, frame.flash);
    gl.uniform1f(u.uBeat, frame.beat);
    gl.uniform3f(u.uStar, frame.starX, frame.starY, frame.starLight);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // --- pass 2: additive light sprites
    if (frame.spriteCount > 0) {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.useProgram(this.pSprite.program);
      gl.uniform2f(this.pSprite.uniforms.uRes, W, H);
      gl.bindVertexArray(this.spriteVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.spriteBuf);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, frame.sprites, 0, frame.spriteCount * SPRITE_FLOATS);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, frame.spriteCount);
      gl.disable(gl.BLEND);
    }

    // --- pass 3: bloom
    gl.bindVertexArray(this.emptyVao);
    gl.activeTexture(gl.TEXTURE0);
    gl.useProgram(this.pDown.program);
    gl.uniform1i(this.pDown.uniforms.uTex, 0);
    let src = this.sceneTarget;
    for (let i = 0; i < this.bloomTargets.length; i++) {
      const dst = this.bloomTargets[i];
      gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
      gl.viewport(0, 0, dst.w, dst.h);
      gl.bindTexture(gl.TEXTURE_2D, src.tex);
      gl.uniform2f(this.pDown.uniforms.uTexel, 1 / src.w, 1 / src.h);
      gl.uniform1f(this.pDown.uniforms.uPrefilter, i === 0 ? 1 : 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      src = dst;
    }
    gl.useProgram(this.pUp.program);
    gl.uniform1i(this.pUp.uniforms.uTex, 0);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    for (let i = this.bloomTargets.length - 1; i > 0; i--) {
      const from = this.bloomTargets[i];
      const to = this.bloomTargets[i - 1];
      gl.bindFramebuffer(gl.FRAMEBUFFER, to.fbo);
      gl.viewport(0, 0, to.w, to.h);
      gl.bindTexture(gl.TEXTURE_2D, from.tex);
      gl.uniform2f(this.pUp.uniforms.uTexel, 1 / from.w, 1 / from.h);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    gl.disable(gl.BLEND);

    // --- pass 4: composite to the canvas
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, W, H);
    const c = this.pComposite;
    gl.useProgram(c.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.sceneTarget.tex);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.bloomTargets[0].tex);
    gl.uniform1i(c.uniforms.uScene, 0);
    gl.uniform1i(c.uniforms.uBloom, 1);
    gl.uniform2f(c.uniforms.uRes, W, H);
    gl.uniform1f(c.uniforms.uTime, frame.time % 3600);
    gl.uniform1f(c.uniforms.uBloomGain, 0.2);
    gl.uniform1f(c.uniforms.uExposure, 1.15);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}

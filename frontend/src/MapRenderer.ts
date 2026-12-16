export interface CameraView {
  readonly centerWx: number
  readonly centerWy: number
  readonly centerScreenX: number
  readonly centerScreenY: number
  readonly worldSize: number
  readonly cosB: number
  readonly sinB: number
  readonly width: number
  readonly height: number
  readonly dpr: number
}

export interface RectBatch {
  originWx: number
  originWy: number
  data: Float32Array
  count: number
  capacity: number
  version: number
}

export interface ArrowBatch {
  originWx: number
  originWy: number
  data: Float32Array
  count: number
  capacity: number
  version: number
}

export interface TextBatch {
  originWx: number
  originWy: number
  data: Float32Array
  count: number
  capacity: number
  version: number
}

export const RECT_STRIDE = 16
export const ARROW_STRIDE = 10
export const TEXT_STRIDE = 14

export const worldX = (lon: number): number => (lon + 180) / 360

export const worldY = (lat: number): number => {
  const clamped = Math.max(-85.0511, Math.min(85.0511, lat))
  const rad = clamped * Math.PI / 180
  return (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2
}

export const projectDelta = (
  wx: number,
  wy: number,
  cam: CameraView,
  out: { x: number; y: number }
) => {
  let dwx = wx - cam.centerWx
  if (dwx > 0.5) dwx -= 1
  else if (dwx < -0.5) dwx += 1
  const dx = dwx * cam.worldSize
  const dy = (wy - cam.centerWy) * cam.worldSize
  out.x = cam.centerScreenX + dx * cam.cosB + dy * cam.sinB
  out.y = cam.centerScreenY - dx * cam.sinB + dy * cam.cosB
}

export const createRectBatch = (initialCapacity = 128): RectBatch => ({
  originWx: 0,
  originWy: 0,
  data: new Float32Array(initialCapacity * RECT_STRIDE),
  count: 0,
  capacity: initialCapacity,
  version: 0
})

export const resetRectBatch = (batch: RectBatch, originWx: number, originWy: number) => {
  batch.originWx = originWx
  batch.originWy = originWy
  batch.count = 0
}

export const pushRect = (
  batch: RectBatch,
  wx: number,
  wy: number,
  ox: number,
  oy: number,
  halfW: number,
  halfH: number,
  radius: number,
  borderWidth: number,
  fr: number,
  fg: number,
  fb: number,
  fa: number,
  br: number,
  bg: number,
  bb: number,
  ba: number
) => {
  if (batch.count >= batch.capacity) {
    const nextCap = Math.max(128, batch.capacity * 2)
    const next = new Float32Array(nextCap * RECT_STRIDE)
    next.set(batch.data)
    batch.data = next
    batch.capacity = nextCap
  }
  let dwx = wx - batch.originWx
  if (dwx > 0.5) dwx -= 1
  else if (dwx < -0.5) dwx += 1
  const i = batch.count * RECT_STRIDE
  const d = batch.data
  d[i] = dwx
  d[i + 1] = wy - batch.originWy
  d[i + 2] = ox
  d[i + 3] = oy
  d[i + 4] = halfW
  d[i + 5] = halfH
  d[i + 6] = radius
  d[i + 7] = borderWidth
  d[i + 8] = fr
  d[i + 9] = fg
  d[i + 10] = fb
  d[i + 11] = fa
  d[i + 12] = br
  d[i + 13] = bg
  d[i + 14] = bb
  d[i + 15] = ba
  batch.count++
}

export const createArrowBatch = (initialCapacity = 128): ArrowBatch => ({
  originWx: 0,
  originWy: 0,
  data: new Float32Array(initialCapacity * ARROW_STRIDE),
  count: 0,
  capacity: initialCapacity,
  version: 0
})

export const resetArrowBatch = (batch: ArrowBatch, originWx: number, originWy: number) => {
  batch.originWx = originWx
  batch.originWy = originWy
  batch.count = 0
}

export const pushArrow = (
  batch: ArrowBatch,
  wx: number,
  wy: number,
  ox: number,
  oy: number,
  angleRad: number,
  sizePx: number,
  r: number,
  g: number,
  b: number,
  a: number
) => {
  if (batch.count >= batch.capacity) {
    const nextCap = Math.max(128, batch.capacity * 2)
    const next = new Float32Array(nextCap * ARROW_STRIDE)
    next.set(batch.data)
    batch.data = next
    batch.capacity = nextCap
  }
  let dwx = wx - batch.originWx
  if (dwx > 0.5) dwx -= 1
  else if (dwx < -0.5) dwx += 1
  const i = batch.count * ARROW_STRIDE
  const d = batch.data
  d[i] = dwx
  d[i + 1] = wy - batch.originWy
  d[i + 2] = ox
  d[i + 3] = oy
  d[i + 4] = angleRad
  d[i + 5] = sizePx
  d[i + 6] = r
  d[i + 7] = g
  d[i + 8] = b
  d[i + 9] = a
  batch.count++
}

export const createTextBatch = (initialCapacity = 128): TextBatch => ({
  originWx: 0,
  originWy: 0,
  data: new Float32Array(initialCapacity * TEXT_STRIDE),
  count: 0,
  capacity: initialCapacity,
  version: 0
})

export const resetTextBatch = (batch: TextBatch, originWx: number, originWy: number) => {
  batch.originWx = originWx
  batch.originWy = originWy
  batch.count = 0
}

export const pushText = (
  batch: TextBatch,
  wx: number,
  wy: number,
  ox: number,
  oy: number,
  halfW: number,
  halfH: number,
  u0: number,
  v0: number,
  u1: number,
  v1: number,
  r: number,
  g: number,
  b: number,
  a: number
) => {
  if (batch.count >= batch.capacity) {
    const nextCap = Math.max(128, batch.capacity * 2)
    const next = new Float32Array(nextCap * TEXT_STRIDE)
    next.set(batch.data)
    batch.data = next
    batch.capacity = nextCap
  }
  let dwx = wx - batch.originWx
  if (dwx > 0.5) dwx -= 1
  else if (dwx < -0.5) dwx += 1
  const i = batch.count * TEXT_STRIDE
  const d = batch.data
  d[i] = dwx
  d[i + 1] = wy - batch.originWy
  d[i + 2] = ox
  d[i + 3] = oy
  d[i + 4] = halfW
  d[i + 5] = halfH
  d[i + 6] = u0
  d[i + 7] = v0
  d[i + 8] = u1
  d[i + 9] = v1
  d[i + 10] = r
  d[i + 11] = g
  d[i + 12] = b
  d[i + 13] = a
  batch.count++
}

export type LabelStyle = "pill" | "stopCode" | "stopNameLight" | "stopNameDark"

export interface AtlasEntry {
  readonly halfW: number
  readonly halfH: number
  readonly u0: number
  readonly v0: number
  readonly u1: number
  readonly v1: number
}

const ATLAS_WIDTH = 2048
const ATLAS_HEIGHT = 2048
const ATLAS_PAD = 2

const RECT_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_corner;
layout(location = 1) in vec2 a_world;
layout(location = 2) in vec2 a_offset;
layout(location = 3) in vec4 a_size;
layout(location = 4) in vec4 a_fill;
layout(location = 5) in vec4 a_border;

uniform vec2 u_originDelta;
uniform vec2 u_centerScreen;
uniform vec2 u_viewport;
uniform vec2 u_rot;
uniform float u_worldSize;
uniform float u_dpr;
uniform float u_useDepth;
uniform float u_depthStep;

out vec2 v_local;
out vec4 v_size;
out vec4 v_fill;
out vec4 v_border;

void main() {
  vec2 dw = a_world + u_originDelta;
  dw.x -= round(dw.x);
  vec2 d = dw * u_worldSize;
  vec2 screen = u_centerScreen + vec2(d.x * u_rot.x + d.y * u_rot.y, -d.x * u_rot.y + d.y * u_rot.x) + a_offset;
  float pad = 1.5 / u_dpr;
  vec2 halfExt = a_size.xy + vec2(pad);
  vec2 local = a_corner * halfExt;
  vec2 px = screen + local;
  vec2 ndc = vec2(px.x / u_viewport.x * 2.0 - 1.0, 1.0 - px.y / u_viewport.y * 2.0);
  float z = u_useDepth > 0.5 ? (0.9 - float(gl_InstanceID) * u_depthStep) : 0.0;
  gl_Position = vec4(ndc, z, 1.0);
  v_local = local;
  v_size = a_size;
  v_fill = a_fill;
  v_border = a_border;
}
`

const RECT_FS = `#version 300 es
precision highp float;
in vec2 v_local;
in vec4 v_size;
in vec4 v_fill;
in vec4 v_border;

uniform float u_dpr;
uniform float u_opacity;
uniform float u_useDepth;

out vec4 outColor;

void main() {
  vec2 halfSize = v_size.xy;
  float radius = min(v_size.z, min(halfSize.x, halfSize.y));
  float borderW = v_size.w;
  vec2 q = abs(v_local) - (halfSize - vec2(radius));
  float dist = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - radius;

  if (borderW < 0.0) {
    // Soft radial shadow: borderW encodes -featherPx
    float feather = -borderW;
    float alpha = (1.0 - smoothstep(-feather, 0.0, dist)) * v_fill.a * u_opacity;
    if (alpha <= 0.001) discard;
    outColor = vec4(v_fill.rgb * alpha, alpha);
    return;
  }

  float aa = 0.65 / u_dpr;
  float outer = 1.0 - smoothstep(-aa, aa, dist);
  if (outer <= 0.002) discard;

  vec4 col;
  if (borderW > 0.0) {
    float borderMask = smoothstep(-borderW - aa, -borderW + aa, dist);
    vec4 fillPremul = vec4(v_fill.rgb * v_fill.a, v_fill.a);
    vec4 borderPremul = vec4(v_border.rgb * v_border.a, v_border.a);
    col = mix(fillPremul, borderPremul, borderMask);
  } else {
    col = vec4(v_fill.rgb * v_fill.a, v_fill.a);
  }
  col *= outer * u_opacity;
  if (u_useDepth > 0.5 && outer < 0.15) discard;
  outColor = col;
}
`

const ARROW_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_corner;
layout(location = 1) in vec2 a_world;
layout(location = 2) in vec2 a_offset;
layout(location = 3) in vec2 a_geom;
layout(location = 4) in vec4 a_color;

uniform vec2 u_originDelta;
uniform vec2 u_centerScreen;
uniform vec2 u_viewport;
uniform vec2 u_rot;
uniform float u_worldSize;
uniform float u_dpr;

out vec2 v_local;
out float v_size;
out vec4 v_color;

void main() {
  vec2 dw = a_world + u_originDelta;
  dw.x -= round(dw.x);
  vec2 d = dw * u_worldSize;
  vec2 screen = u_centerScreen + vec2(d.x * u_rot.x + d.y * u_rot.y, -d.x * u_rot.y + d.y * u_rot.x) + a_offset;
  float size = a_geom.y;
  float pad = 2.0 / u_dpr;
  // Triangle sits in x: [-size, +size], y: [-size, 0] (anchor at bottom center, tip pointing up at y = -size)
  vec2 local = vec2(a_corner.x * (size + pad), (a_corner.y * 0.5 - 0.5) * size + a_corner.y * pad);
  float ca = cos(a_geom.x);
  float sa = sin(a_geom.x);
  vec2 rotated = vec2(local.x * ca - local.y * sa, local.x * sa + local.y * ca);
  vec2 px = screen + rotated;
  vec2 ndc = vec2(px.x / u_viewport.x * 2.0 - 1.0, 1.0 - px.y / u_viewport.y * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
  v_local = local;
  v_size = size;
  v_color = a_color;
}
`

const ARROW_FS = `#version 300 es
precision highp float;
in vec2 v_local;
in float v_size;
in vec4 v_color;

uniform float u_dpr;

out vec4 outColor;

void main() {
  // Isosceles triangle: base y = 0, x in [-s, s]; tip at (0, -s)
  float s = v_size;
  // Signed distances to the 3 edges (negative = inside)
  float dBottom = v_local.y;
  float dSide = (abs(v_local.x) - (v_local.y + s)) * 0.70710678;
  float dist = max(dBottom, dSide);
  float aa = 0.65 / u_dpr;
  float alpha = (1.0 - smoothstep(-aa, aa, dist)) * v_color.a;
  if (alpha <= 0.002) discard;
  outColor = vec4(v_color.rgb * alpha, alpha);
}
`

const TEXT_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_corner;
layout(location = 1) in vec2 a_world;
layout(location = 2) in vec2 a_offset;
layout(location = 3) in vec2 a_size;
layout(location = 4) in vec4 a_uv;
layout(location = 5) in vec4 a_color;

uniform vec2 u_originDelta;
uniform vec2 u_centerScreen;
uniform vec2 u_viewport;
uniform vec2 u_rot;
uniform float u_worldSize;
uniform float u_useDepth;
uniform float u_depthStep;

out vec2 v_uv;
out vec4 v_color;

void main() {
  vec2 dw = a_world + u_originDelta;
  dw.x -= round(dw.x);
  vec2 d = dw * u_worldSize;
  vec2 screen = u_centerScreen + vec2(d.x * u_rot.x + d.y * u_rot.y, -d.x * u_rot.y + d.y * u_rot.x) + a_offset;
  vec2 px = screen + a_corner * a_size;
  vec2 ndc = vec2(px.x / u_viewport.x * 2.0 - 1.0, 1.0 - px.y / u_viewport.y * 2.0);
  float z = u_useDepth > 0.5 ? (0.9 - float(gl_InstanceID) * u_depthStep - u_depthStep * 0.25) : 0.0;
  gl_Position = vec4(ndc, z, 1.0);
  vec2 t = a_corner * 0.5 + 0.5;
  v_uv = mix(a_uv.xy, a_uv.zw, t);
  v_color = a_color;
}
`

const TEXT_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
in vec4 v_color;

uniform sampler2D u_atlas;
uniform float u_opacity;

out vec4 outColor;

void main() {
  vec4 tex = texture(u_atlas, v_uv);
  // Canvas2D texture uploaded with UNPACK_PREMULTIPLY_ALPHA_WEBGL = true -> tex is premultiplied
  vec4 col = vec4(tex.rgb * v_color.rgb, tex.a) * (v_color.a * u_opacity);
  if (col.a <= 0.002) discard;
  outColor = col;
}
`

const compileShader = (gl: WebGL2RenderingContext, type: number, source: string): WebGLShader => {
  const shader = gl.createShader(type)!
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader)
    gl.deleteShader(shader)
    throw new Error(`Shader compile error: ${log}`)
  }
  return shader
}

const createProgram = (gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram => {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc)
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc)
  const program = gl.createProgram()!
  gl.attachShader(program, vs)
  gl.attachShader(program, fs)
  gl.linkProgram(program)
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program)
    gl.deleteProgram(program)
    throw new Error(`Program link error: ${log}`)
  }
  return program
}

interface GpuBufferState {
  readonly vao: WebGLVertexArrayObject
  readonly vbo: WebGLBuffer
  byteCapacity: number
  uploadedVersion: number
  count: number
}

export class MapRenderer {
  readonly canvas: HTMLCanvasElement
  private readonly gl: WebGL2RenderingContext
  private quadVbo!: WebGLBuffer

  private rectProgram!: WebGLProgram
  private rectU!: {
    readonly originDelta: WebGLUniformLocation
    readonly centerScreen: WebGLUniformLocation
    readonly viewport: WebGLUniformLocation
    readonly rot: WebGLUniformLocation
    readonly worldSize: WebGLUniformLocation
    readonly dpr: WebGLUniformLocation
    readonly opacity: WebGLUniformLocation
    readonly useDepth: WebGLUniformLocation
    readonly depthStep: WebGLUniformLocation
  }

  private arrowProgram!: WebGLProgram
  private arrowU!: {
    readonly originDelta: WebGLUniformLocation
    readonly centerScreen: WebGLUniformLocation
    readonly viewport: WebGLUniformLocation
    readonly rot: WebGLUniformLocation
    readonly worldSize: WebGLUniformLocation
    readonly dpr: WebGLUniformLocation
  }

  private textProgram!: WebGLProgram
  private textU!: {
    readonly originDelta: WebGLUniformLocation
    readonly centerScreen: WebGLUniformLocation
    readonly viewport: WebGLUniformLocation
    readonly rot: WebGLUniformLocation
    readonly worldSize: WebGLUniformLocation
    readonly useDepth: WebGLUniformLocation
    readonly depthStep: WebGLUniformLocation
    readonly atlas: WebGLUniformLocation
    readonly opacity: WebGLUniformLocation
  }

  private atlasTexture!: WebGLTexture
  private readonly scratchCanvas: HTMLCanvasElement
  private readonly scratchCtx: CanvasRenderingContext2D
  private readonly badgeEntries = new Map<string, AtlasEntry>()
  private readonly lightNameEntries = new Map<string, AtlasEntry>()
  private readonly darkNameEntries = new Map<string, AtlasEntry>()
  private atlasDpr = 1
  private atlasX = ATLAS_PAD
  private atlasY = ATLAS_PAD
  private atlasRowH = 0
  atlasGeneration = 0

  private readonly rectBuffers = new Map<RectBatch, GpuBufferState>()
  private readonly arrowBuffers = new Map<ArrowBatch, GpuBufferState>()
  private readonly textBuffers = new Map<TextBatch, GpuBufferState>()

  private cssWidth = 0
  private cssHeight = 0
  private currentDpr = 1
  private contextLost = false
  private readonly onContextLost: (event: Event) => void
  private readonly onContextRestored: () => void

  constructor(container: HTMLElement) {
    const canvas = document.createElement("canvas")
    canvas.id = "transit-overlay"
    Object.assign(canvas.style, {
      position: "absolute",
      inset: "0",
      width: "100%",
      height: "100%",
      pointerEvents: "none"
    })
    this.canvas = canvas

    const gl = canvas.getContext("webgl2", {
      alpha: true,
      antialias: false,
      depth: true,
      premultipliedAlpha: true,
      preserveDrawingBuffer: false,
      powerPreference: "default"
    })
    if (gl === null) throw new Error("WebGL2 context unavailable")
    this.gl = gl

    this.scratchCanvas = document.createElement("canvas")
    this.scratchCanvas.width = 512
    this.scratchCanvas.height = 64
    this.scratchCtx = this.scratchCanvas.getContext("2d", { willReadFrequently: true })!
    this.atlasDpr = Math.min(2, Math.max(0.5, window.devicePixelRatio || 1))

    this.initGl()

    this.onContextLost = (event: Event) => {
      event.preventDefault()
      this.contextLost = true
    }
    this.onContextRestored = () => {
      this.contextLost = false
      this.rectBuffers.clear()
      this.arrowBuffers.clear()
      this.textBuffers.clear()
      this.initGl()
      this.clearAtlas()
      if (this.cssWidth > 0 && this.cssHeight > 0) {
        const w = this.cssWidth
        const h = this.cssHeight
        this.cssWidth = 0
        this.cssHeight = 0
        this.resize(w, h, this.currentDpr)
      }
    }
    canvas.addEventListener("webglcontextlost", this.onContextLost)
    canvas.addEventListener("webglcontextrestored", this.onContextRestored)
    container.appendChild(canvas)
  }

  private initGl() {
    const gl = this.gl
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    gl.depthFunc(gl.LEQUAL)
    gl.clearColor(0, 0, 0, 0)
    gl.clearDepth(1.0)

    this.quadVbo = gl.createBuffer()!
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)

    this.rectProgram = createProgram(gl, RECT_VS, RECT_FS)
    this.rectU = {
      originDelta: gl.getUniformLocation(this.rectProgram, "u_originDelta")!,
      centerScreen: gl.getUniformLocation(this.rectProgram, "u_centerScreen")!,
      viewport: gl.getUniformLocation(this.rectProgram, "u_viewport")!,
      rot: gl.getUniformLocation(this.rectProgram, "u_rot")!,
      worldSize: gl.getUniformLocation(this.rectProgram, "u_worldSize")!,
      dpr: gl.getUniformLocation(this.rectProgram, "u_dpr")!,
      opacity: gl.getUniformLocation(this.rectProgram, "u_opacity")!,
      useDepth: gl.getUniformLocation(this.rectProgram, "u_useDepth")!,
      depthStep: gl.getUniformLocation(this.rectProgram, "u_depthStep")!
    }

    this.arrowProgram = createProgram(gl, ARROW_VS, ARROW_FS)
    this.arrowU = {
      originDelta: gl.getUniformLocation(this.arrowProgram, "u_originDelta")!,
      centerScreen: gl.getUniformLocation(this.arrowProgram, "u_centerScreen")!,
      viewport: gl.getUniformLocation(this.arrowProgram, "u_viewport")!,
      rot: gl.getUniformLocation(this.arrowProgram, "u_rot")!,
      worldSize: gl.getUniformLocation(this.arrowProgram, "u_worldSize")!,
      dpr: gl.getUniformLocation(this.arrowProgram, "u_dpr")!
    }

    this.textProgram = createProgram(gl, TEXT_VS, TEXT_FS)
    this.textU = {
      originDelta: gl.getUniformLocation(this.textProgram, "u_originDelta")!,
      centerScreen: gl.getUniformLocation(this.textProgram, "u_centerScreen")!,
      viewport: gl.getUniformLocation(this.textProgram, "u_viewport")!,
      rot: gl.getUniformLocation(this.textProgram, "u_rot")!,
      worldSize: gl.getUniformLocation(this.textProgram, "u_worldSize")!,
      useDepth: gl.getUniformLocation(this.textProgram, "u_useDepth")!,
      depthStep: gl.getUniformLocation(this.textProgram, "u_depthStep")!,
      atlas: gl.getUniformLocation(this.textProgram, "u_atlas")!,
      opacity: gl.getUniformLocation(this.textProgram, "u_opacity")!
    }

    this.atlasTexture = gl.createTexture()!
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.atlasTexture)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, ATLAS_WIDTH, ATLAS_HEIGHT, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
  }

  resize(cssWidth: number, cssHeight: number, dpr: number) {
    if (this.contextLost || cssWidth <= 0 || cssHeight <= 0) return
    const cappedDpr = Math.min(2, Math.max(0.5, Number.isFinite(dpr) ? dpr : 1))
    if (cssWidth === this.cssWidth && cssHeight === this.cssHeight && cappedDpr === this.currentDpr) return
    this.cssWidth = cssWidth
    this.cssHeight = cssHeight
    this.currentDpr = cappedDpr
    const targetW = Math.max(1, Math.round(cssWidth * cappedDpr))
    const targetH = Math.max(1, Math.round(cssHeight * cappedDpr))
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW
      this.canvas.height = targetH
    }
    this.gl.viewport(0, 0, targetW, targetH)
    if (cappedDpr !== this.atlasDpr) {
      this.atlasDpr = cappedDpr
      this.clearAtlas()
    }
  }

  private clearAtlas() {
    this.clearAtlasEntries()
    this.atlasX = ATLAS_PAD
    this.atlasY = ATLAS_PAD
    this.atlasRowH = 0
    this.atlasGeneration++
    if (!this.contextLost) {
      const gl = this.gl
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, this.atlasTexture)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, ATLAS_WIDTH, ATLAS_HEIGHT, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    }
  }

  private clearAtlasEntries() {
    this.badgeEntries.clear()
    this.lightNameEntries.clear()
    this.darkNameEntries.clear()
  }

  private entriesFor(style: LabelStyle) {
    return style === "stopNameLight" ? this.lightNameEntries : style === "stopNameDark" ? this.darkNameEntries : this.badgeEntries
  }

  hasLabel(text: string, style: LabelStyle): boolean {
    return this.entriesFor(style).has(text)
  }

  getLabel(text: string, style: LabelStyle): AtlasEntry {
    const existing = this.entriesFor(style).get(text)
    if (existing !== undefined) return existing

    const dpr = this.atlasDpr
    const ctx = this.scratchCtx
    const isName = style === "stopNameLight" || style === "stopNameDark"
    const fontSize = isName ? 14 : 12
    const fontWeight = isName ? 500 : 600
    const outlinePx = isName ? 1.75 : 0
    const padCss = isName ? 3 : 2

    ctx.font = `${fontWeight} ${fontSize}px system-ui, sans-serif`
    ctx.textAlign = "center"
    ctx.textBaseline = "middle"
    const metrics = ctx.measureText(text)
    const inkLeft = Number.isFinite(metrics.actualBoundingBoxLeft) ? metrics.actualBoundingBoxLeft : metrics.width / 2
    const inkRight = Number.isFinite(metrics.actualBoundingBoxRight) ? metrics.actualBoundingBoxRight : metrics.width / 2
    const inkAscent = Number.isFinite(metrics.actualBoundingBoxAscent) ? metrics.actualBoundingBoxAscent : fontSize * 0.4
    const inkDescent = Number.isFinite(metrics.actualBoundingBoxDescent) ? metrics.actualBoundingBoxDescent : fontSize * 0.4
    const textW = Math.ceil(Math.max(metrics.width, inkLeft + inkRight))
    const cssW = Math.max(1, textW + padCss * 2)
    const cssH = Math.ceil(Math.max(fontSize * 1.35, inkAscent + inkDescent)) + padCss * 2
    const pxW = Math.min(ATLAS_WIDTH - ATLAS_PAD * 2, Math.ceil(cssW * dpr))
    const pxH = Math.min(256, Math.ceil(cssH * dpr))

    if (this.scratchCanvas.width < pxW || this.scratchCanvas.height < pxH) {
      this.scratchCanvas.width = Math.max(this.scratchCanvas.width, pxW)
      this.scratchCanvas.height = Math.max(this.scratchCanvas.height, pxH)
    }

    if (this.atlasX + pxW + ATLAS_PAD > ATLAS_WIDTH) {
      this.atlasX = ATLAS_PAD
      this.atlasY += this.atlasRowH + ATLAS_PAD
      this.atlasRowH = 0
    }
    if (this.atlasY + pxH + ATLAS_PAD > ATLAS_HEIGHT) {
      this.clearAtlas()
    }

    const drawCssW = pxW / dpr
    const drawCssH = pxH / dpr
    ctx.save()
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, drawCssW + 2, drawCssH + 2)
    ctx.font = `${fontWeight} ${fontSize}px system-ui, sans-serif`
    ctx.textAlign = "center"
    ctx.textBaseline = "middle"
    const cx = drawCssW / 2 + (isName ? 0 : (inkLeft - inkRight) / 2)
    const cy = drawCssH / 2 + (isName ? 0 : (inkAscent - inkDescent) / 2)

    if (isName) {
      ctx.lineJoin = "round"
      ctx.miterLimit = 2
      ctx.lineWidth = outlinePx * 2
      ctx.strokeStyle = style === "stopNameDark" ? "rgb(24, 24, 26)" : "rgb(255, 255, 255)"
      ctx.strokeText(text, cx, cy)
      ctx.fillStyle = style === "stopNameDark" ? "rgb(220, 220, 220)" : "rgb(51, 51, 51)"
      ctx.fillText(text, cx, cy)
    } else {
      ctx.fillStyle = "#ffffff"
      ctx.fillText(text, cx, cy)
    }
    ctx.restore()

    if (!this.contextLost) {
      const gl = this.gl
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, this.atlasTexture)
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 1)
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        this.atlasX,
        this.atlasY,
        pxW,
        pxH,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        this.scratchCanvas
      )
    }

    const entry: AtlasEntry = {
      halfW: drawCssW / 2,
      halfH: drawCssH / 2,
      u0: this.atlasX / ATLAS_WIDTH,
      v0: this.atlasY / ATLAS_HEIGHT,
      u1: (this.atlasX + pxW) / ATLAS_WIDTH,
      v1: (this.atlasY + pxH) / ATLAS_HEIGHT
    }
    this.atlasX += pxW + ATLAS_PAD
    if (pxH > this.atlasRowH) this.atlasRowH = pxH
    this.entriesFor(style).set(text, entry)
    return entry
  }

  private getRectBuffer(batch: RectBatch): GpuBufferState {
    let state = this.rectBuffers.get(batch)
    if (state !== undefined) return state
    const gl = this.gl
    const vao = gl.createVertexArray()!
    const vbo = gl.createBuffer()!
    gl.bindVertexArray(vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo)
    const stride = RECT_STRIDE * 4
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, stride, 0)
    gl.vertexAttribDivisor(1, 1)
    gl.enableVertexAttribArray(2)
    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, stride, 8)
    gl.vertexAttribDivisor(2, 1)
    gl.enableVertexAttribArray(3)
    gl.vertexAttribPointer(3, 4, gl.FLOAT, false, stride, 16)
    gl.vertexAttribDivisor(3, 1)
    gl.enableVertexAttribArray(4)
    gl.vertexAttribPointer(4, 4, gl.FLOAT, false, stride, 32)
    gl.vertexAttribDivisor(4, 1)
    gl.enableVertexAttribArray(5)
    gl.vertexAttribPointer(5, 4, gl.FLOAT, false, stride, 48)
    gl.vertexAttribDivisor(5, 1)
    gl.bindVertexArray(null)
    state = { vao, vbo, byteCapacity: 0, uploadedVersion: -1, count: 0 }
    this.rectBuffers.set(batch, state)
    return state
  }

  private getArrowBuffer(batch: ArrowBatch): GpuBufferState {
    let state = this.arrowBuffers.get(batch)
    if (state !== undefined) return state
    const gl = this.gl
    const vao = gl.createVertexArray()!
    const vbo = gl.createBuffer()!
    gl.bindVertexArray(vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo)
    const stride = ARROW_STRIDE * 4
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, stride, 0)
    gl.vertexAttribDivisor(1, 1)
    gl.enableVertexAttribArray(2)
    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, stride, 8)
    gl.vertexAttribDivisor(2, 1)
    gl.enableVertexAttribArray(3)
    gl.vertexAttribPointer(3, 2, gl.FLOAT, false, stride, 16)
    gl.vertexAttribDivisor(3, 1)
    gl.enableVertexAttribArray(4)
    gl.vertexAttribPointer(4, 4, gl.FLOAT, false, stride, 24)
    gl.vertexAttribDivisor(4, 1)
    gl.bindVertexArray(null)
    state = { vao, vbo, byteCapacity: 0, uploadedVersion: -1, count: 0 }
    this.arrowBuffers.set(batch, state)
    return state
  }

  private getTextBuffer(batch: TextBatch): GpuBufferState {
    let state = this.textBuffers.get(batch)
    if (state !== undefined) return state
    const gl = this.gl
    const vao = gl.createVertexArray()!
    const vbo = gl.createBuffer()!
    gl.bindVertexArray(vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo)
    const stride = TEXT_STRIDE * 4
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, stride, 0)
    gl.vertexAttribDivisor(1, 1)
    gl.enableVertexAttribArray(2)
    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, stride, 8)
    gl.vertexAttribDivisor(2, 1)
    gl.enableVertexAttribArray(3)
    gl.vertexAttribPointer(3, 2, gl.FLOAT, false, stride, 16)
    gl.vertexAttribDivisor(3, 1)
    gl.enableVertexAttribArray(4)
    gl.vertexAttribPointer(4, 4, gl.FLOAT, false, stride, 24)
    gl.vertexAttribDivisor(4, 1)
    gl.enableVertexAttribArray(5)
    gl.vertexAttribPointer(5, 4, gl.FLOAT, false, stride, 40)
    gl.vertexAttribDivisor(5, 1)
    gl.bindVertexArray(null)
    state = { vao, vbo, byteCapacity: 0, uploadedVersion: -1, count: 0 }
    this.textBuffers.set(batch, state)
    return state
  }

  private uploadIfNeeded(state: GpuBufferState, data: Float32Array, count: number, stride: number, version: number) {
    if (state.uploadedVersion === version) return
    state.uploadedVersion = version
    state.count = count
    const gl = this.gl
    const bytesNeeded = count * stride * 4
    gl.bindBuffer(gl.ARRAY_BUFFER, state.vbo)
    if (bytesNeeded > state.byteCapacity) {
      const nextCap = Math.max(bytesNeeded, state.byteCapacity * 2, 4096)
      gl.bufferData(gl.ARRAY_BUFFER, nextCap, gl.DYNAMIC_DRAW)
      state.byteCapacity = nextCap
    }
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, data, 0, count * stride)
  }

  beginFrame(cam: CameraView) {
    if (this.contextLost || cam.width <= 0 || cam.height <= 0) return
    this.resize(cam.width, cam.height, cam.dpr)
    const gl = this.gl
    gl.depthMask(true)
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
    gl.disable(gl.DEPTH_TEST)
    gl.depthMask(false)
  }

  drawRects(batch: RectBatch, cam: CameraView, opacity = 1, stacked = false) {
    if (this.contextLost || batch.count === 0 || opacity <= 0 || cam.width <= 0 || cam.height <= 0) return
    const gl = this.gl
    const state = this.getRectBuffer(batch)
    this.uploadIfNeeded(state, batch.data, batch.count, RECT_STRIDE, batch.version)

    if (stacked) {
      gl.enable(gl.DEPTH_TEST)
      gl.depthMask(true)
    } else {
      gl.disable(gl.DEPTH_TEST)
      gl.depthMask(false)
    }

    let dwx = batch.originWx - cam.centerWx
    if (dwx > 0.5) dwx -= 1
    else if (dwx < -0.5) dwx += 1
    const dwy = batch.originWy - cam.centerWy

    gl.useProgram(this.rectProgram)
    gl.uniform2f(this.rectU.originDelta, dwx, dwy)
    gl.uniform2f(this.rectU.centerScreen, cam.centerScreenX, cam.centerScreenY)
    gl.uniform2f(this.rectU.viewport, cam.width, cam.height)
    gl.uniform2f(this.rectU.rot, cam.cosB, cam.sinB)
    gl.uniform1f(this.rectU.worldSize, cam.worldSize)
    gl.uniform1f(this.rectU.dpr, this.currentDpr)
    gl.uniform1f(this.rectU.opacity, opacity)
    gl.uniform1f(this.rectU.useDepth, stacked ? 1 : 0)
    gl.uniform1f(this.rectU.depthStep, 1.8 / Math.max(1, state.count))

    gl.bindVertexArray(state.vao)
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, state.count)
    gl.bindVertexArray(null)
  }

  drawArrows(batch: ArrowBatch, cam: CameraView) {
    if (this.contextLost || batch.count === 0 || cam.width <= 0 || cam.height <= 0) return
    const gl = this.gl
    const state = this.getArrowBuffer(batch)
    this.uploadIfNeeded(state, batch.data, batch.count, ARROW_STRIDE, batch.version)

    gl.disable(gl.DEPTH_TEST)
    gl.depthMask(false)

    let dwx = batch.originWx - cam.centerWx
    if (dwx > 0.5) dwx -= 1
    else if (dwx < -0.5) dwx += 1
    const dwy = batch.originWy - cam.centerWy

    gl.useProgram(this.arrowProgram)
    gl.uniform2f(this.arrowU.originDelta, dwx, dwy)
    gl.uniform2f(this.arrowU.centerScreen, cam.centerScreenX, cam.centerScreenY)
    gl.uniform2f(this.arrowU.viewport, cam.width, cam.height)
    gl.uniform2f(this.arrowU.rot, cam.cosB, cam.sinB)
    gl.uniform1f(this.arrowU.worldSize, cam.worldSize)
    gl.uniform1f(this.arrowU.dpr, this.currentDpr)

    gl.bindVertexArray(state.vao)
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, state.count)
    gl.bindVertexArray(null)
  }

  drawTexts(batch: TextBatch, cam: CameraView, opacity = 1, stacked = false) {
    if (this.contextLost || batch.count === 0 || opacity <= 0 || cam.width <= 0 || cam.height <= 0) return
    const gl = this.gl
    const state = this.getTextBuffer(batch)
    this.uploadIfNeeded(state, batch.data, batch.count, TEXT_STRIDE, batch.version)

    if (stacked) {
      gl.enable(gl.DEPTH_TEST)
      gl.depthMask(false)
    } else {
      gl.disable(gl.DEPTH_TEST)
      gl.depthMask(false)
    }

    let dwx = batch.originWx - cam.centerWx
    if (dwx > 0.5) dwx -= 1
    else if (dwx < -0.5) dwx += 1
    const dwy = batch.originWy - cam.centerWy

    gl.useProgram(this.textProgram)
    gl.uniform2f(this.textU.originDelta, dwx, dwy)
    gl.uniform2f(this.textU.centerScreen, cam.centerScreenX, cam.centerScreenY)
    gl.uniform2f(this.textU.viewport, cam.width, cam.height)
    gl.uniform2f(this.textU.rot, cam.cosB, cam.sinB)
    gl.uniform1f(this.textU.worldSize, cam.worldSize)
    gl.uniform1f(this.textU.useDepth, stacked ? 1 : 0)
    gl.uniform1f(this.textU.depthStep, 1.8 / Math.max(1, state.count))
    gl.uniform1f(this.textU.opacity, opacity)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.atlasTexture)
    gl.uniform1i(this.textU.atlas, 0)

    gl.bindVertexArray(state.vao)
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, state.count)
    gl.bindVertexArray(null)
  }

  destroy() {
    this.canvas.removeEventListener("webglcontextlost", this.onContextLost)
    this.canvas.removeEventListener("webglcontextrestored", this.onContextRestored)
    const gl = this.gl
    if (!this.contextLost) {
      for (const s of this.rectBuffers.values()) {
        gl.deleteVertexArray(s.vao)
        gl.deleteBuffer(s.vbo)
      }
      for (const s of this.arrowBuffers.values()) {
        gl.deleteVertexArray(s.vao)
        gl.deleteBuffer(s.vbo)
      }
      for (const s of this.textBuffers.values()) {
        gl.deleteVertexArray(s.vao)
        gl.deleteBuffer(s.vbo)
      }
      gl.deleteBuffer(this.quadVbo)
      gl.deleteTexture(this.atlasTexture)
      gl.deleteProgram(this.rectProgram)
      gl.deleteProgram(this.arrowProgram)
      gl.deleteProgram(this.textProgram)
    }
    this.rectBuffers.clear()
    this.arrowBuffers.clear()
    this.textBuffers.clear()
    this.clearAtlasEntries()
    this.scratchCanvas.width = 0
    this.scratchCanvas.height = 0
    this.canvas.width = 0
    this.canvas.height = 0
    gl.getExtension("WEBGL_lose_context")?.loseContext()
    this.canvas.remove()
  }
}

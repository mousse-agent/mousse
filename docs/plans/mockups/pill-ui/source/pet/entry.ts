// Mockup bundle: the shipped clay-mouse shader and motion, plus the pill's proposed states (pillPoses.ts).
import { MICE_FRAGMENT_SHADER, MICE_UNIFORMS, MICE_VERTEX_SHADER } from '../../../../../../src/renderer/components/bots/face/miceShader'
import { faceUniforms, stillPose } from '../../../../../../src/renderer/components/bots/face/facePoses'
import { BOT_ACCESSORIES, BOT_COLOURS, BOT_COLOUR_HEX, BOT_EYES, BOT_KINDS, normalizeBotLook, BOT_ACCESSORY_LABELS, BOT_EYES_LABELS } from '../../../../../../src/shared/bots/personal/look'
import { PillMotion, PILL_LOOPS } from './pillPoses'

function createPetGl(canvas: HTMLCanvasElement, opts: WebGLContextAttributes = {}) {
  const gl = canvas.getContext('webgl', { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: true, ...opts })
  if (!gl) return null
  const sh = (type: number, src: string) => { const s = gl.createShader(type)!; gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || 'compile'); return s }
  const pr = gl.createProgram()!
  gl.attachShader(pr, sh(gl.VERTEX_SHADER, MICE_VERTEX_SHADER))
  gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, MICE_FRAGMENT_SHADER))
  gl.bindAttribLocation(pr, 0, 'a')
  gl.linkProgram(pr)
  if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(pr) || 'link')
  gl.useProgram(pr)
  const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
  const U: Record<string, WebGLUniformLocation | null> = {}
  for (const n of MICE_UNIFORMS) U[n] = gl.getUniformLocation(pr, n)
  const draw = (x: number, y: number, side: number, u: ReturnType<typeof faceUniforms>) => {
    const glY = canvas.height - y - side
    gl.viewport(x, glY, side, side)
    gl.uniform2f(U.uRes, side, side)
    gl.uniform2f(U.uOrg, x + u.pan[0] * side, glY + u.pan[1] * side)
    gl.uniform3fv(U.uCol, u.uCol); gl.uniform4fv(U.uAC, u.uAC); gl.uniform1f(U.uAcc, u.uAcc)
    gl.uniform4fv(U.uB, u.uB); gl.uniform4fv(U.uH, u.uH); gl.uniform4fv(U.uH2, u.uH2)
    gl.uniform4fv(U.uE, u.uE); gl.uniform4fv(U.uE2, u.uE2); gl.uniform4fv(U.uV, u.uV); gl.uniform4fv(U.uK, u.uK)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }
  const clear = () => { gl.viewport(0, 0, canvas.width, canvas.height); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT) }
  const info = gl.getExtension('WEBGL_debug_renderer_info') as { UNMASKED_RENDERER_WEBGL: number } | null
  return { gl, draw, clear, renderer: info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : 'unknown' }
}

;(window as unknown as Record<string, unknown>).MoussePet = {
  createPetGl, PillMotion, PILL_LOOPS, faceUniforms, stillPose, normalizeBotLook,
  colours: BOT_COLOURS, colourHex: BOT_COLOUR_HEX, accessories: BOT_ACCESSORIES, accessoryLabels: BOT_ACCESSORY_LABELS,
  eyes: BOT_EYES, eyeLabels: BOT_EYES_LABELS, kinds: BOT_KINDS
}

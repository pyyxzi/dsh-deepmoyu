/** Strict isolated host double: real binary input and native GenerateOptions, no network. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

export const VALID_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP8r+DAwMDAxAAGABFdAWPYSWFdAAAAAElFTkSuQmCC', 'base64')
const crc32 = bytes => { let crc = 0xffffffff; for (const byte of bytes) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1 }; return (crc ^ 0xffffffff) >>> 0 }
export function pngFixture(label = '') {
  const type = Buffer.from('tEXt'), body = Buffer.from(`Comment\0${label}`), length = Buffer.alloc(4), crc = Buffer.alloc(4)
  length.writeUInt32BE(body.length); crc.writeUInt32BE(crc32(Buffer.concat([type, body])))
  return Buffer.concat([VALID_PNG.subarray(0, -12), length, type, body, crc, VALID_PNG.subarray(-12)])
}
export const VISION_VERDICT = Object.freeze({ suitable: true, score: 91,
  meaning: '小猫睁大眼睛，表达突然发现新东西的好奇', contexts: ['发现有趣细节时', '想继续了解时'],
  emotions: ['好奇', '惊讶'], tags: ['好奇', '猫'], reason: '静态画面清楚，表情明确，适合自然接话' })

export function createVisionHost({ verdict = VISION_VERDICT, text, onRequest = () => {} } = {}) {
  const images = new Map(), requests = [], saved = []
  const attachments = { async saveImage(input) {
    assert.ok(Buffer.isBuffer(input.data), 'native attachments.saveImage must receive a Buffer, never a base64 string or path')
    assert.ok(input.data.length > 0)
    assert.match(input.mediaType, /^image\/(png|jpeg|webp)$/)
    const attachment = { attachmentId: 'sha256:' + createHash('sha256').update(input.data).digest('hex'), mediaType: input.mediaType, width: 2, height: 2 }
    images.set(attachment.attachmentId, Buffer.from(input.data)); saved.push({ ...input, data: Buffer.from(input.data) })
    return attachment
  } }
  const llm = {
    async resolveModelInfo() { return { inputModalities: ['text', 'image'] } },
    async prepareCall(config) {
      assert.ok(config.provider && config.model)
      return { config, async *stream(options) {
        assert.equal(typeof options.system, 'string', 'native GenerateOptions requires system')
        assert.equal(options.systemPrompt, undefined, 'old systemPrompt contract must not return')
        assert.match(options.system, /80分|80 分/)
        const image = options.messages[0].content.find(part => part.type === 'image')
        assert.ok(image?.attachment?.attachmentId, 'model must receive an actual image attachment')
        const bytes = images.get(image.attachment.attachmentId)
        assert.ok(Buffer.isBuffer(bytes), 'image must be the attachment generated from these bytes')
        const request = { config, options, bytes }
        requests.push(request); await onRequest(request)
        const result = typeof verdict === 'function' ? await verdict(request) : verdict
        yield { type: 'text-delta', text: text === undefined ? JSON.stringify(result) : text }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } }
    },
  }
  return { llm, attachments, requests, saved }
}

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { videoHistoryEventForTool, projectVideoHistory, renderDailyJournal, writeDailyJournal } from '../lib/video-history.mjs'

const A = 'BV14AHP6VExR'
const at = '2026-11-23T10:00:00.000Z'

test('video history captures the discovery source and useful public metadata without subtitle text', () => {
  const event = videoHistoryEventForTool({ tool: 'bili_search', args: { keyword: '手工动画', page: 2 }, at,
    result: { fresh: [{ bvid: A, title: '纸片会自己走路', owner: { name: '小作者' }, play: 50000 }] } })
  assert.equal(event.kind, 'discover')
  assert.equal(event.source, '搜索：手工动画（第2页）')
  assert.deepEqual(event.videos, [{ bvid: A, title: '纸片会自己走路', author: '小作者' }])
  assert.doesNotMatch(JSON.stringify(event), /50000|subtitle|cookie|SESSDATA/)
})

test('video history distinguishes read, skipped and deferred subtitle outcomes', () => {
  const read = videoHistoryEventForTool({ tool: 'bili_subtitle', args: { bvid: A }, at,
    progress: { lastDiscovery: { tool: 'bili_hot_videos', page: 1 } },
    result: { bvid: A, title: '纸片会自己走路', segments: 12, duration: 93, text: '这段私有原文不应落入日报' } })
  assert.deepEqual({ kind: read.kind, status: read.status, segments: read.segments, duration: read.duration, source: read.source },
    { kind: 'subtitle', status: 'read', segments: 12, duration: 93, source: '全站热门' })
  assert.equal(Object.hasOwn(read, 'text'), false)
  const skipped = videoHistoryEventForTool({ tool: 'bili_subtitle', args: { bvid: A }, at,
    result: { bvid: A, title: '纸片会自己走路', segments: 0, text: '', message: '该视频没有字幕' } })
  assert.equal(skipped.status, 'skipped')
  assert.equal(skipped.reason, '该视频没有字幕')
  const deferred = videoHistoryEventForTool({ tool: 'bili_subtitle', args: { bvid: A }, at,
    result: { bvid: A, error: '暂时取不到', retryAt: '2026-11-23T10:05:00.000Z', guard_status: 'pending' } })
  assert.equal(deferred.status, 'deferred')
  assert.equal(deferred.reason, '暂时取不到')
  assert.equal(deferred.retryAt, '2026-11-23T10:05:00.000Z')
})

test('cards keep the latest action and time, while observations come only from saved notes', () => {
  const events = [
    { at, data: { videoHistory: { kind: 'discover', source: '搜索：手工动画', videos: [{ bvid: A, title: '纸片会自己走路', author: '小作者' }] } } },
    { at: '2026-11-23T10:02:00.000Z', data: { videoHistory: { kind: 'subtitle', bvid: A, title: '纸片会自己走路', status: 'read', segments: 12, source: '搜索：手工动画' } } },
    { at: '2026-11-23T10:04:00.000Z', data: { videoHistory: { kind: 'observation', bvid: A, source: 'say', text: '转场居然是拿手指一格格推出来的。' } } },
    { at: '2026-11-23T10:05:00.000Z', data: { videoHistory: { kind: 'action', bvid: A, action: '视频评论' } } },
  ]
  const projection = projectVideoHistory(events)
  assert.equal(projection.items.length, 1)
  assert.deepEqual(projection.items[0], {
    bvid: A, title: '纸片会自己走路', author: '小作者', source: '搜索：手工动画',
    subtitleStatus: 'read', subtitleReason: '', subtitleAt: '2026-11-23T10:02:00.000Z', segments: 12,
    lastAction: '视频评论', lastActionAt: '2026-11-23T10:05:00.000Z',
    observations: [{ source: 'say', text: '转场居然是拿手指一格格推出来的。', at: '2026-11-23T10:04:00.000Z' }],
    url: `https://www.bilibili.com/video/${A}`,
  })
})

test('daily journal is factual, idempotent, date-scoped and does not copy subtitles or DMs', () => {
  const root = mkdtempSync(join(tmpdir(), 'deepmoyu-video-history-'))
  try {
    const events = [
      { at: '2026-11-23T10:02:00.000Z', data: { videoHistory: { kind: 'subtitle', bvid: A, title: '纸片会自己走路', source: '搜索：手工动画', status: 'read', segments: 12 } } },
      { at: '2026-11-23T10:04:00.000Z', data: { videoHistory: { kind: 'observation', bvid: A, source: 'curiosity', text: '这次才发现它用的是逐格拍摄。' } } },
      { at: '2026-11-23T10:06:00.000Z', data: { kind: 'done', tool: 'bili_dm_reply', text: '私信正文不能进日报', videoHistory: { kind: 'action', bvid: A, action: '回复私信' } } },
    ]
    const first = writeDailyJournal(root, '2026-11-23', events)
    const content = readFileSync(first.path, 'utf8')
    assert.match(content, /纸片会自己走路/)
    assert.match(content, /搜索：手工动画/)
    assert.match(content, /逐格拍摄/)
    assert.doesNotMatch(content, /不能进日报|私信正文/)
    assert.equal(writeDailyJournal(root, '2026-11-23', events).written, false)
    const empty = renderDailyJournal('2026-11-24', [])
    assert.match(empty, /没有可回看的视频记录/)
    assert.doesNotMatch(empty, /有趣|喜欢|好玩/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('date projection follows the local records day index around midnight', () => {
  const localMidnight = new Date(2026, 10, 23, 0, 30)
  const date = `${localMidnight.getFullYear()}-${String(localMidnight.getMonth() + 1).padStart(2, '0')}-${String(localMidnight.getDate()).padStart(2, '0')}`
  const projection = projectVideoHistory([{ at: localMidnight.toISOString(), data: { videoHistory: {
    kind: 'subtitle', bvid: A, title: '本地午夜附近的视频', source: '全站热门', status: 'read', segments: 1,
  } } }], { date })
  assert.equal(projection.items.length, 1)
  assert.equal(projection.items[0].title, '本地午夜附近的视频')
})

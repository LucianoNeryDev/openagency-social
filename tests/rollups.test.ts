import { describe, expect, it } from 'vitest'
import { computeBrandDayRollups, computeBrandDayRollupsDetailed, mergeBrandDayRollup, rollupDaysWindow } from '../src/rollups.js'

const channel = '00000000-0000-4000-8000-000000000001'
const otherChannel = '00000000-0000-4000-8000-000000000002'
const base = { organizationId: 'org-1' }

describe('brand day rollups', () => {
  it('sums day rows per channel and day and prefers them over samples for the same job and day', () => {
    const rollups = computeBrandDayRollups({
      dayRows: [
        { ...base, jobId: 'job-a', channelId: channel, day: '2026-12-01', values: { views: 120, likes: 4, comments: 1 } },
        { ...base, jobId: 'job-b', channelId: channel, day: '2026-12-01', values: { views: 30, shares: 2 } },
        // X day rows arrive as impressions, replies, reposts and bookmarks.
        { ...base, jobId: 'job-c', channelId: otherChannel, day: '2026-12-01', values: { impressions: 500, likes: 10, replies: 3, reposts: 2, bookmarks: 1 } },
      ],
      samples: [
        // Same job and day as a day row: must not be added again.
        { ...base, jobId: 'job-a', channelId: channel, collectedAt: new Date('2026-12-01T10:00:00Z'), values: { views: 100, likes: 3 } },
        { ...base, jobId: 'job-a', channelId: channel, collectedAt: new Date('2026-12-02T10:00:00Z'), values: { views: 140, likes: 4 } },
      ],
      followerSamples: [],
    })
    expect(rollups).toEqual([
      { ...base, channelId: channel, day: '2026-12-01', views: 150, engagements: 7, followers: null },
      // 2026-12-02 from the sample delta: 140-100 views, 4-3 likes.
      { ...base, channelId: channel, day: '2026-12-02', views: 40, engagements: 1, followers: null },
      { ...base, channelId: otherChannel, day: '2026-12-01', views: 500, engagements: 16, followers: null },
    ])
  })

  it('derives days without day rows from the growth between the daily latest samples, never the first day', () => {
    const rollups = computeBrandDayRollups({
      dayRows: [],
      samples: [
        { ...base, jobId: 'job-a', channelId: channel, collectedAt: new Date('2026-12-01T08:00:00Z'), values: { views: 100, likes: 10, comments: 2 } },
        { ...base, jobId: 'job-a', channelId: channel, collectedAt: new Date('2026-12-01T20:00:00Z'), values: { views: 120, likes: 12, comments: 2 } },
        { ...base, jobId: 'job-a', channelId: channel, collectedAt: new Date('2026-12-02T09:00:00Z'), values: { views: 150, likes: 14, comments: 2 } },
        // A count that dropped (the platform changed it) never makes a negative day.
        { ...base, jobId: 'job-a', channelId: channel, collectedAt: new Date('2026-12-03T09:00:00Z'), values: { views: 90, likes: 14, comments: 2 } },
      ],
      followerSamples: [],
    })
    expect(rollups).toEqual([
      { ...base, channelId: channel, day: '2026-12-02', views: 30, engagements: 2, followers: null },
      { ...base, channelId: channel, day: '2026-12-03', views: 0, engagements: 0, followers: null },
    ])
  })

  it('keeps the latest follower count of each day and leaves missing metrics null', () => {
    const rollups = computeBrandDayRollups({
      dayRows: [],
      samples: [],
      followerSamples: [
        { ...base, channelId: channel, collectedAt: new Date('2026-12-01T08:00:00Z'), followers: 100 },
        { ...base, channelId: channel, collectedAt: new Date('2026-12-01T20:00:00Z'), followers: 105 },
        { ...base, channelId: channel, collectedAt: new Date('2026-12-02T08:00:00Z'), followers: 110 },
      ],
    })
    expect(rollups).toEqual([
      { ...base, channelId: channel, day: '2026-12-01', views: null, engagements: null, followers: 105 },
      { ...base, channelId: channel, day: '2026-12-02', views: null, engagements: null, followers: 110 },
    ])
    expect(computeBrandDayRollups({ dayRows: [], samples: [], followerSamples: [] })).toEqual([])
  })
})

describe('X snapshots, sample gaps and date windows (E191 second review)', () => {
  it('turns consecutive X day snapshots into per-post growth, leaves the unknown baseline null and ignores duplicate samples', () => {
    const xChannel = '00000000-0000-4000-8000-000000000003'
    const ytChannel = '00000000-0000-4000-8000-000000000004'
    const rollups = computeBrandDayRollups({
      dayRows: [
        { ...base, jobId: 'job-x', channelId: xChannel, day: '2026-12-01', platform: 'x',
          values: { impressions: 100, likes: 10, replies: 2, reposts: 1, quotes: 1, bookmarks: 1 } },
        { ...base, jobId: 'job-x', channelId: xChannel, day: '2026-12-02', platform: 'x',
          values: { impressions: 130, likes: 14, replies: 3, reposts: 2, quotes: 1, bookmarks: 2 } },
        { ...base, jobId: 'job-y', channelId: ytChannel, day: '2026-12-01', platform: 'youtube', values: { views: 50, likes: 4 } },
      ],
      samples: [
        // The same X snapshots as samples: never added on top of the day snapshots.
        { ...base, jobId: 'job-x', channelId: xChannel, collectedAt: new Date('2026-12-01T20:00:00Z'), platform: 'x',
          values: { views: 100, likes: 10, comments: 2, shares: 1, saves: 1 } },
        { ...base, jobId: 'job-x', channelId: xChannel, collectedAt: new Date('2026-12-02T20:00:00Z'), platform: 'x',
          values: { views: 130, likes: 14, comments: 3, shares: 2, saves: 2 } },
      ],
      followerSamples: [],
    })
    expect(rollups).toEqual([
      // X day 1 has no previous calendar-day baseline: unknown, not its cumulative total.
      { ...base, channelId: xChannel, day: '2026-12-01', views: null, engagements: null, followers: null },
      // Day 2 growth: 130-100 views; engagements 22 - 15 (likes+replies+reposts+quotes+bookmarks).
      { ...base, channelId: xChannel, day: '2026-12-02', views: 30, engagements: 7, followers: null },
      // YouTube keeps its raw views; a likes + comments + shares total would be a derived metric (DP §III.E.4.h).
      { ...base, channelId: ytChannel, day: '2026-12-01', views: 50, engagements: null, followers: null },
    ])
  })

  it('keeps the day row at a timestamp tie so growing quote counts are counted', () => {
    const xChannel = '00000000-0000-4000-8000-000000000003'
    const rollups = computeBrandDayRollups({
      dayRows: [
        { ...base, jobId: 'job-x', channelId: xChannel, day: '2026-12-01', platform: 'x', collectedAt: new Date('2026-12-01T20:00:00Z'),
          values: { impressions: 100, likes: 10, replies: 2, reposts: 1, quotes: 1, bookmarks: 1 } },
        { ...base, jobId: 'job-x', channelId: xChannel, day: '2026-12-02', platform: 'x', collectedAt: new Date('2026-12-02T20:00:00Z'),
          values: { impressions: 100, likes: 10, replies: 2, reposts: 1, quotes: 4, bookmarks: 1 } },
      ],
      samples: [
        // Written in the same read, at the exact same timestamp; the sample has no quotes count.
        { ...base, jobId: 'job-x', channelId: xChannel, platform: 'x', collectedAt: new Date('2026-12-01T20:00:00Z'),
          values: { views: 100, likes: 10, comments: 2, shares: 1, saves: 1 } },
        { ...base, jobId: 'job-x', channelId: xChannel, platform: 'x', collectedAt: new Date('2026-12-02T20:00:00Z'),
          values: { views: 100, likes: 10, comments: 2, shares: 1, saves: 1 } },
      ],
      followerSamples: [],
    })
    expect(rollups).toEqual([
      { ...base, channelId: xChannel, day: '2026-12-01', views: null, engagements: null, followers: null },
      // Only the quotes grew (1 -> 4): the day row's 18 minus 15 engagements.
      { ...base, channelId: xChannel, day: '2026-12-02', views: 0, engagements: 3, followers: null },
    ])
  })

  it('does not carry sample growth across a missing calendar day', () => {
    const rollups = computeBrandDayRollups({
      dayRows: [
        { ...base, jobId: 'job-a', channelId: channel, day: '2026-01-02', platform: 'youtube', values: { views: 20 } },
      ],
      samples: [
        { ...base, jobId: 'job-a', channelId: channel, collectedAt: new Date('2026-01-01T10:00:00Z'), platform: 'youtube', values: { views: 100 } },
        { ...base, jobId: 'job-a', channelId: channel, collectedAt: new Date('2026-01-03T10:00:00Z'), platform: 'youtube', values: { views: 130 } },
      ],
      followerSamples: [],
    })
    expect(rollups).toEqual([
      { ...base, channelId: channel, day: '2026-01-02', views: 20, engagements: null, followers: null },
      // Jan 3 has no Jan 2 sample baseline: growth stays unknown, so totals are 20 not 50.
      { ...base, channelId: channel, day: '2026-01-03', views: null, engagements: null, followers: null },
    ])
  })

  it('preserves stored totals when a rerun after sample expiry cannot recompute them', () => {
    const existing = { ...base, channelId: channel, day: '2026-12-02', views: 30, engagements: 2, followers: 50 }
    const candidate = { ...existing, views: null, engagements: null, followers: 50 }
    expect(mergeBrandDayRollup(existing, candidate, { views: false, engagements: false })).toEqual(existing)
    // A partial sum from the remaining source never overwrites a complete stored total.
    const partial = { ...existing, views: 50, engagements: 1, followers: 50 }
    expect(mergeBrandDayRollup({ ...existing, views: 90, engagements: 7 }, partial, { views: false, engagements: false }))
      .toMatchObject({ views: 90, engagements: 7, followers: 50 })
    // Days past the sample retention window keep their stored totals even if remaining inputs look complete.
    expect(mergeBrandDayRollup({ ...existing, views: 90 }, { ...existing, views: 50 }, { views: true, engagements: true }, { finalized: true }))
      .toMatchObject({ views: 90 })
    // A complete recomputation within the window updates normally; followers stay if absent now.
    expect(mergeBrandDayRollup(existing, { ...existing, views: 40, engagements: 4, followers: null }, { views: true, engagements: true }))
      .toMatchObject({ views: 40, engagements: 4, followers: 50 })
  })

  it('subtracts calendar days from the Pacific date across spring and autumn DST, never returning an extra day', () => {
    expect(rollupDaysWindow(new Date('2026-03-10T07:30:00Z'), 7)).toEqual({ today: '2026-03-10', since: '2026-03-04' })
    expect(rollupDaysWindow(new Date('2026-11-02T07:30:00Z'), 7)).toEqual({ today: '2026-11-01', since: '2026-10-26' })
    expect(rollupDaysWindow(new Date('2026-03-10T07:30:00Z'), 1)).toEqual({ today: '2026-03-10', since: '2026-03-10' })
  })
})

describe('X snapshot dates, first observations and the retention boundary (E191 second review)', () => {
  it('dates X snapshots by the Pacific day they were read and takes the latest reading of that day', () => {
    const xChannel = '00000000-0000-4000-8000-000000000005'
    const result = computeBrandDayRollupsDetailed({
      dayRows: [
        // Legacy writer: UTC-keyed day rows read at 02:00 UTC belong to the Pacific day before.
        { ...base, jobId: 'job-x', channelId: xChannel, day: '2026-05-02', platform: 'x', collectedAt: new Date('2026-05-02T02:00:00Z'), values: { impressions: 100 } },
        { ...base, jobId: 'job-x', channelId: xChannel, day: '2026-05-03', platform: 'x', collectedAt: new Date('2026-05-03T02:00:00Z'), values: { impressions: 110 } },
        // A later reading of Pacific 2 May (Pacific-keyed, the new writer) supersedes the earlier one.
        { ...base, jobId: 'job-x', channelId: xChannel, day: '2026-05-02', platform: 'x', collectedAt: new Date('2026-05-03T05:00:00Z'), values: { impressions: 115 } },
      ],
      samples: [],
      followerSamples: [],
    })
    expect(result.rows).toEqual([
      { ...base, channelId: xChannel, day: '2026-05-01', views: null, engagements: null, followers: null },
      { ...base, channelId: xChannel, day: '2026-05-02', views: 15, engagements: null, followers: null },
    ])
  })

  it('keeps the day complete for a first observation or an ordinary gap inside the retained window', () => {
    const samples = [
      { ...base, jobId: 'job-a', channelId: channel, platform: 'youtube', collectedAt: new Date('2026-05-02T10:00:00Z'), values: { views: 100 } },
      { ...base, jobId: 'job-a', channelId: channel, platform: 'youtube', collectedAt: new Date('2026-05-03T10:00:00Z'), values: { views: 130 } },
    ]
    // Post B's first observation adds nothing and must not stop A's growth updating the day.
    const withNewPost = computeBrandDayRollupsDetailed({ dayRows: [], samples: [...samples,
      { ...base, jobId: 'job-b', channelId: channel, platform: 'youtube', collectedAt: new Date('2026-05-03T12:00:00Z'), values: { views: 40 } }],
    followerSamples: [], retainedSinceDay: '2026-01-03' })
    expect(withNewPost.rows.find(row => row.day === '2026-05-03')).toMatchObject({ views: 30 })
    expect(withNewPost.complete.get(`${channel}|2026-05-03`)).toEqual({ views: true, engagements: true })

    // An ordinary gap (samples 1 and 3 May, none on 2 May) is complete too: nothing was lost.
    const gapSamples = [
      { ...base, jobId: 'job-a', channelId: channel, platform: 'youtube', collectedAt: new Date('2026-05-01T10:00:00Z'), values: { views: 100 } },
      { ...base, jobId: 'job-a', channelId: channel, platform: 'youtube', collectedAt: new Date('2026-05-03T10:00:00Z'), values: { views: 130 } },
    ]
    expect(computeBrandDayRollupsDetailed({ dayRows: [], samples: gapSamples, followerSamples: [], retainedSinceDay: '2026-01-03' })
      .complete.get(`${channel}|2026-05-03`)).toEqual({ views: true, engagements: true })
  })

  it('marks a day with a missing baseline at the retention boundary incomplete, so its stored total stays', () => {
    const samples = [
      { ...base, jobId: 'job-a', channelId: channel, platform: 'youtube', collectedAt: new Date('2026-05-01T10:00:00Z'), values: { views: 100 } },
      { ...base, jobId: 'job-a', channelId: channel, platform: 'youtube', collectedAt: new Date('2026-05-03T10:00:00Z'), values: { views: 130 } },
    ]
    // The cutoff day is 2 May: a baseline on that day may already have been deleted by retention.
    const boundary = computeBrandDayRollupsDetailed({ dayRows: [], samples, followerSamples: [], retainedSinceDay: '2026-05-02' })
    expect(boundary.complete.get(`${channel}|2026-05-03`)).toEqual({ views: false, engagements: true })
  })
})

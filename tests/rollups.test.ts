import { describe, expect, it } from 'vitest'
import { computeBrandDayRollups } from '../src/rollups.js'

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

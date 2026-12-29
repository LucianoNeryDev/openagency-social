import { z } from 'zod'
import type { ChannelKind } from '../db/schema.js'
import { invalid } from '../errors.js'

// Post formats (docs/api.md#post-formats): a channel's `settings.format`
// picks what kind of post it publishes. Without one, each adapter infers it
// from the media as it always has.

/** The formats each channel kind publishes, in the order a person would pick them. */
export const postFormats: Partial<Record<ChannelKind, readonly string[]>> = {
  instagram_account: ['feed', 'carousel', 'reel', 'story'],
  facebook_page: ['post', 'video', 'reel', 'story'],
  youtube_channel: ['video', 'short'],
  x_account: ['post', 'thread'],
  threads_account: ['post', 'thread'],
  threads_profile: ['post', 'thread'],
  tiktok_account: ['video', 'photo'],
  linkedin_profile: ['post'],
  linkedin_page: ['post'],
  linkedin_member: ['post'],
  pinterest_account: ['pin'],
  reddit_account: ['post'],
  bluesky_account: ['post', 'thread'],
  google_location: ['update'],
  telegram_channel: ['post'],
}

/** The kind's formats as `ChannelLimits.formats`; absent for kinds that publish nothing. */
export function formatsOf(kind: ChannelKind): { formats?: string[] } {
  const formats = postFormats[kind]
  return formats ? { formats: [...formats] } : {}
}

/** The format the settings ask for, or undefined when they name none (the inferred behaviour). */
/** The browser formats besides a plain post, sent to the runner as the action's own `format` field. */
export const runnerFormats = ['thread', 'photo'] as const

export function formatOf(settings: Record<string, unknown>): string | undefined {
  return typeof settings.format === 'string' ? settings.format : undefined
}

/** Refuses a `format` the kind does not publish, before the rest of the settings are read. */
export function checkFormat(kind: ChannelKind, settings: Record<string, unknown>) {
  if (!('format' in settings)) return
  const known = postFormats[kind] ?? []
  if (typeof settings.format !== 'string' || !known.includes(settings.format)) {
    throw invalid('unsupported_format', known.length ? `This channel publishes ${known.join(', ')}` : 'This channel takes no format',
      { formats: [...known] })
  }
}

/** A first comment: posted as the account right after the post, at most 2,200 characters (Instagram's caption limit, the stricter of the two). */
export const firstCommentMaxLength = 2_200
export const firstCommentSchema = z.string().trim().min(1).max(10_000).refine(text => Array.from(text).length <= firstCommentMaxLength, 'first comment too long')
  .optional()

/** Lines holding only `---` separate the posts of a thread. */
const separator = /^[ \t]*---[ \t]*$/m
export const threadParts = { min: 2, max: 25 }
/** Kinds whose platform takes a thread one post at a time: the job publishes the first, src/jobs/thread-posts.ts the rest. */
export const oneByOneThreads: ReadonlySet<ChannelKind> = new Set(['threads_profile'])

/** A thread's posts: the content split on lines that hold only `---`, each trimmed, empty ones dropped. */
export function splitThread(content: string): string[] {
  return content.split(new RegExp(separator.source, 'gm')).map(part => part.trim()).filter(Boolean)
}

/**
 * How the engine checks a channel's text for a format: `whole` against
 * `maxLength`, `parts` per post of a thread (the adapter does it), or `none`
 * when the format publishes no text (a story).
 */
export function textRule(settings: Record<string, unknown>): 'whole' | 'parts' | 'none' {
  const format = formatOf(settings)
  if (format === 'thread') return 'parts'
  if (format === 'story') return 'none'
  return 'whole'
}

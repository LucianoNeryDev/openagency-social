import { browserFeatures } from '../../platforms/browser/features.js'
import type { BrowserPlatform } from '../../db/schema.js'
import type { Profiles } from '../browser.js'
import type { PlatformScripts, Script } from '../executor.js'
import { readActivity, type ActivitySite } from './activity.js'
import { assertUsable } from './checks.js'
import { readComments, replyComment, type CommentSite } from './comments.js'
import { readConversations, readMessages, sendMessage, type MessageSite } from './messages.js'
import { siteSession, type SignedIn } from './session.js'
import { linkedinActivity, linkedinComments, linkedinMessages, linkedinSignedIn } from './sites/linkedin.js'
import { pinterestActivity, pinterestComments, pinterestMessages, pinterestSignedIn } from './sites/pinterest.js'
import { redditActivity, redditComments, redditMessages, redditSignedIn } from './sites/reddit.js'
import { threadsActivity, threadsComments, threadsMessages, threadsSignedIn } from './sites/threads.js'
import { tiktokActivity, tiktokComments, tiktokMessages, tiktokSignedIn } from './sites/tiktok.js'
import { xActivity, xComments, xSignedIn } from './sites/x.js'

interface Site {
  home: string
  signedIn: SignedIn
  comments: CommentSite
  messages?: MessageSite
  activity: ActivitySite
}

export const sites: Record<BrowserPlatform, Site> = {
  tiktok: { home: 'https://www.tiktok.com/', signedIn: tiktokSignedIn, comments: tiktokComments, messages: tiktokMessages, activity: tiktokActivity },
  x: { home: 'https://x.com/home', signedIn: xSignedIn, comments: xComments, activity: xActivity },
  linkedin: { home: 'https://www.linkedin.com/feed/', signedIn: linkedinSignedIn, comments: linkedinComments, messages: linkedinMessages, activity: linkedinActivity },
  threads: { home: 'https://www.threads.com/', signedIn: threadsSignedIn, comments: threadsComments, messages: threadsMessages, activity: threadsActivity },
  pinterest: { home: 'https://www.pinterest.com/', signedIn: pinterestSignedIn, comments: pinterestComments, messages: pinterestMessages, activity: pinterestActivity },
  reddit: { home: 'https://www.reddit.com/', signedIn: redditSignedIn, comments: redditComments, messages: redditMessages, activity: redditActivity },
}

/**
 * Signing in, then a look at the home page: a site that still asks for a check
 * stays with the person until it is answered.
 */
function withCheckpoint(login: Script, profiles: Profiles, home: string): Script {
  return async (context) => {
    await login(context)
    const page = await profiles.page(context.action.account.id)
    const clear = async () => assertUsable(page, null, { headings: true }).then(() => true, () => false)
    await assertUsable(page, await page.goto(home, { waitUntil: 'domcontentloaded' }), { headings: true })
      .catch(async () => context.needHuman('the site asks for a check', clear))
  }
}

/** A platform's publishing scripts with everything else it can do. */
export function withSocial(platform: BrowserPlatform, publishing: Record<'login' | 'publish_post', Script>, profiles: Profiles): PlatformScripts {
  const site = sites[platform]
  const session = siteSession(profiles, site.signedIn)
  return {
    publish_post: publishing.publish_post,
    login: withCheckpoint(publishing.login, profiles, site.home),
    read_activity: readActivity(session, site.activity),
    ...(browserFeatures[platform].comments ? { read_comments: readComments(session, site.comments), reply_comment: replyComment(session, site.comments) } : {}),
    ...(browserFeatures[platform].messages && site.messages ? { read_conversations: readConversations(session, site.messages),
      read_messages: readMessages(session, site.messages), send_message: sendMessage(session, site.messages) } : {}),
  }
}

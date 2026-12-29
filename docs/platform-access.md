# Platform access

What each feature needs from the platforms before it works for accounts
that are not the app's own developers and testers. Without it, connecting a
client's Page or channel either fails or seems to work and then refuses to
publish.

## Meta (Facebook Pages, Instagram, WhatsApp)

A Meta app in **Development** mode works only for people with a role on the
app. For clients it must be **Live**, and every permission below beyond the
basic ones needs **Advanced Access**, granted through **App Review**, which in
turn needs **Business Verification** of the business portfolio that owns the
app. Plan a week or more for both.

| Permission | Used for | Engine feature |
| --- | --- | --- |
| `pages_show_list` | Listing the Pages the person manages at connect | Connect |
| `pages_manage_posts` | Publishing to a Page (`POST /{page}/feed`, `/{page}/photos`) and deleting or editing such a post | Publishing |
| `pages_read_engagement`, `read_insights` | Post and Page numbers | Statistics |
| `pages_read_user_content` | Comments under the Page's posts, and posts that tag the Page | Comments, mentions |
| `pages_manage_engagement` | Replying to comments | Comment replies (only when replies are on) |
| `pages_messaging` | Messenger conversations and replies | Direct messages |
| `business_management` | Pages owned through a business portfolio | Connect |
| `instagram_basic` | The Instagram account linked to a Page | Connect |
| `instagram_content_publish` | Publishing to Instagram through a Page (`/{ig-user}/media`, `media_publish`) | Publishing |
| `instagram_manage_insights` | Instagram numbers | Statistics |
| `instagram_manage_comments` | Instagram comments and replies, and posts that tag the account | Comments, replies, mentions |
| `instagram_manage_messages` | Instagram direct messages | Direct messages |
| `instagram_manage_engagement` | Liking comments as an Instagram account linked to a Page | Comment likes ([below](#liking-comments-on-instagram)) |
| `instagram_business_*` (Instagram's own login) | The same, for accounts connected with Instagram's login instead of a Page | Instagram login channels |
| `whatsapp_business_management`, `whatsapp_business_messaging` | WhatsApp numbers and messages | WhatsApp |

The default list is in `src/platforms/meta/adapter.ts` (`defaultMetaScopes`)
and its Instagram and WhatsApp counterparts; a provider app can pin fewer
(`pnpm provider-app scopes --id … --without-replies`, [deploy.md](deploy.md)), for example without
`pages_manage_engagement` until replies pass review.

### Liking comments on Instagram

No login asks for `instagram_manage_engagement` by itself: Meta refuses a login that
names a permission the app does not have, and every account would stop connecting. To
turn likes on, add it to the app, then to the Login for Business configuration (or, for a
provider app without one, pin it beside the others with `provider-app scopes --set`), and
connect the accounts again. It depends on `instagram_basic`, `pages_read_user_content`
and `pages_show_list`; for clients' accounts it goes through App Review with a screencast
of a like given and taken back. Until then nothing changes, and an account without it
still replies, hides and deletes. More than 50 requests in 5 seconds lock the account's
likes for an hour.

### What App Review asks for

- The app's **privacy policy URL** (Portal's `/privacy`), **terms URL**
  (`/terms`) and **data deletion**: either the instructions URL (Portal's
  `/data-deletion`) or a callback.
- For each permission, a sentence on why it is needed and a **screencast**
  showing it used end to end with a real account that is not an app role:
  connecting the Page through Facebook Login for Business, choosing it, then
  scheduling a post in Portal and showing it published on the Page (and the
  same for Instagram).
- A test account or instructions for the reviewer to sign in to Portal.
- The **Login for Business configuration** (`configId` in the provider app's
  settings) must issue a *user access token* and list the same permissions.

Until Advanced Access is granted, a client's Page can be connected only if
the client is added as a tester or developer of the app, which does not
scale and is not meant for production.

## Threads

Threads' own API, for a `threads_profile` channel. The accounts of the app's
*Threads Testers* need no review; other people's need App Review for each
permission.

| Permission | Used for |
| --- | --- |
| `threads_basic` | The profile and its posts |
| `threads_content_publish` | Publishing |
| `threads_read_replies`, `threads_manage_replies` | Reading replies, answering and hiding them |
| `threads_manage_insights` | Account and post numbers, and who follows the profile |
| `threads_delete` | Deleting a post or a reply sent from here |
| `threads_manage_mentions` | Reading who names the profile, and answering them. Before App Review, only what the app's testers wrote |

The engine renews the 60-day token itself. Threads says the permissions last
90 days and are extended with the token only for a public profile: a private
one has to connect again.

## Bluesky

Bluesky's own API, for a `bluesky_account` channel. There is no app to
register, no review and no price: the owner makes an **app password** in
Bluesky under Settings > Privacy and security > App passwords, with *Allow
access to your direct messages* on for messages to work, and can revoke it
there at any time. The engine signs in with it once, keeps the session and
renews it; the password itself is never stored, and the account's own password
is refused. Bluesky allows ten sign-ins a day per account, so connect again
only when asked to.

Only accounts on Bluesky's own servers (`bsky.social`, whatever their handle)
can be connected: the engine sends an account's token to no other host.

## Telegram

Telegram's [Bot API](https://core.telegram.org/bots/api) (10.5, read 2026-12-29), for a
`telegram_channel`. There is no app to register, no review and no price. The channel's owner:

1. writes `/newbot` to [@BotFather](https://t.me/BotFather) and copies the token it answers with;
2. adds the bot to the channel as an administrator who can **post messages**; **delete messages** and
   **manage direct messages** too, for those;
3. for comments, adds it as an administrator to the channel's discussion group as well (Channel settings >
   Discussion). Only an administrator is told of everything written in a group.

| `grantedScopes` | Meaning |
| --- | --- |
| `channel_posts` | The bot is an administrator of the channel who can post |
| `discussion_group` | It is an administrator of the channel's discussion group |
| `bot_messages` | People can write to it |

They are looked at when the channel is connected and whenever Telegram says that the bot's rights changed.
One bot for one channel, and for nothing else: Telegram hands its messages to one reader, so a bot with a
webhook, or that another program reads, is refused. The token has no end; `/revoke` in @BotFather ends it.

[Telegram's terms for developers](https://telegram.org/tos/bot-developers) ask whoever runs a bot for a privacy
policy (set with `/setprivacypolicy` in @BotFather), to delete a person's data when asked or no longer needed, and to
write to nobody who did not write first; and they allow no collection of data to train models or build datasets.

## LinkedIn

LinkedIn's own API, for a `linkedin_member` channel. Its self-serve products
need no review and cover other people's profiles too, each with its own login.

| Permission | Used for |
| --- | --- |
| `openid`, `profile` | The member's ID and name |
| `w_member_social` | Posting, editing and deleting posts as the member |

Reading comments (`r_member_social_feed`), statistics, and posting as a Page
(`w_organization_social`) are given to partners LinkedIn approves; the engine
does not ask for them. LinkedIn names 150 requests a day for each member and
100,000 for the app.

## Google (YouTube)

| Scope | Used for |
| --- | --- |
| `youtube.upload` | Uploading videos |
| `youtube.readonly` | The channel, its uploads and numbers |
| `yt-analytics.readonly` | Daily numbers of a video and who watched the channel (YouTube Analytics; asked for with `youtube.readonly`, which `reports.query` also needs). A channel connected before this scope was asked for keeps working and shows its day rows after it is connected again |
| `youtube.force-ssl` | Replying to comments, deleting such a reply or a video published from here, and hiding a comment (only when replies are on) |

A Google Cloud project whose OAuth consent screen is in **Testing** limits
sign-in to listed test users, and its **refresh tokens expire after 7 days**,
so every channel needs a new login each week. Videos uploaded through an
**unverified** project are no longer locked to **private** (YouTube's
[revision history](https://developers.google.com/youtube/v3/revision_history), 2 November
2026). For clients: move the
consent screen to **In production** and complete **verification** for the
sensitive and restricted scopes above (privacy policy and terms on a domain
you own and have verified in Search Console, a demo video of the scopes in
use, and possibly a security assessment for restricted scopes). The engine
reads YouTube's daily quota (10,000 units by default) and pauses reads when it
runs out; ask Google for more quota before many channels are connected.

## Google Business Profile

Google's Business Profile APIs, for a `google_location` channel.

| Scope | Used for |
| --- | --- |
| `business.manage` | The places the account manages, their posts, reading reviews and answering them |

Google gives these APIs only to projects it approves: until then their quota is
0 and every request is refused. Ask with the form *Application for Basic API
Access*
([prerequisites](https://developers.google.com/my-business/content/prereqs), read
2026-12-27), from an account that owns or manages a Business Profile verified
for at least 60 days. Then enable the *My Business Account Management*, *My
Business Business Information* and *Google My Business* APIs. Use a Google Cloud
project of its own, not YouTube's: the consent screen, its verification and the
quota belong to the project.

Google's [policies](https://developers.google.com/my-business/content/policies)
bind whoever runs the engine: a client's authorization before answering in their
name, a person's consent for each automatic answer (the engine sends none),
nothing kept for more than 30 days, and no averages of the ratings.

## TikTok (Display API)

TikTok's Display API, for a `tiktok_display` channel, is read-only: an
account's followers, following, video count and each video's views, likes,
comments and shares. Publishing stays with the browser's `tiktok_account`.

| Scope | Used for |
| --- | --- |
| `user.info.basic` | The account's display name and avatar |
| `user.info.stats` | Follower, following and video counts |
| `video.list` | The account's videos (20 a page) and one video's numbers |

TikTok gives no watch time and no per-day history: the engine stores every
read as its own snapshot. The Display API reads only videos the engine did
not post through a `tiktok_display` channel (it publishes nothing: posting
stays with the browser `tiktok_account`), so video numbers need
`OUTSIDE_POSTS=true` (off by default) before the account's videos are listed
and measured.

The access token lasts 2 hours (`expires_in` 7200) and the refresh token 180
days (`refresh_expires_in` 15552000); the engine renews the access token
itself and asks for a new login only when TikTok answers `invalid_grant`
(<https://developers.tiktok.com/docs/en/display-api-get-started>, read
2026-12-27). The app needs TikTok's **App Review** to serve accounts outside
its own developers; **Sandbox** works for up to 10 target users (the brand
accounts connecting). Approved apps get 600 requests a minute; a refusal
pauses the channel.

## Browser channels

TikTok, X, LinkedIn Pages, Pinterest and Reddit, and LinkedIn profiles and
Threads where their API is not set up or is not enough, are posted through
their websites by the browser runner, with no app review. They are best
effort: a site that changes its pages or asks for a new check can stop them without
notice.

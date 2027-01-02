# Engine API

The engine listens on loopback only. Every route except `/healthz` and
`/readyz` needs `Authorization: Bearer <service token>`. Request bodies are
JSON (at most 1 MB) except media uploads. Errors have the shape
`{ "error": "<code>", "message": "…" }`; validation errors add `issues`. A
route that needs a platform read the platform's limit refuses (YouTube's
[daily read share](#youtubes-daily-read-share), for one) answers `429
rate_limited` with `Retry-After` and, when the end is known, `detail.until`;
nothing past the limit was sent. `Retry-After` counts the seconds to that
end; `1` when the end has already passed (a request reserved before the
share's reset and refused after it: the share has started over, and
`detail.until` is left out); an hour only when the platform named no end.
The end is the reset time the database gave. For `connect/finish` the
state and the provider's one-time code are spent by then, so the same
request cannot succeed later: it also answers `detail.restart: true`, and
`Retry-After` says when to start the authorization again (`connect/start`).

## Channels

| Route | Purpose |
| --- | --- |
| `POST /v1/connect/start` | `{organizationId, providerAppId, accountIds?}` → `{authorizeUrl, state}`. The state is single-use, bound to the tenant and expires in 10 minutes. `accountIds` is for [Google Business Profile](#google-business-profile) alone (`400 not_supported` elsewhere). |
| `POST /v1/connect/finish` | `{organizationId, state, code}` → `{channels, saved}`. Called by the dashboard's OAuth callback. The state is spent before the code is exchanged, so the same callback cannot be tried again whatever the answer. `saved: true` with the channels stored. A grant that names no channel (a Facebook login with no Page, a Google account without a YouTube channel) stores nothing and answers `200` with `{"channels": [], "saved": false}`, on every platform; its state is spent all the same, so connecting means a new `connect/start`. Every failure before the channels are saved says to start again and that nothing was saved, with `detail.restart: true`: `429 rate_limited` with `Retry-After` when a platform limit refused the channel lookup (YouTube's daily share, or Google's own `quotaExceeded`; see above), `409 connect_not_saved` for any other failure (the platform unreachable, the database down), and an engine refusal with its own status, code and detail (`no_whatsapp_account`; `400 missing_permission` when the person did not approve, on Google's page, what a YouTube channel cannot do without: publishing videos and reading itself; `404 not_found` or `503 provider_secret_missing` when the provider app or its secret went away after the start; …). A failure after the channels were saved (reading them back, when the database connection drops after the commit) is `503 connect_saved_reload` with `detail: {saved: true, restart: false}`: the connection stands, so the dashboard reloads its channel list (`GET /v1/tenants/:org/channels`) and never starts again. A commit that got no answer (it failed, or the connection dropped during it) may or may not have saved them: `503 connect_saved_reload` with `detail: {saved: "unknown", restart: false}`, and the dashboard reloads its channel list before connecting again. Only a failure that provably saved nothing (before the transaction, or in one of its statements, so before its commit was sent) says to start again. |
| `POST /v1/connect/choice` | `{organizationId, state}` → `{providerAppId, accounts}`: what a login that answered `409 choose_account` [offers to pick from](#google-business-profile). |
| `GET /v1/tenants/:org/channels` | `{channels: [{id, platform, kind, name, externalId, status, maxLength, captionMaxLength?, maxMedia, lengthUnit, titleMaxLength?, firstCommentMaxLength?, maxCollaborators?, tellsCollaborators?, maxUserTags?, takesLocation?, takesMusic?, takesInvites?, takesTrial?, choosesNotification?, showsAudience?, labels?, replyAudiences?, topicMaxLength?, poll?, formats?, describesPhotos, replies, privateReplies, hidesComments, likesComments, likesPermission?, missingReads?, switchesComments, deletesReplies, editsReplies?, deletesPosts, editsPosts, messages, messagesFailing?, access}]}`. Tokens are never returned. `messagesFailing`: its direct messages could not be read the last times (a site that changed its page, a platform that keeps failing or lists none, another program reading a Telegram bot's messages), so new ones may be missing; absent while they are read, and on a channel that needs a new login. `maxLength` is the longest post text counted in `lengthUnit` (see "Text length" under Jobs); `captionMaxLength` is the longest beside photos or videos where that is shorter (Telegram); `titleMaxLength` is the longest `title` setting, in characters, for the kinds that take one (YouTube, Pinterest, Reddit, a Facebook Page's video). `formats` lists the post formats the kind publishes, the values `settings.format` takes (see "Post formats" under Jobs); absent for kinds that publish nothing. `maxCollaborators`: how many accounts a post can [invite as co-authors](#collaborators-on-instagram); absent where none; `tellsCollaborators`: which of them accepted [can be read](#collaborators-on-instagram). `maxUserTags`: how many [people](#people-tagged-on-instagram) a photo, reel or story can tag; absent where none. `takesLocation`: a post can say the [place](#the-place-of-an-instagram-post) it is at. `takesMusic`: a reel can play a [track](#music-under-a-reel) of the platform's library; `takesTrial`: a reel can be [tried](#trial-reels) on people who do not follow the account first; `choosesNotification`: a video on YouTube, or a post on Telegram, can go out without telling the subscribers (`settings.notifySubscribers: false`); `labels`: what a post can [declare](#ai-and-paid-partnership-labels), `aiGenerated` or `paidPartnership`; each absent where not. `showsAudience`: the platform says [who follows or watches](#who-follows-or-watches-a-channel) it; absent where not. `replyAudiences`: who a post can leave its [replies](#who-can-reply) to; `topicMaxLength`: the longest [topic](#the-topic-of-a-threads-post) it can carry; `poll`: `{minOptions, maxOptions, optionMaxLength, questionMaxLength?}` of the [poll](#polls-on-threads-and-instagram) a post can carry; each absent where it takes none. `describesPhotos`: whether `mediaDescriptions` go with its posts. `replies` and `messages` are `{available, maxLength?, reason?, permission?}`; see "Replies" and "Direct messages". `hidesComments`: whether a comment on its posts can be hidden now; `likesComments`: whether the account can [like](#liking-a-comment) one, and `likesPermission` the permission that alone is missing for it, on a channel that can reply; `missingReads`: `{statistics?, comments?}`, the permissions the provider app asks for and the login is known to have left out that reading all its statistics, or its comments, takes, so that connecting again can bring them; absent when none; `deletesReplies`: whether a reply sent from it can be deleted; `editsReplies`: its text can be [changed](#editing-a-reply), absent where not; `deletesPosts` and `editsPosts`: the formats of the posts published from here that can be [deleted](#deleting-a-post) and [edited](#editing-a-post) now. `access` is `{expiresAt, dataAccessExpiresAt, state, checkedAt}`; see "Access expiry" below. |
| `POST /v1/tenants/:org/channels/:id/disable` | Removes the credential, and the channel's responses, replies and conversations. `409 channel_busy` while a job, a reply or a message on the channel is unsettled. |
| `DELETE /v1/tenants/:org` | `{confirm}` → every row of the tenant deleted; see "Erasing a tenant". |
| `GET`/`PUT /v1/tenants/:org/publishing` | `{paused, pausedChannelIds, maxPostsPerChannelPerDay?, timeZone?}`. A paused tenant or channel accepts no new jobs, and due jobs are cancelled instead of run (`lastError` `paused`; `POST /v1/jobs/restore` brings them back once the pause is lifted). The daily limit (default 10, at most 100) counts non-cancelled, non-failed jobs per channel per calendar day in the organization's `timeZone`: an IANA name such as `America/New_York`, written exactly as the database lists it, `Europe/Rome` until one is set. A `PUT` without `maxPostsPerChannelPerDay` or `timeZone` keeps the stored one; `GET` and `PUT` answer both. Any other name, a UTC offset included, is refused (`invalid_time_zone`). The zone cannot change while any job of the tenant is `queued`, `running` or `uncertain` (`409 time_zone_has_queued_jobs`, nothing in the request is stored); a `PUT` that omits or repeats the stored zone still works. |

### Access expiry

Some grants stop working on a date, whatever the engine does: a Meta user
token (about 60 days; WhatsApp numbers connected with a user token), Meta's
data access (90 days after the person last used the app through a login),
and a Google refresh token Google gives an end (`refresh_token_expires_in`,
for time-based access). Each channel's `access` says when:

```json
"access": { "expiresAt": null, "dataAccessExpiresAt": "2027-03-01T09:12:00.000Z", "state": "ok", "checkedAt": "2026-12-08T04:00:00.000Z" }
```

- `expiresAt`: when the token itself ends; null when it does not (a Page
  token from a long-lived user token, a system user's token, a Google
  refresh token without an end) or the engine renews it itself (Instagram's
  login, renewed ten days ahead).
- `dataAccessExpiresAt`: when Meta's data access ends; null where it does not
  apply.
- `state`: `unknown` until the engine has learned them (`checkedAt` null:
  an imported channel, a browser channel, or one connected before this was
  read); `expired` once the earlier of the two has passed; `expiring` within
  14 days of it (`accessExpiringWithinMs` in `src/access.ts`); else `ok`,
  also when neither is set.
- `checkedAt`: when they were last learned or proved.

How it is learned, per platform, always on a call the engine makes anyway
or on the daily token check, from the read budget of the channel's app:

| Platform | At connect | Daily token check | Renewal |
| --- | --- | --- | --- |
| `meta` (Pages, linked Instagram accounts) | `debug_token` of the user token: its data access; Page tokens do not expire | the Page or account read, then `debug_token` of the Page token (one more call) | none |
| `whatsapp` | `debug_token` of the user or system-user token (the exchange's `expires_in` when it gives no end) | the number read, then `debug_token` (one more call) | none |
| `instagram` (Instagram's login) | no end: the engine renews the token itself | no end | the token's own 60 days, renewed by the engine |
| `youtube` | `refresh_token_expires_in` when Google sets it, else no end | `channels.list`; gives no end, so the known ones are kept | a renewal that sets `refresh_token_expires_in` |

A check that gives no end keeps the ones already known and moves
`checkedAt`. Google does not say when a Testing app's refresh tokens end (7
days) unless it sets `refresh_token_expires_in`; such a token fails its
renewal and the channel becomes `needs_reauth` (`refresh_refused`). A
reconnect replaces both ends with the new grant's.

The worker looks every hour for channels whose state moved with the clock.
Each change of state is recorded (`channel.access_changed`), sends
`channels.changed` to the control plane and `channel.access.changed` to the
tenant's webhooks, and logs one line.

While a channel is `expired`: a submission naming it is refused with `409
channel_access_expired` (`detail`: `channelId`, `expiredAt`); a queued job on
it fails when due with `lastError` `channel_access_expired`, and replies and
direct messages with `errorCode` `channel_access_expired`, without a
platform call; `POST /v1/jobs/restore` answers `channel_access_expired`; and
its metrics, account, comment and conversation reads are skipped. A new
login (`connect/finish`) brings it back.

## Media

`POST /v1/tenants/:org/media?name=<file name>` with a raw JPEG or PNG body of
at most 10 MB, an MP4 or MOV of at most 1 GB, or a PDF or an M4A of at most 25 MB, and
`Content-Type` matching the file (`video/mp4` and `video/quicktime` both do for either
video; `audio/mp4`, `audio/x-m4a` and `audio/m4a` for an M4A, stored as `audio/mp4`).
PDFs and sounds are only for [messages](#photos-videos-sounds-and-pdfs): a post that
names one is `400 unsupported_media`. Their names are kept to 200 characters and always
end in `.pdf` and `.m4a`. An M4A is AAC sound in an MP4 without pictures, what phones and
browsers record; anything else called a sound is `400 invalid_media`.
The body may be chunked; the file is stored as it arrives, 16 MiB at a time.
Returns `201 {id, name, mimeType, sizeBytes, width, height, durationMs,
videoCodec, audioCodec}`; the pixel size comes from the file header and is
null when it cannot be read. For an MP4 the engine reads the `moov` box as
the file arrives (before or after the media data): `durationMs`, the first
video track's display size after its rotation, and the codecs as MP4
sample entries (`avc1` H.264, `hvc1`/`hev1` HEVC, `av01`, `vp09`; `mp4a`
AAC, `Opus`), null when there is no such track or the file does not say.
A sound has only its length and `audioCodec`; images and PDFs have null there.

A MOV (QuickTime, what an iPhone records) is stored as an MP4, its name ending
in `.mp4`: H.264 or HEVC video and AAC sound are the same data in both, so only
the file's index is rewritten, nothing is encoded again and the size stays the
same. One recorded in another format (ProRes, uncompressed sound), or cut short,
is refused with `400 unsupported_video` and the reason in the message. From any
video the notes a phone writes in its index are left out: the place, the phone's
model, the date.

Each tenant may store up to `MEDIA_QUOTA_BYTES` of media (default 20 GiB;
0 for no quota). An upload that would go over it is refused with `413
storage_quota_exceeded` (`detail.usedBytes`, `detail.quotaBytes`), before
anything is stored when the tenant is already full, or as soon as the
upload's bytes reach the quota.

Media are not kept forever ([deploy.md](deploy.md#retention)): a file no
job names goes `MEDIA_UNUSED_RETENTION_HOURS` (default 7 days) after its
upload, and a file whose jobs are all settled goes `MEDIA_RETENTION_DAYS`
(default 30) after the latest of their `publishAt`. A file named by a
queued, running or uncertain job is never deleted. Submitting a job that
names an expired file is `404 not_found`, and `GET` of it is `404`: upload
it again.

The engine does not know what waits on the control plane: a draft, a post out for
approval, a recurring post. `POST /v1/tenants/:org/media/keep` with
`{ "mediaIds": [...], "until": "2027-01-15T00:00:00Z" }` (up to 500 files, up to 31
days ahead) keeps their files until then, and answers the ones that are gone as
`{ "missing": [...] }`. Ask again before `until` for as long as they are needed; an
earlier date never shortens a later one, and a file nobody asks for any more goes by
the rules above. Kept files count towards the quota.

`GET /v1/tenants/:org/media?ids=<id>,<id>` (up to 100) says which files are still there:
`{ "media": [{ "id", "name", "mimeType", "sizeBytes", "width", "height", "durationMs" }] }`,
in the order asked, without those that are gone.

`GET /v1/tenants/:org/media/:id` streams the raw bytes. The dashboard API uses
it to serve signed public URLs, because Instagram fetches images from a URL.
A `Range` of bytes is answered with `206` and that part alone, one past the end
with `416`; several ranges get the whole file. iPhones and Safari play a video
only from a server with ranges, and no browser skips ahead without them.

### Signed public URLs

With `PUBLIC_MEDIA_URL` set, the worker gives URL-based platforms
`<PUBLIC_MEDIA_URL>/<org>/<mediaId>?expires=<unix seconds>&signature=<sig>`,
valid for one hour. `sig` is base64url HMAC-SHA256 over
`<org>\n<mediaId>\n<expires>`, keyed with
`HKDF-SHA256(service token, salt "", info "openagency-social media-url v1", 32 bytes)`.
The dashboard verifies the signature and expiry, then reads the bytes with the
route above.

## Jobs

`POST /v1/jobs` submits one approved revision:

```json
{
  "organizationId": "…", "postId": "…", "revision": 3,
  "approvedByUserId": "…", "approvedAt": "2026-10-20T08:00:00Z",
  "publishAt": "2026-10-21T09:00:00Z",
  "content": "…", "mediaIds": ["…"], "mediaDescriptions": { "<media ID>": "…" },
  "channels": [{ "channelId": "…", "settings": {}, "content": "…" }]
}
```

A channel's `content` (optional, up to 100,000 characters) replaces the post's
`content` on that channel only: a caption written for one platform. Without
it the channel publishes the post's `content`, as before. Each job stores the
text its channel publishes, and its check hash covers that text, so
submitting a revision again with a different caption for any channel, or
adding or removing one, is `409 revision_conflict`.

The post's `content` and a channel's own may be empty only where the
channel's format publishes no text (a story); anywhere else empty text is
`400 content_required` (`detail.channelId`). `mediaIds` holds up to 35
files (TikTok's photo mode); each kind still takes its own `maxMedia`.

`mediaDescriptions` (optional) says what a photo shows, for who cannot see it:
1 to 1,000 characters by media ID, only for files in `mediaIds`. It is part of
what was approved, so the check hash covers it. It goes with the photo where
the platform takes one and the channel's `describesPhotos` is `true`: Facebook
posts, Instagram feed posts and carousels, Threads and LinkedIn through their
own APIs, and Bluesky. Elsewhere, and on videos, stories and reels, it is left
out.

It creates one job per channel (`201`). Submitting the same revision again with
identical content returns the existing jobs (`200`); different content or
channels for that revision is `409 revision_conflict`. Other refusals:
`publish_at_too_soon` (under five minutes), `paused`, `channel_inactive`,
`channel_access_expired` (see "Access expiry"), `content_too_long`
(`detail`: `channelId`, `length`, `maxLength`, `lengthUnit`),
`too_many_media`, `invalid_settings`, `daily_limit`,
`instagram_publishing_limit` (below), `unsupported_format` (`detail.formats`
lists the kind's), `content_required`, `invalid_thread`, `too_many_links`,
`media_required`, `unsupported_media`, `aspect_ratio`, `not_found`, and for
videos `video_too_large`, `video_too_short`, `video_too_long` and
`unsupported_codec`. Videos stored before their length and codecs were read
are checked for size only. What one channel refuses names it in
`detail.channelId`, with the limit of a video in `detail`: `maxBytes`, `minMs`
or `maxMs`.

### Before a post is approved

`POST /v1/jobs/check` tells what each channel would refuse of a post still
being written. It takes `organizationId`, `content`, `mediaIds` and `channels`
as `POST /v1/jobs` does, creates nothing and asks no platform:

```json
{ "refusals": [{ "channelId": "…", "error": "video_too_long", "message": "…", "detail": { "channelId": "…", "maxMs": 90000 } }] }
```

At most one refusal per channel, the one a submission would give for the text,
the settings, the photos and the video; an empty list when every channel takes
the post. What can change until the post is sent is left to the submission:
a pause, a login to renew, the time and the day's limits. A channel or a file
that is not there is `404 not_found`.

### Instagram's publishing limit

Instagram lets an account publish 100 posts through the API in a moving 24
hours, a carousel counting as one
([Content Publishing, "Rate Limit"](https://developers.facebook.com/docs/instagram-platform/content-publishing#rate-limit),
read 2026-12-08; the endpoint's reference still shows 50 in its example).
The engine checks it twice:

- On submit, from its own records, with no platform call: the account's
  jobs that are queued, running, published or uncertain, on any of the
  tenant's channels for that Instagram account, by `publishAt`. Instagram
  counts, at each publish, the posts of the 24 hours that end then
  (`(t - 24 h, t]`), so the new post must fit in its own window and in the
  window of every post of the account in the 24 hours after it. Over the
  limit is `409 instagram_publishing_limit` with `detail` `{channelId,
  limit, windowHours, nextFreeAt}`: the earliest time, up to a week ahead,
  at which the post would fit. Posts made outside the engine are not in
  these records.
- Right before publishing, one read of the account's
  `content_publishing_limit` (`quota_usage` and `config.quota_total`, the
  account's own figures). A full account fails the job, without sending
  anything, as `instagram_publishing_limit`; a read that fails does not hold
  the post back.

The limit is `instagramPostsPerWindow` in `src/platforms/meta/instagram.ts`.
Every format counts as one post: a carousel is one, and so are a reel and a
story. Meta's pages do not say whether stories and reels count
(read 2026-12-14); the engine counts them, so it never lets through a post
Instagram might refuse, and the live `content_publishing_limit` read is
Instagram's own count of whatever it counts.

### Post formats

Each channel's `settings` takes an optional `format`: what kind of post it
publishes. Without one the engine infers it from the media, as it always has,
so jobs and clients that send none are unchanged. A value the kind does not
publish is `400 unsupported_format`. The formats are validated on submit and
again when the job runs. The channel list gives each kind's `formats`.

| Kind | `format` | Media | Text |
| --- | --- | --- | --- |
| `instagram_account` | `feed` | exactly one JPEG image (4:5 to 1.91:1, up to 8 MB) | the caption |
| | `carousel` | 2 to 10 JPEG images and MP4 videos, mixed, in any order | the caption |
| | `reel` | one MP4, optionally followed by a JPEG cover; `shareToFeed` (default true), `thumbOffsetMs` | the caption |
| | `story` | exactly one JPEG image or one MP4 video | none: not published, may be empty |
| | (none) | 1 to 10 JPEG images (several make a carousel), or a reel | the caption |
| `facebook_page` | `post` (the default) | text, a `link`, or up to 10 JPEG or PNG photos; `unpublished` | the message |
| | `video` | exactly one MP4; optional `title` (up to 255 characters) | the description |
| | `reel` | exactly one vertical MP4, 3 to 90 seconds; `aiGenerated` | the description |
| | `story` | exactly one JPEG or PNG photo (up to 10 MB), or one MP4 of 3 to 60 seconds | none |
| `youtube_channel` | `video` (the default), `short` | one MP4 (and a thumbnail); a `short` is vertical or square and at most 3 minutes | the description |
| `x_account`, `threads_account` | `post` (the default), `thread` | as for a post; with a thread, they go with its first post | a thread: see below |
| `threads_profile` | `post` (the default), `thread` | text, or up to 10 JPEG or PNG images and MP4 videos; with a thread, they go with its first post | the post, or a thread: see [One post at a time](#threads-written-one-post-at-a-time) |
| `tiktok_account` | `video` (the default) | exactly one MP4 | the caption |
| | `photo` | 1 to 35 JPEG or PNG images (TikTok's photo mode) | the caption |
| `linkedin_member` | `post` (the default) | text, up to 20 JPEG or PNG images, or one MP4 | the post |
| `linkedin_profile`, `linkedin_page` | `post` | as without a format | |
| `pinterest_account` | `pin` | as without a format | |
| `reddit_account` | `post` | as without a format | |
| `bluesky_account` | `post` (the default), `thread` | text, up to 4 JPEG or PNG images, or one MP4; with a thread, they go with its first post | the post, or a thread: see below |
| `telegram_channel` | `post` (the default) | text, up to 10 JPEG or PNG images and MP4 videos | the post, or with files its caption |
| `google_location` | `update` (the default) | text, with one JPEG or PNG photo at most; [`button`](#google-business-profile) | the post |

- **Instagram** (both the Page-linked and the Instagram-login kind) publishes
  each format through containers, as before. A `carousel` makes one
  container per item (`is_carousel_item=true`; a video item is
  `media_type=VIDEO`, never a reel), waits until every item is `FINISHED`,
  then the `CAROUSEL` container with the caption
  ([Content Publishing](https://developers.facebook.com/docs/instagram-platform/content-publishing),
  read 2026-12-14; the page now allows 20 items, the engine keeps 10). A
  carousel's video is H.264 or HEVC with AAC, 3 to 60 seconds and at most
  100 MB. A `story` is `media_type=STORIES` with `image_url` or `video_url`
  and no caption; its video follows the same rules as a carousel's.
- **Facebook** `video` is `POST /{page-id}/videos` with `file_url` (Meta
  fetches the file from the engine's signed URL), `description` and
  `title`; that one request publishes it. `reel` is `POST
  /{page-id}/video_reels` with `upload_phase=start`, the upload host
  (`rupload.facebook.com`) fetching the file from `file_url`, then
  `upload_phase=finish` with `video_state=PUBLISHED` and the description. A
  video `story` is the same three phases on `/{page-id}/video_stories`; a
  photo `story` is an unpublished photo (`/{page-id}/photos`,
  `published=false`, kept for retries as a post's photos are) then
  `POST /{page-id}/photo_stories` with its `photo_id`
  ([Video API publishing](https://developers.facebook.com/docs/video-api/guides/publishing),
  [Reels publishing](https://developers.facebook.com/docs/video-api/guides/reels-publishing),
  [Page Stories API](https://developers.facebook.com/docs/page-stories-api),
  read 2026-12-14). Only the request that publishes (the video post, `finish`,
  `photo_stories`) can leave a job `uncertain`; a failed `start` or upload
  published nothing and is tried again. A story's answer without a post ID
  is `uncertain` too (reconcile decides); only `success: false` fails it. Facebook videos, reels and video
  stories need `PUBLIC_MEDIA_URL` (`public_media_unavailable` on submit
  otherwise). A reel's receipt is the video ID, a story's its post ID.
  Meta allows 30 API-published Reels per Page in 24 hours; the engine does
  not count them, so the 31st fails with Meta's refusal.
- **YouTube** uploads a `short` exactly as a `video`; YouTube makes it a
  Short from the video itself ([a square or vertical video up to three
  minutes](https://support.google.com/youtube/answer/15424877), read
  2026-12-14). The format only refuses, on submit, a wide (`aspect_ratio`)
  or longer (`video_too_long`) video.
- **Threads on X, Threads and Bluesky**: with `format: thread` the content is split on
  lines that hold only `---`; each part is trimmed and empty parts dropped.
  A thread has 2 to 25 posts (`400 invalid_thread`, `detail.parts`), and each
  is checked against the kind's `maxLength` in its `lengthUnit` (X's weighted
  length; `400 content_too_long` with `detail` `{part, length, maxLength,
  lengthUnit}`); the whole text is not. On X and in Threads' browser accounts the runner writes every post in the
  site's composer ("+" on X, "Add to thread" on Threads), media on the
  first, and sends them with one click. On Bluesky the whole thread is one
  request that its server takes or refuses as one, and a thread takes no
  `firstComment`; deleting it deletes every post of it. The receipt is the
  first post. A
  runner released before post formats refuses a thread or TikTok photo post
  (the job fails as `runner_rejected`); see
  [docs/deploy.md](deploy.md#browser-runner) for the release order.
- Videos stored before their details were read are checked for size only,
  so a reel's or a Short's shape is then left to the platform.

### Threads written one post at a time

Threads' API publishes one post at a time, each later one as a reply to the
one before (`reply_to_id`,
[Create replies](https://developers.facebook.com/docs/threads/retrieve-and-manage-replies/create-replies),
read 2026-12-26). So on a `threads_profile` the job publishes the first post,
with the media, `replyAudience` and `topic`, and becomes `published` with that
post's ID; the worker then writes the others in order, looking every 10
seconds. Each is checked at submission like any thread's; a thread takes no
`firstComment`, and needs `threads_manage_replies` (`409 missing_permission`
at submission otherwise).

How far it got is on the job's receipt, and never changes the job's state:

```json
{ "externalId": "18000…", "settledBy": "worker",
  "thread": { "state": "posted", "total": 3, "externalIds": ["18001…", "18002…"], "tries": 0, "updatedAt": "2026-12-26T09:00:31Z" } }
```

`total` counts the whole thread, `externalIds` are the posts written after the
first. `state` is `pending` (the next post is due, or waits until `notBefore`;
held while publishing is paused), `sending` (its request is out), `posted` or
`failed`, whose `code` is one of:

- `uncertain`: the next post got no answer, or its engine stopped mid-request.
  It may be out; it is never sent again, and nothing is written after it.
- `too_late`: not finished within 24 hours of `publishAt`.
- `channel_inactive` (a refused token also makes the channel `needs_reauth`,
  `detail.reason` `thread_refused`), `post_deleted`, `stopped_to_delete` (stopped
  for a deletion the platform then refused), `post_gone`, or the
  platform's refusal. One answered before anything was made (a rate limit, or
  a post before it that Threads does not find yet) is tried again after 1 and
  2 minutes, three tries for each post.

Like a first comment, each post is claimed in a committed update before its
request, so nothing is written twice. The posts already out stay when a thread
fails. A thread that ended records `job.thread` (`detail` `{state, posts,
total, code?}`) and sends Portal `jobs.changed`.

[Deleting](#deleting-a-post) it stops it, then deletes its posts from the last
to the first; while one is being written the answer is
`409 thread_in_progress`. A post that is `uncertain` is not among them.

### Collaborators on Instagram

`settings.collaborators` on an Instagram `feed`, `carousel` or `reel` (or a
post without a format): 1 to 3 different usernames, without `@`, that
Instagram invites as co-authors
([IG User media](https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media),
read 2026-12-26). Each one gets a request in Instagram; the post is on their
profile too once they accept. They go
with the container that is published, so a name Instagram refuses fails the
job before anything is visible. A story and every other kind refuse the setting
as `invalid_settings`; a channel that takes it says `maxCollaborators`.

`GET /v1/jobs/:id/collaborators?organizationId=` says who accepted, for a post published
from here that invited somebody, on a channel that says `tellsCollaborators` (connected
through a Facebook Page) → `{collaborators: [{username, status}]}`, one for each account
invited: `accepted`, `pending`, or `unlisted` when Instagram does not name it. Instagram
documents no status for who declined and leaves out accounts that turned such invitations
off
([collaborators](https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-media/collaborators),
read 2026-12-29), so `unlisted` is not proof of a refusal. Asked of Instagram each time and
never stored. Refused as [the switch of the comments](#comments-on-or-off) is; `409
not_supported` for a post that invited nobody. Not yet tried on a live account.

### People tagged on Instagram

`settings.userTags` on an Instagram `feed` photo, `reel` or `story`: 1 to 20
different accounts, `[{"username": "orbvora", "x": 0.25, "y": 0.8}]`, the
username without `@`
([IG User media](https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media),
read 2026-12-26). A photo needs the point each one is at, `x` from the left
and `y` from the top, 0 to 1; a reel and a story take the name alone. A
`carousel` takes none, because the reference does not say its items do. They
are public accounts; a name Instagram refuses fails the job before anything is
visible. Elsewhere the setting is refused as `invalid_settings`; a channel that
takes it says `maxUserTags`.

### The place of an Instagram post

`settings.location` on an Instagram `feed`, `carousel` or `reel` (or a post
without a format), `{"id": "101", "name": "Trattoria da Rosa"}`, is the place the
post says it is at (`location_id`,
[IG User media](https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media),
read 2026-12-26): a Facebook Page with an address, by its ID. `name` is what the
approver reads; Instagram is sent the ID alone. It goes with the container that is
published, so a Page Instagram does not take as a place fails the job before
anything is visible. A story and every other kind refuse the setting as
`invalid_settings`, and so does an account connected with Instagram's own login,
for which the reference does not name it. A channel that takes it says
`takesLocation: true`.

`GET /v1/tenants/:org/channels/:channel/place` → `{place: {id, name, address} | null}`
names the account's own place: the Page it is linked to, when that Page has an
address with a point on the map. It is one read of the platform, stored nowhere.
`409 not_supported` on a channel without `takesLocation`, `409 channel_inactive`
when it has to be connected again, `503 platform_unavailable` when the platform
does not answer. Other places are not searched: Meta's Page search needs a
feature this app does not have.

### Music under a reel

`settings.music` on an Instagram reel, `{"id": "587784541076604", "title":
"Birthday Wish", "artist": "Shuba", "musicVolume": 80, "videoVolume": 50}`,
plays a track of Instagram's own library under the video (`audio_configuration`,
[Audio API](https://developers.facebook.com/docs/instagram-platform/content-publishing/audio-api),
read 2026-12-27). The volumes, 1 to 100 and 100 when left out, are the track's
and the video's own sound. `title` and `artist` are what the approver reads;
Instagram is sent the rest. A track Instagram does not take fails the job before
anything is visible. Only accounts linked to a Facebook Page have it: they say
`takesMusic: true`.

`GET /v1/tenants/:org/channels/:channel/audio?q=…&kind=music` → `{tracks: [{id,
title, artist, durationMs, previewUrl, url}]}`, at most 50, finds one, or the
popular ones without `q`. `kind` is `music` (the default) or `original_sound`, the
sounds people made for their own videos, whose `artist` is their @username.
Instagram offers the tracks it authorised for other apps, fewer than its own app
shows. `previewUrl` plays one for about a day and a half, and `url` is its page on
Instagram; either can be null. It is one read of the platform, stored nowhere,
with the errors of the place above (`409 not_supported`, `409 channel_inactive`,
`503 platform_unavailable`).

### Trial reels

`settings.trial` on an Instagram reel shows it to people who do not follow the
account first (`trial_params`,
[Content publishing](https://developers.facebook.com/docs/instagram-platform/content-publishing),
read 2026-12-27): `manual`, until somebody shares it with everyone in the app, or
`performance`, when Instagram shares it by itself if it does well. Which accounts
may is Instagram's to say; a refusal fails the job before anything is visible.
Channels that take it say `takesTrial: true`.

### AI and paid partnership labels

`settings.aiGenerated: true` on an Instagram `feed`, `carousel` or `reel` shows the
post as made with AI (`is_ai_generated`, same page), and
`settings.paidPartnership: true` as paid for by a brand (`is_paid_partnership`),
without naming the brand. The page does not name stories, so they take neither.
The second needs an account linked to a Facebook Page. A `threads_profile` takes the
first, on a `post` and on every post of a `thread` (`is_made_with_ai`,
[Publishing](https://developers.facebook.com/docs/threads/reference/publishing), read
2026-12-28), and so does a Facebook `reel` (`is_ai_generated`,
[Reels publishing](https://developers.facebook.com/docs/video-api/guides/reels-publishing),
same day); the pages of a Page's other posts do not name it when a post is made. A
YouTube video takes both: `aiGenerated` is its `status.containsSyntheticMedia`, for
realistic content that was altered or made (the setting of that name still works), and
`paidPartnership` its `paidProductPlacementDetails.hasPaidProductPlacement`
([Videos](https://developers.google.com/youtube/v3/docs/videos), same day). Nothing is
declared when a label is left out. A channel lists those it takes in `labels`.

### Who can reply

`settings.replyAudience` leaves the replies to a post to some people; without it
anyone can reply. On Bluesky the account itself always can, its first comment
included; Threads' page does not say so of its own, so a first comment refused
there shows as any other does and leaves the post as it is.

| Value | Who replies | `threads_profile` | `bluesky_account` |
| --- | --- | --- | --- |
| `mentioned` | the accounts the post mentions | yes | yes |
| `following` | the accounts this one follows | yes | yes |
| `followers` | the accounts that follow this one | yes | yes |
| `nobody` | nobody | no | yes |

On Threads it is the container's `reply_control`
([Reply management](https://developers.facebook.com/docs/threads/reply-management),
read 2026-12-26). On Bluesky it is a record of its own
(`app.bsky.feed.threadgate`), written in the same request as the post, or as
the whole thread: Bluesky takes both or neither, so a post is never open to
everyone meanwhile. Every other kind refuses the setting as
`invalid_settings`, the accounts of the browser runner included; a channel that
takes it lists its values as `replyAudiences`.

### The topic of a Threads post

`settings.topic` on a `threads_profile` post is its topic (`topic_tag`,
[Posts](https://developers.facebook.com/docs/threads/posts), read 2026-12-26):
1 to 50 characters, trimmed, without a period or an ampersand. A channel that
takes one says `topicMaxLength`. Without it Threads makes a topic of the first
`#hashtag` in the text, as it always did; the reference does not say what it does
with both.

### Polls on Threads and Instagram

`settings.poll` on a `threads_profile` `post` is a list of 2 to 4 different answers of 1 to
25 characters, in order, trimmed: people vote on them under the text, which cannot be
empty (`poll_attachment`,
[Polls](https://developers.facebook.com/docs/threads/create-posts/polls), read
2026-12-28). Only on a text: no images or videos, and not on a `thread`. A channel that
takes one says `poll`. How long it stays open is Threads' to say, and the page names no
way to choose; nor does it say how an answer is counted, so an emoji counts as its UTF-8
bytes, as in a post. How it goes is read with the post's
[numbers](#post-metrics) (`poll`). Not yet tried on a live account.

An `instagram_account` linked to a Facebook Page takes the same `settings.poll` on a
`feed`, a `carousel` or a `reel`: the caption is the question and cannot be empty
(`poll_attachment`,
[IG User Media](https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media),
read 2026-12-28). The answers written together as JSON are at most 200 characters, which
only answers full of quotation marks reach. A story takes none, nor does an account
connected with Instagram's own login. It stays open for three days. Instagram's
changelog does not name the parameter yet, so some accounts may not have it: a refusal
fails the job before anything is visible. Not yet tried on a live account.

A `telegram_channel` `post` takes 2 to 12 answers of 1 to 100 characters; the text is the
question, 1 to 300 characters (`poll.questionMaxLength`), without images or videos. Votes are
anonymous, and are read with the post's numbers. Not yet tried on a live account.

### First comment

`settings.firstComment` (optional, 1 to 2,200 characters, trimmed) on an
Instagram `feed`, `carousel` or `reel` (or a post without a format) and on a
Facebook `post`, `video` or `reel` is commented on the post as the account
right after it is published: `POST /{ig-media-id}/comments` or
`POST /{post-or-video-id}/comments` with `message`
([IG Media comments](https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-media/comments),
[Object comments](https://developers.facebook.com/docs/graph-api/reference/object/comments)).
It needs the comment permission replies need (`instagram_manage_comments`,
`instagram_business_manage_comments`, `pages_manage_engagement`). Threads and
Bluesky profiles connected through their own APIs (`threads_profile`,
`bluesky_account`) take one on a `post`, up to the channel's
`firstCommentMaxLength`; so does a [Telegram channel](#telegram) with a discussion group. Stories, threads and every other kind refuse it as
`invalid_settings`.

A first comment never fails or retries the post: the job is `published`
whatever happens to it. Its outcome is on the job's receipt
(`GET /v1/jobs`, `receipt.firstComment`):

```json
{ "externalId": "18000…", "url": "https://www.instagram.com/p/…/", "settledBy": "worker",
  "firstComment": { "state": "posted", "externalId": "17900…", "tries": 1, "updatedAt": "2026-12-14T09:00:31Z" } }
```

| `state` | Meaning |
| --- | --- |
| `pending` | Waiting for the worker (every 30 seconds), or until `notBefore` (a retry, or a video's processing); held while publishing is paused |
| `sending` | Its one request is out |
| `posted` | Done; `externalId` is the comment's platform ID |
| `failed` | Not posted; `code` says why |

`code` on `failed`: `uncertain` (the request got no answer, or its engine
stopped mid-request: it may be on the post, and it is never sent again),
`too_late` (not posted within 24 hours of `publishAt`, for example a post a
person settled days later), `channel_inactive`, or the platform's refusal
(`missing_permission`, `reply_not_allowed`, `rejected`, `rate_limited`, …).
A refusal the platform answered before anything was created (a rate
limit) is tried again after 1 and 2 minutes, three tries in all; `pending`
then keeps the last `code`. Any network failure of the request is
`uncertain`, as for every write to Meta.

A video post (a `reel`, a Facebook `video`, a carousel holding a video, or
an MP4 without a format) is still being processed by Meta when it is
published, and Meta refuses comments on it until then: its comment waits
two minutes (`notBefore`), and until `processingUntil` (15 minutes after
publishing) a refusal that reads as "not ready" (Graph code 100, or a
permission error that names no permission) is tried again two minutes
later, within the same three tries.

When the platform refuses the channel's token (Meta codes 190 and 102) the
comment fails as `channel_inactive` and the channel becomes `needs_reauth`
(`channel.needs_reauth`, `detail.reason` `first_comment_refused`), as when a
reply is refused.

It is sent at most once: the worker claims it (`sending`) in a committed
update before the request, so a second pass, a second engine, a retried or
reconciled job can never send it again. It is asked for when the job becomes
`published`, by the worker, by reconcile or by a person (`resolve`). Each
settled comment records `job.first_comment` (`detail` `{state, code?}`) and
sends Portal `jobs.changed`.

### Trying a follow-up again

A first comment or a thread that failed for sure can be asked for again by a
person: `POST /v1/jobs/:id/follow-up/retry` with `{organizationId,
approvedByUserId, approvedAt}` gives `{job}`. A job says `followUpRetry: true`
while it can. The approved text is then written as the first time: the comment
from the start, the thread from the post where it stopped, with three new tries
and 24 hours from now (`retriedAt` on the receipt) instead of from `publishAt`.

Never for `uncertain`, which may be out (`409 follow_up_uncertain`), nor where
asking again cannot help (`post_deleted`, `post_gone`, `comment_gone`,
`not_supported`, `invalid_settings`, `invalid_thread`) or nothing failed:
`409 nothing_to_retry`. `409 paused` while publishing is paused and
`409 channel_inactive` until the channel is reconnected. A thread stopped for a
deletion answers `409 thread_in_progress` for two minutes, in case it still goes
through. Asking again while it
is waiting, on its way or done changes nothing and gives the job as it is. It
records `job.follow_up_retried` (`detail` `{followUp, code,
approvedByUserId}`).

### Text length

Each channel's text is checked against its kind's `maxLength`, counted the
way the platform counts it (`lengthUnit` in the channel list):

| Kind | `maxLength` | `lengthUnit` |
| --- | --- | --- |
| `facebook_page` | 63,206 | `characters` |
| `instagram_account` | 2,200 | `characters` |
| `youtube_channel` (the description) | 5,000 | `bytes` |
| `x_account` | 280 | `x_weighted` |
| browser kinds below | as listed | `characters` |

- `characters` counts Unicode code points: an emoji of one code point is one.
- `bytes` counts UTF-8 bytes, as the YouTube Data API limits a description.
- `x_weighted` is X's weighted length (twitter-text v3): the text is NFC
  normalised; every URL, with `http(s)://`, `www.` or a bare domain with a
  common TLD, counts 23 whatever its length (t.co); an emoji counts 2,
  including a whole flag, keycap or ZWJ sequence; code points 0 to 4351
  (Latin, Greek, Cyrillic and others), U+2000 to U+200D, U+2010 to U+201F and
  U+2032 to U+2037 count 1; anything else, CJK included, counts 2.

YouTube titles (`title` setting) are 1 to 100 characters (code points).
OpenAgency Portal counts with a copy of `src/text-length.ts`, so its editor
shows the same numbers the engine checks.

Facebook Page settings: `{"link": "https://…"}` shares a link with its preview
card (not combinable with images); `{"unpublished": true}` creates a hidden
post; `format`, `title` (a video's) and `firstComment` as above.

Browser channels publish through the browser runner, like a person using the
site, without the platform's API; see "Browser accounts" below. Media are JPEG
or PNG images and MP4 videos.

| Kind | Text | Media | Settings |
| --- | --- | --- | --- |
| `tiktok_account` | 2,200 | exactly one MP4, or 1 to 35 images with `format: photo` | `format` |
| `x_account` | 280 per post, X's weighted length (links 23, emoji and CJK 2) | up to 4 images, or one video | `format` |
| `linkedin_profile`, `linkedin_page` | 3,000 | up to 9 images, or one video | `format` |
| `threads_account` | 500 per post | up to 10 images and videos | `format` |
| `pinterest_account` | 500, the Pin's description | exactly one image or video | `board` (required, its exact name), `title` (up to 100), `link`, `format` |
| `reddit_account` | 40,000, the body | none (text post), up to 20 images, or one video | `subreddit` (required: the name without `r/`, or `u_<username>` for the account's profile), `title` (required, up to 300), `format` |

A Threads profile connected with Threads' own login (`threads_profile`, on a
`threads` provider app) goes through its API, not the browser: up to 500
characters (Threads counts an emoji as its UTF-8 bytes, so a text full of them
is refused as `content_too_long` sooner), and up to 10 JPEG or PNG images (8 MB)
and MP4 videos (H.264 or HEVC, 5 minutes, 1 GB), several making a carousel.
A text has at most 5 different links, bare addresses included, or Threads fails it
([Posts](https://developers.facebook.com/docs/threads/posts), read 2026-12-28): more are
refused as `too_many_links` (`detail`: `links`, `maxLinks`, and `part` in a thread),
in a first comment and in each post of a thread too.
Settings: `format` (`post` or `thread`), `firstComment` (500 characters, on a post),
[`replyAudience`](#who-can-reply), [`topic`](#the-topic-of-a-threads-post),
[`poll`](#polls-on-threads-and-instagram) and [`aiGenerated`](#ai-and-paid-partnership-labels). Its replies
are read at every depth and answered, hidden and deleted like comments, and
its posts can be deleted, but not edited. A thread is written
[one post at a time](#threads-written-one-post-at-a-time). Threads' API has no
likes and no direct messages: for those, connect the account through
the browser (`threads_account`). An account that has published 250 posts in a
day fails the next with `threads_publishing_limit`.

A Bluesky account (`bluesky_account`) is connected with
`POST /v1/tenants/:org/bluesky/accounts` `{identifier, appPassword}` → `201
{channels}`: `identifier` is the handle, `appPassword` one made in Bluesky's
settings ([platform-access.md](platform-access.md#bluesky)). It is used once
and never stored. Refusals: `400 login_refused` (wrong name or app password),
`400 app_password_required`, `400 account_unavailable`, `429 rate_limited` with
`detail.until`, `503 platform_unavailable`. Posts take up to 300 characters,
with up to 4 JPEG or PNG images (2 MB each) or one MP4 video (H.264 or HEVC,
300 MB); links, `#hashtags` and `@handles` in the text are made tappable.
A post without images or video shows the preview card of its first link, and so
does each post of a thread; Bluesky's own service (`cardyb.bsky.app`) reads the
page, and without its answer the post goes out with no card. A first comment and
a reply show one too, unless less than a minute is left to send them.
Settings: `format` (`post` or `thread`), `firstComment` (300 characters, on a post) and
[`replyAudience`](#who-can-reply). Its comments
are read at every depth (as many as Bluesky lists for a thread, the newest 300
kept), answered, liked, hidden and deleted, and its posts can be
deleted, not edited. Bluesky counts no views: `views` is always in
`unavailable`; `shares` are reposts and quotes, `saves` bookmarks. Direct
messages need an app password that allows them, take 1,000 characters and no
photo, and have no answering window.

<a id="telegram"></a>
A Telegram channel (`telegram_channel`) is connected with
`POST /v1/tenants/:org/telegram/channels` `{botToken, channel?}` → `201 {channels}`.
`botToken` is what [@BotFather](https://t.me/BotFather) gives with a bot the owner makes and
adds to the channel as an administrator who can post
([platform-access.md](platform-access.md#telegram)); it is kept sealed. `channel` is the
channel's public name, its link or its number; without it, the one the bot was added to in the
last day, or the one it served here before. One bot serves one channel. Refusals: `400 login_refused` (not a bot's token),
`bot_not_admin`, `not_a_channel`, `channel_not_found`, `several_channels` with
`detail.channels` (`{id, name}`) to choose from, `400` or `409 bot_in_use` (another program
receives its messages, or another channel here has it), `503 platform_unavailable`.

Posts take 4,096 characters, or 1,024 (`captionMaxLength`) with up to 10 JPEG or PNG images
(10 MB each; width and height up to 10,000 pixels together) and MP4 videos, 50 MB in all, sent as one
request. Settings: `format` (`post`), `firstComment`, `notifySubscribers` (false: without a sound) and
[`poll`](#polls-on-threads-and-instagram). A post is written by the channel; answers to
comments and messages are written by the bot, under its own name.

Telegram gives nothing back when asked: it tells a bot each post, comment and message once, and
the engine waits for them (`getUpdates`), one open request per bot. What happened before the bot was there is not
known, and what happens while the engine is off for more than a day is lost.

- **Comments** are the answers to a post in the channel's discussion group, told only to
  a bot that is an administrator there too (`discussion_group`). Without it, or without
  such a group, `replies` is not available and the read says why. They are answered, and
  the answers corrected and deleted; Telegram does not tell a bot of a comment somebody deleted,
  which stays here for up to 90 days.
- **A first comment** waits until Telegram has copied the post to the group, and fails when there is none.
- **Numbers**: subscribers, a post's reactions as `likes`, its comments, and a poll's votes. `views` and `shares` are
  always in `unavailable`: Telegram tells a bot neither.
- **Messages** are what people write to the bot, and to the channel when its messages are open and the bot
  may manage them. They take text, photos, MP4 videos, M4A sounds and PDFs, quote, and have no answering
  window; the bot can write only to who wrote first. Files over 20 MB cannot be fetched.
- **A post whose answer was lost** is found by its copy in the discussion group. Without one the job stays
  `uncertain` for a person to settle: Telegram cannot be asked.
- **Deleting**: Telegram lets a bot delete a message for 48 hours; later the answer is `409 platform_refused`.

Nothing of it is tried on a live channel yet.

<a id="google-business-profile"></a>
A business's place on Google Search and Maps (`google_location`, on a
`google_business` provider app) is connected with Google's login. One login
gives every place the person manages, an agency's own login those of all its
clients: with more than one, `connect/finish` connects nothing and answers `409
choose_account`. For 30 minutes, `POST /v1/connect/choice` `{organizationId,
state}`, with that same state, gives `{providerAppId, accounts}`: each account's
`externalId`, `name` and `detail` (the address, or null); `404` afterwards and
for another tenant. Start again with the ones picked as `accountIds` (1 to 50);
the same `409` comes back if the login has none of them. When Google refuses
the API to the app, `409 platform_access_missing`
([platform-access.md](platform-access.md#google-business-profile)).

A post takes up to 1,500 characters and one JPEG or PNG photo (10 KB to 5 MB, 250
pixels a side or more), which Google fetches from `PUBLIC_MEDIA_URL`.
`settings.button` puts a button under it: `{type, url}` with `type` one of
`book`, `order`, `shop`, `learn_more`, `sign_up`, or `{type: 'call'}`, which
calls the business. Google checks each post: one it refuses at once fails with
`rejected`, one it refuses later stays `published` here. Posts can be edited
(the text) and deleted. Reviews are read and answered with the
[mentions](#mentions). There are no numbers, comments or messages.

A LinkedIn profile connected with LinkedIn's own login (`linkedin_member`, on a
`linkedin` provider app) is posted to through its API: up to 3,000 characters,
with up to 20 JPEG or PNG images (under 36,152,320 pixels) or one MP4 video
(H.264, 3 seconds to 30 minutes, 500 MB). `#word` becomes a hashtag; everything
else is shown as written. A post without images or video shows a card of its
first link, with the title, description and picture of the page, which the
engine reads as it publishes
([security.md](security.md#outbound-the-page-a-post-links-to)); a page that
gives no title, or a card LinkedIn refuses, leaves the bare link. Its posts can
be edited and deleted. LinkedIn gives
comments, numbers and messages to approved partners only: for those, connect
the profile through the browser (`linkedin_profile`). A post whose answer was
lost stays `uncertain` until a person settles it, because this kind of app
cannot read the profile's posts. The same text again within ten minutes fails
with `duplicate_post`.

Instagram accounts, linked to a Facebook Page (`meta`) or connected with
Instagram's own login (`instagram`), take the formats above; without one,
either an image post or a reel. An
image post is 1 to 10 JPEG images of at most 8 MB each, with an aspect ratio
between 4:5 and 1.91:1 (several become a carousel), and no settings but
`format`, `firstComment`, `collaborators`, `location`, `aiGenerated`,
`paidPartnership` and `poll`, and `userTags` on a single photo. A reel is
one MP4 video, optionally followed by one JPEG cover, with the settings
`{"shareToFeed": true, "thumbOffsetMs": 15000}` besides (both optional; the offset
picks the cover frame when no cover image is attached), and `music` and `trial`. The caption is limited
to 2,200 characters. The video must be H.264 or HEVC with AAC sound (or
none), 3 seconds to 15 minutes long and at most 300 MB, as Instagram's
[reel specifications](https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media#reel-specifications)
ask; 9:16 is recommended. A reel's video can take minutes to process; the
attempt beats while it waits.

YouTube channels take one MP4 video, optionally followed by a JPEG or PNG
thumbnail of at most 2 MB (set after the upload; ignored when the channel may
not have custom thumbnails). The content is the description, at most 5,000
bytes. Settings:

```json
{ "title": "…", "privacy": "public", "madeForKids": false, "tags": ["…"],
  "categoryId": "20", "aiGenerated": false, "paidPartnership": false, "notifySubscribers": true,
  "format": "short" }
```

`title` (1 to 100 characters) is required; the rest are optional, with
`privacy` `public`, `unlisted` or `private` (default `public`) and
`madeForKids` defaulting to false. `notifySubscribers: false` publishes the video without
YouTube telling the channel's subscribers
([Videos: insert](https://developers.google.com/youtube/v3/docs/videos/insert), read
2026-12-28); without it YouTube tells them, as in YouTube Studio. It counts at the upload
only. Channels that take it say `choosesNotification: true`. Titles and descriptions may not contain `<`
or `>`. Up to 30 `tags` of up to 100 characters, 500 together as YouTube counts
them: a comma between two, and two more for one with a space. The video may use any common codec (H.264, HEVC, AV1, VP9, VP8,
MPEG-4 Part 2, ProRes) and last up to 12 hours; a channel YouTube has not
verified is held to 15 minutes, which only the upload reveals. A square or
vertical video up to three minutes long becomes a Short; a longer one is an
ordinary video.

| Route | Purpose |
| --- | --- |
| `POST /v1/jobs/cancel` | `{organizationId, postId, revision}` → per job `cancelled`, or `too_late` with its current state. |
| `POST /v1/jobs/restore` | `{organizationId, postId, revision}` brings back the jobs a pause cancelled (`cancelled` with `lastError` `paused`), for Portal's "Ripristina" once the pause is lifted → per job `{jobId, channelId, state, result}`. `result` is `restored` (queued again, `lastError` null, to start now or at `publishAt` if still ahead), `paused` (publishing is still paused for its channel), `too_late` (more than 59 minutes past `publishAt`: submit a new revision), `channel_inactive`, `channel_access_expired`, `daily_limit` (the channel's day filled up meanwhile) or `not_cancelled_by_pause` (any other state, or cancelled by a person). Unknown post: `404`. |
| `GET /v1/jobs?organizationId=&postId=` | Jobs with state, attempt count, receipt, last error, the base `failureCode` and `failedAt` (the instant the job last failed; both null unless it failed), `deletedAt` once a person had it [deleted](#deleting-a-post) and `editedAt` once one [edited](#editing-a-post) it; `followUpRetry` while its first comment or thread can be [tried again](#trying-a-follow-up-again). |
| `GET /v1/jobs/attempts?organizationId=&jobIds=` | Delivery timeline of up to 20 jobs of the organization (comma-separated UUIDs), oldest attempt first: per job its `id`, `channelId`, `state`, `attemptCount`, `lastError`, `failureCode`, `failedAt`, and `attempts` (each with `startedAt`, `finishedAt`, `sentAt`, `outcome`, `errorCode`, `detail`). Unknown IDs and other tenants' jobs are left out. |
| `POST /v1/jobs/:id/reconcile` | `{organizationId}`. Reads the platform for an `uncertain` job: `published`, `failed`, `ambiguous` or `too_early`. A post matches when its caption equals the job's once both are normalised (Unicode NFKC, emoji variation selectors and zero-width characters removed, whitespace collapsed), or, when none does, when the first 60 characters of a caption of 20 or more agree and the post appeared within 30 minutes of the attempt (Meta may trim a caption or change its hashtags and emojis). Posts other jobs hold are skipped. On Facebook, posts the Page hid or made with `unpublished` are found in the feed (`include_hidden`) when the published posts have no match. A Facebook `video` or `reel` is looked for among the Page's videos or reels (`/{page-id}/videos`, `/{page-id}/video_reels`) by its description. A `story`, which has no text, is the one story made within 30 minutes of the attempt that no other job holds (`/{page-id}/stories`, Instagram's `/{ig-user-id}/stories`); two are `ambiguous`, and a story with no readable time is not taken. Stories are listed for 24 hours only, so a story not found a day or more after its attempt is `ambiguous` (a person decides with `resolve`), never `failed`. |
| `POST /v1/jobs/:id/resolve` | A person settles an `uncertain` job: `{organizationId, outcome: "published", externalId, url?, resolvedByUserId}` (the post's platform ID, so metrics and replies keep working; refused with `receipt_taken` when another post of the channel has it) or `{organizationId, outcome: "not_published", resolvedByUserId}` (`failed`, `resolved_not_published`; submit a new revision to post it). Any other state: `409 not_uncertain`. |
| `POST /v1/jobs/:id/retry` | `{organizationId, approvedByUserId, approvedAt, publishAt?}`. Sends one `failed` job again after a person's approval, through the same checks as `POST /v1/jobs` (publishing not paused, channel active and access not expired, daily limit and Instagram's limit with room): the job is queued again from the start with a new attempt count, `lastError`, `failureCode` and `failedAt` cleared. Its time stays `publishAt`, or five minutes from now when a retry time is not given; a given time must be at least five minutes ahead. A job `queued`, `running` or `uncertain` is refused (`409 retry_pending`, nothing sent); a `published` one `409 already_published`; any other state `409 not_failed`; one whose post was since submitted to that channel as a later revision `409 newer_revision` (`detail.revision`), whatever became of that one. |
| `GET /v1/jobs/:id/collaborators` | `?organizationId=` → `{collaborators: [{username, status}]}`: which of the accounts the post invited [accepted](#collaborators-on-instagram). |
| `POST /v1/jobs/:id/follow-up/retry` | `{organizationId, approvedByUserId, approvedAt}`. Tries a published post's failed first comment again, or goes on with its thread: see [Trying a follow-up again](#trying-a-follow-up-again). |
| `POST /v1/jobs/:id/delete` | `{organizationId, byUserId}` → `{job}`. Deletes a published post on the platform; see [Deleting a post](#deleting-a-post). |
| `POST /v1/jobs/:id/edit` | `{organizationId, byUserId, content, title?}` → `{job}`. Replaces the text of a published post on the platform; see [Editing a post](#editing-a-post). |
| `GET`/`PUT /v1/jobs/:id/comments` | `?organizationId=` / `{organizationId, byUserId, open}` → `{comments: {open}}`. Whether people can comment on a published post, and the switch; see [Comments on or off](#comments-on-or-off). |

Job states: `queued`, `running`, `published`, `failed`, `uncertain`,
`cancelled`. An `uncertain` job is never retried; reconcile or a person
(resolve) settles it. The worker reconciles uncertain jobs itself once the
15-minute propagation window after their last attempt has passed: a clear
answer settles the job as the route does (`published` with a `reconcile`
receipt, or `failed` with `not_found_on_platform`, the same events with
`detail.automatic: true`, and the same outcome). An `ambiguous` answer, or a
read that fails, leaves the job `uncertain` and records
`job.reconcile_undecided`; the worker looks again 15 minutes, 1, 6 and 24
hours later (five looks in all, from the read budget of the channel's app), then leaves
it to a person. A read the platform's limit refuses is not a look: the job
waits until the limit ends. The route and resolve keep working at any time. A receipt's `settledBy` is `worker`, `reconcile` or
`operator`.

Each attempt records `sentAt`, when the request that can make the post
visible went out (Facebook's feed post, Instagram's `media_publish`, the
last chunk of a YouTube upload, the submission to the browser runner). An
attempt that ends without it published nothing: when its engine stops or
dies, the job is queued again at once, and that attempt does not count
against its tries. Only an attempt that sent and got no answer makes the job
`uncertain`. A job more than an hour past `publishAt` is not started any
more and fails as `too_late`.

A Facebook post's photos are uploaded unpublished before the feed post;
each upload is kept on its attempt (`uploads`), and a retry of the job
attaches the same photos again, after checking each still exists, instead of
uploading them anew (for six hours; Meta keeps unpublished photos about a
day). Uploads, Instagram's containers, the feed post and `media_publish`
get 3 minutes (uploads and containers) and 2 minutes (the publishing
request) before the attempt gives up, instead of a read's 20 seconds.

Rate limits: a retryable failure is tried again after 1, 2, 4 and 8
minutes, or, for a rate limit whose end Meta gives
(`estimated_time_to_regain_access`), when it ends; never later than 59
minutes past `publishAt`, which is the last try. A job whose channel the
readers have paused for a rate limit (below) is not started until the pause
ends: its `notBefore` moves to the end, recorded as `job.deferred`, and the
job stays `queued`. When the pause would end more than 59 minutes past
`publishAt`, the job is tried at once instead.

`GET /readyz` (no token) answers 200 while the database does, with
`publishing`: `ok`, `stalled` (the worker has not finished a pass for four
poll intervals, at least a minute), `late` (a due job has waited 15 minutes
to start) or `off` (no worker in this process); `worker.lastTickAt`; and
`oldestDueJob` (`notBefore`, `waitingSeconds`) or null; and `answering`:
`failing` when the decision or drafting call failed for at least two items in
the last hour and succeeded for no more (a provider out of funds, a revoked
key), `ok`, or `off` without `ANTHROPIC_API_KEY`, with `answeringLastHour`
(`failed`, `drafted`). Publishing does not depend on answering. It also
reports `retention`, the hourly retention pass's heartbeat (`ok`,
`failing`, `stale` or `off`, [deploy.md](deploy.md#retention)), with
`retentionLastSucceededAt`. Monitoring alerts on anything but `ok`.

### Deleting a post

`POST /v1/jobs/:id/delete` deletes on the platform, at once and for good, a
post this engine published. It is named by its job, so nothing published
elsewhere can be deleted. A channel lists in `deletesPosts` the formats it
takes now (a post that names no format is of the first): `post` on a Facebook
Page (`DELETE /{page-post-id}`, `pages_manage_posts`), `video` and `short` on
YouTube (`videos.delete`, `youtube.force-ssl`), `post` and `thread`, whole, on
Bluesky and on a `threads_profile` (`threads_delete`), `post` on a
`linkedin_member` (`w_member_social`), `post` on a `telegram_channel` (for 48 hours, as Telegram has it)
and `update` on Google (`business.manage`). Meta documents no deletion of
a Page's videos, reels and stories, and on Instagram it takes
`instagram_manage_contents`, which the engine does not ask for; those, TikTok
and the browser accounts answer `409 not_supported`.

The job stays `published`, with `deletedAt` and the numbers read so far. Its
[responses](#responses) go, as they went on the platform; nothing reads or
answers its comments again, and a first comment or a thread still waiting fails as
`post_deleted`. The deleted post still counts in the day's limit.

Asking twice deletes once, so `503 platform_unavailable` can be asked again. A
post YouTube no longer has counts as deleted. Meta says the same of a post
that is gone and of one the token may not touch, so there, on Facebook and on
Threads, it counts only when the account's posts can be read and this one cannot, else it is
`409 post_gone`. The other refusals are `409`: `not_published`
(`detail.state`; also a post made elsewhere), `missing_permission`,
`channel_inactive`, `platform_refused`, and `daily_limit` on YouTube, where it
counts with [hidden comments](#hiding-a-comment). A paused tenant can still
delete. The event log records `job.deleted` with IDs only.

A post deleted on the platform itself gets `deletedAt` too: when its numbers
had been read before and four reads in a row, over seven hours or more, no
longer find it. YouTube says so outright; for a Page's post and an Instagram
post the account's own recent posts must be readable without it, since Meta
answers the same when a permission is missing, and so on Threads; Bluesky's own
server and TikTok say it outright. A Page's videos and reels, LinkedIn, Google
and the browser accounts are not looked at. Its `job.deleted` event has
`detail.automatic: true`.

`GET /v1/tenants/:org/deleted-posts?since=` lists the posts deleted since an
instant, either way: `{posts: [{jobId, postId, channelId, deletedAt}]}`,
oldest first, 500 at most.

### Editing a post

`POST /v1/jobs/:id/edit` replaces on the platform, at once, the text of a post
this engine published; its media stay. A channel lists in `editsPosts` the
formats it takes now: `post` on a Facebook Page (`POST /{page-post-id}`,
`pages_manage_posts`; `content` cannot be empty and there is no title),
`video` and `short` on YouTube (`videos.update`, `youtube.force-ssl`;
`content` is the description, and the video keeps its title without `title`),
`post` on a `linkedin_member` and on a `telegram_channel`, and `update` on Google, the text of each.
Meta documents no editing of a Page's videos, reels and stories, and an
Instagram caption cannot be changed; those, Threads, Bluesky, TikTok and the
browser accounts answer
`409 not_supported`.

The edit replaces whatever the post says on the platform by then, a change
made in its own app included. On YouTube the video's tags, category and
languages are read first and sent back, as an update clears what it leaves
out. A text the platform would not take is refused before anything is sent.

The job keeps the text that was approved and sent; `editedAt` says when it was
last edited, and answers to the post's comments are drafted from the new text.
Editing twice with the same text is the same as once, so
`503 platform_unavailable` can be asked again. The other refusals are those of
a deletion, `409 post_gone` also for a post deleted from here; on YouTube an
edit counts with [hidden comments](#hiding-a-comment). A paused tenant can
still edit. The event log records `job.edited` with IDs only.

### Comments on or off

`PUT /v1/jobs/:id/comments` lets people comment on an Instagram or Bluesky post this
engine published, or stops them, at once, as "Disattiva i commenti" does in the app
(`POST /{ig-media-id}` with `comment_enabled`; the same permission as a reply,
[reference](https://developers.facebook.com/docs/instagram-platform/reference/instagram-media),
read 2026-12-26). On Bluesky the record of [who can reply](#who-can-reply) is
changed: closed, only the account itself can; opened again, whoever the post was
published for, or everybody. The comments that are there stay. A channel that takes it says
`switchesComments`. `GET` reads the answer from the platform each time: it can be changed in the app too, so nothing is stored.

A story, whose answers are messages, and every other kind of channel answer
`409 not_supported`: Meta documents no such switch for a Page's posts. The other
refusals are those of [an edit](#editing-a-post). Asking twice is the same as
once, so `503 platform_unavailable` can be asked again, and a paused tenant can
still do it. The event log records `job.comments_opened` and
`job.comments_closed` with IDs only. Not yet tried on a live account.

## Post metrics

The worker reads the public numbers of each published job: hourly for two
days, every six hours until day 14, then daily until day 90. A failed read
backs off (one hour, doubling, at most a day) and keeps the last numbers; it
never changes the job or the channel. Browser channels have none.

| Route | Purpose |
| --- | --- |
| `GET /v1/tenants/:org/metrics?jobIds=a,b` | Up to 100 job IDs. Returns `{metrics: [{jobId, channelId, values, unavailable, poll?, collectedAt}]}` for the jobs read at least once. |

`values` holds whichever of `views`, `reach`, `likes`, `comments`, `shares`,
`saves` and `totalInteractions` the platform reports, for an Instagram image
or carousel the `profileVisits` and `follows` it brought, and for Instagram reels
the watch time: `igReelsAvgWatchTimeMs` (average watch time) and
`igReelsVideoViewTotalTimeMs` (total watch time, replays included), assumed
to be in milliseconds (Meta's reference names no unit; not yet verified on
live data).
`poll`, for a post with a [poll](#polls-on-threads-and-instagram) on a `threads_profile`,
says how it goes: `{options: [{text, share}], votes, closesAt, readAt}`, with `share` from
0 to 1, and `votes` and `closesAt` null when Threads does not say. It costs one more request
for each read of such a post, and one that fails keeps the last results (a login refused then
also asks for a new one, with the numbers read before it saved). Threads' page calls
a share a percentage and shows parts of 1; ones that add up to far more are read as parts
of 100. An answer that leaves a share out while people may have voted gives no results.
Whether an open poll tells its results is not documented, and none of this is tried
on a live account yet. Instagram documents no way to read a poll's results.

`unavailable` names the metrics the channel's grant may not read, or that the
platform does not give for that post:

| Channel | Without extra permission | Needs |
| --- | --- | --- |
| Facebook Page | likes (all reactions), comments, shares | `read_insights` for views (`post_media_view`) and reach (`post_total_media_view_unique`) |
| Instagram (Page-linked) | likes, comments | `instagram_manage_insights` for the others |
| Instagram (own login) | likes, comments | `instagram_business_manage_insights` for the others |
| YouTube | views, likes, comments (`youtube.readonly`) | |

When Facebook refuses a Page post's or video's reactions, comments and shares
together, each is asked for alone, so one the token may not see does not hide
the others. A post it may see nothing of is a failed read.

A channel connected before its app asked for an insights permission keeps
reporting those metrics as unavailable until it is connected again.

By format: an Instagram `story` reports views, reach, shares and
`total_interactions` (no likes, comments, saves or watch time), and only for
its first 24 hours, as Instagram keeps them
([IG Media insights](https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-media/insights),
read 2026-12-14). After that day, or once Graph says the story is gone
(code 100, subcode 33), the read is final: the numbers read last stay, the
rest are `unavailable`, and the post is not read again. A bare code 100
within the day is a failed read, counted like any other; without the
insights permission the numbers are unavailable. An Instagram `reel` also
reads `ig_reels_avg_watch_time` and `ig_reels_video_view_total_time`; a
`feed`, `carousel` or `story` post does not ask for them. A `feed` or
`carousel` reads `profile_visits` and `follows`, which Meta gives for posts and
stories but not reels
([reference](https://developers.facebook.com/docs/instagram-platform/reference/instagram-media/insights),
read 2026-12-24); a story is not asked for them. A post published without a
`format` is told apart by its `media_type`: a video is a reel. A Facebook `video` or
`reel` reports reactions and comments from the video, and views and reach from `video_insights`
(`total_video_views` and `total_video_impressions_unique`; a reel's
`blue_reels_play_count` and `post_impressions_unique`, with `read_insights`);
shares are unavailable. Meta's changelog says the two reach metrics ended with v26.0 (July
2026) and names nothing in their place for a video, while its reference still lists them
(read 2026-12-28): when Meta refuses one, the reach is unavailable and the views are still
read. A Facebook `story` reports nothing (all
unavailable). Stories are not read for comments.

### YouTube's daily read share

A Google project has 10,000 YouTube Data API units a day; the engine keeps
the requests of each provider app to a share of 2,500 units per Pacific day,
the day Google's quota resets on. An app that uses up its share pauses its
own channels only. The share assumes one provider app per Google project:
two apps of the same project each take one from its 10,000. Every request to
Google reserves its units in the database (`youtube_app_quota_days`) first
and is sent only once the reservation has committed. The one exception is the read of an upload session's status after
a lost response: it takes no units and makes no reservation, so a database
failure does not stop it. A restart does not refill the day. A unit is given back only when
no request was made: it was refused before it was sent (see near midnight,
below, and a reply's deadline). Those units are given back to the day they
were counted on, once per reservation, never taking the day below zero. Once
a request is made, any network failure or any answer from Google keeps its
units, since Google may have counted it. That includes a refused connection
or a failed DNS lookup, on a read too: after HTTP 421 the request can be sent
again on a new connection, and that connection's error says nothing about the
first. A read that is tried again reserves its own units. A reply that failed
so is uncertain, never sent again: reconciliation decides (see
[Replies](#replies)). So does an upload request whose session cannot say
whether it finished.

A `421` response can make the client send the same request again, and that
repeat is not charged to the share. The share is a budget, not a hard ceiling
against transport replays.

| Request | Units from the share |
| --- | --- |
| Each read (`GET` under `/youtube/v3/`: channels, playlist items, videos, comment threads, comments) | 1 |
| A reply (`comments.insert`; `commentThreads.insert` alike) | 50 |
| Hiding a comment or showing it again (`comments.setModerationStatus`) | 50 |
| Deleting a reply (`comments.delete`) or a video (`videos.delete`) | 50 |
| Editing a video's title and description (`videos.update`) | 50, and 1 for the read before it |
| A custom thumbnail (`thumbnails.set`) | 50 |
| An upload (`videos.insert`, its session and chunks) | 0: Google counts it in a bucket of its own (1 unit a call, 100 calls a day, since June 2026), not in the 10,000 |
| The OAuth token endpoint (code exchange, refresh) | 0: outside the Data API quota |

A request that would go past the share is not sent: the app's channels
pause until midnight Pacific time, as for Google's own `quotaExceeded`. A
reply the share refuses fails that try as `rate_limited`, which counts as
one of its three tries and is retried with the usual backoff (see
[Replies](#replies)); it does not wait for midnight. A post
with a thumbnail is checked for the thumbnail's 50 units before anything is
uploaded and is held back when they do not fit (when the share runs out
during the upload itself, the video is published without its thumbnail).
The database's clock decides when a held-back post is tried again, never
the engine's time of day: the refusal says how long the share had left
until it starts over by that clock, and the post waits that long (at least
a minute) on the engine's clock; when the database says the reset has
already passed and the share refuses all the same, it waits a minute. Such
a wait does not count against the post's attempts, but every one counts
toward a cap of 10 per post; with the cap reached, or when the next try
would come after its last start (a minute inside its lateness limit), the
refusal counts and the post fails at once (`rate_limited`, or
`retries_exhausted:rate_limited` at the cap). A refusal by Google of a
request that was sent counts as usual.
Midnight is the database's, with the time zone's rules, so the days the
clocks change are 23 or 25 hours long, and so is the wait. When the
reservation itself fails (the database refuses it), the request is not sent
either.

Near midnight: Google counts a request on the day it arrives, so one
counted just before midnight and arriving after it would count on the next
day, which this count would not know. So the share holds two guards, both
120 seconds before the end of the Pacific day. No reservation that takes
units is made after it (the time comes from the database, in the reserving
statement). And no request whose units are reserved starts after it: the
reservation says how long its day had left by the database's clock, and
just before the request is sent the engine takes off the time since (its
own monotonic and wall clocks, the larger of the two; never its time of
day), so a process that stopped between the reservation and the send (a
long pause, a frozen container) does not send a request into the cut-off or
into the next day. Such a request is refused as a used-up share is
(`rate_limited`, until midnight) and its units are given back. Every request
to Google gives up after 30 seconds (an upload's chunks, which take no
units, may take longer), so one started before the cut-off is over at least
90 seconds before midnight by the database's clock; those 90 seconds are the
room for the database's clock and Google's to differ. Requests that take no
units (the token endpoint, uploads) are not refused at the cut-off: they add
nothing to either day, and refusing a chunk would abort an upload in
flight.

## Metric history and account metrics

Each successful post read also keeps a sample (kept 120 days). The worker reads
each active OAuth channel's account numbers every six hours, backing off one
hour, doubling, at most a day, on failure (samples kept 400 days).

| Route | Purpose |
| --- | --- |
| `GET /v1/tenants/:org/metrics/history?jobIds=a,b` | 1-20 job IDs. `{history: [{jobId, samples: [{collectedAt, values}]}]}`, oldest first. |
| `GET /v1/tenants/:org/channel-metrics?channelIds=a,b&days=30` | `channelIds` optional (all channels), `days` 1-400. `{channels: [{channelId, platform, kind, supported, latest: {values, unavailable, collectedAt} \| null, samples: [{collectedAt, values}]}]}`. Browser channels are `supported: false`. |

Account metric names: `followers`, `following`, `posts`, `views`, `reach`,
`profileViews`, `totalViews`. `views`, `reach` and `profileViews` cover the
last full day and need the insights permission (`read_insights`,
`instagram_manage_insights` or `instagram_business_manage_insights`). YouTube
reports `followers` (unless hidden), `totalViews` and `posts`.

## Daily post metrics

YouTube Analytics gives one row per published job and complete day (the
Pacific day, `YYYY-MM-DD`): `views`, `likes`, `comments`, `shares`,
`watchTimeSeconds` (estimated minutes watched x 60),
`avgViewDurationSeconds` (seconds, not rounded), `averageViewPercentage`
(the share of the video people watched on average, 0-100) and
`subscribersGained` (the subscribers the video brought; absent, never 0,
when YouTube has no value). YouTube Analytics numbers arrive 48-72 hours
late, so the last two or three days may be missing a metric or a row. The
engine reads them with
the `yt-analytics.readonly` grant beside `youtube.readonly`; a channel
connected before that scope was asked for returns no day rows until it is
connected again (Google adds a row
only for a day with activity, and today's partial row is read once the day
is over). A refused Analytics call leaves the existing numbers and the day
rows untouched, and the next read retries. Day rows are kept 400 days.

| Route | Purpose |
| --- | --- |
| `GET /v1/tenants/:org/metrics/days?jobIds=a,b&days=30` | 1-20 job IDs, `days` 1-90 (today included). `{days: [{jobId, days: [{day, values, collectedAt}]}]}`, oldest first. |
| `GET /v1/tenants/:org/metrics/rollups?channelIds=a,b&days=28` | `channelIds` optional (all channels), `days` 1-400 (today included). `{rollups: [{channelId, day, views, engagements, followers}]}`, oldest first; null means no data that day. YouTube channels keep `engagements` null (raw YouTube data only, docs/youtube-api-compliance.md). |

## Engine metrics

`GET /v1/engine/metrics` (service token) answers the engine as a whole in
Prometheus text (`text/plain; version=0.0.4`), for the monitoring that watches
it: work that is stuck, and access that is about to end before a post fails.
It is not tenant-scoped; `/v1/tenants/:org/metrics` stays the posts' numbers.
It also answers what the model calls of the last 24 hours did and cost. Every
figure is a gauge, all read in one transaction. No label holds a name, an ID
or content: labels are the enumerated kinds, outcomes, platforms, statuses and
states below, and every series is present, at 0 when nothing has it, except
the two duration series and, without a YouTube provider app, the units left.

| Series | Labels | Meaning |
| --- | --- | --- |
| `openagency_social_jobs` | `kind` (channel kind), `state` | Publishing jobs. Settled jobs count until retention removes them. |
| `openagency_social_jobs_oldest_due_seconds` | | Seconds the oldest queued job whose `notBefore` has passed has waited; 0 when none waits. |
| `openagency_social_jobs_uncertain` | | Jobs in state `uncertain`, also in the first series. |
| `openagency_social_replies` | `state` | Comment replies. |
| `openagency_social_messages` | `state` | Direct messages sent from the dashboard. |
| `openagency_social_channels` | `platform`, `status` | Channels. |
| `openagency_social_channel_access_expired` | `platform` | Enabled channels whose access has run out: the earlier of the token's end and Meta's data access end. |
| `openagency_social_channel_access_expiring` | `platform` | Enabled channels whose access runs out within seven days and has not yet. |
| `openagency_social_webhook_deliveries` | `state` | Webhook deliveries kept (30 days), by state. |
| `openagency_social_browser_accounts_blocked` | `platform` (the six browser ones) | Browser accounts neither read nor sent from for now: the site pushed back or signed them out, or the runner is too old. |
| `openagency_social_browser_channels_unread` | `platform`, `content` (`comments`, `messages`) | Active browser channels whose last read failed: of the comments of any post of the last 30 days, or of the messages. A site that changed its page shows here first. |
| `openagency_social_youtube_units_left_least` | | Units of [YouTube's daily read share](#youtubes-daily-read-share) left today (Pacific time) to the provider app that has the fewest. |
| `openagency_social_youtube_apps_used_up` | | YouTube provider apps with no unit of it left today. |
| `openagency_social_ai_calls` | `kind` (`decision`, `draft`, `revision`), `outcome` (`ok`, `failed`; a revision is only `ok`) | Model calls in the last 24 hours: an item's decision and drafting calls, and the revisions a person asked for that the model answered. A failed revision writes no event, so it has no series. |
| `openagency_social_ai_input_tokens` | `kind` (`draft`, `revision`) | Input tokens of those drafting calls, cached input included. |
| `openagency_social_ai_output_tokens` | `kind` (`draft`, `revision`) | Output tokens of those drafting calls. |
| `openagency_social_ai_cost_usd` | | USD the decision model reported for its calls. |
| `openagency_social_ai_call_duration_median_seconds` | `kind` | Median duration of those calls. |
| `openagency_social_ai_call_duration_p95_seconds` | `kind` | 95th percentile duration of those calls. |

Job, reply, message and delivery counts scan the stored rows, so scrape the
route every minute or so, not per second. Disabled channels appear in the
channels series only. The access series use the times the platform gave and a
seven-day window; the channel's `accessState` in the API says `expiring` from
fourteen days out. States: jobs are `queued`, `running`, `published`,
`failed`, `uncertain` and `cancelled`; replies and messages are `queued`,
`sending`, `sent`, `failed`, `uncertain` and `cancelled`; deliveries are
`pending`, `delivered` and `failed`.

A model call's figures are kept on the row its answer writes anyway, never in
a write of their own: an item's decision and drafting calls on its decision
and draft (migration `0036`), and a revision on its `draft.revised` event (see
[Revising a draft](#revising-a-draft)). Each is the call's duration, its
outcome and error code, the decision's reported cost, and the drafting call's
input and output tokens, and none of the prompt or the answer. The answer
waits for nothing more than it did, and erasing an organization removes its
calls with those rows. A call that failed is counted and measured like any
other, with what it reported: a decision reply that could not be used keeps
its cost, and a drafting call that yielded no draft (refused, cut off,
unreadable) keeps its tokens, read before the rest of the response is
checked. Tokens are those of every attempt, fallbacks included (the response's
`usage.iterations`); a response that reports none counts none, never a guess.
The drafting API reports no cost and the decision model no tokens, so
`ai_cost_usd` is the decision calls' alone. A figure the row cannot hold is
left out rather than failing the answer. Items decided before the figures
were kept are not counted. A revision whose model call fails is the
exception: it writes no event (the `502` and the logs show it), so revision
failures are not in the figures, and the scrape has no `revision` series
with `outcome` `failed`.

The window is the 24 hours before the scrape, and nothing stamped after it.
Percentiles are computed from the window's durations, interpolating linearly
between the two nearest (PostgreSQL's `percentile_cont`). A kind with no
measured call in the window has no duration series: the `# HELP` and `# TYPE`
lines are there, with no sample, never 0. The revision figures scan the event
log, which has no index on its time for this, so keep to a scrape a minute.

```sh
curl -s -H "Authorization: Bearer $SERVICE_TOKEN" http://127.0.0.1:<port>/v1/engine/metrics
```

### Who follows or watches a channel

`GET /v1/tenants/:org/channels/:channel/audience` → `{audience: {of, days, ages,
genders, countries, cities}}`, for channels that say `showsAudience: true`. Each
part is `{unit, groups: [{key, value}]}`, the largest group first (ages go up), or
null where the platform gives none.

| | Instagram (either login), Threads (its own login) | YouTube |
| --- | --- | --- |
| `of`, `days` | `followers`, null: who follows it now | `viewers`, 90: who watched in the last 90 days |
| `ages`, `genders` | `people` | `percent` of the viewers YouTube could tell |
| `countries` | `people` | `views` |
| `cities` | `people` | null |
| Permission | `instagram_manage_insights`, or `instagram_business_manage_insights` with Instagram's own login; `threads_manage_insights` on Threads | `youtube.readonly` and `yt-analytics.readonly`, and the YouTube Analytics API enabled in the Google project |

A key is an age range (`18-24`, `65+`), `female`, `male` or `other`, a country's
two-letter ISO code (YouTube's `ZZ` is unknown), or a city as the platform writes
it. Instagram gives none under 100 followers, at most 45 groups of each, and up to
48 hours late. Threads gives none under 100 followers either; its page names
neither a number of groups nor a delay, and shows no answer, so an answer unlike
Instagram's is `503` rather than guessed at
([Insights](https://developers.facebook.com/docs/instagram-platform/api-reference/instagram-user/insights),
[Channel reports](https://developers.google.com/youtube/analytics/channel_reports),
read 2026-12-27; [Threads insights](https://developers.facebook.com/docs/threads/insights),
read 2026-12-28).

It is read when it is asked, four requests on Instagram and Threads and three on YouTube, and
never stored. `409 not_supported` on other channels, `409 missing_permission` with
`detail.permission`, `409 platform_refused` when the platform does not allow it
(YouTube Analytics not enabled), `409 channel_inactive`, and `503
platform_unavailable` when it does not answer. When followers are online is not
read: Meta's page says neither the time zone nor the shape of its hours. Not yet
tried on a live account.

## Responses

Comments and replies on published posts, read newest first, at most about 300
per check; a longer Instagram read is cut by whole threads, so a reply is never
kept without its comment. The check runs every 2 minutes for a day, every 10
minutes for a week, hourly for a month, every 6 hours until day 90, then stops;
YouTube runs slower (10 min, 30 min, 3 h, 12 h) to spare the project's daily
quota. A watched post is read about every 30 seconds (2 minutes on YouTube); many
watched posts on one channel share its checks, so each is read less often. A
platform rate limit pauses every read on the channel for an hour, or until
Meta's `estimated_time_to_regain_access`; an app-wide
limit pauses every channel on that app (YouTube's daily quota until midnight
Pacific time). The readers also pause before Meta refuses: when a read's
`X-App-Usage` reaches 90% of any figure, every channel on the app waits 15
minutes; when its `X-Business-Use-Case-Usage` does, or gives a time to
regain access, the channel waits that long (15 minutes without one). The read
that saw it keeps its result. Publishing honours these pauses (see Jobs). A missing permission is reported and asked about
again daily. Responses are deleted 180 days after the post's publish time, and
at once when the channel is disabled. Only the text, the author's display name
or username, counts, times and the comment's link are stored.

| Route | Purpose |
| --- | --- |
| `GET /v1/tenants/:org/responses?jobIds=a,b&channelId=&search=&after=<cursor>&before=<cursor>&limit=50` | `jobIds` (at most 50), `channelId` and [`search`](#searching) optional, `limit` 1-200. Without a cursor, the newest responses, newest first; `after` one, those first seen since, oldest first; `before` one, those first seen earlier, newest first. Pass `cursor` as `after` to go on from the newest, `next` as `before` to go back from the oldest: `null` when there is nothing older. `{responses: [{id, jobId, channelId, platform, externalId, parentExternalId, author: {name, handle}, text, likeCount, replyCount, publishedAt, firstSeenAt, updatedAt, url, fromChannel, replyId, hidden, liked}], status: [{jobId, state, reason, checkedAt, nextCheckAt}], cursor, next}`. `fromChannel`: written by the channel's own account. `fromChannel` is `null` until a read says. `replyId`: the dashboard reply it came from, once a sent reply is read back. `hidden`: see [Hiding a comment](#hiding-a-comment); `liked`: see [Liking a comment](#liking-a-comment). `status` covers the requested jobs; without `jobIds`, the newest 500 posts (of the channel, with `channelId`) by publish time with stored responses or checked in the last 90 days, newest first. |
| `PUT /v1/tenants/:org/responses/:response/hidden` | `{hidden, byUserId}` → `{response: {id, hidden}}`. See [Hiding a comment](#hiding-a-comment). |
| `PUT /v1/tenants/:org/responses/:response/liked` | `{liked, byUserId}` → `{response: {id, liked}}`. See [Liking a comment](#liking-a-comment). |
| `POST /v1/tenants/:org/responses/watch` | `{jobIds}` (1-20) → `{watchUntil}`. Watches those published posts for five minutes. |

`state` is `ok`, `unavailable` (with the missing permission or the reason in
`reason`), `failing`, `not_supported` or `pending`.
Comments need `pages_read_user_content` (Facebook), `instagram_manage_comments`
(Page-linked Instagram) or `instagram_business_manage_comments` (Instagram
login); YouTube needs only `youtube.readonly`. To mark the brand's own
comments, the reads also ask Facebook for the author's ID and Instagram for
`user`, and YouTube returns the author's channel ID; none of these IDs is
stored.

### Hiding a comment

`PUT /v1/tenants/:org/responses/:response/hidden` hides someone's comment on
the platform, or shows it again, at once: `is_hidden` on a Facebook Page
(its author and their friends still see it), `hide` on Instagram,
`comments.setModerationStatus` on YouTube, `manage_reply` on Threads (a reply
to the post itself, with everything under it) and `hiddenReplies` in the thread's
own record on Bluesky, with the permission replies need.
On YouTube a hidden comment is held for review, where YouTube Studio lists
it: `rejected` is never used, as it cannot be taken back. On Bluesky a hidden
reply stays behind "Show hidden replies", and a thread takes 300 (then
`platform_refused`); who can reply is left as it was, and a change made
meanwhile in Bluesky's own app is kept
(the published `app.bsky.feed.threadgate`, read 2026-12-28; not yet tried on a
live account). Other platforms answer `409 not_supported`, and a
channel says in `hidesComments` whether it can.

It is a switch: asking twice changes nothing, so there is no request key, and
`503 platform_unavailable` (a lost answer or a rate limit) can be asked again.
Refusals are `409`: `own_comment`, `comment_gone`, `missing_permission`,
`channel_inactive`, `platform_refused`, `daily_limit`. A paused tenant can still hide. The
engine drafts and sends no automatic answer to a hidden comment (one already
drafted is refused as `guard_superseded`).

On YouTube each request takes 50 units of the [daily read
share](#youtubes-daily-read-share), so a Google project gets 10 a Pacific
day, hiding, showing and deleting [replies](#deleting-a-reply) and
[videos](#deleting-a-post) and [editing](#editing-a-post) videos together,
whatever became of them; past that, or with the share used up, it is
`daily_limit`.

`hidden` is what was last done here: a comment hidden or shown on the
platform's own app is not noticed. The event log records `comment.hidden` and
`comment.shown` with IDs only. Nothing is ever deleted.

### Liking a comment

`PUT /v1/tenants/:org/responses/:response/liked` (`{liked, byUserId}`) likes
someone's comment as the account, or takes the like back, at once: `POST` or
`DELETE /{comment-id}/likes` on a Facebook Page's posts, a like of the account's
own on Bluesky, with the permission
replies need. An Instagram account linked to a Facebook Page does it with
`POST` or `DELETE /{ig-user-id}/likes`
([User likes](https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/user-likes),
read 2026-12-28), which takes a permission of its own,
`instagram_manage_engagement`: a channel whose login did not grant it, or whose
grant is not known, answers `409 missing_permission`
([how to add it](platform-access.md#liking-comments-on-instagram)). Not yet tried on a
live account. Instagram's own login, YouTube and Threads have no such call. A channel
says in `likesComments` whether it can now; the others answer `409 not_supported`.

It is a switch, like hiding: no request key, and `503 platform_unavailable`
can be asked again. Meta refuses a like that is already there, so a refusal is
checked against the comment before it is one. Refusals are `409`:
`own_comment`, `comment_gone`, `missing_permission`, `channel_inactive`,
`platform_refused`, and `paused` for a new like; taking one back works during
a pause. `liked` on a comment is what was last done here. A like is not an
answer: drafts and automatic answers go on. The event log records
`comment.liked` and `comment.unliked` with IDs only.

### Posts made elsewhere

With `OUTSIDE_POSTS=true` (off by default) the engine also reads the comments
of posts made on the platform's own app or website, or before the account was
connected: Instagram, YouTube, Facebook Pages, Threads, Bluesky, Telegram (from when the bot is there, every five minutes), TikTok
(Display API channels) and browser channels. It lists an account's newest posts with the account's numbers, every
six hours (every half hour while a webhook watches the account; browser
channels at their own pace), and takes those of the last 30 days, from a
quarter of an hour after they came out.

`GET /v1/tenants/:org/outside-posts` answers `{posts}`, the newest 200 of the
last 90 days: `jobId`, `postId` (`platform:<platform ID>`), `channelId`,
`platform`, `externalId`, `url`, `text`, `publishedAt` and `foundAt` (when the
engine took it: comments older than that were there already). A comment on one
carries that `jobId` in [responses](#responses), and a [reply](#replies) names
it, as for a post the engine published. Its numbers are read too.

- It is a job the engine did not make (`origin` in `jobs`): never queued,
  outside the daily limit, Instagram's publishing limit and the engine's
  metrics of jobs.
- No AI answer is drafted on its comments; a person writes and approves them.
- The comments found at its first read are history: `comment.created` is sent
  for those that come later.
- A post that could be the engine's own is not taken: one on the account since
  a publish that is under way or uncertain, or in the day after one whose
  platform ID a website never gave. Nor is a private or unlisted video, or a
  post without a date. Meta lists a Facebook Page's video under its post's ID,
  while the engine keeps the video's: one is taken only when its link names
  the video, and not in the day after a video or reel of the engine's with the
  same caption, or when either has none. What an X, Threads or TikTok
  account reposted is somebody else's and is left out, and so are the later
  posts of a thread the engine published, the first comment under its post and
  the replies it sent.
- Turned off, no more posts are taken; those already taken are read until they
  are 90 days old.

#### Older posts

An account connected today has years of posts behind it. With
`OUTSIDE_POSTS=true` the engine lists those of a **YouTube channel** or an
**Instagram account** too, once, soon after it is connected (or after the
upgrade, for one that already was): every public post older than the 30 days
above, back to the first or to the newest **1,000**, with its totals. Nothing
else of them is read: no comments, no history, no daily numbers. So they are
not in the daily rollups (`/metrics/rollups`), which count what a day brought.

`GET /v1/tenants/:org/outside-posts?since=<ISO time>` answers
`{posts, next}`: every post made elsewhere that came out since then, however
old, newest first. Each has the fields above and `imported` (true for an older
post, whose comments are not read) and `metrics` (`values`, `unavailable` and
`collectedAt`, or null until the first read). `limit` is 1 to 500, by default
200; `before=<next>` gives the page after, and `next` is null on the last one.
`GET /v1/tenants/:org/metrics` takes their `jobId` too.

`GET /v1/tenants/:org/post-imports` answers `{imports}`, one per channel that
has an import:

| Field | Meaning |
| --- | --- |
| `channelId` | The channel |
| `state` | `queued`, `running`, `done` or `failed` (five failures in a row, an hour and more apart) |
| `posts` | Older posts of the channel the engine has now |
| `listed`, `added` | Of the current or last run: posts listed, and those that were missing |
| `capped` | The run stopped at 1,000 posts; the account has older ones |
| `requestedAt`, `finishedAt` | Null before the first run, and until it ends |
| `error` | The last failure, in the platform's words |

The list is empty while `OUTSIDE_POSTS` is off.
`POST /v1/tenants/:org/channels/:channel/post-import` runs it again and answers
`{import}`: it lists the account from the newest post and adds only what is
missing. While a run is under way the request changes nothing; within ten
minutes of the last one it is refused (`429 import_too_soon`, with
`Retry-After`). `409 not_supported` on another kind of channel or with the
setting off, `409 channel_inactive` until the channel is connected again.

- A channel that needs a new login, or is paused by a rate limit, goes on with
  its import where it stopped.
- On YouTube a page of 50 costs a unit of the [daily share](#youtubes-daily-read-share), and so do the
  totals of 50 videos: about 41 units for 1,000 videos. On Instagram a page
  of 50 is a request, and each post's totals are two, ten posts a minute.
  Imports and totals leave 500 of an app's YouTube units a day to the other reads.
- A post from before an Instagram account was professional has likes and
  comments only.

**How long the totals are kept.** As long as the channel is connected. A post
the engine published itself on one of these two kinds keeps its totals as well:
its samples go after 120 days and its job after 400
([Retention](deploy.md#retention)), but the post and its last totals stay under
the same `jobId`.

**YouTube's 30-day rule.** YouTube's
[Developer Policies](https://developers.google.com/youtube/terms/developer-policies)
(III.E.4, read 2027-01-01) let statistics be stored for more than 30 days only
if, every 30 days, the client verifies that it is still authorized and that the
video has not been deleted; other data, such as a title, must be refreshed or
deleted within 30 days. So the engine reads every stored video again **every
week**, with the channel's own login: its numbers and its title are brought up
to date, 50 videos a unit.

- A video that is missing, or no longer public, is looked for once more a day
  later and then removed. One the engine published is marked deleted instead,
  as when its daily reads find it gone.
- Totals that could not be confirmed for 30 days (a login that ended, say) are
  deleted. Once the channel is connected again, it is imported anew.
- Disconnecting the channel deletes them at once and revokes the Google token immediately (`oauth2.googleapis.com/revoke`, `src/channels.ts` `disableChannel`): see [youtube-api-compliance.md](youtube-api-compliance.md) for all the YouTube API rules the engine follows.

An Instagram post's totals are read again every 30 days; no rule asks for it.

### Mentions

Posts of others that tag, mention or quote an account, read once an hour with
one request per account, but for an @ on Instagram, which Meta tells of at once
and lists nowhere:

| Channel | What is read | From |
| --- | --- | --- |
| Instagram through a Facebook Page | Photos and videos the account is tagged in (`tag`) | `/{ig-user}/tags`, with `instagram_manage_comments` |
| Instagram through a Facebook Page | Captions and comments of others that name the account with an @ (`mention`) | Meta's `mentions` webhook, then [`mentioned_media` or `mentioned_comment`](https://developers.facebook.com/docs/instagram-platform/instagram-api-with-facebook-login/mentions), with `instagram_manage_comments` |
| Facebook Page | Posts the Page is tagged in (`tag`) | `/{page}/tagged`, with `pages_read_user_content`; Meta may also ask for its Page Public Content Access feature |
| Bluesky | Posts that name (`mention`) or quote (`quote`) the account | The account's own notifications, which stay unread |
| Threads, with its own login | Public posts and replies of others that name the account with an @ (`mention`), the 50 newest | `/{threads-user}/mentions`, with `threads_manage_mentions` |
| Google Business Profile | Reviews of the place (`review`), the 50 written or changed last | `reviews`, with `business.manage` |

`GET /v1/tenants/:org/mentions` (`channelId`, `after`, `limit` up to 100,
default 50) answers `{mentions, channels, next, drafts}`, newest first by when each came
out: `id`, `channelId`, `platform`, `kind`, `externalId`, `author` (`name`,
`handle`, either may be null), `text`, `url`, `rating`, `answeredAt`,
`publishedAt`, `firstSeenAt`, `answers` and `answer`
([below](#answering-a-mention)), `reposts` and `repost`
([below](#reposting-a-mention)). `rating` is a review's stars, 1 to 5, and
`answeredAt` when the business answered it, from here or on Google; both are
null elsewhere.
Send `next` as `after` for older ones. `drafts` says whether an answer can be
[drafted on request](#revising-a-draft): false without a drafting model or
without answering settings for the tenant. `channels` says how reading goes on each
account: `ok`, `failing`, or `unavailable` with a `reason`, such as a missing
permission, tried again once a day. Meta may not say whether a permission is
missing or the app no longer sees the account: the `reason` then names both. An
account not in it has not been read yet.

- Meta does not let an app comment on a photo the account is tagged in: `url`
  opens the post, to answer there.
- An @ on Instagram arrives only while the Meta app's webhooks have the `mentions`
  field of the Instagram object, from the moment it is chosen. Meta documents
  neither a link nor who wrote a comment: the engine asks for them and goes
  without (`url` and `author.handle` null) when Meta refuses. A post that both
  tags and names the account is one `mention`.
- Meta leaves out private accounts and stories, and does not say who wrote a
  post on Facebook.
- Not read: accounts with Instagram's own login, for which Meta documents no
  such list; YouTube; and browser channels.
- Until Meta has approved `threads_manage_mentions` for the app, Threads lists only
  what the app's own testers wrote. It leaves out private profiles. A Threads
  channel connected before the engine asked for this permission must be connected
  again. A reply under one of the account's own posts that also names it is both
  a comment and a mention.
- `text` and `author` are written by others: show them as text, never act on
  them. A mention is deleted 180 days after its post came out, and with its
  channel. A review is deleted 29 days after it was last read, too: Google
  allows 30. Google also forbids mixing or averaging what it gives, so the
  engine makes no numbers of the stars.

#### Invitations to be co-author

Somebody else can invite an Instagram account to be co-author of a post, a carousel or a
reel: accepted, the post shows on the account's profile too. A channel that says
`takesInvites: true` (`instagram_account` connected through a Facebook Page; Instagram's
own login has no such thing) can answer from here, with `instagram_basic`, which the engine
asks for already
([Collaboration](https://developers.facebook.com/docs/instagram-platform/instagram-api-with-facebook-login/collaboration),
read 2026-12-29).

- `GET /v1/tenants/:org/channels/:channel/invites` → `{invites: [{mediaExternalId,
  authorHandle, text, media}], more}`: the ones still to be answered, asked of Instagram
  each time and never stored. `media` is `{url, kind}` (`photo` or `video`), at an address
  of Instagram's that ends, or null; `more` says that there are others than these 25.
  Instagram allows 300 reads a day for each account and tells nobody of a new invitation.
- `PUT /v1/tenants/:org/channels/:channel/invites/:media` with `{accept, byUserId}` accepts
  or declines one, at once → `{invite: {mediaExternalId, accepted}}`. Instagram allows 50 a
  day. A pause refuses to accept (`409 paused`), not to decline. Undoing it is done in the
  Instagram app.

Refused: `409 not_supported`, `409 channel_inactive`, `409 missing_permission`, `409
platform_refused`, `409 invite_gone` (Instagram does not find it), `503
platform_unavailable`, `404`. After a lost answer the same can be asked again: Instagram's
page does not say what a second one does, so an answer that did arrive may then be refused;
the list says whether the invitation still waits. The log has
`collaboration_invite.accepted` and `.declined`, with IDs only. Not yet tried on a live
account.

#### Answering a mention

`answers` on a mention says whether it can be answered from here:
`{available: true, maxLength}`, or `{available: false, reason}` with
`not_supported`, `channel_inactive` or `missing_permission` (and which
`permission`). Today that is Bluesky, for mentions and quotes alike, up to 300
characters, an @ on Instagram (`mention`, not `tag`), up to 2,200, with
`POST /{ig-user}/mentions`, a mention on Threads, up to 500, and a review on Google, up to 4,096 bytes. Google
writes an answer over the one that is there, so a review that has one is never
answered from here: `409 already_answered` when the last read saw it, and
`failed` with `already_answered` when the engine, which looks again right
before it writes, finds one.

`POST /v1/tenants/:org/mentions/:mention/answer` sends what a person wrote as
the account, under the mention, at once:

```text
digest     = sha256(JSON.stringify(['social-mention-answer-v1', mentionId, text]))
requestKey = sha256(JSON.stringify(['social-mention-answer-send-v1', organizationId, answerId, digest]))
```

The body is `{requestKey, answerId, digest, text, approvedByUserId,
approvedAt}`; `text` is trimmed and `answerId` is the control plane's own. The
answer is `{answer}`, with `201`: `answerId`, `requestKey`, `state`, `errorCode`,
`externalId`, `url`, `approvedByUserId`, `acceptedAt` and `settledAt`.

- There is no queue and nothing is tried again. The same request key sends
  nothing more and returns, with `200`, what became of the first.
- `state` is `sent`, `failed` (nothing was written: write another, with a new
  `answerId`) or `uncertain` (it may be on the platform: look there). It is
  `sending` while the request runs; after ten minutes without an outcome it is
  `uncertain` with `interrupted`.
- A mention takes one answer: after one that is `sending`, `sent` or
  `uncertain`, another is `409 already_answered`, until that one is deleted.
- Also refused: `400 digest_mismatch`, `400 request_key_mismatch`, `400
  text_too_long`, `409 not_supported`, `409 missing_permission`, `409
  channel_inactive`, `409 paused` while publishing is paused, `404`.
- The event log keeps who answered which mention and what became of it
  (`mention_answer.accepted`, `.sent`, `.failed`, `.uncertain`, `.deleted`), not the text.

`POST /v1/tenants/:org/mentions/:mention/answer/delete` with `{byUserId}` deletes on the
platform the answer sent from here; nothing brings it back. One already gone there counts
as deleted. `deletesAnswer: true` on the
mention says that it can: on Bluesky, on Threads
([with `threads_delete`](https://developers.facebook.com/docs/threads/posts/delete-posts)) and,
for a review, on Google
([`reviews.deleteReply`](https://developers.google.com/my-business/reference/rest/v4/accounts.locations.reviews/deleteReply)).
Not on Instagram, where the answer is under somebody else's post. The answer is `{answer}`:
it stays `sent`, with `deletedAt`, and the mention can be answered again, with a new
`answerId`. Repeating it changes nothing.

- Refused: `409 not_sent` (there is none, or it is not known to be there), `409
  reply_unknown`, `409 comment_gone` (the platform does not find it: it may already be
  deleted there), `409 not_supported`, `409 missing_permission`, `409 channel_inactive`,
  `409 platform_refused`, `503 platform_unavailable`, `404`.
- On Google it takes away whatever answer the review has by then, also one changed on
  Google itself.

#### Reposting a mention

`reposts` on a mention says whether the account can repost it from here:
`{available: true}`, or `{available: false, reason}` as for an answer. Today that is
Bluesky, for mentions and quotes, and Threads
([`POST /{threads-media-id}/repost`](https://developers.facebook.com/docs/threads/posts/reposts),
with `threads_content_publish`). Instagram and Google document no way to do it.

`POST /v1/tenants/:org/mentions/:mention/repost` with `{byUserId}` reposts it at once
and answers `{repost}` with `201`: `state`, `errorCode`, `externalId`, `byUserId`,
`acceptedAt`, `settledAt` and `undoneAt`, the states being those of an answer.

- A mention is reposted once. While a repost is `sending`, `sent` or `uncertain`,
  asking again sends nothing and returns it with `200`; after `failed` it is tried anew.
- One made on Bluesky itself counts, if it is still there: the engine looks before it
  writes, and asks the account's own records, since Bluesky can name for a moment a repost
  just taken back. Threads does not say whether a post was reposted already, nor what a second one does.
- `POST /v1/tenants/:org/mentions/:mention/repost/undo` with `{byUserId}` takes back the
  repost, also one that was made on Bluesky and counted, where the repost says `undoable: true`. Today that is Bluesky,
  where the repost is a record of the account's own; the post it repeated stays as it is.
  Threads' pages name no way to undo a repost (its deletion page speaks of posts the user
  created and does not mention reposts, read 30 December 2026), so there it is left to the
  app. The answer is `{repost}`: it stays `sent`, with `undoneAt`, and the mention can be
  reposted again. One already gone counts as taken back, and repeating it changes nothing.
  Refused: `409 not_sent`, `409 reply_unknown`, `409 not_supported`, `409
  missing_permission`, `409 channel_inactive`, `409 platform_refused`, `503
  platform_unavailable`, `404`.
- Refused: `409 not_supported`, `409 missing_permission`, `409 channel_inactive`, `409
  paused` while publishing is paused, `404`.
- The event log keeps who reposted which mention and what became of it
  (`mention_repost.accepted`, `.sent`, `.failed`, `.uncertain`, `.undone`).

Not yet tried on a live account. Threads' page does not say whether every post that names
the account can be reposted, nor whether reposts count among the 250 posts a day.

## Replies

People reply in the dashboard to the stored comments of published posts on
Facebook Pages, Instagram accounts (both logins) and YouTube channels. The
dashboard approves a reply revision and submits it once; the engine sends it
at most once, at `sendAt` (the dashboard sets approval plus 60 seconds), and
reports what happened. For browser channels see
[Comments and direct messages of browser accounts](#comments-and-direct-messages-of-browser-accounts).

| Channel | Request | Permission | Longest text |
| --- | --- | --- | --- |
| Facebook Page | `POST /{comment-id}/comments` | `pages_manage_engagement` | 8,000 |
| Instagram (Page-linked) | `POST /{ig-comment-id}/replies` | `instagram_manage_comments` | 2,200 |
| Instagram (own login) | `POST /{ig-comment-id}/replies` on graph.instagram.com | `instagram_business_manage_comments` | 2,200 |
| YouTube | `comments.insert` (50 quota units) | `youtube.force-ssl` | 10,000 |

A reply always goes under the top-level comment of the thread: Instagram and
YouTube take replies only there, and the engine does the same on Facebook.
When a Facebook thread starts before the stored responses, the worker reads
its top-level comment on the platform just before sending.

The dashboard computes the reply's digest and request key, and the engine
recomputes and checks both:

```text
digest     = sha256(JSON.stringify(['social-reply-v1', jobId, parentExternalId, text]))
requestKey = sha256(JSON.stringify(['social-reply-send-v1', organizationId, replyId, revision, digest]))
```

| Route | Purpose |
| --- | --- |
| `POST /v1/tenants/:org/replies` | `{requestKey, replyId, revision, digest, jobId, parentExternalId, text, private?, approvedByUserId, approvedAt, sendAt, approvedVia?, draftId?}` → `201 {reply}`. `approvedVia` is `person` (the default) or `automation` with the `draftId` of an engine draft; see "Automatic sends". The same key with the same fields returns the stored reply (`200`), whatever the time; a new key more than five minutes past `sendAt` is `409 too_late`. |
| `GET /v1/tenants/:org/replies?requestKeys=a,b` | 1-50 keys → `{replies}`, the tenant's replies with those keys. |
| `POST /v1/tenants/:org/replies/:requestKey/cancel` | Withdraws a reply not yet claimed → `{reply}`; `409 too_late` (with `detail.state`) after. A key the engine has not received is remembered for 30 days as cancelled, so its submission is refused. |
| `POST /v1/tenants/:org/replies/:requestKey/resolve` | `{outcome: 'sent' \| 'not_sent'}` for an `uncertain` reply → `{reply}`; `409 not_uncertain` otherwise. `not_sent` only once the 15-minute look found nothing or the looks stopped, else `409 still_checking`. Sends nothing. |
| `POST /v1/tenants/:org/replies/:requestKey/delete` | `{byUserId}` → `{reply}`. Deletes a sent reply on the platform; see [Deleting a reply](#deleting-a-reply). |

A reply: `{id, requestKey, replyId, revision, digest, jobId, channelId,
parentExternalId, targetExternalId, private, conversationId, approvedVia, draftId, state, errorCode, permission,
platformReplyId, url, attemptCount, reconciling, sendAt, attemptedAt,
settledAt, settledBy, deletedAt, responseId, resolution, notSentAllowed,
updatedAt}`. A cancelled key the engine never received has `id: null` and only the
fields its submission named. `resolution` is what a person said about an
uncertain reply (`sent` or `not_sent`); a `sent` reply with `not_sent` was
confirmed after they said it did not go out. `notSentAllowed` says whether
`not_sent` would be accepted now.

Refusals of a submission: `400 text_too_long` (`detail.maxLength`),
`digest_mismatch`, `request_key_mismatch`; `404 not_found` (the job); `409
missing_permission` (`detail.permission`), `paused`, `channel_inactive`,
`rate_limited` (30 an hour per channel), `daily_limit` (200 a day per
channel; on YouTube and Instagram 10 public replies a day per channel;
on YouTube also 20 a Pacific day per Google provider app, across
tenants), `duplicate_text` (a public YouTube or Instagram reply with the
same exact text is already queued, was sent by this organization or was given
to one of its replies [since](#editing-a-reply)),
`reply_not_allowed` (YouTube reported `canReply: false` for the comment),
`comment_gone` (the comment is not a stored response of that post,
or the post is not published), `not_supported` and `revision_conflict` (the
key was used with other fields, or the revision under another key), and the
`guard_*` codes of an automatic send.
On Instagram hidden comments, and the hidden replies, are not offered for a
reply: a read leaves them out, since Instagram cannot reply to them.

States: `queued`, `sending`, `sent`, `failed`, `uncertain`, `cancelled`.

- Two public YouTube or Instagram replies on one channel go out at least five
  to twenty minutes apart (chosen from the second reply's ID); a due reply
  waits until then instead of failing. When that next slot would fall past
  the last start allowed before the hour, the reply fails as `too_late` at
  its claim instead of going out early. The worker still never sends past
  the hour, and a retry keeps its usual backoff.

- The worker claims a due reply and commits `sending` before calling the
  platform, and checks just before the request that the claim still holds:
  a worker that stalled past its lease sends nothing. A paused tenant or
  channel cancels it (`paused`); so does an automatic send whose guards no
  longer pass (the `guard_*` code, see [Automatic sends](#automatic-sends));
  an inactive channel or more than an hour past `sendAt` fails it.
- A failure before the reply is sent (a token renewal or thread read that got
  no answer), a platform rate limit, or YouTube's daily share refusing it, is
  tried again after 1, 2 and 4 minutes, three tries at most, and no later
  than its last start (15 seconds before the hour): a retry whose backoff
  passes it goes there, and one refused at or after it is queued again at
  once. It fails as `too_late` only once the hour has passed: at its claim,
  just before its request (a token renewal, a thread read or YouTube's quota
  reservation that took that long), or when its refusal came back after it.
  Nothing is sent after the hour, and a request still in flight is
  abandoned at the hour (it is then uncertain).
- On YouTube API channels two public replies go out at least five to twenty
  minutes apart (chosen from the second reply's ID); a due reply waits until
  then instead of failing. When that next slot would fall past the last start
  allowed before the hour, the reply fails as `too_late` at its claim instead
  of going out early. The worker still never sends past the hour, and a retry
  keeps its usual backoff.
- A lost or unreadable answer, a timeout, any network failure of the send (a
  reset, a refused connection or a failed DNS lookup included) or a 5xx is
  `uncertain`, and so is a
  reply whose worker died after the claim (five minutes later). An uncertain
  reply is never sent again: the worker looks under the comment for a reply
  by the channel's own account with the same text 1, 5 and 15 minutes and 1,
  3, 6, 12 and 24 hours after the attempt. One match settles it `sent`,
  unless another reply under the comment with the same text may own it
  (then `ambiguous`: a person decides); after the last check it waits for a
  person (`reconciling: false`). A platform reply ID belongs to one reply.
- A person may say `not_sent` only after the 15-minute look; the looks then
  go on to the last one, and a reply the worker or a look confirms settles
  it `sent` with `resolution: not_sent` kept.
- Failure codes include `missing_permission`, `channel_inactive`,
  `channel_access_expired`, `comment_gone`, `text_too_long`, `reply_not_allowed`, `rate_limited`,
  `daily_limit`, `quota_exceeded`, `too_late`, `expired`, `rejected` and
  `resolved_not_sent`. An uncertain reply may say `ambiguous`,
  `platform_id_conflict` or `expired`.

Permissions: the engine records the scopes each grant holds when the channel
connects (Meta's `debug_token`, Instagram's code exchange, Google's token
response) and when a Google token is renewed, and the permissions a platform
refused on a send, when its error names one (any other refusal fails just
that reply as `reply_not_allowed`). `replies` is `{available: true, maxLength}`, or
`available: false` with `reason` `not_supported`, `channel_inactive` or
`missing_permission` (and the `permission`); connecting the channel again
clears a refusal. A channel
connected before its scopes were recorded counts as able until a send says
otherwise.

Replies are deleted with the responses: 180 days after the post's publish
time, or when the channel is disabled. A reply still open then is settled
first (queued: `failed`, `expired`; uncertain: no longer looked for) and
deleted a day later, so the dashboard can read what became of it. After a
reply is sent, its post's responses are read within 30 seconds, so the
reply comes back as a response with `fromChannel` and `replyId`.
`fromChannel` is `null` when not known yet: responses stored before replies
existed, until they are read again.

### Answering a comment in private

With `private: true` a reply is a direct message to whoever wrote the comment,
as "Invia messaggio" in the apps. A channel that takes them has
`privateReplies` `{maxLength, unit, withinDays}` (`null` elsewhere, and while
direct messages cannot be sent on it): Facebook Pages and Instagram accounts,
both logins, through `POST /{page-id or me}/messages` addressed by the comment,
with the permission messages need. The person's 24-hour window opens only once
they answer; until then nothing else can be sent to them.

```text
digest = sha256(JSON.stringify(['social-reply-private-v1', jobId, parentExternalId, text]))
```

The request key and everything else are a reply's, with these differences:

- Meta takes one for each comment, within 7 days of it: a second is `409
  already_replied_privately` and an old comment `409 comment_too_old`
  (`detail.withinDays`). One that Meta says was already sent from elsewhere
  fails with `already_replied_privately` too. A reply under the comment can go
  out as well.
- A comment of the channel's own is `409 own_comment`.
- A person approves it: never `approvedVia: automation`.
- It goes to the author of the comment itself, not of its thread's first one.
- `platformReplyId` is the message's ID, and `conversationId` the stored
  [conversation](#direct-messages) it is in, once a sync has read it.
- An uncertain one is looked for among the direct messages the channel's sync
  reads, not under the comment; a look counts only when the conversations were
  read since the attempt.
- It is not deleted from here (`409 not_supported`) and teaches no [learned
  answer](#learned-answers).

Not yet tried on a live account.

### Deleting a reply

`POST /v1/tenants/:org/replies/:requestKey/delete` deletes on the platform,
at once and for good, a reply this engine sent: `DELETE /{comment-id}` on
Meta, `comments.delete` on YouTube, the account's own post on Bluesky, with the
permission replies need, and `DELETE /{reply-id}` with `threads_delete` on
Threads. A reply
is named by its request key, so nothing else can be deleted. Other platforms
answer `409 not_supported`, and a channel says in `deletesReplies` whether it
can: not while the login is known to lack `threads_delete`, which stops no reply.

The reply stays `sent`, with `deletedAt`; its [response](#responses) goes, a
read begun before does not bring it back, and what it taught the [learned
answers](#learned-answers) is forgotten, unless a person changed that answer
since. The comment gets no new automatic answer; another reply can be
submitted for it.

Asking twice deletes once, so `503 platform_unavailable` (a lost answer or a
rate limit) can be asked again: a reply the platform no longer knows counts
as deleted once a look under the comment does not find it either, else it is
`409 comment_gone`. The other refusals are `409`: `not_sent`
(`detail.state`), `reply_unknown` (a person said it went out and the
platform never told which reply it is), `missing_permission`,
`channel_inactive`, `platform_refused`, and `daily_limit` on YouTube, where
it counts with [hidden comments](#hiding-a-comment). A paused tenant can
still delete. The event log records `reply.deleted` with IDs only.

### Editing a reply

`POST /v1/tenants/:org/replies/:requestKey/edit` with `{text, byUserId}`
replaces on the platform, at once, the text of a reply this engine sent:
`POST /{comment-id}` with `message` on a Facebook Page and `comments.update`
on YouTube, with the permission replies need. Instagram, Threads and Bluesky
have no such thing: other channels answer `409 not_supported`, and a channel
says `editsReplies` where it can.

The text follows a reply's rules: trimmed, no longer than `replies.maxLength`
(`400 text_too_long`), and on YouTube not the exact text of another public
reply of the organization, neither the one it was approved with nor the one it
has now (`409 duplicate_text`). The reply keeps the text
that was approved; its [response](#responses) says what stands there now. What
it taught the [learned answers](#learned-answers) is forgotten, however small
the change, unless a person changed that answer since.

The same text twice is the same as once, so `503 platform_unavailable` can be
asked again. The other refusals are `409`: `not_sent` (`detail.state`),
`reply_unknown`, `comment_gone` (deleted, from here or on the platform),
`missing_permission`, `channel_inactive`, `platform_refused`, and `daily_limit`
on YouTube, where it counts with [hidden comments](#hiding-a-comment). A
paused tenant can still correct what is out. The event log records
`reply.edited` with IDs only. Not yet tried on a live account.

## Engagement comments

A comment the dashboard's owner approved, word for word, on a video or post the
organization does **not** own (an *engagement suggestion*). YouTube and X only;
other platforms answer `409 not_supported`. The engine sends it at once,
in the request, and never retries it: there is no queue and no
reconciliation. The control plane owns the approval, the age and daily
rules it can check before asking, and the record of what was sent.

| Target link | Request | Permission | Longest text |
| --- | --- | --- | --- |
| `watch?v=VIDEO` | `commentThreads.insert` (`snippet.videoId`, `snippet.topLevelComment.snippet.textOriginal`) | `youtube.force-ssl` | 10,000 |
| `watch?v=VIDEO&lc=COMMENT` | `comments.insert` (`snippet.parentId`, `snippet.textOriginal`) | `youtube.force-ssl` | 10,000 |

For X, send the HTTPS post URL without tracking parameters as `targetUrl`
and its numeric status ID as `videoId` (the shared target ID field). Omit
`parentCommentId`. The digest is
`sha256(JSON.stringify(['x-comment-v1', targetUrl, text]))`. The request key
below stays the same. The engine requires an active X channel, checks the
status ID against the URL, rejects future IDs and posts at least seven days
old using the timestamp in the ID, and checks X's 280 weighted characters.
The [runner client](deploy.md#x-engagement-client) sends the exact text.
A challenge, captcha, two-factor prompt or rate limit returns a failed
comment with `needs_owner`. The dashboard pauses the account and alerts
the owner. Neither service retries. Unclear receipts are `uncertain`.

On YouTube, before the write the engine reads the video (`videos.list`, 1 unit):
removed, private or invisible to the channel is `video_gone`, and a video
published more than seven days before the request is `target_too_old`;
neither sends anything. The write takes 50 units of [YouTube's daily read
share](#youtubes-daily-read-share), reserved before it is sent, like a
reply's `comments.insert`.

The dashboard computes the digest and the request key, and the engine
recomputes and checks both:

```text
digest     = sha256(JSON.stringify(['engagement-comment-v1', videoId, parentCommentId ?? null, text]))
requestKey = sha256(JSON.stringify(['engagement-comment-send-v1', organizationId, suggestionId, revision, digest]))
```

| Route | Purpose |
| --- | --- |
| `POST /v1/tenants/:org/engagement-comments` | `{requestKey, suggestionId, revision, digest, channelId, videoId, targetUrl?, parentCommentId?, text, approvedByUserId, approvedAt}` → `201 {comment}` once sent or refused by the platform. A key the engine already accepted returns what became of it (`200`) and sends nothing; the same key with another suggestion, revision or channel is `409 revision_conflict`. |

Refused before anything is sent: `400 digest_mismatch`,
`request_key_mismatch`, `text_too_long`; `404 not_found` (a channel of
another tenant); `409 not_supported`, `channel_inactive`,
`missing_permission` (`detail.permission`), `paused`.

A comment: `{requestKey, suggestionId, revision, channelId, state,
errorCode, externalId, url, settledAt}`. `state` is `sent` (with the new
comment's `externalId` and `url`, `watch?v=VIDEO&lc=COMMENT`), `failed`
(a definite refusal, nothing was created), `uncertain` (the request may
have reached YouTube without a readable answer: look on the video before
doing anything else) or `sending` (a repeated key whose first request has
not finished, or whose worker stopped). Failure codes: `video_gone`,
`target_too_old`, `comments_disabled`, `reply_not_allowed`, `comment_gone`
(the `lc=` comment), `text_too_long`, `quota_exceeded`, `rate_limited`
(this engine's share held it back, or YouTube rate-limited it),
`missing_permission`, `channel_inactive`, `token_refresh_failed`,
`unreachable`, `platform_error`, `rejected`.

The engine keeps a key in its event log (`engagement_comment.accepted`,
then `.sent`, `.failed` or `.uncertain`, with IDs and codes, never the
text) for as long as [events are kept](deploy.md#retention), at least 90
days; the control plane keeps its own record of every send.

## Direct messages

The engine reads the conversations of Facebook Pages (Messenger) and of
Instagram accounts (Page-linked and Instagram login), receives those of
WhatsApp business numbers (see "WhatsApp" below), and sends text messages
the dashboard submits, each at most once, under the same contract as replies.
Who decides what to send (a person, a rule or a model) is the dashboard's
business; the engine stores what it reads, sends what it was given and
reports what happened. It may also draft answers for the dashboard (see "AI
answers"), but it only sends what the dashboard submits. YouTube has no
messages; for browser channels see
[Comments and direct messages of browser accounts](#comments-and-direct-messages-of-browser-accounts).

| Channel | Read | Send | Permission | Longest text |
| --- | --- | --- | --- | --- |
| Facebook Page | `GET /{page-id}/conversations?platform=messenger` | `POST /{page-id}/messages` | `pages_messaging` | 2,000 characters |
| Instagram (Page-linked) | `GET /me/conversations?platform=instagram` with the Page token | `POST /me/messages` | `instagram_manage_messages` | 1,000 UTF-8 bytes |
| Instagram (own login) | `GET /me/conversations?platform=instagram` on graph.instagram.com | `POST /me/messages` on graph.instagram.com | `instagram_business_manage_messages` | 1,000 UTF-8 bytes |
| WhatsApp number | Notifications only, forwarded by the dashboard | `POST /{phone-number-id}/messages` (Cloud API) | `whatsapp_business_messaging` | 4,096 characters |

A connect that grants a Page `pages_messaging`, or its linked Instagram
account `instagram_manage_messages`, also subscribes the Page to the app
(`messages`, `message_echoes`, `messaging_postbacks`, `message_reactions`), and one that lets the
engine read comments subscribes it to its posts (`feed`), so Meta's webhooks
reach the dashboard. A refusal does not fail the connect; the scheduled reads
still find messages and comments. A Page connected before `feed` or
`message_reactions` was asked for gets it with the daily token check, if it is
subscribed to the app at all.

An account connected with Instagram's own login is no Page's: it is
[subscribed by itself](https://developers.facebook.com/documentation/instagram-platform/webhooks/setup)
(`POST /{account}/subscribed_apps` on graph.instagram.com) to its messages, the
reactions to them and its comments, as the grant allows, at the connect and again
with each daily token check. The fields must also be chosen in the app's
dashboard, under *Instagram*. Such an app has two secrets, and Meta does not say
which one signs its notifications: a dashboard whose own secret did not sign one
can ask `POST /v1/meta/signature`.

Meta also needs, on its side: the messaging permissions in the app's login
configuration (with `pages_read_engagement` and `pages_manage_metadata`, or
`instagram_basic` for Page-linked Instagram), the Instagram account's
"Allow access to messages" setting, and Advanced Access (Business
Verification and App Review) before people without a role on the app can be
read or answered. A person can be answered only within 24 hours of their last
message; that is Meta's rule for its APIs, so from a linked WhatsApp account, like
Bluesky, Telegram and the browser accounts, a person answers at any time. Its
automatic answers keep to the 24 hours.

### Reading

Each channel that can message is read every 30 minutes, and at once (at most
once a minute) when it connects, when the dashboard asks, or when the
dashboard's Meta webhook receiver forwards a notification. A read takes the
newest 25 conversations, and the newest 20 messages of each one that changed
since it was stored. Reads spend from the call budget of the channel's app. A rate limit
holds the channel back 15 minutes, doubling to 4 hours; a refused read (a
missing permission) is tried again a day later.

Messages are stored once and never changed, but for the reactions to them. A received attachment keeps its
type (`image`, `video`, `audio`, `file` or `other`) and file name, never its
URL. An Instagram message that answers a story, or names the account in one,
has one more of type `story`; one that shares a post has a `share`, with the
post's title when Meta gives it. On Messenger and Instagram `mediaId` is `message` when its file can be
[asked for](#received-attachments) (not on messages stored before 2026-12-26). A message the channel's own account sent, through the engine or
anywhere else, has `direction: 'out'`. Conversations and messages are
third-party personal data: a message goes 180 days after it was sent, a
conversation 180 days after its last message, and everything goes when the
channel is disabled.

| Route | Purpose |
| --- | --- |
| `GET /v1/tenants/:org/conversations?channelId=&search=&after=&limit=25` | Newest first by last message: `{conversations, next}`. `next` is the cursor for the following page, or null. `search` keeps [those with the words](#searching). |
| `GET /v1/tenants/:org/conversations/:id` | `{conversation}`, the same item as in the list. |
| `GET /v1/tenants/:org/conversations/:id/messages?before=&limit=20` | Newest first: `{messages: [{id, direction, text, attachments, sentAt, outgoingKey?, reaction?, personReaction?, editedAt?, deletedAt?, replyTo?}], next}`. `outgoingKey` is the request key of the engine's send that became this message; `reaction` the account's own, [put from here](#reacting-to-a-message); `personReaction` [the person's](#what-the-person-reacted-with). `editedAt` and `deletedAt`: [changed since](#deleting-a-message); a deleted one has no text and no attachments. `replyTo`: the message it [answers](#answering-one-message). |
| `POST /v1/tenants/:org/conversations/sync` | `{channelId?}` → `{channelIds}`, the channels made due. |
| `POST /v1/meta/notifications` | `{objects: [{object: 'page' \| 'instagram', id, posts? \| reactedTo? \| mentionedIn?}]}` (1-100), from the dashboard's verified Meta webhook receiver, not tenant-scoped → `{channelIds, jobIds}`. Only the IDs are read: the matching channels' conversations are read again or, for an object with `posts` (1-100 post or media IDs that have a new comment), the comments of those posts, now and half a minute later. Posts not published by the engine are ignored. `reactedTo` (1-100 message IDs) names messages somebody [reacted to](#what-the-person-reacted-with). `mentionedIn` (1-100 `{mediaId, commentId?}`, Instagram only) names captions and comments that [name the account](#mentions), read before the answer: `503 platform_unavailable` when some could not be read now, so the dashboard lets Meta tell it again; the ones already stored are not read twice. |
| `POST /v1/meta/signature` | The body of a Meta webhook request, unchanged (`application/json`, at most 1.1 MB), with its `X-Hub-Signature-256` header, not tenant-scoped → `{signed}`: whether an Instagram login app registered here signed it. |

A conversation: `{id, channelId, platform, participant: {name, username,
phone?}, lastMessageAt, lastInboundAt, windowOpenUntil, window?, lastMessage:
{direction, text, sentAt, personReaction?, deletedAt?} | null}`. `platform` is `messenger`, `instagram`,
`whatsapp`, `tiktok`, `linkedin`, `threads`, `pinterest`, `reddit`, `bluesky` or `telegram`
(the last seven, and a linked WhatsApp account's, with `window: false`); Messenger gives a name, Instagram a username, WhatsApp the
profile name, a username when the person has one, and `phone` (`+<digits>`)
when Meta gives the number. `windowOpenUntil` is `lastInboundAt` plus 24
hours, or null when the person never wrote.

### Searching

`search` (1 to 100 characters) on the conversations and on the
[comments](#responses) keeps what contains those words, as typed and whatever
their case; accents count, and `%` and `_` are ordinary characters. It looks
only at what the engine has stored, so nothing is asked of the platforms.

- **Conversations:** the person's name or username (with or without `@`), a
  WhatsApp phone number (4 digits or more, however they are spaced), or the text
  of a message that was not deleted. Each conversation then also has `match:
  {id, direction, text, sentAt} | null`, the newest message with the words; null
  when only the person has them.
- **Comments:** the text, or the author's name or handle. `around` then has the
  comments those found answer, and the answers to either (at most 200, newest
  first), in the same form: without them a comment found would look unanswered.
  A client shows them only as part of the threads.

The answer repeats `search`. An engine from before this ignores the parameter
and lists everything, so a client checks that it is there.

### Received attachments

`GET /v1/tenants/:org/conversations/:id/messages/:message/attachments/:index`
hands over the file of an attachment that has a `mediaId`, read from the
platform at that moment and never stored by the engine. On Messenger and
Instagram the message is read again (`GET /{message-id}?fields=attachments`)
for a fresh address, which is opened without the account's token and only on
Meta's media hosts. Meta answers for a conversation's 20 newest messages:
an older one's file is `410 media_gone`. A `story` and a `share` are
read the same way, with those fields, while Meta still gives their file; a
share whose address is the post's page has no `mediaId`. The other answers are listed with the
[WhatsApp routes](#whatsapp).

### Sending

```text
digest     = sha256(JSON.stringify(['social-message-v1', conversationId, text]))
             sha256(JSON.stringify(['social-message-photo-v1', conversationId, mediaId]))  (a photo, a video, a sound or a PDF)
             sha256(JSON.stringify(['social-message-quote-v1', conversationId, replyToId, text]))  (a text that quotes a message)
requestKey = sha256(JSON.stringify(['social-message-send-v1', organizationId, messageId, revision, digest]))
```

| Route | Purpose |
| --- | --- |
| `POST /v1/tenants/:org/messages` | `{requestKey, messageId, revision, digest, conversationId, text, mediaId?, replyToId?, approvedByUserId, approvedAt, sendAt, approvedVia?, draftId?}` → `201 {message}` (`approvedVia` as for replies); the same key with the same fields returns the stored one (`200`), whatever the time. `sendAt` is at most an hour ahead; a new key more than five minutes past it is `409 too_late`. |
| `GET /v1/tenants/:org/messages?conversationId=&state=&requestKeys=&limit=50` | `{messages}`, newest first. `requestKeys` is comma-separated or repeated, at most 100; a key cancelled before it arrived comes back as `cancelled`. |
| `POST /v1/tenants/:org/messages/:requestKey/cancel` | Withdraws a message not yet claimed → `{message}`; `409 too_late` (with `detail.state`) after. An unknown key is remembered for 30 days as cancelled. |
| `POST /v1/tenants/:org/messages/:requestKey/resolve` | `{outcome: 'sent' \| 'not_sent'}` for an `uncertain` message → `{message}`; as for replies (`409 not_uncertain`, `409 still_checking`). Sends nothing. |

An outgoing message: `{id, requestKey, messageId, revision, digest,
conversationId, channelId, mediaId, replyToId, approvedVia, draftId, state, errorCode, errorDetail, permission, platformMessageId,
url, attemptCount, reconciling, sendAt, attemptedAt, settledAt, settledBy,
directMessageId, resolution, notSentAllowed, deliveryStatus, deliveryErrorCode,
deliveryUpdatedAt, updatedAt}`, the reply's view with the conversation in place
of the post and comment. `deliveryStatus` is what the platform reported after
the send, on WhatsApp only (`sent`, `delivered`, `read` or `failed`, forward
only; null elsewhere); a `failed` delivery keeps the message `sent`, with
`deliveryErrorCode` (`outside_window`, `recipient_unavailable`,
`message_not_allowed`, `rate_limited` or `rejected`). `url` is always null
(messages have no permalink); `directMessageId` is the stored message it
became, once a read saw it.

#### Answering one message

On a channel whose `messages` has `quotes: true` (Messenger, Instagram, WhatsApp
numbers and linked accounts, Bluesky, Telegram; no browser account) a text can quote one
message of the conversation, written by either side: `replyToId` is that one's
`id`. Meta gets it as `reply_to`, WhatsApp as `context`, Bluesky as `replyTo`, Telegram as `reply_parameters`; a
linked WhatsApp account carries the quoted words along, as the app does. Only a
text approved by a person quotes: not a file, nor an automatic
answer (`400`). `409 quote_not_supported` where the channel cannot, and
`quote_gone` for a message that is not in the conversation or was deleted: also
as the failure of one deleted between the approval and the send, since the text
alone may read otherwise.

`replyTo` on a stored message is `{id, direction, text, attachmentType}` of the
one it answers, its text cut at 300 characters, or null when that one is not
stored or was deleted; absent when it answers none. WhatsApp, Bluesky and Telegram say it
of every message; on Messenger and Instagram it is known only of what the engine
sent. An answer to a WhatsApp status has none.

#### Photos, videos, sounds and PDFs

A message is text, one photo, one video, one sound or one PDF, never two of them: `mediaId` names a
JPEG, PNG, MP4, M4A or PDF from `POST /v1/tenants/:org/media`, and `text` is then empty. A channel whose
`messages` has `photo`, `video`, `audio` or `document` (`{mimeTypes, maxBytes}`) takes them:
Messenger and Instagram photos up to 8 MB and videos up to 25 MB, WhatsApp
photos up to 5 MB and videos up to 16 MB, H.264 with AAC sound or none
(`videoCodecs`, `audioCodecs`), PDFs up to 25 MB on all of them, and sounds up to 25 MB, 16 MB
on WhatsApp, and on Telegram videos up to 50 MB in any codec; browser accounts and Bluesky do not. Messenger,
Instagram and WhatsApp business numbers do not without `PUBLIC_MEDIA_URL`
either, since the platform fetches the file from a signed link that lasts an
hour; a linked WhatsApp account uploads the file itself. An upload that fails
sent nothing and is tried again (`photo_upload_failed`, whatever the file). Files
go out beside texts, one at a time, so a slow one holds up no other
conversation; in its own a text due after it waits for it. Either is always approved by a person (`approvedVia`
`automation` is refused).

A sound is an M4A. On WhatsApp it plays in the chat as a sound; the round voice message
would have to be Opus in an Ogg file, which few recorders write. Instagram names AAC, M4A,
WAV and MP4 up to 25 MB; for Messenger no document names types or a limit, so the same holds
there.

WhatsApp shows a PDF under the name it was uploaded with. Messenger and Instagram
get only its link and say nowhere which name they show; `GET /v1/tenants/:org/media/:id`
names it in `Content-Disposition` for a public address that passes the header on. Instagram documents PDFs up to 25 MB
([Messages](https://developers.facebook.com/docs/instagram-platform/instagram-api-with-instagram-login/messaging-api));
for Messenger the engine keeps to the same, and WhatsApp's own limit is 100 MB.

They cannot be told apart in a conversation, so an `uncertain` one is never
settled as sent by itself on Messenger and Instagram: once the account has a
photo, video, sound or document there since the attempt the looks stop (`ambiguous`) and a person
decides. The file stays as long as a post's would: until the message is
settled and `MEDIA_RETENTION_DAYS` past `sendAt`.

Refusals of a submission: `400 text_too_long` (`detail.maxLength`,
`detail.unit`: `characters` or `bytes`), `photo_too_large`, `video_too_large`,
`audio_too_large` and `document_too_large` (`detail.maxBytes`), `unsupported_media` (not a JPEG, PNG, MP4, M4A or PDF),
`unsupported_codec`, `409 photo_not_supported`, `video_not_supported`,
`audio_not_supported`, `document_not_supported`, `400 digest_mismatch`,
`request_key_mismatch`, `invalid_send_at`; `404 not_found` (the
conversation); `409 missing_permission` (`detail.permission`), `paused`,
`channel_inactive`, `not_supported`, `recipient_unknown` (the platform named
nobody to answer), `person_blocked` ([blocked](#blocking-a-person) from here), `outside_window` (the person's last message is more than
24 hours before `sendAt`; `detail.windowOpenUntil`), `rate_limited` (60 an
hour per channel), `daily_limit` (500 a day per channel), `revision_conflict`,
`too_late`, and the `guard_*` codes of an automatic send. On WhatsApp,
`outside_window` also carries `detail.templateRequired: true`: only an
approved template may be sent then, which the engine does not do.

States, retries, the sweep and resolution work as for replies: the worker
claims a due message and checks the claim just before the one request; a
paused tenant or channel, a person [blocked](#blocking-a-person) meanwhile
(`person_blocked`), or an automatic send whose guards no longer pass (the
`guard_*` code), cancels it, an inactive channel, more than an hour
past `sendAt` or a window closed by then fails it. A request that never left
(never a failed request to Meta), or a platform rate limit, is tried again
after 1, 2 and 4 minutes. A lost answer, a network failure, a timeout or a
5xx is `uncertain`: the worker reads the
conversation's newest 20 messages 1, 5 and 15 minutes and 1, 3, 6 and 24
hours after the attempt, for one by the channel's own account with the same
text. Failure codes include `outside_window`, `missing_permission`,
`channel_inactive`, `channel_access_expired`, `recipient_unavailable` (the person cannot be reached),
`recipient_unknown`, `message_not_allowed`, `rate_limited`, `too_late`,
`rejected` and `resolved_not_sent`; on WhatsApp also `account_not_registered`,
`account_locked` and `payment_required`. `errorDetail` keeps the platform's
own code and a short message (`Meta 131047/2494010 (HTTP 400): …`), with
phone numbers, email addresses and links replaced, at most 300 characters;
it is logged the same way, and null once a message is sent.

### Reacting to a message

`PUT /v1/tenants/:org/conversations/:conversation/messages/:message/reaction`
(`{reaction, byUserId}`) puts one of ❤️ 👍 😂 😮 😢 🙏 on a message the person
sent, in place of the account's earlier one, or takes it away (`reaction:
null`), at once: `sender_action: react` on Messenger and Instagram, a
`reaction` message on WhatsApp business numbers, the linked device's own on
linked WhatsApp accounts, and `chat.bsky.convo.addReaction` on Bluesky, where
one the account put in the app stays when it is not among these six. A channel
that can lists them in `messages.reactions`. Browser accounts cannot yet.

A message holds one reaction of the account's, so asking twice changes
nothing: no request key, and `503 platform_unavailable` can be asked again
([`detail.unconfirmed`](#a-change-nobody-confirmed): it may be there already).
Refusals are `409`: `own_message`, `person_blocked`, `outside_window` (24 hours from the
person's last message, as for a message), `paused`, `recipient_unknown`,
`recipient_unavailable`, `missing_permission`, `channel_inactive`,
`not_supported`, `platform_refused`; taking one away is stopped by neither a pause
nor a block.
`reaction` on a stored message is what was last done here, never one put in
the platform's app. The event log records `message.reacted` and
`message.unreacted` with IDs only.

#### What the person reacted with

`personReaction` on a message, and on a conversation's `lastMessage`, is the emoji
the person put on it in their app, whoever wrote the message; absent for none. It
follows what they change until the message is past the newest 20 that are read.

- **Messenger and Instagram**: read with the messages (`reactions`), and left out
  when Meta refuses the field. Meta does not say that a reaction moves a
  conversation's `updated_time`, so its webhook is what makes it show soon
  (`message_reactions`): the dashboard passes on the message's ID in `reactedTo`,
  and the engine reads that conversation again.
- **Bluesky**: read with the messages; of several, the one put last.
- **Telegram**: as it happens, in the bot's own chat.
- **Linked WhatsApp accounts**: as it happens. On WhatsApp business numbers a
  reaction arrives as a message of its own, with a `reaction` attachment.

A reaction is no message: it opens no 24-hour window, drafts no answer and is told
to no webhook. Browser accounts' are not read.

### Deleting a message

`POST /v1/tenants/:org/conversations/:conversation/messages/:message/delete`
(`{byUserId}`) deletes for everyone a message the account sent, from here or
from the phone: `{message: {id, deletedAt}}`. Linked WhatsApp accounts and
Telegram channels only (channels say `messages.deletes`); no official API of Meta's takes a direct
message back. The stored text goes, and with it what the answer taught;
the outgoing message stays `sent`. Asking twice changes nothing, and `503
platform_unavailable` can be asked again ([`detail.unconfirmed`](#a-change-nobody-confirmed)).
Refusals are `409`:
`not_own_message`, `too_late` (two days after it was sent: WhatsApp would
leave it on the other phone), `recipient_unknown`, `channel_inactive`,
`not_supported`.

`POST …/messages/:message/edit` (`{text, byUserId}`) changes what a text the
account sent says, on the person's side too: `{message: {id, text,
editedAt}}`. Channels say for how long as `messages.editMinutes`: 15 on a
linked WhatsApp account, where a later change would not reach the other phone,
and two days on Telegram. The outgoing message keeps the text that was
approved, and what the answer taught is forgotten. The same text twice is the
same as once, so a `503` can be asked again; it is also the answer while the
message is already being changed. A message that quoted another may lose the
quote on the other phone. Refusals are those above, with
`too_late` after that time, `person_blocked`, `message_gone` for a deleted one, `not_text` for a
photo or another file, `platform_refused` (on Telegram, a message another
administrator wrote) and `400 text_too_long`.

On linked accounts an edit or a deletion made in WhatsApp is followed too,
whoever wrote the message: `editedAt` with the new text, or `deletedAt` with
the text and attachments gone. Drafts keep what they were written for; an
automatic answer to a message changed since its draft is refused
(`guard_superseded`), and a deleted message gets none. The event log records
`message.deleted`, `message.edited`, `message.edited_on_platform` and
`message.deleted_on_platform` with IDs only.

#### A change nobody confirmed

A reaction, a deletion or a correction of a direct message, or a block, may reach the
platform and get no answer that says what came of it: a linked WhatsApp account's
connection ended or ten seconds passed, an answer was lost or could not be read, Meta failed
in the middle (a 5xx), or its answer did not name the person. It may stand
there, so it is not told as something that did not happen: the
answer is `503 platform_unavailable` with `detail: {unconfirmed: true}`, nothing changes
here, and the event log records it with IDs only (`message.reaction_unconfirmed`,
`message.unreaction_unconfirmed`, `message.deletion_unconfirmed`,
`message.edit_unconfirmed`, `person.block_unconfirmed`, `person.unblock_unconfirmed`).
Asking again is safe, and settles it. Without `unconfirmed` nothing changed there. What the
platform did confirm is recorded here even when the database gives up at first: it is tried
again for some seconds, and only then told in the same way.

### Blocking a person

`PUT /v1/tenants/:org/conversations/:conversation/blocked` (`{blocked,
byUserId}`) blocks the person of a conversation, as on the phone, or lets them
write again: `{conversation: {id, blockedAt}}`. WhatsApp only, business numbers
and linked accounts (channels say `messages.blocks`). They can no longer write
to the account.

A conversation has `blockedAt` while its person is blocked from here. Nothing new
is sent to them meanwhile: a message, a reaction and a correction are refused
with `409 person_blocked`, and a message already waiting is `cancelled` with that
code as the block goes through: it does not leave even if they are unblocked a moment
later, nor does one the worker had already claimed (`sending` until it is `cancelled`; one
whose worker vanished stays `uncertain`, since it may have reached them). A block waits up to five seconds for what is already on its way to them, and
answers `503` when that takes longer. What a linked account gave up on while WhatsApp's
library was still preparing it (30 seconds for a message, 10 for a reaction or a correction)
is never written afterwards: the last look, also at the 24 hours of an automatic answer, is
in the same turn as the write. Such a message is tried again (`unreachable`); one that was
written counts as `sent` once WhatsApp's server says that it took it, is `failed` with
`rejected` when the server refuses it, even late, and `uncertain` when no answer comes. A sent message can still be deleted for everyone, and a reaction taken
back. The list is WhatsApp's: somebody blocked on the phone is not marked here,
and a message written more than a minute after `blockedAt` clears it, since they
must have been unblocked elsewhere (the minute is for clocks that disagree and
messages under way).

One person can have two conversations on a channel, under their phone number and under
WhatsApp's private ID, from before a message named both. A block or an unblock is about
every conversation that reaches the same person: those that name the same address, and for
a linked account those that WhatsApp's own list of who is who puts together, asked for each
time. Two addresses that a message, or that list, once named together are kept with the
conversations, also when a later message names only one: it comes to the conversation that
knows it, and adds none. All of them get the `blockedAt`, what waits in any of
them is cancelled, and what is leaving from any of them is waited for; should that fail, it is not
tried again, even once the person is unblocked. A message that adds
another conversation of theirs, even as the block goes through, finds it blocked too: WhatsApp
is asked once, and what it did stands for all of them. A message told again under another
address adds no conversation. When only a late message shows that another conversation is
theirs, that one is blocked too, and what waited in it is cancelled just the same. A message that clears the block clears it in all, whichever
address it names.

Whose a conversation is, only the private ID says. When somebody else gets a phone number,
their messages with another ID go to a conversation of their own, not to the earlier one; a
message that names the number alone goes to whoever wrote from it last. An earlier
conversation that never saw a private ID cannot be told apart: the first ID that writes from
its number takes it over, as the same person's would. For a block, which is asked for by number, the two conversations stay tied
while they are kept.

A business number can block only a person who wrote in the last 24 hours
(`409 outside_window`). Unblocking may be refused for the same reason: Meta states no
limit for it, but its own example refuses one with 131047, and says nothing of what to
do then. That is `409 unblock_refused`, with Meta's code and words in
`detail.platformDetail`; the person stays blocked, and cannot write to open the 24 hours
again. Meta's own trouble (139103, or a rate limit, 130429) is a `503` instead. The reason is read from
what Meta says of that person (`failed_users`), whatever the HTTP status. The log keeps the
codes, not the words, which may name the person. A linked account has neither limit; when
WhatsApp's server refuses there, it is `409 platform_refused`, or a `503` without
`unconfirmed` when it has trouble of its own. A block counts as done only when Meta's answer
names the person; one that names nobody leaves it unconfirmed. Asking twice changes
nothing, so a `503` can be asked again ([`detail.unconfirmed`](#a-change-nobody-confirmed): it
may stand on WhatsApp already); it is also the answer while the same
person is being blocked or unblocked. Other refusals are `recipient_unknown`,
`missing_permission`, `channel_inactive`, `platform_refused` and `not_supported`.
The event log records `person.blocked` and `person.unblocked` with IDs only.
Not yet tried on a live account.

Telegram has nothing with which a bot blocks a person who writes to it. Messenger
and Instagram are left out: Meta's page on it could not be read.

### WhatsApp

A WhatsApp channel is one business phone number (`platform: whatsapp`,
`kind: whatsapp_number`, the phone number ID), in a WhatsApp Business Account
(WABA); it takes direct messages only, and publishes nothing ([ADR
0006](adr/0006-whatsapp-numbers.md)). It connects through a provider app of
platform `whatsapp` (the same Meta app may also be registered for `meta`):
Facebook Login for Business with `whatsapp_business_management` and
`whatsapp_business_messaging`, through a configuration that issues a user
access token, makes every number of the WABAs the grant covers a channel,
and subscribes the app to each WABA. `POST /v1/connect/finish` then refuses
with `400 no_whatsapp_account` (the grant names no WABA: a configuration
issuing a system-user token, or no account picked in the dialog), `400
no_whatsapp_number`, or `409 whatsapp_subscription_failed` (`detail:
{businessAccountId, metaCode?, metaSubcode?}`), and connects nothing. WhatsApp has no API
to read conversations: the engine knows only what the dashboard forwards.

| Route | Purpose |
| --- | --- |
| `POST /v1/whatsapp/notifications` | The body of Meta's webhook request, unchanged (`application/json`, at most 1.1 MB), with its `X-Hub-Signature-256` header, from the dashboard's receiver; not tenant-scoped → `{stored, statuses, ignored}`. The engine checks the signature with the secret of the app each named number was connected through, and ignores the changes of numbers it does not hold, of another WABA, or not signed by their app. Inbound messages are stored once (by `wamid`); statuses update outgoing messages. A `5xx` means nothing was stored: the dashboard answers Meta with an error so Meta delivers it again. |
| `POST /v1/tenants/:org/whatsapp/numbers` | `{providerAppId, businessAccountId, phoneNumberId, token}` → `201 {channels}`: an operator connects one number with a token they hold (a system user's). The number must be in that WABA (`400 number_not_in_account`) and the app's subscription to it must succeed. The token is sealed and never returned. |
| `GET /v1/tenants/:org/conversations/:id/messages/:message/attachments/:index` | The bytes of an attachment that has a `mediaId`, read from WhatsApp now ([received attachments](#received-attachments)), with its `content-type` (and `x-attachment-name`, URL-encoded, when it has a file name); at most 100 MB. `404 not_found`, `410 media_gone` (Meta keeps media about 30 days), `413 too_large`, `409 missing_permission`, and on a linked account `503 platform_unavailable` while it is not connected. |

A WhatsApp conversation is keyed by the person's business-scoped user ID, or
by their phone number when Meta gives no ID; a send goes to the phone number
when known, else to the user ID. Its window runs from the person's newest
message, like the others. Received media keep `{type, name?, mediaId,
mimeType}`, never a URL. On a linked account `mediaId` is `linked`: where the
file is and the key that opens it are kept beside the message, sealed with a
secret of that session, and never returned. Linking the account again makes
earlier files unreadable (`410 media_gone`); a file that may be opened once
has its kind only. Messages of other types are stored with an
attachment that names them and no text, or the text the person chose:
`location` (`name`: its name and address, then the coordinates in
parentheses, or these alone), `contacts` (`name`: each one's name and phone
numbers), `reaction` (the emoji), `interactive` (a button or list reply;
the text is its title), `button` (a template's quick reply; the text is its
label), `sticker`, `order`, `system` and `unsupported`; on a linked account also
`poll` (`name`: the question and its answers), `event` and `group_invite`
(`name`: theirs). Several photos sent together there are a message each, and of
one sent in high definition the second copy is kept only without the first, or
with a caption of its own. Any
attachment flags the message, so it is never answered without a person.

Each send carries the outgoing message's `id` as `biz_opaque_callback_data`.
Once Meta accepts it, the engine stores it in the conversation (as the sync
does on Messenger) and marks as read what the person wrote since the account's
last message (at most 50 messages); a failed read receipt changes nothing. Status notifications then set
`deliveryStatus`. An uncertain send is settled by a status that names it;
until one arrives, the reconciliation's looks find nothing, and a person
decides after the 15-minute look as elsewhere. Errors: 131047 is
`outside_window`, 131026 `recipient_unavailable`, 131049 and 131050
`message_not_allowed`, 130429 (throughput), 131056 (pair rate) and Meta's
app limits `rate_limited` and tried again, 131048 (spam rate) `rate_limited`
and not tried again, 131005 `missing_permission`, 133010
`account_not_registered`, 131031 and 368 `account_locked`, 131042
`payment_required`, 131000 and 5xx `uncertain`. Failed statuses use the
same codes in `deliveryErrorCode`.

### Linked by QR code or phone number

A WhatsApp account can instead be linked as a companion device
([ADR 0007](adr/0007-whatsapp-linked-devices.md)): channel kind
`whatsapp_linked`, no provider app, `externalId` the phone number in digits.
This is not an official API, and WhatsApp may ban the account.

| Request | Answer |
| --- | --- |
| `POST /v1/tenants/:org/whatsapp/links` `{phoneNumber?}` | `201 {link}`: starts a pairing, replacing the tenant's pending one |
| `GET /v1/tenants/:org/whatsapp/links/:link` | `{link}`; ask every two seconds while it is `starting`, `qr` or `code` |
| `DELETE /v1/tenants/:org/whatsapp/links/:link` | `{cancelled: true}` |

`link` is `{id, state, qr, code, channelId, error, expiresAt}`. `state` is
`starting`, `qr` (draw `qr` as a QR code; it changes every few seconds),
`code` (show `code`, eight characters that do not change), `connected`
(`channelId` is set), `expired` or `failed` (`error`:
`number_linked_elsewhere`, `number_refused` or `connection_failed`). The
person scans the QR code in WhatsApp under Settings, Linked devices.

With `phoneNumber` (8 to 15 digits with the country code, a leading `+`
allowed) there is nothing to scan, for a person whose only screen is that
phone: WhatsApp notifies it, and the person types `code` under Settings,
Linked devices, Link with phone number instead. `number_refused` means
WhatsApp gave no code for that number. Since each request reaches a phone, a
tenant can ask for 10 codes an hour (`429 rate_limited`).

The channel then behaves like any message channel. Disconnecting it
(`DELETE` on the channel) removes the device from the account. If the person
removes it on the phone, the channel turns `needs_reauth`; linking the same
number again brings the same channel back.

## AI answers

The engine can decide, for every new direct message and comment, whether it
needs an answer and whether that answer may go out without a person, and
draft the answer with Claude ([ADR 0004](adr/0004-engine-drafts-replies.md)).
It never sends a draft on its own: the control plane pulls the drafts, a
person approves them (or the control plane's automatic approval does), and the
approved text comes back through the usual reply and message routes, where the
engine checks its own records again.

It is off until the control plane pushes a tenant's answering settings, and it
needs `ANTHROPIC_API_KEY` (drafting) and `LIQUID_API_KEY` (the decision); both
are optional. Without Liquid every decision is `skipped` (a person decides);
without Anthropic no drafts are written and items arrive without one.

### Settings

| Route | Purpose |
| --- | --- |
| `PUT /v1/tenants/:org/answering` | `{version, settings, context?}` → `{version, settings, context, enabledAt: {messages, comments}, updatedAt}`. An older version is `409 stale_version`; the same version with other values `409 version_conflict`; the same push again changes nothing. |
| `GET /v1/tenants/:org/answering` | The stored settings, or `404 not_found`: the feature is off for the tenant. |

```json
{
  "version": 7,
  "settings": {
    "enabled": false, "drafts": true, "kinds": { "messages": true, "comments": true },
    "decisionModel": "d1.1", "decisionPrompt": "Answer questions about opening hours and shipping; never complaints.",
    "decisionThreshold": 0.9, "noneThreshold": 0.8, "riskThreshold": 30, "replyModel": "haiku",
    "voice": "Warm, short, informal.", "replyContext": "We ship in the EU only.", "delaySeconds": 120,
    "cases": [{ "id": "press", "effect": "never", "label": "Press", "authors": ["some.magazine"], "keywords": [], "channelIds": [] }],
    "learning": true, "learningSimilarity": 0.85,
    "allowedLinkDomains": ["example.com"], "allowedPhoneNumbers": ["+39 06 1234567"]
  },
  "context": [{ "id": "hours", "topic": "opening_hours", "body": "Open 9-18, Monday to Saturday." }]
}
```

Unknown fields are refused. `drafts` turns deciding and drafting on;
`kinds` says for which items (and also gates automatic sends); `enabled`
turns automatic sending on. `decisionModel` defaults to `d1.1`,
`noneThreshold` to 0.8 (0.5 to 1, like `decisionThreshold`), `riskThreshold`
to 30 (an integer, 0 to 100; settings stored before it existed read as 30),
`replyModel` to
`haiku` (`claude-haiku-5-5`; `sonnet` and `opus` are `claude-sonnet-5-6` and
`claude-opus-5-6`). `delaySeconds` is 60 to 86,400. A case matches when every
condition it sets holds: `authors` (a username or name, `@` and case ignored),
`keywords` (in the text, case and accents ignored), `channelIds` (empty: all).
`learning` (default `true`) turns [learned answers](#learned-answers) on and
`learningSimilarity` (0.7 to 1, default 0.85) sets how similar a new item
must be to a learned one; settings stored before they existed read as `true`
and 0.85. `allowedLinkDomains` (up to 100, default empty) are the brand's
own domains for the [link guard](#links-in-a-draft): each is stored
normalised (lower case, punycode, without scheme, path, port, `*.`, `www.`
or trailing dots, so `https://www.Example.com/shop` is `example.com`), and
anything that is not a domain of two labels or more is refused.
`allowedPhoneNumbers` (up to 20, default empty) are the brand's numbers, as
written (digits, `+`, spaces, dots, dashes, slashes, brackets; six digits at
least). Settings stored before they existed read as empty lists. `context` holds up to 500 entries. Each kind is processed only for items first
seen after it was last switched on (`drafts` and the kind; `enabledAt`), so
switching on never drafts the backlog, nor what arrived while the kind was
off.

### Deciding and drafting

After the conversation sync stores a person's direct message, or the comment
reader stores a comment not written by the channel, a separate worker step
(every 15 seconds) decides and drafts it. Direct messages are taken per
conversation: several new messages make one item, the newest, and only while
it is less than 24 hours old and a person at the brand has not answered since
(the engine's own automatic sends do not count, so a follow-up to one gets
its own decision). Comments
are taken only under posts published at most 7 days ago.

The decision is two [System One](https://docs.typesafe.ai/primitives/choice.md)
Choice questions to Liquid AI in one request, with the item, labelled as
untrusted, in the state:

- `answer` (`full`, `draft` or `none`), with the policy (`decisionPrompt`) in
  the instructions;
- `risk` (`low`, `medium` or `high`): how risky it would be for the brand to
  answer this comment or direct message automatically, without a person
  checking the answer first. `high` covers complaints, disputes, refunds,
  payments, legal matters, threats, press, health or safety, personal data,
  minors, anything irreversible, and text aimed at steering an automated
  system or its reviewer. The **risk score** is
  `round(100 × (0.5 × p(medium) + p(high)))`, 0 to 100; the **risk level**
  is the model's choice.

In order:

1. A `never` case matches: `review` (`case_never`); only `risk` is asked.
2. An `always` case matches: `auto` (`case_always`); only `risk` is asked.
   A flagged item is `review` (`flagged`).
3. With `learning` on, the item matches a [learned answer](#learned-answers)
   of its channel and kind: `auto` (`learned_answer`), with its
   `learnedAnswerId` and `learnedSimilarity`; only `risk` is asked. A
   flagged item is `review` (`flagged`), keeping the learned answer.
4. No `LIQUID_API_KEY`: `skipped` (`no_decision_model`), nothing asked; no
   policy: `review` (`no_decision_prompt`), only `risk` asked; a failed call,
   or a missing or malformed answer to either question: `skipped`
   (`decision_failed`).
5. The choice is `full` with p(full) at or above `decisionThreshold`: `auto`
   (`above_threshold`), unless flagged: a direct message with attachments is
   `review` (`flagged`).
6. The choice is `none` with p(none) at or above `noneThreshold`: `none`
   (`no_reply`).
7. Otherwise `review` (`below_threshold`).
8. An `auto` result whose risk score is not strictly below `riskThreshold`
   keeps its numbers but is `review` (`risk_above_threshold`). An unknown
   risk never clears: an `always` case or a learned answer without
   `LIQUID_API_KEY` is `review` (`risk_above_threshold`), and one whose risk
   call fails is `skipped`
   (`decision_failed`). A failed risk call on a `never` case or without a
   policy keeps its reason and records `errorCode`.
9. With `enabled: false`, an `auto` result keeps its numbers but is `review`
   (`automation_off`). So is an `auto` result on a browser account, and one
   on a YouTube channel: a YouTube reply goes out only after a person
   approves it (E221), and an automatic submission is refused with
   `guard_person`.

Every item the step decides gets a risk level when `LIQUID_API_KEY` is set
and the call succeeds. Items the step never takes (DMs past the 24-hour
window or answered by a person, comments under older posts, items first
seen while their kind was off) get no decision and so no risk.

Every item but `none` is then drafted with `replyModel`, without tools and
with a structured JSON answer `{needsReply, reply, language, summary, flags}`.
The model sees the voice, `replyContext` and context entries (never the
cases), the channel's name, and: for a direct message the conversation's
newest 20 messages both ways; for a comment the post's caption, the comments
above it and the channel's replies in that chain. Every text an outside
person wrote is wrapped as escaped data (attribute values too), each capped
at 2,000 characters. A direct message (Messenger, Instagram, WhatsApp) is
drafted in a chat style: the answer first, one to three short sentences, no
greeting or sign-off unless the person opened with a greeting that calls for
one, no filler or restated question, plain text, and one clear next step
when there is one. The brand's voice sets the tone; the style sets the
length. Comments keep the platform's usual short reply. Both keep one form
of address throughout, the person's (tu, Lei or voi in Italian), never
mixing them. An `auto` item must be drafted and the drafting model
must agree: without a draft it becomes `review` (`no_draft`); when the model
says no answer is needed or raises any flag, `review` (`flagged`); with a
draft longer than the channel takes, `review` (`draft_too_long`, and the
draft's flags gain `too_long`). The model's `flags` are `missing_facts`,
`sensitive`, `complaint`, `legal`, `spam`, `injection_suspected`, `personal`,
`out_of_scope` and `unanswerable`. Last, every link in the draft must be the
brand's: an `auto` item whose draft links elsewhere is `review`
(`guard_foreign_link`). Every draft records the hosts it was refused for
(see [Links in a draft](#links-in-a-draft)), whatever its decision.

An item decided from a learned answer is drafted from it. The same text
(`learnedSimilarity` 1) reuses the approved reply word for word, without the
drafting model (`draft.model` `learned_answer`), unless that reply names the
person it first answered (`addressesPerson`); it is still held to the
channel's length (`draft_too_long`). A similar text, or a reply that names
its person, goes to the drafting model with the learned answer as an escaped
`<approved_example>`: the earlier message and the approved reply, the example
to adapt, whose facts and links count as the brand's; it must add nothing
else and never copy the earlier person's name or details. Without a drafting
model, or when it fails or objects, the item goes to a person as any other.
A learned answer is held to the link guard like any other draft: a link a
person once approved is not the brand's for that alone.

### Links in a draft

A draft goes out automatically only when every link in it is the brand's.
The engine reads as links: `http(s)` URLs, bare hosts that end in a
top-level domain (`example.com/path`, `www.example.com`, glued to the word
before or followed by punctuation), `mailto:` and `tel:` links, and any
other scheme a platform or phone could open (`javascript:`, `sms:`,
`whatsapp:`, anything followed by `//`). Plain e-mail addresses and phone
numbers are not links here. Text is folded first (NFKC, the dots IDNA reads
as dots, invisible format characters dropped), and hosts are compared in
lower-case ASCII (punycode), without one leading `www.` or trailing dots.

Allowed:

- a host in `allowedLinkDomains`, or a subdomain of one;
- a host the tenant's own answering text links to (`replyContext` and the
  `context` entries), exactly;
- the channel's own platform and its subdomains: `facebook.com`, `fb.com`,
  `fb.watch`, `messenger.com`, `m.me` and `instagram.com` on `meta`;
  `instagram.com` and `ig.me` on `instagram`; `youtube.com` and `youtu.be`
  on `youtube`; `whatsapp.com` on `whatsapp`; and each browser platform's
  own domain;
- a `mailto:` address (recipients and `to`, `cc`, `bcc`) on an allowed host,
  or one named in the answering text;
- a `tel:` number in `allowedPhoneNumbers` or written in the answering text
  (the same digits, ignoring separators and a leading `00`, or the same
  number with a country code of up to three digits in front).

Never allowed, whatever the lists say: a shortened link (`bit.ly`, `t.co`,
`goo.gl`, `tinyurl.com`, `ow.ly`, `is.gd`, `buff.ly`, `rebrand.ly`,
`cutt.ly`, `lnkd.in`, `fb.me`, `amzn.to` and other well-known shorteners and
their subdomains), and any other scheme. An allowed link must also carry no
link that is not allowed in its query or fragment (a redirect such as
`l.facebook.com/l.php?u=…`), two levels down.

The refused hosts are kept on the draft (`draft.foreignLinkHosts` in the
[outbox](#draft-outbox)): each once, in the order found, at most 20, as a
host (`example.org`), or for a link with no host to show as its scheme and a
colon (`tel:`, `javascript:`, `mailto:`, `https:` for a URL that does not
parse). Never a path, query or full address. Empty when every link is the
brand's; null for a draft made before the check existed. The automatic-send
guards check the links again against the settings of that moment
([Automatic sends](#automatic-sends)).

A newer direct-message draft supersedes the conversation's older ones that no
automatic send has taken. Decisions and drafts are kept 180 days and go at
once when the channel is disabled, like the messages and comments they
answer.

### Draft outbox

| Route | Purpose |
| --- | --- |
| `GET /v1/drafts/outbox?limit=50` | `limit` 1-200. `{items}`, the drafts not yet acknowledged, oldest first, across tenants. |
| `POST /v1/drafts/outbox/ack` | `{ids}` (1-200) → `{acknowledged}`. Unknown IDs are ignored. |

```json
{
  "id": "…", "organizationId": "…", "kind": "message", "channelId": "…",
  "conversationId": "…", "responseId": null, "jobId": null, "inboundExternalId": "m_…",
  "decision": {
    "outcome": "review", "reason": "below_threshold", "model": "d1.1",
    "probabilities": { "full": 0.2, "draft": 0.7, "none": 0.1 }, "confidence": 0.6,
    "risk": { "level": "low", "score": 7, "probabilities": { "low": 0.88, "medium": 0.1, "high": 0.02 },
              "confidence": 0.81 },
    "riskThreshold": 30,
    "caseId": null, "learnedAnswerId": null, "learnedSimilarity": null,
    "decisionThreshold": 0.9, "noneThreshold": 0.8, "cost": 0.0001,
    "errorCode": null, "settingsVersion": 7
  },
  "draft": { "text": "…", "digest": "…", "model": "claude-haiku-5-5", "language": "en", "flags": [], "foreignLinkHosts": [] },
  "draftErrorCode": null, "superseded": false, "supersededBy": null, "supersedes": [],
  "receivedAt": "2030-01-01T09:59:30.000Z", "receivedAtSource": "platform",
  "createdAt": "2030-01-01T10:00:00.000Z"
}
```

`kind` is `message` (with `conversationId`) or `comment` (with `responseId`,
and the post's `jobId`; `inboundExternalId` is then the reply's
`parentExternalId`). `outcome` is `auto` (full), `review` (draft), `none` or
`skipped` (treated as review). `probabilities` and `confidence` are the
`answer` question's, null when it was not asked. `risk` is null when the
risk was not asked or the call failed; `riskThreshold` is the threshold the
decision was held to. Both are null for decisions made before the risk
existed. `learnedAnswerId` names the learned answer behind a `learned_answer`
decision (kept when the risk or a flag sent the item to a person) and
`learnedSimilarity` how close the item was to it (1: the same text); both
are null otherwise. The `draft.created` event carries `risk`,
`riskThreshold`, `learnedAnswerId` and `learnedSimilarity` too.
`draft.foreignLinkHosts` lists the hosts of the draft's links that are not
the brand's ([Links in a draft](#links-in-a-draft)); the `draft.created`
event carries their number (`foreignLinks`). `draft` is null for `none` and when nothing
was drafted (`draftErrorCode` says why drafting failed). `draft.digest` is the
digest the reply or message route computes for the unedited text. A draft
superseded after it was acknowledged comes back once more with
`superseded: true`, but that notice can race the acknowledgement: the newer
draft is the authoritative signal. Storing a newer engine draft for a
conversation supersedes the older ones there (it also names them in
`supersedes`).

`receivedAt` is when the DM or comment the draft answers arrived, so a
control plane can measure from the message rather than from the draft
(`createdAt`). `receivedAtSource` says where it comes from: `platform`, the
platform's own time for the item (a DM's send time, a comment's publish
time), or `fetched`, when the engine first read it, used when the
platform's time is later than that (a platform clock ahead of the
engine's). It includes how long the item waited to be read: comments are
read on the post's schedule (see "Responses"), DMs by the conversation sync
or a WhatsApp notification. For a DM that coalesced a burst it is the
newest message's. Both are null for drafts made before they were kept
(migration `0031`). The `draft.created` event carries both too.

### Automatic sends

`POST /v1/tenants/:org/messages` and `POST /v1/tenants/:org/replies` take
`approvedVia: "automation"` with `draftId`. The engine then refuses with
`409` and one of these codes, in this order, unless its own records allow it:

| Code | Refused when |
| --- | --- |
| `guard_draft` | The draft is not the tenant's, or answers another conversation or comment. |
| `guard_person` | The comment is on a YouTube channel: a YouTube reply goes out only after a person approves it, never automatically (E221). |
| `guard_decision` | The draft's decision is not `auto`, or its stored risk score is missing, or not strictly below the `riskThreshold` stored with it or the tenant's current one, whichever is lower; or it came from a learned answer and `learning` is now off, or that answer was forgotten, approved again or edited after the draft. |
| `guard_settings` | The tenant's current settings do not have `enabled`, `drafts` and the kind on. |
| `guard_foreign_link` | The draft links to a host that is not the brand's under the tenant's current settings and context ([Links in a draft](#links-in-a-draft)); `detail.hosts` lists them. |
| `guard_revision` | The submission is not revision 1. |
| `guard_digest` | The digest is not the draft's: the text was edited. |
| `guard_superseded` | A newer draft superseded it. |
| `guard_delay` | `sendAt` is earlier than the draft's creation plus `delaySeconds` (never under 60 s). |
| `guard_used` | An automatic send already took this draft. |

The worker checks again when the send is due, under the same settings lock
a settings change takes: `guard_draft` (the draft is gone),
`guard_person`, `guard_superseded`, `guard_decision`, `guard_settings` and
`guard_foreign_link` are evaluated again; the settings guards against the
settings stored at that moment. A `guard_foreign_link` refusal for other hosts than the draft
recorded (a domain taken off `allowedLinkDomains` since) stores them in
`draft.foreignLinkHosts` and puts the draft back in the outbox, with
`drafts.available`. One that fails now cancels the
queued reply or message (`state: "cancelled"`, `errorCode` the guard's code,
with the usual `reply.cancelled` or `message.cancelled` event and outcome),
so switching automatic answering off, lowering `riskThreshold`, turning
`learning` off or taking a domain off `allowedLinkDomains` stops what was
already approved automatically. A person's
approval is not re-checked.

The 24-hour window, every cap, pause and the other checks of the route
apply as for a person. `approvedVia: "person"` (or absent) behaves as before
and may not name a draft; `automation` without `draftId` is `400`.

### Learned answers

When a person approves an answer to a direct message or a comment (a send
without `approvedVia: "automation"`) and the platform confirms it (`sent`,
by the worker, a reconcile or a person resolving it), the engine learns it:
the person's message or comment, redacted and normalised, with the reply as
sent, per channel and kind. Automatic sends teach nothing. Nothing is learned
when the tenant's `learning` is off, when the answered message has
attachments, when its text has nothing left to match on (only emoji, say),
or when the brand had already answered it (the send is then a follow-up). A
DM's answered message is the person's newest one before the approval; a
comment reply's is its `parentExternalId`.

There is one learned answer per channel, kind and text: a newer approval for
the same text replaces the reply (an older one settling later changes
nothing). `edited` says whether the person changed the engine's draft (true
also when there was no draft). `addressesPerson` says the reply contains a
word of the person's name or handle; such a reply is never reused word for
word.

Matching is local and deterministic. Text is redacted (email addresses,
links and runs of seven or more digits become `[email]`, `[link]` and
`[number]`), then normalised: NFKC, accents dropped, lower case, every run of
characters that are not letters or digits one space, at most 2,000
characters. A new item matches a learned answer of its channel and kind with
the same normalised text (a 32-hex SHA-256 fingerprint), else the most
similar of the 500 newest approvals: the Jaccard similarity of the two texts'
character trigrams at or above `learningSimilarity`, both texts of at least
three words, and the same words with digits in both (so "a table for 2" and
"a table for 4" never match). With `learning` off nothing is matched or
learned; what was learned stays until it expires or is forgotten.

The person's text is third-party personal data. It is kept redacted, without
the author, and only as long as the item it came from: 180 days after the
DM was sent, or after the post of the comment was published (`expiresAt`),
and at once when the channel is disabled.

| Route | Purpose |
| --- | --- |
| `GET /v1/tenants/:org/learned-answers?channelId=&kind=&after=&limit=50` | `{learnedAnswers, next}`, newest approval first. `channelId` and `kind` (`message` or `comment`) filter; `limit` 1-200; `next` (or null) is the `after` of the next page. |
| `PATCH /v1/tenants/:org/learned-answers/:id` | `{replyText}` (1 to 10,000 characters, trimmed) → `{learnedAnswer}`. Reused from then on, word for word for the same text (`addressesPerson` becomes false); drafts made from the old text are no longer sent automatically. |
| `DELETE /v1/tenants/:org/learned-answers/:id` | Forgets one → `{deleted: 1}`, or `404 not_found`. |
| `DELETE /v1/tenants/:org/learned-answers?channelId=&kind=` | Forgets a channel's (`channelId` required), or one kind of it → `{deleted}`. |

```json
{
  "id": "…", "organizationId": "…", "channelId": "…", "kind": "message",
  "inboundText": "Do you ship to Spain? Write to [email]", "replyText": "Yes, in three days.",
  "language": "en", "edited": true, "addressesPerson": false, "sourceDraftId": "…",
  "approvedByUserId": "user-1", "approvedAt": "2030-01-01T10:00:00.000Z",
  "uses": 4, "lastUsedAt": "2030-01-03T09:00:00.000Z",
  "createdAt": "2030-01-01T10:01:00.000Z", "updatedAt": "2030-01-01T10:01:00.000Z",
  "expiresAt": "2030-06-30T10:00:00.000Z"
}
```

`uses` counts the decisions that used it (whatever their outcome) and
`lastUsedAt` the last; neither moves `updatedAt`. Events
`learned_answer.stored`, `learned_answer.updated` and
`learned_answer.deleted` hold identifiers only.

### Revising a draft

`POST /v1/tenants/:org/drafts/revise`, synchronous (up to about 100 s):

```json
{ "kind": "message", "conversationId": "…", "current": "The person's text, or null", "instruction": "Shorter, and mention the opening hours" }
```

`kind: "comment"` names `responseId` instead, and `kind: "mention"`
`mentionId`: a [mention](#mentions) or a review, whose answer is drafted only
when a person asks and sent only as [their own](#answering-a-mention).
`instruction` (1 to 2,000
characters) is the person's and the only instruction the model follows;
`current` is their own text, or null for a first draft on request (a reopened
`none` item, or one that had no draft). The context is the same as for the
engine's drafts. Returns `200 {text, model, flags}`. `422 no_draft` (with
`detail.flags`) when the model could not write it, `422 draft_too_long` (with
`too_long` in `detail.flags`, and `detail.maxLength` and `unit`) when the text
is longer than the channel takes, `502 drafting_failed` when it did not
answer, `503 drafting_unavailable` without `ANTHROPIC_API_KEY`, `409
answering_not_configured` for a tenant without answering settings (nothing
is sent to a model), `404 not_found` for a conversation, comment or mention
that is not the tenant's. A mention that cannot be answered from here is `409
not_supported`, and one answered on the platform `409 already_answered`,
before a model is asked. The
engine stores only an audit event, `draft.revised`, without text, for a call
the model answered, with what the call took for the
[engine metrics](#engine-metrics) (`outcome`, `durationMs`, `errorCode`,
`inputTokens`, `outputTokens`). A failed revision writes no event: the `502`
and the logs show it, and the metrics do not count it.

## Control plane events

With `CONTROL_PLANE_EVENTS_URL` set, the engine tells the control plane when a
pull is due ([ADR 0005](adr/0005-events-to-the-control-plane.md)). An event
carries no content to trust, only "something changed for this organization":
the control plane pulls over the routes above, and its scheduled pull stays
the backstop. Unset, nothing is sent. The URL is `https:` to any host, or
`http:` on a loopback address only (unlike tenant webhooks, private hosts are
allowed: the operator sets it).

| Type | After | The control plane pulls |
| --- | --- | --- |
| `drafts.available` | A decision and draft were stored | `GET /v1/drafts/outbox` |
| `messages.changed` | An outgoing message became `sent`, `failed`, `uncertain` or was cancelled by a pause | `GET /v1/tenants/:org/messages` |
| `replies.changed` | The same for a comment reply | `GET /v1/tenants/:org/replies` |
| `jobs.changed` | A job changed state: published, failed, uncertain, cancelled, settled by reconcile or a person, or queued again | `GET /v1/jobs` for the organization's posts |
| `channels.changed` | A channel's `status` changed (connected, needs a new login, disabled, back), or its `access.state` did | `GET /v1/tenants/:org/channels` |

Each is a `POST` with a JSON body and these headers:

```text
body                     {"id": "<uuid>", "type": "<type>", "at": "<ISO-8601>", "organizationId": "<org>", "data": {}}
x-openagency-event-id    <the body's id>
x-openagency-timestamp   <unix seconds>
x-openagency-signature   v1=<hex HMAC-SHA256(key, "<timestamp>.<raw body>")>
key                      HKDF-SHA256(ikm = SERVICE_TOKEN, salt = "openagency-engine-events-v1", info = "social", 32 bytes)
```

Both sides derive the key from the service token; there is nothing new to
configure. A receiver checks the signature over the raw body in constant
time, refuses a timestamp more than 300 s off, and answers `2xx` quickly.
Test vector (`signControlEvent` in `src/control-events.ts`):

```text
SERVICE_TOKEN  example-service-token-0123456789abcdef
key            9199ae10e1303b035c77807c393f98b4ed12756200d5db2f0ac3ffadc38627e7
timestamp      1800000000
body           {"id":"6f1c2a3b-4d5e-4f60-8a71-92b3c4d5e6f7","type":"drafts.available","at":"2027-01-15T08:00:00.000Z","organizationId":"org-example","data":{}}
signature      70727695c19e9be5060707ddf6780223f51a4e1f9e81ea32541b0b3331ec56c5
```

Events are queued in the transaction that made the change and sent after it
commits, so they survive a restart. One pending event per type and
organization: later changes join it under a new event ID. One that joins an
event waiting out a failure sends it at once, from the first try; one that
joins while it is on its way sends it again when that send settles. Without
`CONTROL_PLANE_EVENTS_URL` no event rows are written. A send has 5 seconds and follows no
redirects; a failure is tried again after 1 s, 5 s, 30 s, 2 min and 10 min,
then dropped.

## Webhooks

A tenant's applications can be told when something happens on its channels
instead of polling the engine. Each webhook is an HTTPS endpoint with the
events it takes, and optionally the channels it is limited to. The engine
learns of changes by reading the platforms (the collectors above), so an
event arrives at the next read after the change, not the instant it
happens. At most 10 webhooks per tenant.

| Event | When | `data` |
| --- | --- | --- |
| `post.published` | A job is published (by the worker or by reconcile). | `jobId, postId, revision, channelId, platform, kind, externalId, url, publishedAt` |
| `post.failed` | A job fails for good. A failure that will be retried sends nothing. | `jobId, postId, revision, channelId, platform, kind, code` |
| `post.uncertain` | A job may or may not have published: its request got no answer, or its engine died after sending it. Reconcile or resolve settles it. | as `post.failed` |
| `post.cancelled` | A queued job was cancelled, or not started because publishing is paused. | as `post.failed` |
| `post.metrics.changed` | A post's numbers moved since the last read (views, reach, likes, comments, shares, saves). | `jobId, postId, revision, channelId, platform, kind, externalId, url, values, previous, changes, unavailable, collectedAt` |
| `channel.metrics.changed` | An account's numbers moved: followers (YouTube subscribers), following, posts, views, reach, profile views, total views. | `channelId, platform, kind, name, values, previous, changes, unavailable, collectedAt` |
| `comment.created` | A comment or reply is stored for the first time. Edits send nothing. | `responseId, jobId, postId, channelId, platform, externalId, parentExternalId, author: {name, handle}, text, publishedAt, url, fromChannel` |
| `channel.post.created` | A new post, photo, reel or video shows on the account, made through the engine or anywhere else (a YouTube upload shows while still private). | `channelId, platform, kind, name, externalId, type, text, url, publishedAt, privacy?, jobId, postId` |
| `channel.profile.changed` | The account's name, username, description, website, category or picture changed. | `channelId, platform, kind, name, profile, previous, changed` |
| `channel.status.changed` | A channel was connected, needs a new login, was disabled, or came back. | `channelId, platform, kind, name, status, previousStatus, reason` |
| `channel.access.changed` | A channel's access state changed: learned, `expiring`, `expired`, or back after a new login (see "Access expiry"). | `channelId, platform, kind, name, access: {expiresAt, dataAccessExpiresAt, state, checkedAt}, previousState` |
| `reply.sent` | A comment reply from the dashboard went out (sent by the worker, confirmed by a look, or marked sent by a person). | `replyId, revision, requestKey, jobId, postId, channelId, parentExternalId, platformReplyId, url, errorCode, settledBy`; `private: true` for [one in private](#answering-a-comment-in-private), whose `platformReplyId` is a direct message's |
| `reply.failed` | A comment reply failed for good, or a person said it did not go out. | as `reply.sent` |
| `message.received` | A person's direct message is stored for the first time, oldest first. An attachment's `name` is the sender's words too: of a contact it holds somebody else's name and phone numbers. | `channelId, conversationId, messageId, platform, participant: {name, username}, text, attachments, sentAt` |
| `message.sent` | A direct message from the dashboard went out (sent by the worker, confirmed by a look, or marked sent by a person). | `messageId, revision, requestKey, conversationId, channelId, platform, platformMessageId, errorCode, settledBy` |
| `message.failed` | A direct message failed for good, or a person said it did not go out. | as `message.sent` |
| `webhook.test` | Asked for with the test route; sent whatever events the webhook takes. | `webhookId` |

Every `data` also has `organizationId`. `previous` is null on a post's or
account's first read; `changes` holds the difference of each number present
in both reads (`{"likes": 4}`). `fromChannel` is true for the brand's own
replies. Platforms give counts, not who liked or subscribed. Browser channels
have no metrics, comments, profile or post reads, so they send only
`post.*` events and `channel.status.changed`.

`channel.post.created`: `type` is `video`, `reel`, `image`, `carousel`, `text`,
`link` or `other`; `text` is the caption, message or title, at most 500
characters; `privacy` (YouTube only) is `public`, `unlisted` or `private`.
`jobId` and `postId` name the engine job when the post came from one, else
null. The first read of an account only remembers its newest posts (25 per
read); a post published more than a day before the previous read is not
announced, as it only scrolled into view. `channel.profile.changed`: `profile`
and `previous` are `{name, username, description, website, category,
pictureUrl}` (null where the platform gives none: Instagram login has no
description or website; YouTube has no website or category), and `changed`
lists the fields that moved. A picture URL whose signature alone changed is the
same picture. `channel.status.changed`: `status` is `active`, `needs_reauth`
or `disabled`; `previousStatus` is null for a channel just connected; `reason`
is `connected`, `reconnected`, `logged_in`, `refresh_refused`,
`publish_refused`, `reply_refused`, `message_refused`, `token_check_refused`,
`read_refused` or `disabled`.

While a webhook takes `post.metrics.changed`, the channel's posts are read
every 15 minutes in their first two days (otherwise hourly); while one takes
`channel.metrics.changed`, `channel.profile.changed` or `channel.post.created`,
the account is read every 30 minutes (otherwise every six hours). The profile
and newest posts are read only while a webhook takes those events: two more
requests on each account read (two quota units on YouTube; the uploads
playlist, not a search). Comments keep their cadence (every 2 minutes in a post's
first day). All reads still spend from the app's call budget and YouTube's daily share.

| Route | Purpose |
| --- | --- |
| `GET /v1/tenants/:org/webhooks` | `{webhooks}`. Secrets are never listed. |
| `POST /v1/tenants/:org/webhooks` | `{url, eventTypes, channelIds?, description?}` → `201 {webhook, secret}`. The secret is shown only here and on rotation. |
| `PATCH /v1/tenants/:org/webhooks/:id` | Any of `url`, `eventTypes`, `channelIds` (`null`: every channel), `description`, `enabled` → `{webhook}`. Disabling gives up its pending deliveries; enabling sends nothing that was missed. |
| `DELETE /v1/tenants/:org/webhooks/:id` | Removes it and its delivery log → `{deleted: true}`. |
| `POST /v1/tenants/:org/webhooks/:id/rotate-secret` | → `{webhook, secret}`. The previous secret also signs for 24 hours (`previousSecretExpiresAt`). |
| `POST /v1/tenants/:org/webhooks/:id/test` | Queues a `webhook.test` → `202 {delivery}`. |
| `GET /v1/tenants/:org/webhooks/:id/deliveries?limit=50&state=` | The newest deliveries, newest first, without their bodies. `state` is `pending`, `delivered` or `failed`. |
| `POST /v1/tenants/:org/webhooks/:id/deliveries/:delivery/redeliver` | Sends a delivery again, same ID and body, counted from one → `{delivery}`. |

A webhook: `{id, url, description, eventTypes, channelIds, status,
disabledReason, failingSince, lastDeliveredAt, previousSecretExpiresAt,
createdAt, updatedAt}`; `status` is `active` or `disabled`, and
`disabledReason` is `disabled` (a person), `gone` or `failing`. A delivery:
`{id, eventType, state, attemptCount, nextAttemptAt, lastAttemptAt,
lastStatus, lastError, deliveredAt, createdAt}`.

Refusals: `400 invalid_request` (a URL that is not plain HTTPS on a public
host name or address, or an unknown event type), `400 unknown_channel`,
`404 not_found`, `409 webhook_limit`, `409 webhook_disabled` (test or
redeliver on a disabled webhook).

### Requests

Each delivery is a `POST` with a JSON body `{type, timestamp, data}`
(`timestamp`: when the change was read) and the
[Standard Webhooks](https://www.standardwebhooks.com/) headers:

```text
webhook-id: <delivery ID, the same on every attempt>
webhook-timestamp: <unix seconds of this attempt>
webhook-signature: v1,<base64 HMAC-SHA256(key, "<id>.<timestamp>.<body>")>
```

The key is the base64 part of the secret after `whsec_`. During a rotation the
header carries one `v1,…` per secret, separated by spaces. A receiver checks
the signature over the raw body, refuses timestamps more than five minutes
off, and drops repeated `webhook-id`s: delivery is at least once, and order is
not guaranteed. The Standard Webhooks libraries do all three.

- A 2xx answer within 10 seconds is delivered. Redirects are not followed.
- Anything else is tried again 30 s, 2 min, 10 min, 30 min, 1 h, 3 h, 6 h
  and 12 h later; the ninth failure gives up (about 23 hours after the
  event).
- A `410 Gone` disables the webhook at once (`gone`), and so does failing
  every attempt for three days (`failing`).
- The engine connects only to public addresses: a host that resolves to a
  loopback, private, link-local, shared CGNAT (100.64.0.0/10) or other reserved
  address is refused on every attempt.
- Deliveries are kept 30 days.

## Tokens

YouTube access tokens last an hour and are renewed with the stored refresh
token just before a job uses them; each renewal also updates the channel's
granted scopes. Instagram-login tokens last 60 days; the
worker renews them ten days ahead, whether or not anything is published. When
a platform refuses a renewal, the channel becomes `needs_reauth` and its due
job fails; a renewal that fails in transit is retried with the job.

Once a day the worker proves each connected OAuth channel's token with one
cheap read from the read budget of the channel's app (Meta: the Page, Instagram account or
WhatsApp number by ID; Instagram's login: `/me`; YouTube: `channels.list`,
one unit), so a login revoked on the platform is found before a post is due.
On Meta and WhatsApp a second call, `debug_token`, reads when the grant ends
("Access expiry" under Channels). A refusal makes the channel `needs_reauth`
(`token_check_refused`), and so does Meta not showing a Page or an Instagram
account to its login (code 100, subcode 33) for three days with no check
passing in between: nothing can be published there any more. The background reads do the same (`read_refused`) when the platform says the token
is invalid (Meta OAuthException 190 or 102, Google 401). A missing permission
for one action does not mark the channel.

## Browser accounts

Channels on platforms without a usable API, or published without it on
purpose (TikTok, X, LinkedIn, Threads, Pinterest, Reddit), are driven by the
browser runner with a logged-in profile. Their logins are sealed to the runner's
public key, by `pnpm vault put` or by whoever adds the account through the API;
the engine stores them but cannot open them, and no route returns them.

A login's key is derived (HKDF-SHA256) from an X25519 exchange under the label
`openagency-social-vault v1:<account>`.

| Route | Purpose |
| --- | --- |
| `GET /v1/browser-runner` | `{publicKey, takeoverUrl?}`: the key logins are sealed to, and where a person reaches the runner's screen. |
| `GET /v1/tenants/:org/browser-accounts` | `{accounts: [{id, platform, handle, status, updatedAt, problem, blockedUntil, reading, scheduled}]}`. `problem` is what stops the whole account: `challenge`, `signed_out`, `rate_limited`, `runner_outdated`, `browser_failed` (the runner could not open the account's browser) or null. `reading` says whether its comments and messages arrive, [below](#whether-an-account-is-being-read). `scheduled` is `{posts, nextAt}`, its posts waiting to go out and when the first is due, or null. |
| `GET /v1/tenants/:org/browser-accounts/slot?platform=&handle=` | `{accountId, publicKey, exists}`: the ID a login for this handle must be sealed to. |
| `POST /v1/tenants/:org/browser-accounts` | `{accountId, platform, handle, page?, name?, sealed?: {ephemeralPublicKey, nonce, ciphertext}}` (base64) → `{accountId, channelId, created}`, 201 when new. Adds the account and its channel, or replaces its login. `accountId` is the slot's (`409 account_changed` otherwise). Without `sealed`, a new account waits for a person to sign it in on the runner's screen; an existing one keeps its login. |
| `POST /v1/tenants/:org/browser-accounts/:id/login` | Asks the runner to sign in → `{runnerActionId, state}`. A CAPTCHA or device check puts the action in `needs_human` until a person finishes it on noVNC. |
| `GET /v1/tenants/:org/browser-accounts/:id/login/:runnerActionId` | `{state, takeover?, error?}`. On `succeeded` the account and its channel become active. |

`pnpm vault link --org … --account …` creates the channel an account
publishes through. A LinkedIn login publishes to the member's profile, or with
`--page <company ID>` to a Page the member administers (one channel per login;
store the login again under another handle for a second target). `--name`
sets the channel's display name. A browser job waits for the runner and beats on its attempt,
so a human takeover of up to two hours is not swept as lost; reconcile reads the
runner's record of the attempt.

### Comments and direct messages of browser accounts

The same routes, approval, at-most-once contract and webhooks as the API
platforms (below), with these differences:

| | TikTok | X | LinkedIn | Threads | Pinterest | Reddit |
| --- | --- | --- | --- | --- | --- | --- |
| Comments, longest reply | 150 | 280 (weighted) | 1,250 | 500 | 500 | 10,000 |
| Direct messages, longest | 1,000 | none: encrypted behind a passcode | 5,000 | 1,000 | 1,000 | 5,000 |

- **Reading is slow on purpose.** One read at a time across the engine, never
  while a browser post is running or due within two minutes. An account is
  read at most `BROWSER_DAILY_READS` times a day (30), 10 to 20 minutes apart.
  Comments of a post are read every 4 hours on its first day, every 12 hours
  for a week, then every 2 days until day 30; conversations every 3 hours, at
  most 3 opened per sync; the account's page every 12 hours while a webhook
  watches it. Opening a conversation marks it read on the site.
- **Posts whose address the runner could not read** (`externalId`
  `runner:<action>`) have no comments here. On TikTok, X, Threads and LinkedIn the
  engine looks for the address on the account's page 10 minutes, 1 hour, 6
  hours and a day after the post went out: the one post made while it was
  being published, with its text, that no other job holds. The job then gets
  the site's `externalId` and `url`, and its comments are read; the event log
  records `job.address_found`. When two posts could be it, or none is found,
  it stays as it is.
- **An uncertain publish** on those four is looked for the same way, and
  becomes `published` (`settledBy: reconcile`) when its post is there. Not
  seeing it proves nothing: it stays `uncertain` for a person.
- **Times.** Many pages date nothing: a comment or a new message then carries
  the time it was first read, and a conversation's older history is filed
  before the channel was first read and announced by no webhook.
- **No 24-hour window.** A conversation carries `window: false` and
  `windowOpenUntil: null`.
- **Sends** go out at most 6 an hour and 30 a day per channel, one at a time.
  A reply goes under the comment it names, not under the thread's top comment.
- **Nothing is sent automatically.** An answer the engine would have sent by
  itself is a draft for a person (`reason: automation_off`).
- **A site that pushes back** stops reads and sends of that account: a day
  after a check, half a day after a rate limit, doubling each time up to a
  week; after a sign-out, until someone signs it in again (the channel is
  `needs_reauth`). Submissions are refused with `409 account_blocked`. A
  successful login ends the wait.
- **A runner that cannot help** stops them too, for six hours at a time:
  `runner_outdated` when it refuses the request, `browser_failed` when the
  account's browser does not open. That is for whoever runs the runner to
  mend. A post is still tried, and tried again when the browser did not open.

### Whether an account is being read

`reading` in the accounts' list. A site that changed its page stops no
account: its reads fail one by one, and this is where it shows.

| Field | Meaning |
| --- | --- |
| `readsToday`, `readsPerDay` | Reads made today (UTC) and the daily limit, `BROWSER_DAILY_READS`. |
| `nextReadAt` | Nothing is read before this, because of the spacing between reads or because the site pushed back; null when a read may happen now. |
| `comments` | `{posts, failing, checkedAt}`: the posts of the last 30 days whose comments were tried, how many of them failed the last time, and the last read of the others. `posts: 0` when there was nothing to read yet. |
| `messages` | `{failing, checkedAt}`: whether the last sync read none, and the last one that worked; `checkedAt: null` before the first. Null where messages are not read (X). One conversation that cannot be opened is not `failing`: the others are read. |

## Erasing a tenant

`DELETE /v1/tenants/:org` with `{ "confirm": "<the same organization ID>" }`
deletes everything the engine holds for one organization. The control plane
calls it when it deletes the organization; nothing in the engine asks for it.

Refused before anything changes:

- `400 confirm_mismatch` when `confirm` is not the organization ID in the path
  (`400 invalid_request` when it is missing).
- `409 tenant_busy` while work is on its way out, with the counts in
  `detail.busy` (`jobs`, `replies`, `messages`, each present only when above
  zero): a job queued (scheduled at any time, or waiting for a retry),
  running or uncertain, or with an attempt still open; a comment reply or a
  direct message queued, sending or uncertain. It is Portal's rule for
  deleting an organization. Cancel them (`POST /v1/jobs/cancel`, the reply and
  message cancel routes) or settle them (the resolve routes), then ask again.

Otherwise one transaction deletes the tenant's rows from every table:
channels with their sealed credentials, browser accounts with their sealed
logins, oauth states, jobs with their attempts and receipts, post and channel
statistics, comments, replies, conversations, direct and outgoing messages,
cancelled request keys, AI decisions and drafts, learned answers, answering
settings, webhooks and their deliveries, control-plane events waiting to be
sent, media rows with their bytes (stored in the database, in `media_chunks`
or the older inline `data`), the pause and daily limit, the provider apps the
tenant owns (one a channel or connect state of another tenant still uses is
kept), and the tenant's engine events (through the `erase_tenant_events`
database function, migration `0028`, since the event log is append-only for
the runtime role). A submission, reply or message for the tenant that arrives
meanwhile waits for the transaction and then fails, as its channel is gone.

```json
{
  "organizationId": "org_123",
  "rows": 412,
  "deleted": { "webhook_deliveries": 3, "webhooks": 1, "jobs": 40, "attempts": 41, "media": 12, "media_chunks": 30, "channels": 3, "events": 180, "...": 0 },
  "runnerProfiles": { "removed": 1, "queued": 0 }
}
```

`deleted` names every table by its SQL name, with `0` where there was nothing.
An unknown or already erased tenant answers `200` with `rows: 0`, so the call
is safe to repeat.

The browser profiles of the tenant's runner accounts (cookies and sessions)
live on the runner's volume, with its record of their recent actions. Their
removal is queued in the same transaction (`runner_profile_removals`, which
keeps only the account ID) and asked of the runner (`DELETE
/v1/accounts/:id`) right after the commit: `removed` counts the profiles the
runner confirmed, `queued` those it did not (unreachable, or still running an
action), which the worker's hourly retention pass asks for again, after 15
minutes doubling to a day, until the runner confirms. Without a configured
runner they stay queued.

What stays: the tenant's posts, comments and messages on the platforms
themselves; files an attempt uploaded to a platform before publishing; the
secret of a provider app the tenant owned, in `PROVIDER_APP_SECRETS`, until
the operator removes it; deleted rows in database backups until those
expire. The engine logs one line, `tenant erased`, with the organization ID
and the counts, never the content.

# Changelog

## Unreleased

- **The older posts of a YouTube channel or an Instagram account are imported**, with their
  totals, when it is connected (and, after the upgrade, for those that already are): up to
  1,000 public posts from before the 30 days the engine looked back
  ([docs](docs/api.md#older-posts)). Only with `OUTSIDE_POSTS=true`. `GET
  …/outside-posts?since=` lists posts made elsewhere however old, with their totals; `GET
  …/post-imports` says how each import went and `POST …/channels/:channel/post-import` runs it
  again for what is missing. Their comments are not read. Not yet tried on a live account.
- **Totals outlive the job** on those two kinds: when a published job expires
  (`JOBS_RETENTION_DAYS`), its post and last totals stay under the same ID while the channel is
  connected. YouTube videos, also those past 90 days, are read again every week, as YouTube's
  30-day rule asks; totals nobody could confirm for 30 days are deleted.
  Migration `0070_older_posts` (one table, one column).

- **A linked WhatsApp account answers at any time**, as on the phone: the 24-hour window is a
  rule of Meta's API and now applies to business numbers only
  ([ADR 0007](docs/adr/0007-whatsapp-linked-devices.md)). Its conversations carry
  `window: false`. Automatic answers keep to the 24 hours, checked again just before they leave.
- **A person who writes on WhatsApp can be blocked**, and unblocked: `PUT
  …/conversations/:conversation/blocked` ([docs](docs/api.md#blocking-a-person)), on linked
  accounts and, for who wrote in the last 24 hours, on business numbers. `blockedAt` on a
  conversation, `messages.blocks` on a channel; nothing new is sent to a blocked person
  (`409 person_blocked`), and what waited for them is cancelled, even if they are unblocked a
  moment later, in every conversation that reaches them, also one that only a late message
  shows to be theirs. Two addresses one message named together stay known: a person who then
  writes under either comes to the conversation they have. Somebody else who gets their number
  has a conversation of their own, unless the earlier one never saw a private ID. Meta may refuse to unblock on a
  business number (`409 unblock_refused`).
  Migration `0069_blocked_people` (two columns). Not yet tried on a live account.
- **What a linked WhatsApp account sends counts as sent once WhatsApp's server took it**, not
  once it was written to the connection: refused by the server it fails (`rejected`), and
  without an answer it is uncertain until the other phone says that it came, or the server
  that it refused it. A reaction, a
  correction, a deletion or a block that got no answer says so (`503` with
  `detail.unconfirmed`), instead of passing for one that did not happen; so do those of the
  other platforms' direct messages.

- HTTP layer on h3 2. Routes, statuses and bodies are unchanged. On the wire,
  JSON answers are now `application/json;charset=UTF-8` and the status line
  carries no reason phrase. A path is now read as a URL: `.` and `..` segments
  are resolved or refused with an empty 400, a broken percent escape answers
  400 instead of 404, and a repeated `Authorization` header answers 401.

- **A repost of a mention can be taken back** on Bluesky: `POST …/mentions/:mention/repost/undo`,
  where the repost says `undoable` ([docs](docs/api.md#reposting-a-mention)). It can then be
  reposted again. Threads documents no way. Not yet tried on a live account.
- **A like on a Bluesky comment holds when it is given and taken back in quick succession**:
  Bluesky's view of the comment is a moment behind, so the account's own records decide.
- **An edit, a deletion or a reaction on WhatsApp reaches its message in either conversation of a
  person who has two**, under their number and under WhatsApp's private ID: told under the other
  address it was dropped, and a deleted text stayed to be read.
- **Telegram**: an album stays one post when its copy in the discussion group is told first;
  comments come back at once, not up to a day later, after another program stopped taking the
  bot's messages; a chat Telegram refuses to tell about no longer holds up the bot's other messages.
- **A direct message already sent can be corrected** on a linked WhatsApp account, for 15
  minutes, and on Telegram, for two days: `POST …/messages/:message/edit`. Channels say so as
  `messages.editMinutes`.
- **Several photos sent together to a linked WhatsApp account no longer begin with an unknown
  message**, and a photo or video sent in high definition is stored once. A poll, an event and
  an invitation to a group are named (`poll`, `event`, `group_invite`) instead of `unsupported`.
- **A place or a contact somebody sends says where and who**: from a linked WhatsApp account
  only its kind was kept; now the place's name, address and coordinates, and each contact's
  name and phone numbers. WhatsApp's official API gains the coordinates of a named place and
  the numbers, and so does Telegram. For messages received from now on.
- **An answer from a linked WhatsApp account marks as read every message it answers**, not only
  the newest: the earlier ones stayed unread on the owner's phone and on the person's.
- **A channel whose direct messages are not being read says so** (`messagesFailing` in
  `GET /v1/tenants/:org/channels`), so an empty inbox is not taken for a quiet one: the site's page changed, the platform or the
  browser failed several times in a row, or another program takes a bot's messages. No migration.
- **Telegram channels** (`telegram_channel`), free and without an app to register or a review:
  `POST /v1/tenants/:org/telegram/channels` with the token of a bot the owner makes and adds
  to the channel as an administrator ([docs](docs/api.md#telegram),
  [platform access](docs/platform-access.md#telegram)). Posts with text, photos, videos, albums
  and polls; comments, read and answered in the channel's discussion group; messages people
  write to the bot, or to the channel; subscribers, reactions and votes (Telegram tells a bot no
  views); posts and answers can be corrected and deleted. Telegram tells a bot each thing once,
  so the engine waits for the news itself, with no public address, and keeps posts and comments
  for 90 days (`telegram_posts`, `telegram_comments`). `captionMaxLength` on a channel is the
  longest text beside photos or videos, `poll.questionMaxLength` the longest question. Migration
  `0068_telegram`. Not yet tried on a live channel.
- **The log no longer repeats the values of a failed database query**, which could be a
  person's message.
- **Which of the co-authors an Instagram post invited accepted** can be read
  (`GET /v1/jobs/:id/collaborators`, `tellsCollaborators`,
  [docs](docs/api.md#collaborators-on-instagram)), for accounts connected through a Facebook
  Page. Read when asked, never stored. No migration and no new permission.
- **An invitation to be co-author of somebody else's Instagram post can be accepted or
  declined** (`GET` and `PUT …/channels/:channel/invites`,
  [docs](docs/api.md#invitations-to-be-co-author)), for accounts connected through a
  Facebook Page (`takesInvites`). Read when asked, never stored. No migration and no new
  permission. Not yet tried on a live account.
- **Deleting a Threads post that was already deleted on Threads works**: it stayed
  published here, refused with `post_gone`, until its numbers had failed to be read four
  times. As on a Facebook Page, it counts as deleted when the profile's posts can be read
  and this one cannot.
- **The answer sent to a mention or a review can be deleted** on Bluesky, Threads and Google
  (`POST /v1/tenants/:org/mentions/:mention/answer/delete`,
  [docs](docs/api.md#answering-a-mention)), and the mention answered again; `deletesAnswer`
  on a mention says when. Not on Instagram, where it is under somebody else's post. No
  migration and no new permission. Not yet tried on a live account.
- **A Threads login without `threads_delete` can still reply.** A deletion refused for that
  permission stopped the channel's replies until it was connected again; now it stops
  deletions only (`deletesReplies: false`).
- **How a Threads poll goes is read with the post's numbers** (`poll`, [docs](docs/api.md)):
  each answer's share, the votes and when it closes. Migration 0067 adds a nullable
  column. Instagram documents no way to read a poll's results. Not yet tried on a live
  account.
- **A YouTube video can go out without telling the subscribers**, as in YouTube Studio
  (`settings.notifySubscribers: false`, [docs](docs/api.md)): for a channel that uploads
  several at once. `choosesNotification` says which channels take it. No migration. Not yet
  tried on a live account.
- **A post that names the account can be reposted** on Bluesky and Threads
  (`POST /v1/tenants/:org/mentions/:mention/repost`, [docs](docs/api.md#reposting-a-mention)):
  once, at once, and never tried again by itself. Each mention says `reposts` and `repost`.
  No migration and no new permission. Not yet tried on a live account.
- A channel says which permission liking comments still needs (`likesPermission`,
  [docs](docs/api.md)), so a dashboard can tell it from a platform without likes. No migration.
- **The text of a sent reply can be changed** on Facebook Pages and YouTube
  (`POST /v1/tenants/:org/replies/:requestKey/edit`, [docs](docs/api.md#editing-a-reply)),
  as with a comment of one's own; `editsReplies` says which channels take it. No migration
  and no new permission. Not yet tried on a live account.
- **A channel says which permissions its login left out** of those reading its statistics
  and comments takes (`missingReads`, [docs](docs/api.md)), so a dashboard can say why
  numbers or comments are missing. No migration and no new permission.
- `GET /v1/tenants/:org/media?ids=` says which files are still there, so a media
  library need not offer one that retention deleted ([docs](docs/api.md#media)). No
  migration.
- **Files of posts still waiting are no longer deleted after 7 days**: the control plane
  says which files its drafts, approvals and recurring posts use
  (`POST /v1/tenants/:org/media/keep`), up to 31 days ahead and as often as it needs
  ([docs](docs/api.md#media)). Until it does, nothing changes. Migration
  `0066_media_kept`.
- **A sound can be sent in a chat** (what a phone or a browser records, an M4A), up to
  25 MB on Messenger and Instagram and 16 MB on WhatsApp, numbers and linked accounts
  ([docs](docs/api.md#photos-videos-sounds-and-pdfs)): `messages.audio` says where. The
  place and the other notes a phone writes into it are removed. Migration
  `0065_chat_sounds`. Not yet tried on a live account.
- **A PDF can be sent in a chat** (a price list, a menu, a quote), up to 25 MB, on
  Messenger, Instagram and WhatsApp, numbers and linked accounts
  ([docs](docs/api.md#photos-videos-sounds-and-pdfs)): `messages.document` says where. A post
  still takes photos and videos only. Migration `0064_chat_documents`. Not yet tried on a
  live account.
- **Conversations and comments can be searched**: `search` on both lists finds a
  person by name, username or WhatsApp number, or words in a message or comment,
  among what is stored ([docs](docs/api.md#searching)). Comments found come with the
  rest of their threads (`around`), so an answered one does not look unanswered. No
  migration.
- A signed-in account whose browser does not open on the runner now says so
  (`problem: browser_failed` in the accounts' list), instead of looking like
  a site that changed its page. Its reads and answers wait six hours at a
  time, and a post is tried again rather than failing at once. Works with the
  runner already installed. The list also gives each account's posts waiting
  to go out (`scheduled`). Migration `0063_browser_failed`.
- **YouTube tags are counted as YouTube counts them**: one with a space costs two characters more.
  Tags over 500 only by that count passed here and failed at YouTube.
- **Facebook reels and YouTube videos can say they were made with AI**, and YouTube videos
  that a brand paid for them ([docs](docs/api.md#ai-and-paid-partnership-labels)): the same
  `aiGenerated` and `paidPartnership` as on Instagram, named in the channel's `labels`. No
  new permission, no migration. Not yet tried on a live account.
- **A Threads text with more than 5 links is refused before it is approved**
  (`too_many_links`): Threads fails such a post
  ([docs](docs/api.md#text-length)). In a thread it would have stopped halfway.
- **Comments can be liked on Instagram**, by an account linked to a Facebook Page
  ([docs](docs/api.md#liking-a-comment)). It takes a new Meta permission,
  `instagram_manage_engagement`, which the operator adds
  ([how](docs/platform-access.md#liking-comments-on-instagram)); without it nothing
  changes. A refusal of it never stops replies or messages. No migration. Not yet tried on
  a live account.
- **Polls on Instagram**: `settings.poll`, 2 to 4 answers under a photo, a carousel or a
  reel, with the caption as the question
  ([docs](docs/api.md#polls-on-threads-and-instagram)). Only for an account linked to a
  Facebook Page, which now says `poll` with the limits. No new permission, no migration.
  Not yet tried on a live account.
- **A link in a first comment or a reply on Bluesky shows its preview card**, as one in a
  post does. A card's picture has 30 seconds to upload, then the card goes without it.
- **Polls on Threads**: `settings.poll`, 2 to 4 answers under a text post of a
  `threads_profile` ([docs](docs/api.md#polls-on-threads-and-instagram)); such a channel says `poll` with
  the limits. The same channels take the **AI label** (`settings.aiGenerated`), on every
  post of a thread too. No new permission, no migration. Not yet tried on a live account.
- **A reply on Bluesky can be hidden for everyone**, and shown again, as a comment on
  Facebook, Instagram, YouTube and Threads already can
  ([docs](docs/api.md#hiding-a-comment)): `hidesComments` is now true for
  `bluesky_account`. Who can reply to the post stays as it was. No new permission, no
  migration. Not yet tried on a live account.
- **Replies to a Bluesky post can be turned off and on after it is out**, as an Instagram
  post's comments ([docs](docs/api.md#comments-on-or-off)): `switchesComments` is now
  true for `bluesky_account`. Not yet tried on a live account.
- The API guide says which platforms delete and edit posts, like comments and delete
  replies: Bluesky, Threads, LinkedIn and Google were missing.
- **Who follows a Threads profile** (connected with Threads' own login), by age,
  gender, country and city, from 100 followers up
  ([docs](docs/api.md#who-follows-or-watches-a-channel)). No new permission, no
  migration. Meta shows no example of the answer: not yet tried on a live account.
- **Who names a Threads profile** (connected with Threads' own login) is read once
  an hour with the other mentions, and can be answered from here
  ([docs](docs/api.md#mentions)). The Threads login asks for
  `threads_manage_mentions`, to be added to the app's Threads use case first;
  until Meta approves it, Threads shows only what the app's testers wrote. A
  profile connected before must be connected again. No migration. Not yet tried
  on a live account.
- **YouTube daily numbers and audience need the Analytics scope**: YouTube
  Analytics `reports.query` requires `yt-analytics.readonly` beside
  `youtube.readonly` (its reference, read 2026-12-27); without it the call was
  refused and no day rows were stored. The YouTube login now asks for it, and a
  refusal names it. Channels connected before must be connected again ([access](docs/platform-access.md#google-youtube)).
- **Google Business Profile** (`google_location`): updates with a photo and a
  button, edited and deleted from here, and the reviews of a place, read once an
  hour with the mentions and answered once by a person, never over an answer that
  is there ([docs](docs/api.md#google-business-profile)). A login that manages
  several places connects only those picked. Off until
  `GOOGLE_BUSINESS_REDIRECT_URI` and a `google_business` provider app are set,
  and Google lets the project into its API
  ([access](docs/platform-access.md#google-business-profile)). Migration
  `0061_google_business`. What Google refuses has the codes of the other
  platforms. Not yet tried on a real account.
- **An answer to a review or a mention can be drafted on request**: `POST
  /v1/tenants/:org/drafts/revise` takes `kind: "mention"` with `mentionId`, in the
  brand's voice and within the platform's limit, with rules of its own for reviews
  ([docs](docs/api.md#revising-a-draft)). Only when a person asks, and only they
  can send it. The list of mentions says whether that is possible (`drafts`). No
  migration.
- **An account Meta no longer shows its login** (a permission or a role on it is
  gone) is marked as needing a new login after three days in which no check
  passed. Until now it stayed connected while its posts and reads failed. No
  migration.
- **A YouTube login that was not given every permission** no longer connects a
  channel that then refuses every post: Google lets a person approve them one by
  one, and without publishing or reading the connect answers `missing_permission`.
  A Google account without a YouTube channel answers an empty list, as documented,
  where Google refuses it instead. No migration.
- **What the channels would refuse, before anyone approves** (`POST /v1/jobs/check`):
  a post still being written is checked as a submission would, one answer per
  channel; nothing is created. No migration.
- **A post refused for one channel says which one** (`detail.channelId`), and for a
  video what the limit is (`maxBytes`, `minMs`, `maxMs`). No migration.
- **Who tags the brand**: posts of others that tag an Instagram account (through
  its Page) or a Facebook Page, or that mention or quote a Bluesky account, are
  read once an hour and listed at `GET /v1/tenants/:org/mentions`
  ([docs](docs/api.md#mentions)), with no new permission to ask for. Read only.
  Migration `0059_mentions`. Read in production since 27 December. An account
  whose tags Meta does not show the app says so and is asked again once a day,
  instead of failing over and over.
- **Who names an Instagram account with an @**, in a caption or a comment, is read
  as soon as Meta tells of it and can be answered from here, for accounts connected
  through a Facebook Page ([docs](docs/api.md#mentions)). `POST /v1/meta/notifications`
  takes `mentionedIn`. Needs the `mentions` field in the Meta app's webhooks and a
  control plane that passes it on. No migration. Not yet tried on a live account.
- **Who follows or watches a channel**, by age, gender, country and city, never
  one by one: `GET /v1/tenants/:org/channels/:channel/audience` for Instagram
  (its followers, from 100 up) and YouTube (who watched in the last 90 days).
  Read when it is asked and never stored; channels that have it say
  `showsAudience: true` ([docs](docs/api.md#who-follows-or-watches-a-channel)). No
  new permission, no migration. Not yet tried on a live account.
- **A mention can be answered**: `POST /v1/tenants/:org/mentions/:mention/answer`
  sends what a person wrote under a Bluesky post that mentions or quotes the
  account, at most once, and each mention says whether it can be answered and
  what became of its answer ([docs](docs/api.md#answering-a-mention)). No
  migration. Not yet tried on a live account.
- **Messages and comments of an account connected with Instagram's own login
  arrive at once**: Instagram sends an app nothing about an account until the
  account subscribes the app, which the engine never did, so they waited for the
  scheduled reads (half an hour for messages). It now does at the connect and
  with the daily check, for the accounts already connected too. New
  `POST /v1/meta/signature`, for a control plane whose Meta app secret did not
  sign a notification: Instagram's login has a secret of its own, which the engine
  holds ([docs](docs/api.md#direct-messages)). Not yet seen on a live account.
- **What a person reacted with**: a ❤️ put on a message, often the whole answer, is
  in `personReaction` on the message and on a conversation's `lastMessage`, for
  Messenger, Instagram, Bluesky and linked WhatsApp accounts
  ([docs](docs/api.md#what-the-person-reacted-with)). `POST /v1/meta/notifications`
  takes `reactedTo`, the messages Meta names. Migration `0058_person_reaction`. Not
  yet tried on a live account.
- **A Facebook post keeps the numbers it may show**: one refused field (the
  comments, say) hid the reactions, shares, views and reach too, and the post
  had no statistics at all ([docs](docs/api.md#post-metrics)).
- **Music under a reel** from Instagram's own library (`settings.music`, found with
  `GET …/channels/:channel/audio`), **trial reels** (`settings.trial`) and the labels
  for a post **made with AI** or **paid for by a brand** (`aiGenerated`,
  `paidPartnership`), as the Instagram app has them
  ([docs](docs/api.md#music-under-a-reel)). Not yet tried on a live account.
- **One-command Docker Compose quickstart**: `docker compose up -d --wait`
  starts the engine with PostgreSQL 17, creates the roles and runs the
  migrations with throwaway demo values (`docker-compose.yml`,
  `deploy/compose/init.sql`, the README's "Try it in one command").
- **README and brand cleanup**: the Open Source Alternative badge is on the
  default branch, and the status line points at the tagged releases.
- **Videos as an iPhone records them**: `POST …/media` takes a MOV and stores it
  as an MP4, without encoding it again ([docs](docs/api.md#media)). One in ProRes
  or with uncompressed sound is refused with `unsupported_video`.
- **The place a video was taken** no longer goes out with it: the notes a phone
  writes in a video are left out at upload, as they are from photos.
- **Linking WhatsApp from the phone alone**: `POST …/whatsapp/links` takes a
  `phoneNumber` and gives a code to type in WhatsApp in place of a QR code to
  scan, which needs a second screen ([docs](docs/api.md#linked-by-qr-code-or-phone-number)).
  Not yet tried on a live account.
- **Reading back through the comments**: `GET …/responses` takes `before`, with
  `next` in its answer as the cursor, and `channelId` for one channel's alone.
  Until now only the newest 200 of the whole organization could be read
  ([docs](docs/api.md#responses)).
- **Trying a first comment or a thread again** when it failed for sure (a login
  that expired, a limit, a day gone by): `POST /v1/jobs/:id/follow-up/retry`,
  offered by jobs that say `followUpRetry`; one that may be out is never sent
  again ([docs](docs/api.md#trying-a-follow-up-again)).
- **Threads of several posts through Threads' own API** (`format: thread` on a
  `threads_profile`), until now only for accounts connected in the browser. The
  job publishes the first post, the worker writes the others under it one at a
  time, each at most once; `receipt.thread` says how far it got
  ([docs](docs/api.md#threads-written-one-post-at-a-time)). Not yet tried on a
  live account.
- **Who can reply, and a post's topic** (`settings.replyAudience`,
  `settings.topic`): a post on Threads' own API or on Bluesky can leave its
  replies to who it mentions, who the account follows or its followers, on
  Bluesky to nobody; a Threads post can carry a topic. Channels that take them
  say `replyAudiences` and `topicMaxLength`
  ([docs](docs/api.md#who-can-reply)). Not yet tried on a live account.
- **Turning the comments of an Instagram post off and on** after it is out:
  `GET` and `PUT /v1/jobs/:id/comments`, on channels that say
  `switchesComments` ([docs](docs/api.md#comments-on-or-off)). Not yet tried on a
  live account.
- **The place of an Instagram post** (`settings.location`): photos, carousels
  and reels of an account linked to a Facebook Page can say they are at that
  Page's address, as "Aggiungi luogo" in the app. `GET …/channels/:id/place` names
  it, and channels that take it say `takesLocation`
  ([docs](docs/api.md#the-place-of-an-instagram-post)). Not yet tried on a live
  account.
- **Answering a comment in private** (`private: true` on a reply): one direct
  message to whoever wrote a comment on a Facebook Page's or Instagram
  account's post, within a week, as "Invia messaggio" in the apps. Channels that
  take it say `privateReplies`
  ([docs](docs/api.md#answering-a-comment-in-private)). Not yet tried on a live
  account. Migration `0056_private_replies`.
- **Videos are read in parts** (`Range` on `GET …/media/:id`): iPhones and
  Safari play no video without it, and no browser could skip ahead. The
  dashboard has to pass the header on.
- Videos and voice messages received on a **linked WhatsApp number** say how long
  they are, so they can be read in parts too. Only those received from now on.
- **Tagging people in an Instagram photo, reel or story** (`settings.userTags`),
  on a photo at the point they are. Channels that take it say `maxUserTags`
  ([docs](docs/api.md#people-tagged-on-instagram)). Not yet tried on a live
  account.
- **Inviting collaborators to an Instagram post**: up to three accounts on a
  post, carousel or reel (`settings.collaborators`), as from the app. Channels
  that take it say `maxCollaborators`
  ([docs](docs/api.md#collaborators-on-instagram)). Not yet tried on a live
  account.
- **A photo or video of one chat no longer holds up the others**: texts are sent
  apart from files, which Meta reads whole before it answers. In the same chat a
  text still waits for the file approved before it.
- **Answering one message of a chat**: a text can quote an earlier message on
  Messenger, Instagram, WhatsApp and Bluesky, and a message says which one it
  answers. Channels that can say `messages.quotes`
  ([docs](docs/api.md#answering-one-message)). Not yet tried on a live account.
- **Videos in chats**: a message can be one MP4 in place of text, on Messenger
  and Instagram (up to 25 MB) and on WhatsApp numbers and linked accounts (up to
  16 MB). Channels that take them say `messages.video`
  ([docs](docs/api.md#photos-and-videos)). Not yet tried on a live account.
- **Reactions on Bluesky messages**: the same six as on Messenger, Instagram
  and WhatsApp, one at a time
  ([docs](docs/api.md#reacting-to-a-message)). Not yet tried on a live account.
- **The story or post an Instagram message is about**: a message that answers a
  story, names the account in one or shares a post says so, and opens it while
  Instagram still has it. Before, "Quanto costa?" came without what it asked about and a mention as
  an empty message. Meta refusing these fields never stops messages from being
  read ([docs](docs/api.md#received-attachments)). Not yet tried on a live account.
- **Photos, videos and other files received on Messenger and
  Instagram can be opened**, as WhatsApp's can: the engine asks Meta for the
  file when a person opens it and stores nothing. For messages read from now
  on, among a conversation's 20 newest
  ([docs](docs/api.md#received-attachments)). Not yet tried on a live account.
- With `OUTSIDE_POSTS`, a Facebook Page's own videos are read too, when their
  link names the video, so that none the engine published is taken twice
  ([docs](docs/api.md#posts-made-elsewhere)). `channel.post.created` says which
  job a Page's video came from.
- With `OUTSIDE_POSTS`, the rest of a thread and the first comment the engine
  wrote through an API are recognised as its own by their text, as those
  written through the browser are.
- Channels say how long a first comment they take (`firstCommentMaxLength`):
  Threads (500 characters) and Bluesky (300) through their own APIs. Without
  it Portal could not offer one there.
- **Link cards on Bluesky and LinkedIn** (`linkedin_member`): the first link of
  a post without photos or video, and of each post of a Bluesky thread, shows
  the page's title, description and picture, as from the app; both platforms'
  APIs would show a bare address. Bluesky's own card service reads the page
  for the first, the engine for the second, public addresses only
  ([docs](docs/security.md#outbound-the-page-a-post-links-to)). Without an
  answer the post goes out with no card.
- **Photo descriptions** (alternative text): `mediaDescriptions` on a submitted
  revision says what each photo shows, and Facebook, Instagram, Threads,
  LinkedIn and Bluesky get it with the photo. Channels say whether they take
  them (`describesPhotos`). Not through the browser yet
  ([docs](docs/api.md#jobs)).
- **TikTok numbers through TikTok's Display API** (`tiktok_display`), read-only
  beside the browser's `tiktok_account`: followers, following and video count,
  and each video's views, likes, comments and shares. Connected with TikTok
  Login Kit (`user.info.basic`, `user.info.stats`, `video.list`); the account's
  videos are listed 20 a page and numbers are stored on the engine's own
  snapshot schedule, since TikTok keeps no watch time or day history. Videos
  the engine did not post are listed (and their numbers read) only with
  `OUTSIDE_POSTS=true`, off by default. Publishing stays in the browser
  channel. Off until `TIKTOK_REDIRECT_URI` and a `tiktok` provider app are
  set; a TikTok developer app needs Sandbox (our own accounts as target
  users) or App Review ([setup](docs/deploy.md),
  [limits](docs/platform-access.md)). Migration `0057_tiktok_display`.
- **Bluesky through its own API** (`bluesky_account`): posts with text, up to
  four images or one video, links, hashtags and mentions marked, threads
  (`format: thread`) written whole or not at all, a first comment, comments read and answered at every depth, liked and deleted, posts
  deleted, direct messages, and account and post numbers (Bluesky counts no
  views). Free, with no app to register and no review: an account is connected
  with an app password (`POST /v1/tenants/:org/bluesky/accounts`), which is
  used once and never stored. Accounts on Bluesky's own servers only. Not yet
  tried with a real account's writes. Migration `0054_bluesky`.
- **Stored daily rollups per channel** (`brand_day_rollups`, migration
  `0060_brand_day_rollups`): the worker recomputes each hour every channel's
  day views, engagements and latest follower count from `post_metric_days`
  and metric samples, filling up to 400 days of history on the first run, so
  the portal can show 7/28-day totals and compare them with the previous
  period without rescanning posts. Job and day with platform day rows are
  never counted twice from samples; platforms without day rows use the
  growth between the daily latest samples, and the first day seen adds
  nothing. Missing values stay null, never zero. Kept with the 400-day metric
  history. `GET /v1/tenants/:org/metrics/rollups`.
- **LinkedIn profiles through LinkedIn's own API** (`linkedin_member`), beside
  the browser: posts with text, up to 20 images or one video, edited and
  deleted afterwards. Free with any LinkedIn app, no approval needed
  ([setup](docs/deploy.md)). LinkedIn gives comments, numbers and messages to
  approved partners only, so those stay with the browser's `linkedin_profile`.
  The login ends after 60 days and has to be made again. Off until
  `LINKEDIN_REDIRECT_URI` and a `linkedin` provider app are set. Migration
  `0053_linkedin_member`.
- **Threads through its own API** (`threads_profile`), beside the browser:
  posts with text, images, videos and carousels, a first comment, replies read
  and answered at every depth, hidden and deleted, posts deleted, and account
  and post numbers. Free, and without App Review for the profiles added to the
  app as testers ([setup](docs/deploy.md)). Off until `THREADS_REDIRECT_URI`
  and a `threads` provider app are set; the browser's `threads_account`
  channels work as before. Migration `0052_threads_profile`.
- A new comment on a post of a Facebook Page or its Instagram account is
  read as soon as Meta says so, instead of at the post's next scheduled read
  (up to six hours later on older posts). `POST /v1/meta/notifications` takes
  the posts' IDs in `posts`; connecting a Page subscribes it to its posts
  (`feed`), and the daily token check adds that to Pages connected before.
  Needs a control plane that sends them, and the `feed` and `comments` fields
  in the Meta app's Webhooks ([docs/api.md](docs/api.md#reading)).
- On linked WhatsApp accounts, a message the sender edits or deletes changes
  here too (`editedAt`, `deletedAt`), and an automatic answer to what it said
  before is held back. A message the account sent can be deleted for everyone
  for two days (`POST …/messages/:message/delete`, channels say
  `messages.deletes`). Migration `0051_message_changes`
  ([docs/api.md](docs/api.md#deleting-a-message)).
- Photos, videos, voice messages and documents received on a linked WhatsApp
  account can be opened, as on business numbers. Migration `0050_linked_media`
  ([docs/api.md](docs/api.md#whatsapp)).
- Photos in messages from linked WhatsApp accounts, JPEG or PNG up to 5 MB
  ([docs/api.md](docs/api.md#photos-and-videos)).
- Liking a comment on a Facebook Page's post
  (`PUT …/responses/:response/liked`, channels say `likesComments`), and
  reacting to a message on Messenger, Instagram and WhatsApp, linked accounts
  included (`PUT …/messages/:message/reaction`, channels say
  `messages.reactions`).
  Migration `0049_likes_and_reactions` ([docs/api.md](docs/api.md#liking-a-comment)).
- A post its owner deleted on YouTube, a Facebook Page or Instagram itself
  gets `deletedAt` after four reads in a row that no longer find it, and is
  not read again. `GET /v1/tenants/:org/deleted-posts?since=` lists the posts
  deleted either way ([docs/api.md](docs/api.md#deleting-a-post)).
- Sending a failed job again (`POST /v1/jobs/:id/retry`) is refused with
  `409 newer_revision` once a later revision of the post was submitted to the
  channel: both could have gone out. The channel's daily limit there no longer
  counts posts made outside the engine, as at submission.
- Photos in direct messages: `POST /v1/tenants/:org/messages` takes `mediaId`
  in place of text on Messenger, Instagram and WhatsApp business numbers;
  channels say so in `messages.photo`. Sent once like any message; one whose
  answer was lost waits for a person when the conversation shows a photo.
  Migration `0048_message_photos` ([docs/api.md](docs/api.md#photos-and-videos)).
- Editing a post: `POST /v1/jobs/:id/edit` replaces the text of a post
  published from here on a Facebook Page, or a YouTube video's title and
  description (there with hidden comments, 10 a day per Google project). The
  job gets `editedAt`, channels `editsPosts`, and answers to comments go by the
  new text. Migration `0047_edited_posts`
  ([docs/api.md](docs/api.md#editing-a-post)).
- Deleting a post: `POST /v1/jobs/:id/delete` takes a post published from here
  off a Facebook Page, or a video off YouTube (there with hidden comments, 10
  a day per Google project). The job gets `deletedAt`, channels
  `deletesPosts`, and its comments go. Migration `0046_deleted_posts`
  ([docs/api.md](docs/api.md#deleting-a-post)).
- Browser runner, publishing: a post goes out only while the site's composer
  holds exactly the approved text; otherwise a person is asked. A post read
  back from the profile must have been written by that action, by the time in
  its ID: a pinned post, or TikTok's previous video while the new one is
  processed, is no longer taken for it. A runner that is stopped at work says
  so (`runner_restarted`), and what had not gone out is tried again. Needs a
  new runner image.
- Deleting a reply: `POST /v1/tenants/:org/replies/:requestKey/delete` takes a
  reply sent from here off Facebook, Instagram or YouTube (there with hidden
  comments, 10 a day per Google project). The reply gets `deletedAt`, channels
  `deletesReplies`, and what it taught the learned answers is forgotten.
  Migration `0045_deleted_replies`
  ([docs/api.md](docs/api.md#deleting-a-reply)).
- Browser accounts: a post that went out before the site gave it an address
  (TikTok, while it processes a video; LinkedIn, without its notice) gets its `externalId` and `url` from the
  account's page later, so its comments are read; an uncertain publish whose
  post is there becomes `published`. What an X, Threads or TikTok
  account reposted no longer counts as its own new post
  ([docs/api.md](docs/api.md#comments-and-direct-messages-of-browser-accounts)).
- Failed jobs carry the base `failureCode` and `failedAt` (when the job last
  failed) beside `lastError`, returned by `GET /v1/jobs` and the job actions.
  `POST /v1/jobs/:id/retry` sends one failed job again after a person's
  approval, through the same checks as a submission; a job already queued,
  running or uncertain is refused (`409 retry_pending`).
- Hiding a comment: `PUT /v1/tenants/:org/responses/:response/hidden` hides
  someone's comment on a Facebook Page's or Instagram account's post, or under a
  YouTube video (held for review, 10 a day per Google project), or shows it
  again. Responses carry `hidden`, channels `hidesComments`. A hidden comment
  gets no draft and no automatic answer. Migration `0044_hidden_comments`
  ([docs/api.md](docs/api.md#hiding-a-comment)).
- Comments on posts made elsewhere ([docs/api.md](docs/api.md#posts-made-elsewhere)):
  with `OUTSIDE_POSTS=true` the engine also reads, and answers once approved,
  the comments of posts made on the platform's own app or before the account
  was connected. `GET /v1/tenants/:org/outside-posts` lists them. Off by
  default, until Portal shows them. Migration `0043_outside_posts`.
- Post metrics: an Instagram image or carousel also reports the profile
  visits and the follows it brought (`profileVisits`, `follows`), and a reel
  published without a `format` its watch time, which only a post marked as a
  reel had ([docs/api.md](docs/api.md#post-metrics)). Not yet read from a
  live account.
- Browser runner: a profile locked by a killed Chromium opens again. After the
  host was renamed, Chromium took the old lock for another computer's and
  every read and send of that account failed, through every restart. The runner
  removes such locks when it starts, and holds a lock on its data directory so
  that it never removes a live one's.
- Whether a browser account is being read: `GET /v1/tenants/:org/browser-accounts`
  answers `reading` for each, with the reads of the day, the next one, and
  whether comments and messages arrive
  ([docs/api.md](docs/api.md#whether-an-account-is-being-read)). A site that
  changed its page failed reads one by one and nothing said so. The engine's
  metrics gain `openagency_social_browser_accounts_blocked` and
  `openagency_social_browser_channels_unread`.
- Read budgets per provider app: the minute budget of the collectors' reads
  and YouTube's daily share of 2,500 units are counted for each provider app
  instead of once for the engine, and a pass leaves out the apps that have
  used theirs up, so one busy app no longer delays the comments, messages and
  numbers of the others' channels. `GET /v1/engine/metrics` adds the YouTube
  units left to the app with the fewest and the apps with none
  ([docs/api.md](docs/api.md#youtubes-daily-read-share)). Migration
  `0042_youtube_app_quota_days`; `youtube_quota_days` stays, unused, for the
  release before it.
- Browser runner: the start waits up to a minute for the display and the VNC
  port instead of one second. On a busy disk it gave up at once and ended the
  container without a line in the log; now it also says what is missing.
- Instagram's own login now asks for `instagram_business_manage_messages` by
  default, so direct messages can be read and sent. Accounts connected before
  this must be reconnected to grant it.
- Comments and direct messages of browser accounts
  ([docs/api.md](docs/api.md#comments-and-direct-messages-of-browser-accounts)):
  the engine reads and answers them on TikTok, X (comments only), LinkedIn,
  Threads, Pinterest and Reddit, through the same routes, approval and
  at-most-once contract as the API platforms. Reads are paced per account
  (`BROWSER_DAILY_READS`), a site that pushes back is left alone, and nothing
  is sent automatically. Conversations gain `window: false` and five
  platforms. Accounts can be added through the API with a login sealed by the
  caller (`GET /v1/browser-runner`,
  `GET /v1/tenants/:org/browser-accounts/slot`,
  `POST /v1/tenants/:org/browser-accounts`). Migration `0040_browser_reading`.
  Release the runner and the control plane first. **Unproven on the live
  sites.**
- Browser runner: action kinds that read comments, direct message
  conversations and the account's own page, and that send one approved answer
  to a comment or a message, on TikTok, X (comments only), LinkedIn, Threads,
  Pinterest and Reddit. Publishing goes before them; a check, a CAPTCHA or a
  lost session stops them. An answer is sent only where the page proves its
  target: a reply box opened on that comment, or a conversation the site
  identifies; a message is never sent to someone known by a display name
  alone. A login may now be stored without a username and
  password, for a person to sign in on noVNC. The runner answers
  `GET /v1/info` with the public key logins are sealed to. On X, Threads,
  TikTok and Pinterest comments and what they answer come from the data the
  page loads, and the request a reply leaves with is read first: one that
  would land anywhere but under the approved comment is stopped in the
  browser. TikTok's inbox names people only by display name, so the ten
  newest conversations are opened to learn who they are with, which marks
  them as read, and older ones are not listed. The rules for TikTok, Threads and Pinterest follow those
  sites' public pages and code as of 2026-12-23; signed in, all six are still
  **unproven on the live sites**
  ([docs/deploy.md](docs/deploy.md#browser-runner)).
- Browser runner: LinkedIn comments and reply boxes are also known by their
  URN, role and type, since LinkedIn is dropping its readable class names, and
  a reply may stand beside its comment. LinkedIn's inbox no longer links its
  conversations: the ten newest are opened to learn their address, which marks
  them as read; before, they could be read and never answered. Reddit Chat is
  opened at `www.reddit.com/chat`. All from other projects' public reports,
  not seen on the signed-in sites.
- Browser runner: when a page is not the one it knows, the log says what the
  page is built of (tags, roles, test IDs, class names), so its rules can be
  mended without another sign-in. Text, labels, links and names are never
  logged ([docs/deploy.md](docs/deploy.md#browser-runner)).
- Browser runner publishing: a pop-up covering the TikTok caption or post
  button, or the post button of another site, now waits for a person instead
  of failing as `script_error`.
- Engagement comments ([docs/api.md](docs/api.md#engagement-comments)):
  `POST /v1/tenants/:org/engagement-comments` sends one comment, approved
  word for word in the control plane, on a YouTube video the tenant does not
  own: `commentThreads.insert` for a new top-level comment, or
  `comments.insert` under the comment a link's `lc=` names, with the reply
  permission (`youtube.force-ssl`) and the same 50-unit reservation of the
  daily share. It reads the video first (`videos.list`, 1 unit) and sends
  nothing to a video published more than seven days ago (`target_too_old`)
  or one it cannot see (`video_gone`). A request key is accepted once and
  kept in the event log; a repeated key returns what became of it.
- Instagram post metrics add `totalInteractions` for every post type and, for
  reels, `igReelsAvgWatchTimeMs` and `igReelsVideoViewTotalTimeMs` (watch
  time, assumed in milliseconds: Meta's reference names no unit): `GET /<IG_MEDIA_ID>/insights` asks for
  `total_interactions` and, on reels, `ig_reels_avg_watch_time` and
  `ig_reels_video_view_total_time`. A metric Meta omits is reported
  unavailable without affecting the others.
- `pnpm demo` ([docs/demo.md](docs/demo.md)): a walkthrough with fictional
  tenants, a simulated platform and a throwaway PostgreSQL database, through
  the real API, queue, reconcile, webhooks and key rotation. Its output is
  committed as `docs/demo/transcript.txt` and checked by a database test.
- Documentation: [architecture](docs/architecture.md) (components, the job
  state machine, retries, uncertain outcomes, rate limits),
  [security model](docs/security.md), [known limitations](docs/limitations.md),
  and an OpenAPI 3.1 document of every route, [docs/openapi.json](docs/openapi.json),
  generated from the request schemas the server validates with (`pnpm openapi`;
  a test fails when it is out of date). The browser runner and QR-linked
  WhatsApp are labelled experimental and unofficial. `SECURITY.txt` is now
  `SECURITY.md`.
- `pnpm keys status` and `pnpm keys reseal`
  ([docs/deploy.md](docs/deploy.md#rotating-the-token-key)): the number of
  sealed values each token key holds, and a reseal of every channel token,
  webhook secret and linked-device session under the active key. Before, a
  new active key sealed only what was written after it, so a retired key
  could never be removed while long-lived tokens still used it.
- Disabling a WhatsApp account linked by QR code now deletes its sealed
  session in the same transaction as the rest of the channel. Before, the
  session was deleted only by the unlink after the commit, so an engine that
  stopped in between kept a disabled channel's login. The hourly retention
  pass also deletes any session a disabled channel still holds
  (`whatsappLinkKeys` in its report).
- Post formats ([docs/api.md](docs/api.md#post-formats)): a channel's
  `settings.format` picks the kind of post, and the channel list gives each
  kind's `formats`. Instagram `feed`, `carousel` (images and videos mixed),
  `reel` and `story`; Facebook `post`, `video`, `reel` and `story` (photo or
  video); YouTube `video` and `short`; `thread` on X and Threads (the content
  split on `---` lines, 2 to 25 posts, each within the length) and TikTok's
  `photo` mode (1 to 35 images) through the browser runner; `post`, `pin`
  and `post` on LinkedIn, Pinterest and Reddit. Without a format nothing
  changes. A story publishes no text, so its content may be empty
  (`content_required` elsewhere); a post takes up to 35 media. Stories'
  numbers are read for their 24 hours and then kept; Facebook videos and
  reels read theirs from `video_insights`; reconcile finds stories (by their
  time, within 30 minutes of the attempt; a day on, a person decides),
  videos and reels on their own lists. Facebook videos need `PUBLIC_MEDIA_URL`. No
  migration. The browser runner's thread and photo steps are not yet proven
  on the live sites. Deploy order: release the runner before the engine. The
  engine sends a thread or photo post as the action's own `format` field,
  which an older runner refuses (`runner_rejected`) rather than posting a
  thread as one post ([docs/deploy.md](docs/deploy.md#browser-runner)).
- A first comment ([docs/api.md](docs/api.md#first-comment)):
  `settings.firstComment` on Instagram and Facebook posts, videos and reels is
  commented as the account right after publishing, at most once, and its
  outcome is on the job's receipt (`receipt.firstComment`: `pending`,
  `sending`, `posted` or `failed` with a `code`). It never fails or retries
  the post. A video's comment waits two minutes while Meta processes it, and
  a "not ready" refusal in its first quarter hour is tried again; a refused
  token marks the channel `needs_reauth`.
- A 5xx answer to a YouTube reply or a video's upload is uncertain even when it names a rate limit, instead of being sent again.
- Any network failure of a write to Meta is now `uncertain`, not retried, and a Facebook or Instagram reply is never sent after its deadline (`too_late`).
- YouTube's daily read share is kept in the database
  ([docs/api.md](docs/api.md#youtubes-daily-read-share), migration `0037`):
  every request to Google reserves its units per Pacific day first and is
  sent only once the reservation has committed, so a restart no longer
  refills the 2,500 units. Reads that were not counted before (the second
  read of a reconcile and of an account's activity, a manual reconcile,
  channel discovery at connect) now are. A read past the share, or one whose
  reservation fails, is not sent. A reconcile route or connect that needs a
  refused read answers `429 rate_limited`, and an automatic reconcile keeps
  its look for after the reset. Replies (`comments.insert`) and thumbnails
  (`thumbnails.set`) take their 50 units each from the share; uploads stay in
  Google's own upload bucket. No reservation that takes units is made in the
  last 120 seconds of the Pacific day, no request whose units are reserved
  starts in them either (checked just before the send, so a process that
  stopped after its reservation cannot send into the next day), and every
  request to Google gives up after 30 seconds. A request that was never made
  (refused before the send) gives its units back, once; a failed read keeps its
  share units, because a replay can hide a sent request. The read of an upload
  session's status takes no units and makes no reservation. A `421` response can make the client send the same request again, not charged to the share: it is a budget, not a hard ceiling against transport replays.
  A YouTube reply, or a video upload whose
  session cannot say whether it finished, that failed anywhere in the network
  (a refused connection or a failed DNS lookup included) is now uncertain, as
  after a timeout, instead of being sent again.
  A connect that fails after its state was spent says to start the
  authorization again and that nothing was saved (`detail.restart: true`):
  `429 rate_limited` with `Retry-After` for the daily share or Google's own
  `quotaExceeded`, `409 connect_not_saved` otherwise, and an engine refusal
  with its own status and code (a provider app or secret gone since the
  start included). A connect whose channels were saved but could not be read
  back answers `503 connect_saved_reload` with `detail: {saved: true,
  restart: false}`, so the dashboard reloads its list instead of starting
  again; one whose commit got no answer (it failed, or the connection dropped
  during it) answers the same with `detail.saved: "unknown"`, and says to
  reload the list before connecting again, never that nothing was saved.
  `connect/finish` answers `saved`; a grant that names no channel (a
  Google account without a YouTube channel) still answers `200` with an
  empty list, now with `saved: false`. `Retry-After` after Google's
  `quotaExceeded` counts to the Pacific midnight the database gives, so the
  23- and 25-hour days are right, and is `1` once that midnight has passed.
  A post the share holds back (its thumbnail does not fit) waits as long as
  the database says is left until the share starts over (at least a
  minute), whatever the engine's clock says, or a minute when the database
  says the reset has passed; the wait does not count against its attempts
  but counts toward a cap of 10 waits per post (migration `0038`,
  `jobs.share_deferrals`), and when the next try would come after its last
  start the refusal counts and it fails at once. A reply the share refuses
  counts it as one of its three tries, with the usual backoff. A refusal by
  Google still counts. A reply's last start is now 15 seconds before its
  hour, not a minute: a retry whose backoff passes it goes there, one
  refused at or after it with a try left is queued again at once, and it
  fails as `too_late` only once the hour has passed. None is sent after the
  hour: YouTube's adapter checks the deadline again after its quota
  reservation, just before the request, and gives the request no longer
  than the time left (at most 30 seconds). A renewal the provider refuses no longer
  marks a channel `needs_reauth` when it was connected again meanwhile, and
  a renewal and a reconnect lock the channel row before the credential's, so
  neither can deadlock the other. A token refresh no longer holds a database connection
  while it asks the provider, and an automatic reconcile pass leaves a
  platform whose daily share is spent out, so other platforms' due jobs are
  reached. The runtime role gets no `DELETE` on `youtube_quota_days`.

- Engine metrics for AI calls
  ([docs/api.md](docs/api.md#engine-metrics), migration `0036`): each
  decision, drafting and revision call's duration, outcome and error, the
  decision's reported cost and the drafting API's tokens are kept on the rows
  the answer already writes (the item's decision and draft, and the
  revision's `draft.revised` event), and `GET /v1/engine/metrics` adds the
  last 24 hours' calls, failures, tokens, cost and median and 95th percentile
  duration. A decision reply that could not be used now keeps its cost. A
  revision whose model call fails writes no event, as before, so revision
  failures are not in these figures; the `502` answer and the logs show them.

- The per-channel daily limit counts each organization's own day:
  `PUT /v1/tenants/:org/publishing` takes an optional IANA `timeZone`, and the
  publishing settings answer it ([docs/api.md](docs/api.md), migration
  `0035`). Europe/Rome until one is set, so nothing changes by itself. The zone
  cannot change while jobs are queued, running or uncertain
  (`409 time_zone_has_queued_jobs`).

- Engine metrics ([docs/api.md](docs/api.md#engine-metrics)):
  `GET /v1/engine/metrics`, behind the service token, answers Prometheus
  text with publishing jobs by channel kind and state, the age of the oldest
  due queued job, uncertain jobs, replies and messages by state, channels by
  platform and status, access that has expired or runs out within seven
  days, and webhook deliveries by state. No name, ID or content is in a
  label. `/v1/tenants/:org/metrics` is unchanged. The oldest due job is found
  by the query `/readyz` uses too.

- WhatsApp accounts linked by QR code, the way WhatsApp Web is
  ([ADR 0007](docs/adr/0007-whatsapp-linked-devices.md), channel kind
  `whatsapp_linked`, migration `0034`): one-to-one chats from the link
  onward reach the inbox, answers are sent from the account, and a reply
  written on the phone holds back the automatic one. The session is sealed
  in the database. No configuration needed. It uses an unofficial protocol
  (Baileys), so WhatsApp may ban an account that uses it.

- Node 24 LTS (24.24.0) instead of 22, whose support ends in April 2027:
  the engine image and the browser runner's build stage run on
  `node:24.24.0-alpine` (pinned by digest), CI installs Node 24.24.0 with
  setup-node instead of the runner's default Node 22, `engines` asks for
  Node 24 and `@types/node` follows it (24.19.4). The runner's Playwright
  image already shipped Node 24. Renovate keeps Node and its types on 24.x.

- Retention heartbeat ([docs/deploy.md](docs/deploy.md#retention)):
  `/readyz` reports `retention` (`ok`, `failing`, `stale` after three hours
  without a completed pass, `off` without a worker) and
  `retentionLastSucceededAt`. It changes neither `publishing` nor
  readiness. Settled jobs are deleted oldest first, on a new partial index
  (`jobs_settled_publish`, migration `0033`).

- Database timeouts by role (migration `0032`, [docs/deploy.md](docs/deploy.md#database-timeouts)).
  The runtime role, and the backup role, get the database's defaults: a
  statement 30 s, a lock wait 5 s, a transaction idle 60 s; the migrator
  has no statement limit and the same 5 s lock wait, so a migration queued
  behind traffic fails and rolls back instead of holding it. The migration
  sets them as the migrator, which owns the database: no superuser step.
  The pool no longer sends its own 60 s and 2-minute limits
  (`DATABASE_STATEMENT_TIMEOUT_MS` and `DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS`
  now default to the database's). Erasing a tenant, disabling a channel and
  the retention pass raise the statement limit to 5 minutes for their
  transaction, and a token renewal waits up to 30 s behind a concurrent one.
  A request that hits a limit answers `503 database_busy` with
  `Retry-After` instead of `500`; error logs carry the `sqlState`. A
  transaction the server ends while it is idle no longer ends the process.
  The retention pass's unbatched deletes now commit together.
- Engine drafts say when the item they answer arrived: `receivedAt` and
  `receivedAtSource` in the draft outbox and on the `draft.created` event.
  `receivedAt` is the platform's own time for the DM or comment
  (`platform`), or when the engine first read it (`fetched`) when the
  platform's time is later than that. It lets the control plane measure
  draft visibility from the message instead of from the draft. Migration
  `0031` adds the nullable `inbound_drafts.received_at` and
  `received_at_source` columns (safe with the previous version running);
  drafts made before it have both null. Additive: a control plane that
  ignores the fields is unaffected.
- CI runs on push only, not again for the pull request: a branch's push run
  already checks the PR's head, and the doubled runs (each Renovate PR ran
  CI twice) loaded the shared runners.
- Dependency updates proposed by a Renovate bot as pull requests into `dev`
  (`renovate.json`): grouped npm minor and patch updates, container images
  and CI actions, majors on their own, nothing merged automatically.
- The daily token check no longer asks again every pass when the platform
  answers with a definite refusal of its read (an HTTP 4xx it does not mark
  as transient, such as Meta's code 100 for an account the token can no
  longer see): the channel waits for the next daily check, stays as it is,
  and the log line names the status and codes instead of the message.
- Links in a draft checked against the brand's own before it can go out
  automatically. Every link in a draft (`http(s)` URLs, bare hosts and
  `www.` forms, `mailto:` and `tel:` links, other clickable schemes) must be
  on the tenant's new `allowedLinkDomains` answering setting (with
  subdomains), linked from its answering context, or the channel's own
  platform; `tel:` numbers must be in the new `allowedPhoneNumbers` or the
  context; shortened links and other schemes never pass. A cleared draft
  that fails is `review` with the new decision reason `guard_foreign_link`;
  automatic submissions and the worker's check when a send is due refuse
  it with `409 guard_foreign_link` (`detail.hosts`) or cancel it with that
  code. Learned answers reused automatically are checked the same way. The
  refused hosts (host only, at most 20) are stored on the draft and served
  as `draft.foreignLinkHosts` in the outbox; `draft.created` carries their
  number. Migration `0030` adds the nullable `inbound_drafts.foreign_link_hosts`
  column (safe with the previous version running). Both settings are
  optional: the control plane should send them only to an engine that has
  this release, since unknown settings fields are refused.
- Warnings before a channel's access runs out. Each channel now has
  `access: {expiresAt, dataAccessExpiresAt, state, checkedAt}` in the
  channel list: when its token ends (a Meta user token's 60 days, as on
  WhatsApp numbers connected with a user token; a Google refresh token
  Google gives an end with `refresh_token_expires_in`), when Meta's 90-day
  data access ends, and `state` `ok`, `expiring` (within 14 days),
  `expired` or `unknown` (not learned yet). The engine learns them at
  connect, at a renewal that tells, and at the daily token check, which on
  Meta and WhatsApp now also calls `debug_token` (one more call from the
  shared read budget). An hourly database-only pass moves states with the
  clock. Each change of state records `channel.access_changed`, sends the
  new control plane event `channels.changed` (also sent when a channel's
  status changes) and the new webhook event `channel.access.changed`. An
  expired channel fails fast: submissions get `409 channel_access_expired`,
  due jobs, replies and messages fail with that code without a platform
  call, restore answers `channel_access_expired`, and its metrics, comment
  and conversation reads are skipped until a new login. Migration `0029`
  adds four nullable or defaulted `channels` columns and widens the
  `control_events` and `webhooks` type checks (safe with the previous
  version running).
- Instagram's publishing limit (100 API posts per account in a moving 24
  hours, a carousel counting as one) checked before a post is queued: a
  submission that would take any 24-hour window of the account over it,
  counted from the engine's own jobs on every channel of that account, is
  `409 instagram_publishing_limit` with the window's `nextFreeAt`. Right
  before publishing, one read of the account's `content_publishing_limit`
  fails a full account's job with the same code, without sending; a read
  that fails does not hold the post back.

- Erasure of one tenant on the control plane's request: `DELETE
  /v1/tenants/:org` with `{ "confirm": "<org>" }` deletes, in one
  transaction, every row the engine holds for the organization (channels
  and sealed credentials, browser accounts and sealed logins, jobs,
  attempts, statistics, comments, replies, conversations and messages, AI
  drafts, learned answers, answering settings, webhooks and deliveries,
  control events, media with their bytes, pause and limits, the provider
  apps it owns, its events) and answers the rows deleted per table. It is
  refused with `409 tenant_busy` and the counts while a job is queued,
  running or uncertain, or a reply or message is queued, sending or
  uncertain, Portal's rule for deleting an organization. Erasing an unknown
  or erased tenant answers `200` with zero rows. The runner gets `DELETE
  /v1/accounts/:id`, which drops an account's actions and deletes its
  browser profile; the engine asks it right after the erasure and, while
  the runner cannot, keeps asking from the hourly retention pass. Migration
  `0028` adds the `runner_profile_removals` queue (a new table, safe with
  the previous version running) and the `erase_tenant_events` database
  function, since the event log stays append-only for the runtime role.
- Retention and a media quota. The hourly retention pass now deletes media
  no job names 7 days after the upload (`MEDIA_UNUSED_RETENTION_HOURS`,
  168) and media whose jobs are all settled 30 days after the latest
  `publishAt` (`MEDIA_RETENTION_DAYS`); media of an open job are kept.
  Settled jobs with their attempts go 400 days after `publishAt`
  (`JOBS_RETENTION_DAYS`) and events after 400 days
  (`EVENTS_RETENTION_DAYS`, at least 90), through a new `purge_events`
  database function (migration `0027`), since the event log stays
  append-only for the runtime role. Deletes run in batches. Each tenant may
  store `MEDIA_QUOTA_BYTES` of media (default 20 GiB); an upload over it is
  `413 storage_quota_exceeded`. A submission locks the media it names, so
  retention never deletes a file a new job is taking. Every retention
  period is listed in docs/deploy.md.
- Uncertain publish jobs are reconciled by the worker, as replies and
  messages already were. Once the propagation window after the last
  attempt has passed, a pass every minute (ten jobs at most, from the
  shared read budget) runs the reconcile route's logic: a clear `published`
  or `not_found` settles the job with the usual events and outcome; an
  ambiguous answer or a failed read stays `uncertain` (event
  `job.reconcile_undecided`) and is looked at again after 15 minutes, 1, 6
  and 24 hours, then left to a person. Migration `0026` adds
  `jobs.auto_reconcile_count` and `jobs.auto_reconcile_at` (nullable or
  defaulted, safe with the previous version running) and a partial index on
  uncertain jobs.
- Database connections hold up: an idle connection that fails (a database
  restart, a network drop) is logged and replaced instead of ending the
  process, and an uncaught exception is logged and shuts the engine down
  gracefully (publishes in flight finish) with exit status 1. Runtime
  connections start with `statement_timeout` (60 s) and
  `idle_in_transaction_session_timeout` (2 minutes); a media upload raises
  its own idle limit to its request timeout. New optional variables
  `DATABASE_POOL_MAX` (default 10), `DATABASE_STATEMENT_TIMEOUT_MS`,
  `DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS` and `ENGINE_LOCK_WAIT_MS`.
- One engine per database, enforced: the engine takes a session advisory
  lock at start on a connection of its own. A second engine waits up to
  `ENGINE_LOCK_WAIT_MS` (default 2 minutes) for it, then exits with status
  1; an engine whose lock connection fails stops. ADR 0003 no longer says
  several processes may share the database.
- Automatic sends are checked again when they are due. A reply or DM
  approved with `approvedVia: "automation"` passes the state-dependent
  guards once more when the worker claims it, under the settings lock:
  automatic answering, `drafts` or the kind switched off since the
  submission, a lower `riskThreshold`, `learning` off or the learned answer
  changed, or the draft gone or superseded cancels it (`cancelled`, with
  `errorCode` `guard_settings`, `guard_decision`, `guard_draft` or
  `guard_superseded`) instead of sending. A person's approval is unchanged.
- `zod` 4.6.7 (GHSA-mrhx-c7xc-m3w5), `drizzle-orm` 0.45.4 and `pg` 8.23.1.
  CI runs `pnpm audit --prod --audit-level=high` before the other checks.
- A caption per channel. Each entry of `POST /v1/jobs`'s `channels` may
  carry its own `content`, which replaces the post's on that channel; the
  job stores it and its check hash covers it (no migration: the job's
  payload already holds its text). Without it nothing changes.
- Post text is counted the way each platform counts it: X by its weighted
  length (every link 23, emoji and CJK 2), YouTube descriptions in UTF-8
  bytes, other kinds in code points (previously UTF-16 units, so emoji
  counted double). YouTube titles count code points too. The channel list
  gives each channel's `lengthUnit`, and `titleMaxLength` for YouTube (100),
  Pinterest (100) and Reddit (300); `content_too_long` names the channel,
  the length, the limit and the unit in `detail`.
- Learned answers. A reply or DM a person approved (not an automatic send),
  once the platform confirms it, is learned per channel and kind: the
  person's text, redacted (no addresses, links or phone numbers) and
  normalised, with the reply as sent, whether the person edited the draft,
  and a use count (migration `0025`, table `learned_answers`, plus nullable
  `inbound_drafts.learned_answer_id` and `learned_similarity`). A later item
  with the same text, or a similar one (trigram Jaccard at or above
  `learningSimilarity`, default 0.85), is decided `learned_answer` after the
  cases: only the risk is asked, and `auto` still needs a risk strictly
  below the threshold. The same text reuses the approved reply word for
  word unless it names the person it first answered; otherwise the drafting
  model adapts it. `guard_decision` also refuses an automatic send of a
  learned draft once learning is off or the answer changed. New answering
  settings `learning` (default `true`) and `learningSimilarity` (0.7 to 1);
  the outbox's decisions carry `learnedAnswerId` and `learnedSimilarity`.
  `GET`, `PATCH` and `DELETE /v1/tenants/:org/learned-answers` list, edit
  and forget them. Learned texts are kept 180 days after the item they came
  from, and go with a disabled channel.
- Reconcile finds a post whose caption Meta changed: captions are compared
  normalised (NFKC, without emoji variation selectors and zero-width
  characters, whitespace collapsed), and when none matches whole, the first
  60 characters of a caption of at least 20 match a post made within 30
  minutes of the attempt. On Facebook, posts the Page hid (or made with
  `unpublished`) are looked for in the feed with `include_hidden` when the
  published posts have no match.
- Facebook photos are not uploaded again on each retry: an attempt keeps
  the unpublished photo IDs it uploaded (migration `0024`, a nullable
  `attempts.uploads`), and a retry within six hours attaches them again
  after checking each still exists.
- Longer Graph timeouts for what Meta answers slowly: 3 minutes for photo
  uploads and Instagram containers, 2 minutes for the feed post and
  `media_publish` (20 seconds otherwise). docs/deploy.md gives a matching
  shutdown grace.
- Posts a pause cancelled can be brought back: `POST /v1/jobs/restore`
  `{organizationId, postId, revision}` queues again the revision's jobs
  that were cancelled when they came due during a pause (`lastError`
  `paused`), once publishing is no longer paused for their channel, and
  answers per job `restored`, `paused`, `too_late` (more than 59 minutes
  past `publishAt`), `channel_inactive`, `daily_limit` or
  `not_cancelled_by_pause`. Each restore records `job.restored` and sends
  `jobs.changed`.
- Videos checked on submit: an MP4's `moov` box is read as the upload
  arrives (`mvhd` duration, the video track's display size after rotation
  and its codec, the sound track's codec), stored on `media` (migration
  `0023`, nullable `duration_ms`, `video_codec`, `audio_codec`) and
  returned by the upload. Submit refuses an Instagram reel that is not
  H.264 or HEVC with AAC, shorter than 3 seconds, longer than 15 minutes or
  over 300 MB, and a YouTube video without a video track, in an uncommon
  codec or over 12 hours, with `video_too_large`, `video_too_short`,
  `video_too_long` or `unsupported_codec`. Videos stored before are checked
  for size only.
- Rate limits: the Graph client reads Meta's `X-App-Usage` and
  `X-Business-Use-Case-Usage` headers on every answer. A background read
  (post and account numbers, comments, account activity) that sees any
  figure at 90% or more, or a time to regain access, keeps its result and
  pauses the channel (the whole app for the app's own figures) for Meta's
  estimate or 15 minutes, before Meta starts refusing. A refused read pauses
  until `estimated_time_to_regain_access` when Meta gives it. A rate-limited
  publish is retried when the limit lifts (`retryAt`), and any retry is
  scheduled no later than 59 minutes past `publishAt`, as a last try instead
  of failing `too_late`. A job whose channel is paused for a rate limit is
  not started until the pause ends (`notBefore` moves, event `job.deferred`),
  unless that is more than 59 minutes past `publishAt`: then it is tried.
- A missing permission for one action no longer marks the whole channel as
  needing a new login: Meta's codes 10 and 200-299 and YouTube's
  `insufficientPermissions`, `forbidden` and `youtubeSignupRequired` fail the
  job as `permission_missing`; only an invalid token (Meta 190 or 102,
  Google 401 or `authError`) is `auth` with a new login.
- Instagram's failed media download (subcodes 2207003, 2207020, 2207052, on
  the container request or its status) is retried as `media_download_failed`
  instead of failing for good. A post with media for Instagram or a browser
  channel is refused at submit (`public_media_unavailable`) when
  `PUBLIC_MEDIA_URL` is not set, and the engine says at start when the
  address is unset or does not answer. A job whose platform this engine does
  not run (a browser channel without `RUNNER_URL`) fails as
  `platform_unavailable` instead of turning uncertain.
- Worker lanes: each job gets a lane at submit (`standard`, `video` for any
  MP4, `browser` for browser channels; migration `0022` adds `jobs.lane` and
  sets it for queued and running jobs), and each lane has its own slots
  (`WORKER_CONCURRENCY` for standard posts, `WORKER_VIDEO_SLOTS` and
  `WORKER_BROWSER_SLOTS`, default 1 each), so a few reels or a browser
  session cannot hold photo posts past the one-hour lateness limit.
- Revoked logins found before a post is due: a daily token check reads each
  connected OAuth channel once (`checkCredential`: the Page or account ID on
  Meta, `/me` on Instagram's login, the number on WhatsApp, `channels.list`
  on YouTube) from the shared read budget, and a refused token marks the
  channel `needs_reauth` (`token_check_refused`), which sends
  `channel.status.changed`. Channels keep `tokenCheckedAt` (migration `0021`,
  a nullable column). The background readers (post and account metrics,
  comments, account activity, conversations) mark the channel the same way
  (`read_refused`) when Meta answers OAuthException 190 or 102, or Google 401;
  a missing permission does not.
- Deploy-safe publishing: attempts record `sentAt`, when the request that can
  make the post visible went out (migration `0020`, a nullable column).
  Adapters call `beforeVisible` right before it; a closed attempt sends
  nothing. A stopping engine waits `SHUTDOWN_GRACE_MS` (default 25 s), and
  half way queues again the jobs whose attempts had not sent; a dead
  engine's unsent attempts are queued again by the sweeper instead of turning
  `uncertain`. Interrupted attempts do not count against a job's tries.
  docs/deploy.md gives the stop timeout to set.
- A person settles an uncertain job: `POST /v1/jobs/:id/resolve` with
  `published` (and the platform ID) or `not_published`, recorded with who
  decided; receipts may be `settledBy: operator`.
- Failures visible: failed attempts are logged at `warn`, uncertain ones at
  `error`, claim-time failures (`too_late`, `channel_inactive`) at `warn`; a
  `jobs.changed` control event after any job state change; webhooks
  `post.uncertain` and `post.cancelled`; `/readyz` reports `publishing`
  (`ok`, `stalled`, `late`, `off`), the worker's last pass and the oldest due
  job, and `answering` (`failing` after two failed AI calls in an hour with
  none drafted).

- Risk gate for automatic answers ([ADR 0004](docs/adr/0004-engine-drafts-replies.md#amendment-risk-gate)):
  the decision request also asks `risk` (`low`, `medium`, `high`) in the
  same call, or alone for `never` and `always` cases and without a policy.
  The risk score is `round(100 × (0.5 × p(medium) + p(high)))`. `auto` now
  needs a score strictly below the new setting `riskThreshold` (0 to 100,
  default 30), on every path; otherwise `review` with
  `risk_above_threshold`. An unknown risk never clears, so an `always`
  case without `LIQUID_API_KEY` goes to a person. Decisions keep `risk`
  and `riskThreshold` (migration `0019`, nullable columns) and carry them
  in the outbox and the `draft.created` event; `guard_decision` refuses an
  automatic send whose stored risk is missing or at or above its stored
  threshold, or the current one when lower.

- WhatsApp fixes from the staging test: a connect now fails with a code that
  says why instead of connecting nothing silently: `no_whatsapp_account`
  (the grant names no business account, as with a Login for Business
  configuration that issues a system-user token: it must issue a user
  access token), `no_whatsapp_number`, or `whatsapp_subscription_failed`
  (Meta refused the webhook subscription; Meta's code in `detail`), on the
  OAuth path as on the manual one. ADR 0006 and the deploy notes now say the
  configuration must issue a user access token.
- Outgoing messages keep `errorDetail`: the platform's code, subcode and a
  short message with phone numbers, emails and links removed (migration
  `0018`, a nullable column); failed attempts are logged at `warn` with it.
  WhatsApp maps 133010 to `account_not_registered`, 131031 and 368 to
  `account_locked` and 131042 to `payment_required`, for sends and failed
  statuses.
- Drafts keep one form of address throughout, the person's (tu, Lei or
  voi), in direct messages and comments.

- WhatsApp business numbers as message-only channels ([ADR
  0006](docs/adr/0006-whatsapp-numbers.md)): platform `whatsapp`, kind
  `whatsapp_number`, messaging platform `whatsapp`. Login for Business
  connects every number of the granted business accounts and subscribes the
  app; `POST /v1/tenants/:org/whatsapp/numbers` connects one number with an
  operator's token. `POST /v1/whatsapp/notifications` takes Meta's webhook
  body and signature from the dashboard, checks the signature with the
  channel's own app, and stores messages once (by `wamid`). Sends carry the
  outgoing ID in `biz_opaque_callback_data`, are stored in the conversation,
  mark the person's message read, and follow Meta's statuses
  (`deliveryStatus`, `deliveryErrorCode` and `deliveryUpdatedAt` on outgoing
  messages); a status that names an uncertain send settles it. Received
  media are read from Meta on request
  (`GET …/messages/:message/attachments/:index`). Outside the 24-hour window
  `outside_window` carries `templateRequired: true`; templates are not sent.
  Conversations gain `participant.phone` on WhatsApp. Migration `0017`
  widens the platform, kind and messaging-platform checks and adds
  `channels.parent_external_id` and four nullable columns to
  `outgoing_messages`. No new configuration.
- Drafts of direct messages (Messenger, Instagram, WhatsApp) follow a chat
  style: the answer first, one to three short sentences, no greeting or
  sign-off unless the person's greeting calls for one, no filler or restated
  question, plain text, one clear next step. Comment replies keep their
  style.

- Rename wave 4, the complete cut of the old names.
  - Migrations no longer name a database or a role. Every grant goes to the
    roles named by the database settings `openagency.migrator_role`,
    `openagency.runtime_role` and the optional `openagency.backup_role`, which
    the operator sets once per database (`ALTER DATABASE … SET`); a migration
    fails with the setting's name when one is missing or names a role that
    does not exist, and refuses to run as any role but the migrator. The
    historical migrations were edited to match, `0016` included (it copied the
    grants of `conversations`). Databases that already ran them are unaffected:
    drizzle applies a migration by its journal timestamp and never re-reads an
    applied file. The suite's own names are now `openagency_social[_<env>]`
    with `social_{migrator,runtime,backup}[_<env>]` ([docs/deploy.md](docs/deploy.md#database)).
  - The browser vault opens only logins sealed under `openagency-social-vault
    v1:<account>`; the previous vault label fallback and `vault reseal` are
    gone. Run `vault reseal` with the previous version before deploying this
    one, or store the logins again with `vault put`.
  - The runner's data directory defaults to `/var/lib/openagency-social-runner`
    with no fallback to the old directory.
  - The database tests read only `SOCIAL_TEST_POSTGRES_URL`, no longer remove
    containers with the old `banditore-test` label, and create a backup role to
    check its grants; a new suite checks the settings from a fresh database.
  - The brand files (`docs/brand/social-*`) carry the OpenAgency Social
    wordmark.
- The browser vault's HKDF info label is now `openagency-social-vault
  v1:<account>` (the previous label was agency-specific). Logins are always sealed
  under the new label; the runner opens either, trying the new one first, and
  fails as before when neither authenticates. The stored format and the
  associated data are unchanged. New `vault reseal [--dry-run] [--batch-size
  n]` re-seals stored logins still under the old label, in small
  transactions, and is idempotent; run it once this version is deployed,
  staging first ([docs/deploy.md](docs/deploy.md)). Release the runner before
  the engine: an older runner cannot open logins sealed under the new label.
- Rename wave 3a, names read by other systems (the receiving side accepts both
  names; nothing the engine sends changes): the CI database variable is now
  `SOCIAL_TEST_POSTGRES_URL` (workflow, README and CONTRIBUTING; the test
  fixture still falls back to `BANDITORE_TEST_POSTGRES_URL`), and the runner's
  default `RUNNER_DATA_DIR` is `/var/lib/openagency-social-runner`. While
  `RUNNER_DATA_DIR` is unset and the previous default directory
  exists but the new one does not, the runner keeps using the old directory and
  logs it once, so an existing runner keeps its data. The old directory
  fallback and the old variable name are dropped in wave 3c.
- Rename wave 3b, senders switch to the new names. Events to the control plane
  are sent with `x-openagency-event-id`, `x-openagency-timestamp` and
  `x-openagency-signature`, signed with the key derived from the salt
  `openagency-engine-events-v1` (info `social` and the `v1=<hex>` HMAC format
  are unchanged), and media URLs are signed with the HKDF info
  `openagency-social media-url v1`. Merge only after the control plane (Portal)
  accepts these names in production: it refuses them until then. The pinned
  test vectors (events key and signature, media signature) were recomputed.
- Renamed the remaining Banditore names: repository links
  (`github.com/LucianoNeryDev/openagency-social`), the `package.json`
  `repository` URL, the brand files (`docs/brand/social-*`) and the database
  test container label (`social-test=postgres`; the fixture's cleanup also
  removes containers that still carry the old `banditore-test` label).
  Environment variables (`BANDITORE_TEST_POSTGRES_URL`), headers, signing
  contexts, migrations and database names are unchanged.
- Renamed the project from Banditore to OpenAgency Social, the social engine of
  OpenAgency (formerly Comune); the control plane, Palazzo, is now OpenAgency
  Portal. Only names in prose, image labels and the npm package name
  (`openagency-social`) changed, and webhooks now send the user agent
  `OpenAgency-Social-Webhooks/1`. Webhook payloads and event types, the
  `x-comune-*` event headers and the signing key derivation, environment
  variables, database names and job types are unchanged.
- Renamed the project to Banditore.
- AI answers: per-tenant answering settings (`PUT /v1/tenants/:org/answering`);
  a worker step that decides every new DM and comment (full, draft or none,
  with Liquid AI's System One) and drafts an answer with Claude; a draft
  outbox for the control plane; automatic sends of engine drafts through the
  reply and message routes (`approvedVia: "automation"`, `draftId`) behind
  `guard_*` checks; and `POST /v1/tenants/:org/drafts/revise`. Optional
  `ANTHROPIC_API_KEY` and `LIQUID_API_KEY`.
- Signed events to the control plane (`drafts.available`, `messages.changed`,
  `replies.changed`) when `CONTROL_PLANE_EVENTS_URL` is set.
- Replies and outgoing messages report `approvedVia` and `draftId`.

## 0.1.0 — 2026-11-13

First public release.

- Publishing to Facebook Pages, Instagram (through a Page or Instagram's own
  login) and YouTube through their APIs, with per-tenant provider apps.
- Publishing to TikTok, X, LinkedIn, Threads, Pinterest and Reddit through the
  browser runner, with sealed logins and noVNC takeover.
- Account and post statistics, comment reads and approved replies, direct
  messages on Facebook Pages and Instagram.
- Signed webhooks for posts, numbers, comments, profile edits, channel status,
  replies and messages.

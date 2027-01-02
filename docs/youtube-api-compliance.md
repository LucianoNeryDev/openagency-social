# YouTube API compliance (engine)

The engine keeps and returns YouTube data under the YouTube API Services
Developer Policies. Read from public primary sources on 2 Jan 2027; the
research record is `R175-report` on the assistant-team wiki.

## Rules that bind the engine

- **Raw YouTube data only** (DP §III.E.4.h,
  https://developers.google.com/youtube/terms/developer-policies, read 2 Jan
  2027; derived-metrics policy
  https://developers.google.com/youtube/terms/derived-metrics-policy). The
  engine stores and returns native fields as the APIs give them (views, likes,
  comments, shares, `estimatedMinutesWatched`, `averageViewDuration`,
  `averageViewPercentage`, `subscribersGained`). A YouTube engagement rate,
  channel median or any score built from YouTube numbers is derived and is
  not computed in the engine; daily rollups of a YouTube channel carry its raw
  views and follower count only and leave `engagements` null (likes + comments
  + shares would be our own sum); Portal hides the remaining derived figures
  (see `openagency-portal` `docs/youtube-api-compliance.md`).
- **No YouTube number added to other platforms or other client
  organizations** (DP §III.E.2.a and §III.E.4.h). Every stored row is keyed by
  `organizationId` and `channelId`; aggregations stay within one channel and
  organization (daily rollups are per channel, `src/rollups.ts`). Portal does
  the cross-platform display and keeps YouTube apart.
- **30-day re-check and deletion** (DP §III.E.4.b-d): every stored YouTube
  video is read again every week with the channel's own login (well inside
  the 30 days): authorization and that the video still exists; a missing
  video is removed (`src/post-history.ts`); totals unconfirmed for 30 days
  are deleted (`src/retention.ts`, `unconfirmedTotalsMs`). A channel whose
  grant Google refused (`needs_reauth`) and whose readings have not succeeded
  for 30 days loses all its stored YouTube readings on the next retention
  pass: metric rows, samples, day numbers, rollups, account numbers and
  activity (`expireYoutube`); its posts, titles and receipts stay, except
  unanswered outside posts taken from the platform (`origin = 'platform'`),
  whose rows go with their API titles. A video confirmed deleted on the
  platform loses its metric rows, samples and day numbers at once
  (`src/post-deletion.ts` `settleDeleted`). A video's title and numbers are
  refreshed on the same pass.
- **Revocation and purge** (DP §III.D.4, §III.E.4.g): disconnecting a
  channel in the engine deletes its credential, comments, messages, import
  and totals in one transaction (`src/channels.ts` `disableChannel`) and
  revokes the Google grant at `https://oauth2.googleapis.com/revoke`
  immediately (`src/platforms/youtube/adapter.ts` `revoke`), revoking the
  refresh token so the access token goes with it. A token Google already
  forgot (`invalid_token`) counts as revoked; another failure is logged and
  recorded as the `channel.revoke_failed` event without undoing the
  disconnect. Remaining metric rows, samples, day numbers, rollups, account
  numbers and activity of a disabled channel are deleted by the next hourly
  retention pass (`expireYoutube`, well under 7 days); the posts stay. A
  grant revoked from the Google Account settings ends at the next refresh
  (`ReauthRequired`), and 30 days without a successful reading delete the
  same rows.

## Sources (read 2 Jan 2027)

- Developer Policies: https://developers.google.com/youtube/terms/developer-policies
- Derived-metrics policy: https://developers.google.com/youtube/terms/derived-metrics-policy
- Developer Policies Guide: https://developers.google.com/youtube/terms/developer-policies-guide
- API Services User Data Policy: https://developers.google.com/terms/api-services-user-data-policy
- Revoking a token: https://developers.google.com/identity/protocols/oauth2/web-server#tokenrevoke

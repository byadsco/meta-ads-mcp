# Meta creative ground truth (Marketing API v26.0)

What Meta actually accepts when creating and changing ad creatives, measured against a live ad account on 2026-10-26. Every object was created PAUSED, never activated, and deleted afterwards. IDs and copy below are synthetic.

Use this when building or changing creative tools: the public docs omit several of these rules.

## Several texts in one ad (Ads Manager "text options")

Ads Manager stores several primary texts, headlines and descriptions like this, on a regular ad set (`is_dynamic_creative: false`):

```json
{
  "object_story_spec": {
    "page_id": "<page_id>",
    "instagram_user_id": "<ig_user_id>",
    "link_data": {
      "link": "https://example.com/",
      "image_hash": "<image_hash>",
      "call_to_action": { "type": "LEARN_MORE", "value": { "link": "https://example.com/" } }
    }
  },
  "asset_feed_spec": {
    "bodies": [{ "text": "Primary text one" }, { "text": "Primary text two" }],
    "titles": [{ "text": "Headline one" }, { "text": "Headline two" }],
    "descriptions": [{ "text": "Description one" }],
    "optimization_type": "DEGREES_OF_FREEDOM"
  }
}
```

- `DEGREES_OF_FREEDOM` is not in the public `optimization_type` list, but Meta accepts it from the API for image (`link_data`) and video (`video_data` with `video_id`, `image_hash`, `call_to_action`) creatives.
- The copy lives only in `asset_feed_spec`; `object_story_spec` keeps page, Instagram account, media, link and button.
- A field with one option still goes in the feed as a one-item array, but at least one field must have two or more items: an all-singular feed is rejected (subcode 2446218). With one text of each kind, use plain `link_data.message/name/description`.
- Duplicate texts in one field are rejected (subcode 2446206).
- Titles are capped at 255 characters (subcode 2061005). Bodies of 2,200 characters, six bodies, and 256-character descriptions were accepted.
- The ad is accepted on a regular ad set, and `/{creative_id}/previews` renders it.

## Advantage+ creative features

- A creative created without `degrees_of_freedom_spec` reports every feature (84 of them) as `OPT_OUT`.
- An explicit `OPT_OUT` for the 23 features documented in "Advantage+ creative — get started" is accepted, and so is `contextual_multi_ads: { "enroll_status": "OPT_OUT" }` (multi-advertiser ads). Without it, the creative reports no `contextual_multi_ads` value.
- `standard_enhancements` is rejected in any form, `OPT_IN` or `OPT_OUT` (subcode 3858504). Real creatives built before the deprecation still carry it, so a tool that clones `degrees_of_freedom_spec` wholesale must drop that key first.

## The ad's post appears asynchronously

Right after an ad is created, its creative may report no `effective_object_story_id` or `effective_instagram_media_id` (ad status `IN_PROCESS`). They appear within minutes. Tools that need the post must wait or report it as pending.

## Keeping social proof (likes, comments, shares)

| Action | Facebook post | Instagram media |
| --- | --- | --- |
| New creative with `object_story_spec` | new | new |
| New creative with `object_story_id` = another ad's post | same | **new** |
| `object_story_id` + `source_instagram_media_id` together | rejected: ambiguous promoted object (subcode 1487929) | — |
| `source_instagram_media_id` = an ad's Instagram media | rejected: not an organic post (subcode 1815897) | — |
| `POST /{ad_id}/copies` without `creative_parameters` | **new** | **new** |
| New ad on the source ad's own creative (`creative_id`), in another ad set | same | same: the media belongs to the creative |
| Point the ad at another creative, then back at the original | original again | original again |
| "Route A": new creative with `object_story_id` + `asset_feed_spec` (new bodies) | same | new |
| "Route B": edit the post itself, then point ads that reuse the post back at their creatives | same | same |
| "Route B" for an ad whose creative created the post: back on a new creative reusing the post | same | **new** |

Route A:

- Accepted for posts from single-text and multi-text ads.
- The ad shows the new primary text on Facebook and Instagram. The Facebook headline stays the post's original headline, so route A only changes primary text.

Route B (editing the post):

- `POST /{post_id}` with `message` needs a Page access token (`pages_manage_posts`). A user token gets `(#200) Viewer does not have permission to edit content`.
- It fails with `(#100) Failed to edit object` while any ad uses the post. After every ad using it is pointed at another creative, the edit is accepted 40 to 50 seconds later, with one ad or with two on the same post.
- The other creative has to make its own post. In one run the ads waited on an exact copy of the original spec, and the edit never went through in three and a half minutes; the copy most likely got the same post. With a different text, the edit went through every time.
- Once the post is edited, an ad cannot go back to the creative that **created** the post (`object_story_spec`): `subcode 1815697`, "the post was edited after it was created, choose other content".
  - A creative that **reuses** the post (`object_story_id`) carries the ad again, with the same Facebook post and the same Instagram media.
  - An ad whose own creative created the post moves to a new creative reusing it: same Facebook post, new Instagram media.
- After the edit:
  - The post's `message` and the Instagram media's `caption` show the new text.
  - The creative's `body` shows it too.
  - Its `object_story_spec.message` keeps the old one.
- Headline and description cannot be edited. `name`, `description` and `call_to_action` are refused as top-level parameters and inside `link_edit[link_data]` ("Invalid keys … were found"); other `link_edit` shapes answer `requires exactly one key`.
- `/act_{id}/ads` cannot filter by `effective_object_story_id` (nor `creative.effective_object_story_id`, `creative.object_story_id`): finding the ads on a post means reading the account's ads.
- Deleting the temporary creative once its ads moved back: refused once (`subcode 3858800`, content used in ads), and accepted right away in two later runs, after the post edit went through.
- Ad posts report `is_published: false`, `status_type: "shared_story"`.
- Meta's reads can lag behind its own writes. In one run, an ad whose move back was reported as failed had in fact moved, and an ad created minutes earlier was missing from the `/act_{id}/ads` scan.

## Changing an ad's creative

- `POST /{ad_id}` with `creative={"creative_id": …}` keeps the ad's ID. Meta allows it at most once every 30 seconds per ad: a second change within that window fails with `(#613) Calls to this API have exceeded the concurrent request rate limit of 1 calls per 30 seconds`, and the ad keeps its previous creative.
- A creative read back with `asset_feed_spec` and `object_story_spec` (text options) can be resent as is to create a replacement: Meta accepted it, with a new post.
- A creative made by route A (`object_story_id` + text options, no spec) can go through route A again.

## Deleting a creative (measured 2026-11-19)

- `DELETE /{creative_id}` on a creative no ad uses answers `success: true`. The creative stays readable afterwards, as `status: "DELETED"`; it is not reported as missing.
- A second `DELETE` on an already deleted creative also answers `success: true`.
- A creative a PAUSED ad uses is refused: code 100, subcode 3858800, "cannot delete content that is in use … used in 1 ad. Delete or archive that ad and try again". The ad keeps the creative.
- Once the ad's campaign was deleted, the creative was deleted at the first try, a few seconds later.
- `GET /{id}?fields=effective_object_story_id` on an ad or a campaign answers `(#100) Tried accessing nonexisting field (effective_object_story_id)`, so that field tells a creative apart before a `DELETE`, which would remove whatever object the ID names.
- Meta appends a date and a hash to the name of a creative made through the API (`<name> 2026-11-19-<32 hex>`).

## Profile visit ads from an existing Instagram post (measured 2026-12-16)

- **The ad set.** One made in Ads Manager reads `destination_type: INSTAGRAM_PROFILE_AND_FACEBOOK_PAGE`, `optimization_goal: PROFILE_VISIT`, and `promoted_object` with `page_id` and `instagram_actor_id`.
- **Without the profile buttons.** A creative promoting an Instagram reel with no button was created, but the ad was refused with subcode 2061015, "the website URL field is required".
- **With both buttons.** `asset_feed_spec` held `call_to_actions` and `optimization_type: UNIFIED_PROFILE_VISIT_DESTINATION`:
  - `VIEW_INSTAGRAM_PROFILE` linked to `http://instagram.com/<username>`, with the `app_link` `instagram://user?username=<username>&userid=<ig_id>`;
  - `VISIT_PROFILE` linked to `http://fb.com/<page_id>`.

  The creative also had `source_instagram_media_id`, `object_id` (the Page), `instagram_user_id`, every Advantage+ feature `OPT_OUT` and the political mark. It was accepted, and a PAUSED ad in that ad set was created on it, in a campaign about social issues, elections or politics. The same creative inline in `POST /act_{id}/ads` was accepted too.
- **Reading it back.** The creative reads `call_to_action_type: VIEW_INSTAGRAM_PROFILE`, `object_type: VIDEO` (a reel) and `asset_feed_spec: { optimization_type: UNIFIED_PROFILE_VISIT_DESTINATION }`; the buttons are not returned.
- **The app link's user id.** `ig_id` on the Instagram account gives the user id the app link needs. A creative Ads Manager made for the same account uses that value.
- **Ads Manager's own creative.** For this ad set it held the buttons and no image or video; an ad on it was refused with 1772069, "an image is needed to show this ad on Instagram".
- Meta's documentation calls profile visit ads through the API a limited rollout and says special ad categories are not supported. Both held for this account and campaign anyway.

## Ads about social issues, elections or politics (measured 2026-12-16)

- **Where the mark goes.** On the creative: `authorization_category` on `POST /act_{id}/adcreatives`, or inside the inline `creative` of `POST /act_{id}/ads`. Sent as a field of the ad itself (as Meta's adgroup reference shows), it was ignored: the ad was created with its creative read back as `NONE`.
- **Values.** Meta takes `NONE`, `POLITICAL` and `POLITICAL_WITH_DIGITALLY_CREATED_MEDIA`; any other answers `(#100) authorization_category must be one of the following values`. Without it, the creative reads back `authorization_category: NONE`, or without the field.
- **It cannot be changed.** `POST /{creative_id}` with another value answers subcode 1815573 ("specify name, status or ad labels"), and the creative keeps its mark.
- **Ads Manager.** A creative made there with the box ticked reads back `authorization_category: POLITICAL` and `effective_authorization_category: POLITICAL`. No creative field names the "Paid for by" disclaimer.
- **Refusals.**
  - **2708042** "your ad account is not authorized to run ads about social issues, elections or politics for this Page" (code 100). It comes on the creative as soon as the mark is set, inline or not, and on the ad in a political campaign. A Page admin authorizes the ad account in the Page's settings.
  - **2446466** on `POST /ads` in a campaign with `ISSUES_ELECTIONS_POLITICS`, when its creative is not marked, once the Page's authorization is in place.
  - **2708008** "you have not been authorized to run ads about social issues, elections or politics" on ad set writes when the token's person has not confirmed their ID. It arrived inside the text of a subcode 2909035 ("special ad category errors").

## Copying a creative's destination and Advantage+ settings (measured 2026-11-19)

- A creative can report its shop setting as `destination_spec: { native_commerce_experience: { product_browsing: { enroll_status: "OPT_OUT", action_metadata: { type: "DEFAULT_OFF" } } } }`. Sent back on a new creative, Meta answers `(#3) Application does not have the capability to make this API call`, with a system user token and with a user token of the same app.
- `destination_spec: { destination_type: "WEBSITE_AND_SHOP_OPT_OUT" }` is accepted on a creative reusing a post, and reads back as sent, with the `product_browsing` Advantage+ feature `OPT_OUT`. Leaving `destination_spec` out was also accepted; for an advertiser with no shop, the creative then reported no `destination_spec`.
- `image_background_gen: OPT_IN` is refused without a catalog: subcode 3858293, "the image background generation feature is only available if you select a catalog". `OPT_OUT` is accepted.
- `ads_with_benefits`, `advantage_plus_creative` and `carousel_to_video` (`OPT_OUT`), and `product_metadata_automation` and `site_extensions` (`OPT_IN`), all outside the 23 documented features, were accepted on a creative reusing a post.

## Reading engagement

- Instagram: `GET /{ig_media_id}?fields=like_count,comments_count` works with `instagram_basic`.
- Facebook post reactions, comments and shares (`reactions.summary(total_count)`, `comments.summary(total_count)`, `shares`): error #10 with a user token (`pages_read_engagement` is not enough) and with a Page token. Meta asks for `pages_read_user_content` or Page Public Content Access.
- Each ad's own engagement needs no Page permission: `GET /act_{id}/insights?level=ad&date_preset=maximum&fields=ad_id,actions` with `filtering` on `ad.id`. The actions `post_reaction`, `comment`, `post` (shares) and `onsite_conversion.post_save` count what people did on that ad. An ad that never delivered has no row.

## Duplicating an ad

- A new ad in another ad set on the source ad's own creative (`creative: {"creative_id": …}`) is accepted, also for a creative with text options. It shows the same post and Instagram media, and all the text options.
- Meta sets its tracking specs itself; on a copy into an ad set of the same campaign they matched the source's, the post's own entries included.
- `POST /{ad_id}/copies` with `adset_id`, `status_option` and `rename_options: {"rename_strategy": "NO_RENAME"}` makes a new creative and a new post, and keeps the source's name. Its tracking specs follow the new post.

## Carousels (measured 2026-10-27)

- **The shape.** `link_data` with `link`, `message`, `caption` (the display link), `multi_share_optimized`, `multi_share_end_card` and `child_attachments`. Each card has `link`, `image_hash` (or `picture`), `name`, `description` and `call_to_action`.
- **Accepted:**
  - the creative, its preview and an ad in a traffic ad set;
  - a card with `video_id` plus an `image_hash` thumbnail;
  - cards without their own `link`.
- **One card is rejected:** `(#194) param child_attachments has too few elements`.
- **Several primary texts:** a carousel creative with `asset_feed_spec.bodies` (several) and `optimization_type: "DEGREES_OF_FREEDOM"`, the message left out of `link_data`, was accepted as a creative.

## Destinations other than a website (measured 2026-10-27)

| Destination | `link_data.link` | `call_to_action` | Ad set |
| --- | --- | --- | --- |
| Lead form | `http://fb.me/` | `SIGN_UP`, `value: { lead_gen_form_id }` | `OUTCOME_LEADS`, `destination_type: ON_AD`, `optimization_goal: LEAD_GENERATION`, `promoted_object.page_id` |
| Messenger | `https://fb.com/messenger_doc/` | `MESSAGE_PAGE`, `value: { app_destination: "MESSENGER" }` | `OUTCOME_ENGAGEMENT`, `destination_type: MESSENGER`, `optimization_goal: CONVERSATIONS` |
| WhatsApp | `https://api.whatsapp.com/send` | `WHATSAPP_MESSAGE`, `value: { app_destination: "WHATSAPP" }` | `OUTCOME_ENGAGEMENT`, `destination_type: WHATSAPP`, `optimization_goal: CONVERSATIONS` |
| Instagram Direct | `https://www.instagram.com` | `INSTAGRAM_MESSAGE`, `value: { app_destination: "INSTAGRAM_DIRECT" }` | `OUTCOME_ENGAGEMENT`, `destination_type: INSTAGRAM_DIRECT`, Instagram placements |
| Phone call | the advertiser's site | `CALL_NOW`, `value: { link: "tel:+<number>" }` | `OUTCOME_TRAFFIC`, `destination_type: PHONE_CALL`, `optimization_goal: QUALITY_CALL` |

- Every row was accepted as a creative and as a paused ad in the ad set shown.
- **Messenger welcome message.** `link_data.page_welcome_message` is a JSON string (`type: "VISUAL_EDITOR"`, `text_format.message` with `text` and `ice_breakers: [{ title, response }]`). It was accepted.
- **WhatsApp.** Meta accepted the WhatsApp ad on a Page with no WhatsApp number connected; such an ad cannot deliver.
- **Phone numbers.** Meta checks the number itself. `tel:+573001234567` was accepted; `tel:+5716015555555` and `tel:+5716012345678` were rejected (`subcode 2061044`, "invalid phone number").
- **Not measured:** app installs. The test account's apps are instant games and a canvas app, with no store URL.

## Ad-level fields

- `conversion_domain` and `adlabels: [{ "name": … }]` on `POST /act_{id}/ads` are accepted and read back.

## Dynamic creative, versions, music, site links and flexible format (measured 2026-10-27)

Each of these was accepted as a creative and as a paused ad.

- **Dynamic creative.**
  - The shape: `object_story_spec` holds only `page_id` and `instagram_user_id`. `asset_feed_spec` has `images: [{ hash }]`, `videos: [{ video_id, thumbnail_hash }]`, `bodies`, `titles`, `descriptions`, `call_to_action_types`, `link_urls: [{ website_url, display_url }]`, `ad_formats` and `optimization_type: "REGULAR"`.
  - Formats: `SINGLE_IMAGE`, and `AUTOMATIC_FORMAT` mixing images and a video.
  - The ad set needs `is_dynamic_creative: true`.
  - A second ad in that ad set is rejected (`subcode 1885553`), and so is the creative in a regular ad set (`subcode 1885998`).
  - Meta adds `additional_data`, `reasons_to_shop` and `shops_bundle` to the feed it reads back.
- **Placement versions.**
  - `optimization_type: "PLACEMENT"`.
  - Labeled images (`adlabels: [{ name }]`), with one `asset_customization_rules` entry per label: `customization_spec` with `publisher_platforms` and positions, plus `image_label`.
  - Accepted with Facebook `feed`/`story` and Instagram `stream`/`story`.
- **Language versions.**
  - `optimization_type: "LANGUAGE"`.
  - Labeled bodies, titles, descriptions and link URLs, and one rule per language: `customization_spec.locales`, the four labels, and `is_default: true` on exactly one.
  - Without a description per language, the creative is accepted but the ad is rejected (`subcode 1885817`, "too few link descriptions").
  - Locale keys come from `GET /search?type=adlocale&q=`, named in the token user's language: "Español" is 23, "Español (España)" 7, "Español (todos)" 1002, "English (US)" 6. A search for "Spanish" from a Spanish-language user found nothing.
- **Music.**
  - `asset_feed_spec: { audios: [{ type: "random" }] }` was accepted:
    - next to a single-image `object_story_spec`;
    - inside a text-options feed;
    - on a carousel.
  - The creative does not return `audios` when read back.
- **Site links.**
  - `creative_sourcing_spec.site_links_spec: [{ site_link_title, site_link_url, site_link_image_hash }]`, with `degrees_of_freedom_spec.creative_features_spec.site_extensions: OPT_IN`.
  - 3 links were accepted and read back.
- **Flexible format.**
  - `creative_asset_groups_spec.groups` on `POST /act_{id}/ads`, next to an existing `creative_id`. Each group has `images`, `videos`, `texts: [{ text, text_type }]` (`primary_text`, `headline`, `description`) and `call_to_action`.
  - Accepted on an `OUTCOME_SALES` campaign with a pixel; one group is read back. It was rejected on traffic (`subcode 3858343`, see above).

## Campaign and ad set fields, previews, other creative fields (measured 2026-10-27)

- **Campaign `spend_cap`.**
  - It is in the currency's minor unit, like the budgets, unlike the account cap, which is written in whole currency.
  - On a USD account, `5000` is refused as under the minimum (subcode 2446307, "at least $100.00 for this currency"), and `10000` is accepted and read back as `10000`.
- **Special ad categories.**
  - As text, `"HOUSING,EMPLOYMENT"` is read back as both and `"NONE"` as `[]`.
  - An empty list sent as text arrives empty, and Meta answers "The parameter special_ad_categories is required".
  - A JSON list is taken, empty or not: `[]`, `["HOUSING"]`.
  - `special_ad_category_country: ["CO"]` is read back.
- **Campaign dates.** `start_time` and `stop_time` on `POST /act_{id}/campaigns` are accepted and not stored. The schedule lives on the ad sets.
- **EU transparency (DSA).** An ad set targeting Spain is accepted without `dsa_beneficiary` and `dsa_payor`. With them, both are stored.
- **Attribution.** `attribution_spec: [{ event_type: "CLICK_THROUGH", window_days: 7 }, { event_type: "VIEW_THROUGH", window_days: 1 }]`, on a conversions ad set with a pixel, is read back as sent.
- **Frequency cap.**
  - `frequency_control_specs: [{ event: "IMPRESSIONS", interval_days: 7, max_frequency: 2 }]`, on an `OUTCOME_AWARENESS` ad set optimizing for `REACH`, is read back with `type: "CAP"`.
  - That ad set takes `destination_type` `WEBSITE`, `UNDEFINED` or `MESSENGER` (subcode 1815715 lists them).
- **Previews.**
  - `GET /act_{id}/generatepreviews` with a `creative` spec, and `GET /{creative_id}/previews`, both render dynamic creative, placement versions, carousels and site links.
  - The second also takes `ad_format`, e.g. `INSTAGRAM_STORY`.
- **Other creative fields.** `applink_treatment: "web_only"` on `POST /act_{id}/adcreatives` is accepted and read back.
- **Not reachable from this app yet.**
  - Catalog ads fail with "application has not been approved" until the app has `catalog_management`.
  - Instant Experiences (`/{page_id}/canvases`) answer only to a Page token, and the test Page had none.

## Pages, field filters, activity log and Ad Library (measured 2026-10-28)

- **Rate limit.** The app runs on `development_access`. About 60 calls to one ad account within a few minutes end in code 17, subcode 2446079 ("too many calls from this ad account"), for several minutes. Probes have to be paced.
- **Pages.**
  - `GET /act_{id}/promote_pages` lists the Pages used for ads on the account.
  - `GET /me/accounts` lists the Pages the person has a role on, with `tasks` (`ADVERTISE` among them) and `instagram_business_account{id,username}`. Without `fields` it answers with each Page's access token, so the fields are always named.
- **Ads of a creative.**
  - `/act_{id}/ads` refuses `filtering` on `creative.id`, `creative_id`, `creative`, `ad.creative.id` and `adcreative.id`, all with "Filtering field … is not supported".
  - The creative has no `ads` or `adgroups` edge ("nonexisting field").
  - The creative's `account_id` is readable, so the ads are found by walking that account's ads with `creative{id}`.
- **Field metadata.** `GET /{id}?metadata=1` returns only `id` in v26.0.
- **Fields per level.** One GET of a real node per level, naming every candidate field, was answered in full. [tests/fixtures/meta-field-probe-2026-10-28.json](../tests/fixtures/meta-field-probe-2026-10-28.json) records each field found and each filter result. The table behind `ads_get_field_context` is tested against that file.
- **Filters.**
  - Meta accepts an unknown value inside a filter without complaint. A filter counts as applied only if an impossible value (`IN ["1"]`, `CONTAIN "zz-no-such-name"`, `GREATER_THAN` a future time or 10^12) returns no rows where the unfiltered list has some.
  - **Applied on campaigns:** `id`, `name`, `status`, `effective_status`, `objective`, `buying_type`, `bid_strategy`, `daily_budget`, `lifetime_budget`, `spend_cap`, `created_time`, `updated_time`, `start_time`, `stop_time`, `adset.id`.
  - **Applied on ad sets:** `id`, `name`, `effective_status`, `campaign.id`, `campaign.objective`, `optimization_goal`, `daily_budget`, `created_time`, `updated_time`.
  - **Applied on ads:** `id`, `name`, `effective_status`, `campaign.id`, `adset.id`, `created_time`, `updated_time`.
  - **Refused on campaigns:** `configured_status`, `budget_remaining`, `special_ad_categories`.
  - Times filter as Unix seconds.
- **`effective_status` values.** Given an unknown value in the edge parameter, Meta lists `ACTIVE, PAUSED, DELETED, PENDING_REVIEW, DISAPPROVED, PREAPPROVED, PENDING_BILLING_INFO, CAMPAIGN_PAUSED, ARCHIVED, ADSET_PAUSED, IN_PROCESS, WITH_ISSUES` for campaigns and ad sets. For ads it answers subcode 1487176 without a list.
- **Activity log** (`GET /act_{id}/activities`).
  - **Fields:** `event_type`, `event_time`, `translated_event_type` (in the token user's language), `object_id`, `object_type`, `object_name`, `actor_id`, `actor_name`, `application_id`, `application_name`, `date_time_in_timezone` (localized text), and `extra_data`. `extra_data` is a JSON string with `type` and usually `old_value` and `new_value`.
  - **Object types** use the old names: `CAMPAIGN_GROUP` is a campaign, `CAMPAIGN` an ad set, `ADGROUP` an ad.
  - **Filters:**
    - `oid` and `uid` filter by object and by person; `uid=1` is refused ("The global id 1 is not allowed").
    - `since` and `until` take Unix seconds.
    - `category` must be one of `ACCOUNT, AD, AD_KEYWORDS, AD_SET, AUDIENCE, BID, BUDGET, CAMPAIGN, DATE, STATUS, TARGETING`.
- **Ad Library API** (`GET /ads_archive`).
  - It answers this app's user token. `ad_reached_countries` is required, and searches reaching `CO` and `ES` both returned ads.
  - `ad_snapshot_url` is `https://www.facebook.com/ads/archive/render_ad/?id=…&access_token=…`, so it carries the caller's token.
- **Instagram boosting.**
  - `GET /{ig_media_id}?fields=boost_eligibility_info` answers `{ eligible_to_boost: true }` for the test account's image and video feed posts.
  - A creative with `source_instagram_media_id`, `instagram_user_id` and `object_id` (the Page) was accepted, and so was a paused ad with it in a `POST_ENGAGEMENT` ad set placed on Instagram stream.
  - The creative's `effective_instagram_media_id` is another media than the post, so the ad does not run as the organic post itself.
  - `POST /act_{id}/ads` also takes that creative spec inline (`creative: { source_instagram_media_id, instagram_user_id, object_id, degrees_of_freedom_spec, contextual_multi_ads }`) and makes the ad and its creative in one call.
    - The creative read back with the post as its source, all 83 features `OPT_OUT` and `contextual_multi_ads` `OPT_OUT`.
    - Meta names that creative itself.
    - A `name CONTAIN` filter on the ad set's ads found the ad by a tag in its name.
- **Business Manager Pages.** `GET /{business_id}/owned_pages` and `/client_pages` both work. The test Business Manager neither owns the test Page nor has it as a client.

## A/B tests and lift studies (measured 2026-10-28)

Measured with paused campaigns and ad sets, and studies scheduled a week ahead, all deleted afterwards.

- **Where a study is made.**
  - `POST /act_{id}/ad_studies` is "Unsupported post request".
  - `POST /{business_id}/ad_studies` works; the account's Business Manager is `GET /act_{id}?fields=business{id}`. `POST /me/ad_studies` works too.
- **Times.** `start_time` and `end_time` are Unix seconds. ISO text is refused: "Param end_time must be a number".
- **No dry run.** `execution_options: ["validate_only"]` is ignored and the study is created.
- **Rules Meta enforces.**
  - An ad object cannot be in two tests active at the same time (subcode 1840001).
  - The end must come after the start (subcode 1840010).
  - A lift study needs `observation_end_time` at or after the end (subcode 1840009), and `cooldown_start_time` (subcode 1840013).
- **Lift study.** Accepted with:
  - `cooldown_start_time` = `start_time` and `observation_end_time` = `end_time`;
  - one cell `{ treatment_percentage: 90, control_percentage: 10, adsets: [id] }`;
  - an objective `{ name, type: "CONVERSIONS", is_primary: true, adspixels: [{ id, event_names: ["fb_pixel_purchase"] }] }`.

  It reads back as `type: "LIFT"` with its objective.
- **Reading.**
  - A study's fields: `business`, `cells`, `created_by`, `end_time`, `id`, `name`, `start_time`, `type`; `canceled_time` when canceled.
  - `confidence_level` can be written but not read: "Tried accessing nonexisting field (confidence_level)".
  - Cells read through `cells{id,name,treatment_percentage,control_percentage,adsets{id},campaigns{id}}`, objectives through `objectives{id,name,type,is_primary}`.
- **Listing.**
  - A study made through the API is not listed by `/act_{id}/ad_studies`, `/{business_id}/ad_studies` (with or without fields) or `/me/ad_studies`.
  - It is listed by the `ad_studies` edge of each campaign or ad set in its cells, and by `/act_{id}/adsets?fields=ad_studies{…}` and `/act_{id}/campaigns?fields=ad_studies{…}`.
  - A campaign's edge does not list a study whose cells hold only its ad sets.
- **Changing a study.**
  - `POST /{study_id}` with `name`, `description` or a later `end_time` answers `{ success, cell_ids, objective_ids }`.
  - Before the start, `cells: [{ id, treatment_percentage }, …, { name, treatment_percentage, adsets }]` changed the split to 34/33/33 and added a cell.
- **Deleting.** `DELETE /{study_id}` on a study that has not started answers `{ success: true }`, and the study can no longer be read. Meta documents that the start and the split of a running study cannot change, and that its end can only move to a time in the future.

## Creative tests (measured 2026-12-06)

Measured with paused campaigns, ad sets and ads, and tests scheduled a week ahead, all deleted afterwards. A creative test is a study of type `SPLIT_TEST_V2`, created like the others on the Business Manager (`POST /{business_id}/ad_studies`).

- **Accepted** on a paused campaign with:
  - `start_time`, `end_time`, `cooldown_start_time` = `start_time`, `observation_end_time` = `end_time`. Without the last two Meta answers "The end time must be at or before the observation end time" (subcode 1840009);
  - `cells`: `[{ name, treatment_percentage, ads: [ad_id] }, …]`;
  - `creative_test_config`: `{ daily_budget }` or `{ lifetime_budget_percentage }`.
- **Cells.** 2 to 7 (8 answers subcode 5024028). Meta also took percentages adding up to 90, a 95/5 split, a decimal percentage and two ads in one cell; the tool asks for whole percentages adding up to 100 and one ad per cell, as Ads Manager shows them.
- **Ads.** All in one ad set: ads in two ad sets of one campaign, or in two campaigns, answer subcode 5024020.
- **Bidding.** The level that holds the budget (the campaign with a campaign budget, otherwise the ad set) must bid `LOWEST_COST_WITHOUT_CAP`; a cost cap answers subcode 5024022. Both levels read their `bid_strategy`, `daily_budget` and `lifetime_budget` through the ad (`adset{…}`, `campaign{…}`); an unset budget reads back as `"0"`.
- **Test budget.**
  - A daily budget takes `daily_budget` in the account's minor unit; 1 was accepted, above that daily budget answers subcode 5024016.
  - A lifetime budget takes `lifetime_budget_percentage`; 0 to 100 were accepted, 101 is refused as a parameter.
  - The other kind of test budget answers subcode 5024025, at the campaign and at the ad set. Neither answers subcode 5024026; no `creative_test_config` at all answers subcode 1840101.
- **Overlap.** An ad already in a scheduled or running test is refused with subcode 1840001, which names that test. Another ad of the same ad set or campaign is accepted, and so is an ad set already in an A/B test.
- **Reading.**
  - The study reads with the usual fields. `creative_test_config` cannot be read (#100).
  - A cell gives `id`, `name` and `treatment_percentage`, but not its ads: `cells{ads{id}}` returns cells without them, and `/{cell_id}?fields=ads` is "nonexisting field".
  - Meta adds an objective itself (`cost_per_result`, `NONSALES`, primary). Its `results` answer code 2000000, "Your A/B test results are unavailable because your test didn't run for at least 3 days", until then.
- **Listing.** A creative test is listed nowhere: not by `/{business_id}/ad_studies`, `/me/ad_studies` or `/act_{id}/ad_studies`, nor by the `ad_studies` edge of its ad set or campaign (directly or nested under the account's), and an ad has no `ad_studies` field or edge. Filtering those lists by `type`, `study_type` or `filtering` finds nothing either, and the Graph API metadata (`metadata=1`) is not served. So the server records each creative test it creates (`users/{fbUserId}/creative_tests/{studyId}` in Firestore, IDs only) and `ads_get_ad_studies` reads those back by ID; tests made in Ads Manager are found only by their ID.
- **Changing.**
  - A later `end_time` alone answers subcode 1840009; with `observation_end_time` moved to it, it succeeds.
  - Before the start, a 60/40 split and a new `creative_test_config` were accepted.
- **Deleting.** `DELETE /{study_id}` before the start answers `{ success: true }`; reading it afterwards answers code 100, subcode 33.
- **Not measured:** ads that have already delivered, results with real data, and what Meta does when a test ends.

## Custom audiences (measured 2026-10-28)

Measured with a customer-list audience, a website audience and paused ad sets, all deleted afterwards. Only fictional people were sent (`@example.com` addresses, 555 numbers).

- **Customer list.** `POST /act_{id}/customaudiences` with `subtype: CUSTOM` and `customer_file_source: USER_PROVIDED_ONLY` creates one.
- **Changing an audience.** `POST /{audience_id}` with `name` or `description` answers `{ success: true }`. A new `rule` on a website audience is applied and reads back.
- **What Meta does not check.**
  - A `rule` sent to a customer list answers `{ success: true }`, though a list has no events to match.
  - People sent to a website audience are accepted, with the same answer a customer list gets.
- **Labels.** `adlabels` on an audience is accepted but cannot be read: "Tried accessing nonexisting field (adlabels)".
- **Adding people.** `POST /{audience_id}/users` with `payload = { schema: [...], data: [[...], ...] }`, every value SHA-256 hashed after normalizing, answers `{ audience_id, session_id, num_received, num_invalid_entries, invalid_entry_samples }`. Several keys per row (`EMAIL`, `PHONE`, …) work, and so does a `session` for large uploads.
- **Removing people.** The same payload, sent as `POST /{audience_id}/users` with `method=DELETE`, or as `DELETE` with the payload in the form body. Both answer like an addition.
- **Ad sets using an audience.**
  - `/{audience_id}/adsets` does not exist.
  - `GET /act_{id}/adsets?fields=targeting{custom_audiences,excluded_custom_audiences}` gives each ad set's audiences as `{ id, name }`.
  - Filtering ad sets on `targeting.custom_audiences` is refused: "Filtering field 'targeting.custom_audiences' is not supported".
- **Deleting an audience in use.** Deleting an audience that a paused ad set targets succeeds.

## Lead forms

- `GET` and `POST /{page_id}/leadgen_forms` answer only to a Page token: a user token gets `(#190) This method must be called with a Page Access Token`.
- With a Page token (from a person with `pages_manage_ads`), a form was created with:
  - prefilled questions;
  - a `CUSTOM` multiple-choice question (`options: [{ value, key }]`) and a free-text `CUSTOM` one;
  - `privacy_policy: { url, link_text }`;
  - `context_card: { title, content: [...], style: "PARAGRAPH_STYLE" }`;
  - `thank_you_page: { title, body, button_type: "VIEW_WEBSITE", button_text, website_url }`;
  - `locale: "es_LA"`.
- Forms cannot be deleted; `POST /{form_id}` with `status: ARCHIVED` (Page token) archives one.
- **Question types.** The phone question is `PHONE`, not `PHONE_NUMBER`: Meta lists the valid types in its error.
- **Answer keys.** A multiple-choice answer without a `key` makes Meta fail with "An unknown error has occurred", and no form is made.
- **After the form.** A form needs `thank_you_page` or `follow_up_action_url` (`subcode 1892085`, "missing FollowUpActionURL").
- **Lead ads.** Lead creatives with an image and with a video (`video_data.call_to_action.value.lead_gen_form_id`) both ran as paused ads in an `ON_AD` ad set.
- **Every Ads Manager option (measured 2026-11-12, v26.0, Page token).** One form was accepted with all of these:
  - `is_optimized_for_quality: true`, `question_page_custom_headline` and `block_display_for_non_targeted_viewer`;
  - `tracking_parameters` as an object;
  - `custom_disclaimer` with a `body.text` and `checkboxes`;
  - a `DATE_TIME` question with `inline_context`;
  - `context_card` with `LIST_STYLE` and a `button_text`;
  - a `thank_you_page` with `short_message`.

  Other forms were accepted with:
  - `is_phone_sms_verify_enabled` and the question types `PHONE_OTP`, `WORK_EMAIL`, `ID_CO_CC` and `SLIDER`;
  - thank-you buttons `WHATSAPP`, `CALL_BUSINESS` (with `business_phone_number` and `country_code`) and `PROMO_CODE`.
- **Refused.**
  - `should_enforce_work_email` in a question: "Invalid keys".
  - Making a conditional answer set: `POST /{page_id}/leadgen_conditional_questions_group` asks for `conditional_questions_group_csv`, then answers `(#3) Application does not have the capability`, with a Page token and with the person's, before and after `leads_retrieval`.
  - A `cover_photo` file upload: `(#200) Permissions error`, even with `pages_manage_posts`.
- **Conditional answers** (an answer that sets the options of the next question; Ads Manager's "Condicional" question with a CSV).
  - Read back, the question carries `conditional_questions_group_id`, `conditional_questions_choices` (the tree, with `value`, `customized_token` and `next_question_choices`) and `dependent_conditional_questions: [{ name, input_type: "inline_select", field_key }]`; Ads Manager names the keys `conditional_question_1`, `conditional_question_2`.
  - A form created through the API with a CUSTOM question carrying an existing `conditional_questions_group_id` and `dependent_conditional_questions` works: it reads back with the whole tree.
  - `conditional_questions_choices` and `conditional_questions_choices_id` in a create are refused ("Invalid keys"). Without a group id, `dependent_conditional_questions` alone asks for `name`, then `field_key`, then a choices id (subcode 1892112).
- **Conditional logic** (Ads Manager's "Lógica condicional": jumps, closing the form for non-leads, several end pages). Not in the API: such a form reads as a plain multiple-choice question. Probed on such a form, none of these exist:
  - on the form: `logic`, `conditional_logic`, `conditional_logic_rules`, `skip_logic`, `logic_rules`, `logic_jumps`, `question_logic`, `question_logic_rules`, `rules`, `routing`, `branches`, `branching_logic`, `form_logic`, `flow`, `form_flow`, `pages`, `screens`, `sections`, `steps`, `end_page`, `end_pages`, `end_screens`, `custom_end_pages`, `thank_you_pages`, `thank_you_page_list`, `thank_you_page_ids`, `disqualifier`, `disqualified_thank_you_page`, `non_lead_thank_you_page`, `lead_qualifiers`, `qualifying_questions`, `lead_filter`, `lead_filtering`, `is_conditional`, `has_conditional_logic`, `is_conditional_logic_enabled`, `upsell_channel`;
  - on a question or an option: `logic`, `skip_logic`, `conditional_logic`, `option_logic`, `next_question`, `jump_to`, `branches`, `rules`, `end_page`, `is_disqualifier`, `is_disqualifying`, `disqualify`;
  - `qualifiers` exists only as a legacy field: `(#12) deprecate_legacy_fields_in_lead_form_node is deprecated for versions v5.0 and higher`.
- **Forms made in Ads Manager** return no `thank_you_page`, only `follow_up_action_url`, with or without logic.
- **Gated file.**
  - A multipart create with `upload_gated_file` (a PDF) and a thank-you `button_type: "VIEW_ON_FACEBOOK"` works.
  - It reads back as `thank_you_page.gated_file: { file_name, file_size_bytes, file_cdn_url, id }`.
  - Another form reuses it with `thank_you_page.gated_file: { id }`.
- **Cover image.** `context_card.cover_photo_id` takes a Page photo id. A photo added with `POST /{page_id}/photos` and `published: false` (by URL) works there.
- **Reading a form.**
  - `GET /{form_id}` answers to the person's own token, no Page token needed.
  - The privacy link and the disclaimer come back inside `legal_content`.
  - `tracking_parameters` come back as a list of `{ key, value }`.
  - The intro card's cover comes back as `cover_photo: { id }`.
  - Every part carries an `id`.
  - `is_phone_sms_verify_enabled`, `privacy_policy`, `custom_disclaimer` and `cover_photo` are not readable fields of the form.
  - A free-text `CUSTOM` question's `inline_context` is not kept.
- **Listing.** `GET /{page_id}/leadgen_forms` lists archived forms too. On that edge `privacy_policy` is silently ignored.
- **Archiving.**
  - `POST /{form_id}` with `status` works with the person's token too.
  - `ACTIVE` brings an archived form back.
  - A `name` in the same call answers `success: true` and changes nothing.
- **Archived forms in ads.** A new creative pointing at an `ARCHIVED` form is accepted.
- **Changing an ad's form.** A new creative with another `lead_gen_form_id`, then `POST /{ad_id}` with it, works on a paused ad.
- **Finding ads by form.** `GET /act_{id}/ads?fields=creative{object_story_spec{link_data{call_to_action}}}` returns each button's `lead_gen_form_id`.
- **Leads.**
  - `GET /{form_id}/leads` answers `(#200) Requires leads_retrieval permission` without it, with the person's token and with a Page token alike.
  - With `leads_retrieval` the person's token reads them.
  - A test lead shows there too, with `is_organic: true`.
  - Tracking parameters come as answers in `field_data` (`source: …`).
  - A checked consent box reads `is_checked: "1"`.
  - `time_created` filtering works.
- **Test leads** (Page token, with `leads_retrieval`).
  - `POST /{form_id}/test_leads` with no body creates one, with Meta's placeholder answers (`<test lead: dummy data for …>`, `test@meta.com`).
  - With `custom_disclaimer_responses` it sets the consent boxes.
  - Any `field_data`, even one email or every question's key, is refused: code 2, subcode 1892059 "Test Lead Creation Failed".
  - A second one on the same form is refused: subcode 1892058.
  - `GET /{form_id}/test_leads` lists it.
  - `DELETE /{lead_id}` with the Page token answers code 2, subcode 1892035 "Could Not Delete Lead", yet the lead is gone (the list and `/leads` no longer show it). A retry then answers `Object not found` (100/33).
  - Without `leads_retrieval`, a test lead was made but never listed.
- **Lead access.**
  - `has_lead_access` needs both `user_id(...)` and `app_id(...)` (`(#100) The parameter user_id is required`).
  - It answers `(#3) … granular permission` without `leads_retrieval`.
  - With it, for this app, it answers only `failure_reason: "This API is not available."`, with no `can_access_lead`, although the same person reads the Page's leads.
  - `leadgen_tos_accepted` reads with the person's token.

## Dynamic creative

- An ad in an `is_dynamic_creative` ad set (feed `optimization_type: "REGULAR"`) can be pointed at another creative.
- Deleting it is rejected (subcode 1340029): delete the ad set instead.

## Flexible format

- `creative_asset_groups_spec` on `POST /act_<id>/ads` requires `object_story_spec.link_data.link` (subcode 2061015).
- The first image or video of the first group must match the one in `object_story_spec` (subcode 3858355).
- It is rejected on an `OUTCOME_TRAFFIC` campaign (subcode 3858343). Meta documents it for Sales and App promotion only.

# Workflows

Call sequences for the jobs that come up repeatedly. Each one starts from what the human actually asked, not from a tool name.

## Account snapshot

"How are things going?"

1. `ads_get_ad_accounts` if no account id is known.
2. `ads_get_account_info` — currency, timezone, spend cap, account status. Everything below is meaningless without the currency.
3. `ads_insights_advertiser_context` for the account-level read.
4. `ads_get_campaigns` with `effective_status: ["ACTIVE"]`, then `ads_get_insights` at campaign level for the period.
5. `ads_get_errors` — anything disapproved or with issues is usually the first thing to report.

Report spend, results and cost per result against the previous period, then the exceptions. A list of every campaign is not a snapshot.

## Diagnosing an underperformer

"This campaign stopped working."

1. `ads_diagnose_underperformance` on the object, with `pixel_id` when the objective is conversions. It combines anomaly detection, rankings, pixel health and active issues.
2. Follow its hypotheses down: it names the axis, not the ad. `ads_get_insights` at ad level, sorted by spend, finds the ad carrying the loss.
3. `ads_get_ad_dossier` on that ad. The dossier's retention funnel and rankings usually settle whether it is the creative, the offer or the audience.
4. For a video, the video-analysis skill decides how to actually look at it.

Frequency above roughly 3 in a short window, a falling CTR with a stable CPM, and a below-average quality ranking together mean creative fatigue. A stable CTR with a rising cost per result points at the landing page or the offer instead.

## Creative review

"Which of these is working, and why?"

1. `ads_get_insights` at ad level for the period, with enough spend behind each ad to mean anything.
2. `ads_get_ad_dossier` on the best and the worst. Reviewing only the losers tells you half the story.
3. Compare hooks, offers and formats, not just numbers. The creative-analysis skill has the rubric.
4. Write the conclusion as a testable change, not as praise.

## An ad with several texts

"Run this image with these three primary texts and two headlines."

1. `ads_upload_ad_image` (or `ads_upload_ad_video`) for the media, unless it is already in the account.
2. `ads_generate_preview` with the same fields you will create with, to check the copy renders. It shows one combination.
3. `ads_create_ad_creative` with `primary_texts`, `headlines` and `descriptions` (up to 5 each, headlines up to 255 characters, no repeats). Meta shows each person the combination likely to work best, as Ads Manager's text options do.
4. `ads_create_ad` in a regular ad set. It is created paused; activating it is a separate, confirmed step.

Advantage+ AI features that rewrite copy or edit media stay off unless you list them in `advantage_creative`. The ad's post appears a few minutes after the ad exists.

## Letting Meta mix assets, or showing different ones per placement or language

"Test these five images and three texts and let Meta find the best mix." "Use the vertical video in Stories." "Show the Spanish copy to Spanish speakers."

- **Dynamic creative.**
  1. `ads_create_ad_set` with `is_dynamic_creative: true`.
  2. `ads_create_ad_creative` with `dynamic_creative`: up to 10 images or videos, and up to 5 primary texts, headlines, descriptions, buttons and links.
  3. `ads_create_ad` with that creative.

  Such an ad set takes only that one ad, and the ad can be removed only with its ad set.
- **Per placement.** `ads_create_ad_creative` with `placement_variants`: one image or video for each set of placements, all images or all videos. The copy, link and button are shared.
- **Per language.**
  1. `ads_search_locales` to find the locale keys. Search in the language of the person's Facebook.
  2. `ads_create_ad_creative` with `language_variants`: each variant has its own primary text, headline, description and optional link, and exactly one is the default.
- **Music.** `music: true` lets Meta add a track to an image or carousel ad.
- **Site links.** `site_links` adds extra links under the ad in Facebook Feed.
- **Flexible format.** On Sales or App campaigns, `ads_create_ad` with `flexible_format` hands Meta groups of media and texts to build the best format per placement.
- **Check any of these before the ad exists.** `ads_generate_preview` with the `creative_id` shows the creative in a placement, whatever its layout.
- **Something Ads Manager offers that no field above covers.** `advanced_creative_fields` sends allowlisted creative fields as they are, such as `applink_treatment`. Meta validates them.

## Capping a campaign's spend, frequency and attribution

"Never spend more than 2 million pesos on this campaign." "Show it at most twice a week." "Count 7-day clicks and 1-day views."

- **Campaign spend cap.** `ads_create_campaign` with `spend_cap`, in the same unit as `daily_budget`: USD 10000 is USD 100.00, COP 2000000 is 2,000,000 pesos. Meta refuses a cap under about USD 100. It is not the account cap of `ads_update_spend_cap`, which takes whole currency.
- **Frequency cap.** `ads_create_ad_set` with `frequency_control_specs: [{ event: "IMPRESSIONS", interval_days: 7, max_frequency: 2 }]`, on a reach ad set.
- **Attribution.** `ads_create_ad_set` with `attribution_spec`, e.g. `[{ event_type: "CLICK_THROUGH", window_days: 7 }, { event_type: "VIEW_THROUGH", window_days: 1 }]`.
- **Ads seen in the EU.** `dsa_beneficiary` and `dsa_payor` name who benefits and who pays; without them Meta uses the account's defaults.

## A carousel, or an ad that does not lead to a website

"Run these four products as a carousel." "Send people to WhatsApp." "Collect leads in a form."

1. **Carousel:** `ads_create_ad_creative` with `cards`.
   - 2 to 10 cards, each with its own image (or a video with a thumbnail), headline, description, link and button.
   - The ad's `link_url` covers cards without their own link.
   - `multi_share_optimized` lets Meta order the cards by performance.
2. **Other destinations:** `ads_create_ad_creative` with `destination`.
   - **`lead_form`:** with a form from `ads_create_lead_form` or `ads_get_lead_forms`.
   - **Messaging:** `messenger` (with a welcome message and up to 4 ice breakers), `whatsapp` or `instagram_direct`.
   - **`call`:** with a phone number in international format.
   - Lead forms and messaging use Meta's own link, so `link_url` does not apply to them.
   - The ad set's destination has to match, as in Ads Manager:
     - a lead form needs a leads campaign with `ON_AD`;
     - Messenger, WhatsApp and Instagram Direct need the matching messaging destination;
     - a call needs `PHONE_CALL`.
3. `ads_create_ad`, paused, with `conversion_domain` when the campaign optimizes for conversions.

A WhatsApp ad needs a WhatsApp number connected to the Page to deliver: Meta accepts the ad without one, so check the Page first. Lead forms are read and created with a Page token, so the person has to manage the Page.

## Lead ads, end to end

"Collect leads with a form for this offer." "Change the questions of our form." "Check our CRM gets the leads."

1. **The form.** `ads_create_lead_form` on the Page.
   - `is_optimized_for_quality: true` makes people review their answers before sending (higher intent).
   - A consent checkbox goes in `custom_disclaimer.checkboxes`, unchecked by default. Leads carry the answer in `custom_disclaimer_responses`.
   - `DATE_TIME` asks for an appointment, `PHONE_OTP` verifies the phone by code, `ID_*` asks for a national ID (one per form, and the ad must target that country only).
   - The thank-you screen's `button_type` sends people to a website, a call, WhatsApp, Messenger, a download or a promo code; `VIEW_ON_FACEBOOK` with `gated_file_url` (PDF, JPEG or PNG) shares a gated file.
   - **Conditional answers** (the city chosen sets the offices offered next): make the answer set once in Ads Manager with its CSV, read its `conditional_questions_group_id` with `ads_get_lead_form_details`, and pass it with `dependent_conditional_questions` on a CUSTOM question of any new form. Ads Manager's **conditional logic** (jumps, disqualifying answers, several endings) is not in Meta's API: build those forms in Ads Manager, then use them in ads from here.
2. **The ad.**
   - `ads_create_campaign` with `OUTCOME_LEADS`.
   - `ads_create_ad_set` with `destination_type: ON_AD`, `optimization_goal: LEAD_GENERATION` and `promoted_object: { page_id }`.
   - `ads_create_ad_creative` with `destination: { type: "lead_form", lead_form_id }`.
   - `ads_create_ad`, paused. Check with `ads_get_lead_form_ads` that the ad uses the form.
3. **Changing a form.** Meta does not let anyone edit or delete a form.
   1. `ads_get_lead_form_details` returns it as `create_input`.
   2. `ads_create_lead_form` with that input, changed.
   3. `ads_get_lead_form_ads` lists the ads on the old form; `ads_update_ad_content` with `lead_form_id` and `allow_new_post: true` moves them (a new post: likes and comments start over).
   4. `ads_update_lead_form` with `ARCHIVED` retires the old form. Meta still accepts new creatives on an archived form, so always point ads at an `ACTIVE` one.
4. **The leads.** `ads_get_leads` with `since` / `until`, and the `after` cursor for more. It needs `leads_retrieval`.
5. **A system that receives the leads** (CRM or backend, by webhook, with its own Meta app).
   1. `ads_get_lead_setup` with that system's `app_id` and `user_id`: Lead Ads terms, and whether it may download leads, with Meta's reason and fix when it may not. Meta may answer that the access check is not available; then it tells nothing.
   2. Meta does not let one app see another app's webhook, so `ads_create_test_lead` makes a test lead (Meta fills in placeholder answers); the system's owner looks for its id there.
   3. `ads_delete_test_lead` removes it. A form holds one test lead at a time.

## Profile visits with an existing Instagram post

"Use this reel to bring people to our profile."

1. **The ad set** sends people to the profiles: `destination_type: INSTAGRAM_PROFILE_AND_FACEBOOK_PAGE`, `optimization_goal: PROFILE_VISIT`, `promoted_object: { page_id, instagram_actor_id }`, as an ad set made in Ads Manager reads. Meta says the Page needs its Instagram account connected.
2. **The creative.** Choose one:
   - `ads_create_ad_creative` with `source_instagram_media_id`, `page_id`, `instagram_actor_id` and `profile_visit: true`, then `ads_create_ad`, paused. Leave out `call_to_action_type`: the server adds the Instagram profile and Facebook Page buttons Meta requires there.
   - `ads_boost_ig_post`, which adds them by itself in such an ad set.
3. Without the buttons, Meta refuses the ad asking for a website URL (2061015). A creative Ads Manager made for the ad set without a photo or video cannot be reused (1772069).
4. For an ad set that sends people only to the Instagram profile, Meta documents `call_to_action_type: VIEW_INSTAGRAM_PROFILE` with `link_url: https://www.instagram.com/<username>` instead (not measured here).

In a political campaign, add `authorization_category` as well.

## Ads about social issues, elections or politics

"Run these reels for the candidate." "Promote this post about the referendum."

1. **Authorization, in Meta, before anything else.** The person whose token is used confirms their ID with Meta, and a Page admin authorizes the ad account for the Page in the Page's settings. The server cannot do either. Meta's refusals name which one is missing: 2708008 is the person (`ads_list_tokens` and `ads_set_active_token` switch to an authorized person's token), 2708042 is the Page.
2. **The campaign.** `ads_create_campaign` with `special_ad_categories: ["ISSUES_ELECTIONS_POLITICS"]` and `special_ad_category_country` (e.g. `["CO"]`). Meta's policy since October 2025 is not to run these ads in the EU.
3. **The creative, marked.** Ask the person whether the media was digitally created or altered to look real, then:
   - an Instagram post: `ads_boost_ig_post` with `authorization_category`, or `ads_create_ad_creative` with `source_instagram_media_id` and `authorization_category`, then `ads_create_ad`;
   - new media: `ads_create_ad_creative` (or `ads_bulk_create_video_ads`) with `authorization_category`.

   Use `POLITICAL`, or `POLITICAL_WITH_DIGITALLY_CREATED_MEDIA` for altered media. The mark cannot be changed: a creative made without it is replaced by a new one, never edited. Meta refuses an unmarked ad in this campaign with 2446466.
4. **Before activating.** The "Paid for by" disclaimer is not set through the API: the person checks it on each ad in Ads Manager.

## Changing the copy of a live ad

"Drop the second headline and add a primary text to these ads."

1. `ads_update_ad_content` with the changes (`primary_texts`, `headlines`, `descriptions`, each with `set` / `add` / `remove`). It is a dry run by default.
2. Show the person what the dry run reports for each creative: the copy before and after, and what happens to the post's likes, comments and shares.
   - Only primary texts change and two or more remain: the ad keeps its Facebook post, while Instagram starts over.
   - One primary text changes on a one-text ad: with `allow_post_edit: true` the post itself is edited.
     - Facebook keeps its engagement, and Instagram too when the ad reuses the post rather than having created it.
     - The new text shows on every ad using the post, and the preview lists them.
     - Active ones keep running on a temporary copy of the ad with the new text for about a minute. An active ad with several text options on that post blocks the edit: pause it first. After an edit, the same post can be edited again three minutes later.
     - The token needs `pages_manage_posts`.
   - Anything else needs `allow_new_post: true`, and the new post starts from zero.
3. Once they agree, run it again with `dry_run: false` and the `plan_token` the dry run returned. Only that exact plan is applied: if the ads changed in between, nothing is written and you get a new preview to show.

Every changed ad goes back through review. To undo, point the ad at its previous creative with `ads_update_ad`; that brings its old post and engagement back.

## Keeping likes, comments and shares

"Launch this winning ad in two more ad sets without losing its engagement."

Likes, comments and shares live on the ad's post (and its Instagram media), not on the ad.

1. `ads_get_ad_social_proof` on the ad: what its post has, which other ads show the same post, and each ad's own engagement. The post's Facebook counts need `pages_read_user_content`; each ad's own counts always come back.
2. `ads_duplicate_ad` with the target `ad_set_ids`, a `dry_run: true` first if the person wants to see it.
   - The copies use the same creative, so they show the same post and Instagram media and every text option, and they pile engagement onto the same post.
   - They are created paused, with the source's tracking specs.
   - A real run needs an `idempotency_key`, and a server with its Firestore store. If the answer is unclear, run it again with the same key: it never creates twice.
   - `keep_social_proof: false` gives each copy a post of its own that starts from zero, for when the old post's comments should not follow.
3. Activating the copies is a separate, confirmed step.

What keeps the engagement and what resets it:

- **Keeps it:**
  - Name, status and `url_tags` changes on a one-post creative.
  - Primary-text changes through `ads_update_ad_content` (same post; Instagram starts over unless the post itself is edited).
  - `ads_duplicate_ad` with the default `keep_social_proof`.
  - Pointing an ad back at its previous creative.
- **Resets it:** anything that makes a new post, which needs `allow_new_post: true` or `keep_social_proof: false`.
- Editing the post changes the text on every ad that shares it, the copies included.

## Budget change

"Increase the budget on the winner."

1. `ads_get_campaign_details` or `ads_get_ad_set_details` — read the current budget and bid strategy.
2. `ads_get_account_info` — confirm the spend cap leaves room.
3. Say the change in the advertiser's currency, and get agreement.
4. `ads_update_campaign` or `ads_update_ad_set`, or a scheduled increase (below) when it should apply for a few hours or days.

Large jumps reset the learning phase. Meta's own guidance is roughly 20% at a time; say so when someone asks for a tripling.

## Scheduled budget increase

"Raise the budget to 300 for Black Friday."

1. `ads_get_budget_schedules` on the campaign (or the ad set, when the budget is on its ad sets) — the current daily budget and the periods already there.
2. Work out the increase: the value is ADDED to the daily budget, never the total. To reach a total of 300 a day on a daily budget of 100, ABSOLUTE is 200 (in the minor unit, 20000 in USD) and MULTIPLIER is 200 (percent). Meta caps the increase at 8 × the daily budget.
3. `ads_create_budget_schedule` with `dry_run: true`. Read the person its "daily budget during the window" and the window in the account's time zone, and get agreement on that total.
4. `ads_create_budget_schedule` without `dry_run`, then `ads_get_budget_schedules` to confirm it is there.

To lower or move an upcoming one, `ads_update_budget_schedule` with `dry_run` first. It replaces the period under a new id; if Meta refuses the new period, the tool tries to put the old one back and says what is left. One in progress is not replaced. Its answer checks the new period first: if it would be refused, it says why, and the running one should not be deleted to make room. If it passes, the answer gives the exact create call. Delete it with `ads_delete_budget_schedule` (`dry_run: true` first; without it the increase stops at once), then make that call from the next quarter hour, with at least 3 hours to its end. The create's dry run passes only after the delete, since the two windows overlap. Confirm both steps with the person. Never create a second period to correct a first one: Meta refuses periods that overlap.

## Automated rules

"Pause anything with a CPA above 50."

1. `ads_get_ad_rules` — an overlapping rule is the usual cause of surprising pauses.
2. `ads_create_ad_rule` with an explicit evaluation spec and schedule.
3. `ads_get_rule_details` afterwards to confirm what Meta stored, which is not always what was asked for.

A rule that pauses on a short window will pause ads that were merely unlucky. Prefer a window with enough conversions behind it.

## Reporting on a wide window

Insights refuse wide windows with breakdowns in a synchronous call, because Meta does.

1. `ads_create_async_report`, or `ads_run_report_and_wait` to have the server poll.
2. `ads_get_report_status` if polling yourself.
3. `ads_get_report_results`.

## Audience work

1. `ads_get_custom_audiences` — reuse before creating.
2. `ads_estimate_audience_size` on the targeting spec before committing to it.
3. `ads_create_custom_audience` or `ads_create_lookalike_audience`.
4. `ads_share_custom_audience` for another account in the same business.

An audience below roughly 1000 people will not deliver. Say that before it is created, not after.

## Giving someone access

1. `ads_get_business_users` — find the person or system user and their user_id. When Meta lists fewer people than the Business Manager has, `ads_get_asset_users` on an asset they already use shows their user_id.
2. `ads_get_asset_users` on the ad account, Page or pixel — what they hold today.
3. Confirm the person, the asset and the role with the human. `admin` lets them add and remove other people.
4. `ads_assign_user_to_asset` — gives the role, or replaces the one they had. `ads_remove_user_from_asset` takes the access away.

For an agency, `business_id` is the agency's own Business Manager, even on a client's ad account.

## Competitor research

See the competitor-research skill. It spends the advertiser's Apify credit, so it has its own rules.

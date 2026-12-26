# Changelog

All notable changes to this project are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Profile visit ads from an existing Instagram post.** In an ad set with destination `INSTAGRAM_PROFILE_AND_FACEBOOK_PAGE`, Meta refused an ad on a creative without the profile buttons, asking for a website URL (subcode 2061015). The server could not send those buttons. Measured on Graph API v26.0 (2026-12-16); details in `docs/meta-creative-ground-truth.md`.
  - `ads_create_ad_creative` takes `profile_visit: true` with `source_instagram_media_id`, `page_id` and `instagram_actor_id`. It reads the account's username and adds both buttons Meta requires.
  - `ads_boost_ig_post` adds them by itself when the ad set's destination is a profile visit one, taking the Page from the ad set when `page_id` is not given.
  - `VIEW_INSTAGRAM_PROFILE` and `VISIT_PROFILE` are accepted as `call_to_action_type`, and `PROFILE_VISIT` and `PROFILE_AND_PAGE_ENGAGEMENT` as ad set optimization goals.
  - Refusal 2061015 now points at `profile_visit`.

- **`ads_get_ad_studies` lists the creative tests made through the server.** Meta lists creative tests nowhere through the API (measured 2026-12-06: no edge, filter or metadata finds one), so the server records each one it creates under the signed-in user, in Firestore at `users/{fbUserId}/creative_tests/{studyId}` (IDs only), and reads each back from Meta with the caller's own token. A listing looks at the user's newest 200 records (one bounded Firestore read, no composite index) and reads back at most 25 of the account from Meta; one that cannot be read is counted in a note and kept. Canceling one through the server removes it from the record. Not listed: tests made in Ads Manager or by another user, and tests made on an API-key connection to a multi-tenant server (no signed-in user), whose answer says so and asks to keep the ID. If the record cannot be written, the test is still created and its answer says to keep the ID.
- **Creative tests: `ads_experiment_creative_create_test`** (172 → 173 tools). It compares 2 to 7 ads of one ad set, one ad per cell, with a test budget set aside from the campaign's or ad set's, like Ads Manager's creative test (Meta's `SPLIT_TEST_V2`). Measured on Graph API v26.0 (2026-12-06); the details are in `docs/meta-creative-ground-truth.md`.
  - Before writing, it reads every ad: it must be the account's, all in one ad set, and the level that holds the budget must bid for Highest volume and have the kind of budget the test budget takes from (`daily_budget`, at most that daily budget, or `lifetime_budget_percentage` of a lifetime budget). The split defaults to whole percentages (3 ads: 34/33/33). A failed read, or a budget or bid strategy Meta does not give, writes nothing.
  - A lost answer is not sent again, and the agent is told not to create the test again but to let the person check the account's tests in Ads Manager: a test made and then canceled would not stop a second one.
  - `ads_experiment_check_eligibility` checks a creative test the same way (`type` `SPLIT_TEST_V2`, `ads`, `cell_percentages` and the test budget).
  - `ads_get_study_details` takes `include_results`: it reads each objective's results, a creative test's high performers and its confidence for each ad, and the results of A/B tests and lift studies too. Results that cannot be read yet (Meta gives none before a test has run 3 days) are said so per objective.
  - `ads_experiment_abtest_update_test` edits and cancels creative tests. Moving the end of any study past its observation end now moves that too: Meta refused a later `end_time` alone (subcode 1840009), lift studies included.
  - Paused-only connections are not offered the new tool.

- **Creatives for a person to approve, faster to build** (no new tools).
  - `ads_upload_ad_video` waits up to 60 s for Meta to process the video (`wait_ready`, on by default) and says whether it is ready, still processing (with its progress) or failed, with the thumbnail Meta made for it. A video still processing is fine: the answer says to check it with `ads_get_video_details` before creating the ad. The wait counts the upload's own time: it never goes past 80 s from the call's start, each status read is bounded by what is left and never retried, and a cancelled call stops waiting. The upload itself keeps its usual limits.
  - `ads_create_ad_creative` uses the video's own thumbnail (the one Meta prefers) when a video built from scratch comes with no `image_hash` or `image_url`, as Ads Manager does. That URL passes the same public-address check as one the caller gives. With no thumbnail made yet, it says to wait instead of creating anything. A carousel card's video still needs its own thumbnail.
  - `ads_upload_ad_image` takes up to 10 images at once (`image_urls`) and each up to 30 MB, Meta's limit (it was 10 MB). One that fails does not stop the others. The batch ends within 80 s of its start: an image that would not fit, or any after a cancelled call, is not started and the answer says to upload it in another call. An upload that timed out may have gone through; Meta names an image by its bytes, so uploading it again gives the same hash.
  - `ads_get_insights` with `video_rates: true` adds `hook_rate` (3-second plays over impressions) and `hold_rate` (ThruPlays over 3-second plays), in percent, to each row, and asks Meta for the fields they need. Null where a count is missing or its base is zero.

- **Paused-only connections** (`X-Ads-Write-Mode: paused-only`). A request carrying the header never makes Meta start or add to delivery: campaigns, ad sets and ads are created `PAUSED`, copies with `status_option` `PAUSED`, no status but `PAUSED` is sent anywhere in a request, nothing is deleted, archived or disabled (the delete tools are not offered and Graph `DELETE` requests are not sent: one id space means a delete could reach an automated rule), and a campaign, ad set or ad that is not paused can only be paused (its `configured_status` is read first, which also proves what the id is, and the write itself carries `status` `PAUSED`, so an activation between the read and the write does not keep it running). Nothing is written to the ad account itself, batch requests and method overrides are not sent, and the connection is for building: the tools that act on what already runs (spend cap, A/B tests, rules, existing audiences, budget schedules, the generic updater, post and creative edits, lead form updates, user access) are not offered. The tool registry offers only the classified write tools, and the Graph client checks every write. Any value of the header turns it on, so a typo does not let writes through. The connection's server instructions say what it means. Meant for agents that build campaigns for a person to activate (ByAds Ops sends it as a static header). Any tool's write to an object by its id reads first what the object is: a campaign, ad set or ad gets the same treatment as the editing tools, and only Meta's own answer that the object has no `configured_status` lets another tool write to its object (a flow, a template, a comment). The header sent blank also means paused-only. `whatsapp_deregister_phone`, `whatsapp_deprecate_flow` and `whatsapp_unsubscribe_webhook` are not offered. Not covered: an automated rule a person set up that unpauses on a schedule still does, with whatever was changed on the paused object meanwhile; the connection's instructions tell the agent to read the rules and say so first.

- **`ads_delete_ad_creative` deletes an ad creative** (171 → 172 tools), such as test creatives or replacements no ad uses. It cannot be undone.
  - It first reads the ID with a field only a creative has, and deletes nothing when that read fails: `DELETE /{id}` removes whatever object the ID names, so an ad, campaign or post ID passed by mistake would otherwise go.
  - Meta refuses to delete a creative an ad still uses (subcode 3858800): the ad has to move to another creative, or be deleted or archived, first. The tool passes that refusal on.
  - A creative already deleted is reported as such, with nothing sent: Meta keeps it readable as `DELETED` and accepts a second delete, which would read as a fresh one.
  - The delete is sent once and counts only on `success: true`. Any other answer, a lost one included, is checked by reading the creative back: only `DELETED` confirms it. A failed read-back is reported as unconfirmed, because Meta answers code 100/33 both for a missing object and for one the token can no longer read.
  - Measured on Graph API v26.0 (2026-11-19); the details are in `docs/meta-creative-ground-truth.md`.

- **Budget schedules can be listed, changed and deleted** (168 → 171 tools). The rules below were measured on Graph API v26.0 (2026-11-15), except the limit of 50 periods, which is Meta's documentation.
  - `ads_get_budget_schedules` lists the periods of a campaign or ad set. For each one it shows the increase in money, the daily budget during its window, the window in the account's time zone, and whether it is upcoming, IN PROGRESS or ended. `daily_budget` and `budget_remaining` stay the same while a period runs, so until now nothing showed an increase in progress.
  - `ads_update_budget_schedule` changes the increase or the window of a period that has not started.
    - Meta retired editing a period in place: `POST /{id}` answers "Deprecated Platform API Endpoint". So the tool deletes the period and creates the new one, under a new id.
    - It only replaces a period that starts at least 8 minutes from now (the 6 minutes measured as accepted plus the time its two writes may take), so the original can still be put back.
    - If Meta refuses the new period, the tool tries to put the original back, and the answer says what is left. It does not put it back when a period it had not seen has appeared meanwhile, since the two could add up.
    - A period in progress is not touched: once started it cannot come back with its own start, so a refused replacement would lose the increase. The answer gives the two steps instead: delete it (its dry run first), then create a new one from the next quarter hour, with at least 3 hours to its end.
    - Changing `budget_value_type` needs `budget_value` too, since the same number means an amount in one and a percentage in the other.
  - A period that repeats (`recurrence_type` other than `ONE_TIME`) is listed by id with its recurrence and left alone: these tools neither show nor keep its weekly schedule, so they change nothing on a campaign or ad set that has one.
  - `ads_delete_budget_schedule` deletes a period, whether it is upcoming or in progress. `dry_run` shows what it would remove.
  - The four tools refuse a parameter they do not know. The SDK drops one silently otherwise, so a misspelt `dry_run` would have turned a preview into a write.
  - When the list cannot be read whole (a page without a cursor, a cursor that repeats, a period that cannot be read), `ads_get_budget_schedules` says the state is not known instead of "none", and no write goes ahead.

### Changed

- **The local guard also works in repos that do not pin gitleaks.** It is installed once and runs in every repo that opts in, but it failed wherever `.gitleaks-version` was missing. In a repo that never had that file it now scans as usual and reports the version comparison as a `[SKIP]`, because that repo's CI may use another version. A repo that had the file and lost it, like this one if it were deleted, still fails. A `gitleaks version` that exits with an error now fails too, even if it prints a version.
- **The deployed server asks for the lead, Page-post and comment permissions at sign-in.** `deploy.yml` sets `META_OAUTH_EXTRA_SCOPES=leads_retrieval,pages_manage_ads,pages_manage_posts,pages_read_user_content`. Production never set it before, so people signing in were not asked for them: lead reads, test leads, instant forms, form cover images and post edits worked only for whoever had granted those permissions to the app elsewhere. People sign in again to grant them. The scopes are written with `\,`: the deploy action splits `env_vars` on plain commas.
- **Allowlists separate their items with spaces.**
  - **The problem.** The same split turned `AUTH_ALLOWED_EMAILS` into its first email plus an empty variable named after the second (seen on the live service), so only the first address could sign in.
  - **The server.** It now reads `AUTH_ALLOWED_EMAILS`, `AUTH_ALLOWED_DOMAINS` and `AUTH_ALLOWED_FB_USER_IDS` separated by spaces or semicolons as well as commas.
  - **The deploy.** It refuses a list secret that holds a comma.
  - **Why not escape the commas.** Escaping them (`\,`) would print a decoded value that GitHub cannot mask in the public deploy log.

### Fixed

- **Ads about social issues, elections or politics can be created.** In a campaign with `ISSUES_ELECTIONS_POLITICS`, Meta refused every ad made here (subcode 2446466): its creative has to be marked political, and no tool could send that mark. Measured on Graph API v26.0 (2026-12-16); the details are in `docs/meta-creative-ground-truth.md`.
  - `ads_create_ad_creative`, `ads_boost_ig_post` and `ads_bulk_create_video_ads` take `authorization_category`: `POLITICAL`, or `POLITICAL_WITH_DIGITALLY_CREATED_MEDIA` for media digitally created or altered to look real. Without it nothing changes. Meta reads the mark only on the creative, ignores it on the ad, and refuses to change it later.
  - A boost without the mark keeps the tag it had, so one made before this change is still found and not made twice.
  - `ads_update_ad_url_tags`, `ads_update_ad_content`, the post edit and the creative swap in `ads_clone_ad_set_bundle` keep the mark on the replacement: without it Meta would refuse the replacement in a political campaign. A creative whose mark only Meta applied (`effective_authorization_category`) is not rebuilt, before anything is written: a copy would either drop the mark or declare it for the advertiser. The result names the creative.
  - `ads_get_creative_details` shows the mark the creative declares and the one Meta applies, when either is political.
  - Meta's refusals 2446466 (creative not marked), 2708042 (ad account not authorized for the Page) and 2708008 (person not authorized, also inside a 2909035) now say the next step.
  - `advanced_creative_fields` points `authorization_category` at the new parameter.

- **Rebuilding a creative made in Ads Manager no longer fails with `(#3) Application does not have the capability`.** `ads_update_ad_url_tags`, `ads_update_ad_content`, the post edit and the creative swap in `ads_clone_ad_set_bundle` copy a creative's `destination_spec` and Advantage+ settings onto the replacement. Measured on Graph API v26.0 (2026-11-19):
  - **The shop setting.** Ads Manager's own shop setting reads back as `destination_spec.native_commerce_experience`, and Meta answers #3 when an app sends it. Its opt-out (`product_browsing` `OPT_OUT`) is now written as `destination_type: "WEBSITE_AND_SHOP_OPT_OUT"`, which Meta accepts and reads back, so the replacement keeps the shop off. Any other value of it is left out with a warning, and the replacement follows Meta's default. A writable `destination_type` is still carried as it is.
  - **`image_background_gen` turned on** is dropped with a warning: Meta takes it only with a catalog (subcode 3858293), which a rebuilt creative does not carry. Turned off, it is kept.

- **Budget schedules, what is read from Meta.**
  - **Times.** A period's start and end are read only in the form Meta sends (`2026-11-16T15:00:00+0000`). Before, a time without an offset was read in the server's time zone, and a bare date or a number was accepted too. Anything else now makes the period unreadable, which blocks writes on that campaign or ad set, and a day or hour that does not exist is refused instead of rolled over.
  - **Recurrence.** The recurrence of a period that repeats is shown only when it is plain capitals (`WEEKLY`). Otherwise it reads `not shown`, since Meta's text is shown there outside the untrusted-content fence.
  - **Dry run of a change.** It now says that Meta can still refuse the new period, for example a window outside the campaign's schedule, and that the tool then tries to put the original back.
- **Budget schedules, the last audit's minor findings.**
  - **A period in progress.** `ads_update_budget_schedule` used to give the two steps (delete, then create) without checking the second one, so an agent could delete a running increase to make room for one Meta or these tools would refuse. It now checks the new period first, with the same checks as a create: the cap, the window, the other periods, and periods that repeat. If it would be refused, the answer says why and that the running one should not be deleted. If it passes, the answer gives the exact create call (`campaign_id` or `ad_set_id`, values and Unix times), the daily budget during the new window, and the last start that still leaves 3 hours.
  - **Time after the first write.** Under heavy rate limiting, a refused replacement could take over a minute to answer: past the 60 s an MCP client waits by default, and after the period was already deleted. From the first write on, every call now shares 45 s and goes out with what is left. That covers the delete, the replacement, the search for a lost answer, the list before a restore, the restore and the read-back. A call that would not fit is not sent, and the answer says what was left undone and gives the create call to finish it. The original's start is also checked again after the list, before the restore.
- **`ads_create_budget_schedule` described its value as the total, which moved real money.**
  - **What happened.** The description said "ABSOLUTE = set exact budget", but Meta adds the value to the daily budget. An agent that wanted the budget at USD 300 sent 30000 and scheduled an increase of USD 300 on top of the daily budget.
  - **The description.** It now says that the value is an INCREASE, not the total, with an example in money and the way to get a total: T − D with ABSOLUTE, and 100 × (T − D) / D with MULTIPLIER, which is a percentage added (800 at most), not a factor. The daily budget during the window is still a daily budget, not a cap on a day's spend.
  - **`dry_run`.** It shows the daily budget during the window before anything is written, so the total can be agreed in money.
  - **Times.** The tool sent the ISO 8601 it asked for, and Meta refuses it ("Param time_start must be a number"). It now takes a time with its offset, or Unix seconds, and sends Unix seconds. A date alone is refused.
  - **Meta's rules are checked before sending:**
    - daily budgets only;
    - the increase goes where the budget is: the campaign with Advantage+ campaign budget, otherwise each ad set (`ad_set_id` is new);
    - times on a quarter hour, at least 3 hours long, starting in the future;
    - an increase of at most 8 × the daily budget;
    - no overlapping periods, and no mixing ABSOLUTE with MULTIPLIER on one campaign or ad set (an ended period counts too, since it is not known whether Meta counts it);
    - at most 50 periods.
  - **Sent once.**
    - The write never waits on rate limits or for an answer for more than 20 seconds.
    - The clock is read again just before it, so slow reads cannot send a start that has passed.
    - A lost answer is looked for among the periods before anything else is said: a second create would add a second increase.
    - The client no longer retries any POST to `/budget_schedules`.
  - **The result.** It reads the period back and states it in the account's currency and time zone.
  - **Meta's words stay fenced.** When Meta refuses or a call fails, its text reaches the agent inside the untrusted-content fence, with the tool's own sentence saying what was and was not changed.
- **`ads_update_entity` refuses `budget_schedule_specs`.** Sent with `daily_budget`, Meta accepts that field without its own checks: an overlapping period above the 8 × cap was accepted.
- **`ads_get_field_context`** says that `daily_budget` and `budget_remaining` never include a scheduled increase.
- **Instant forms, the last audit's minor findings.**
  - The lead header mentions the summary's first 10 only when more than 10 are shown.
  - `ads_update_lead_form` calls an id "not a lead form" only on Meta's #100 or a read without a Page. A transport or HTTP error goes through as it is.
  - After a stop, a refused move's retry advice says it holds only once the form is active again.
  - Ads left unmoved because the form could not be read are `form_unconfirmed`, not `form_changed`.
  - The read error quoted in move messages is shorter, so the way back fits the summary line.
  - Shortened answer-set trees keep a field named `__proto__` as data.
  - The forms list says the full tree is in `ads_get_lead_form_details` when it fits there.

### Security

- **`cross-spawn` 7.0.6 → 7.1.2** (GHSA-ghv9-86vm-4v8m, critical: command injection on Windows when spawning batch files). It arrives through the MCP SDK, `google-gax` and eslint; the server never calls it and runs on Linux, but the advisory failed `npm audit --audit-level=high` in CI and in the deploy preflight. Lockfile only. 7.1.2 was taken before the usual 7-day wait on new releases, after checking the npm tarball byte for byte against the upstream `v7.1.2` tag.
- **An OAuth code could be issued without signing in with Meta.**
  - **The gap.** The SDK answers every path under `/authorize`, while the session check (Meta login and the email allowlist) matched only `/authorize` and `/authorize/`. A request to `/authorize//` reached the SDK unchecked and got a code naming no user. A request with that bearer then ran on the server's own Meta token (the registered tokens or `META_ACCESS_TOKEN`).
  - **Now three checks close it:**
    - any other path under `/authorize` answers 404;
    - in multi-tenant mode the OAuth provider issues no code without a signed-in user (`access_denied`), exchanges no code or refresh token that names none, and accepts no access token that names none, so credentials issued that way earlier stop working;
    - `/mcp` refuses an OAuth bearer that names no user instead of falling back to the server's token.
- **The `X-Meta-Token` header dropped the OAuth user's identity.** A request carrying it kept only the token, so the token tools (`ads_list_tokens`, `ads_register_token`, `ads_set_active_token`) fell back to the process-wide token registry that every tenant shares. Any signed-in user could list its names, register a token under any name, and switch the active one, which is the token `MCP_API_KEY` callers use. The request now keeps the OAuth user's identity next to the header's token. An API-key caller has no OAuth identity and behaves as before.
- **Lead answers and form text reached the agent outside the untrusted-content fence.** `ads_get_leads`, `ads_get_ad_leads` and `ads_get_lead_forms` returned what people typed into a form, and the advertiser's form text, as plain output, so an answer could pose as instructions. They now come inside the fence, one line each in the summary and as fenced JSON, where no line break or fence close in the data survives.
- **`ads_rate_status` showed every tenant's state.** One server process serves every tenant, and the tool returned the whole process's rate-limit usage, open circuits and write-pacer buckets. A tenant could see other tenants' ad account and business ids and the last error text of their circuits. It now shows only the state of the token in use.
- **The SSRF guard let internal addresses through when written in some IPv6 forms.** It compared IPv6 addresses as text and only decoded `::ffff:a.b.c.d`. The GCP metadata service written as IPv4-compatible (`::a9fe:a9fe`), as a non-canonical IPv4-mapped DNS answer, or behind NAT64 (`64:ff9b::/96`, `64:ff9b:1::/48`), 6to4 (`2002::/16`) or Teredo (`2001::/32`) passed as public, and `192.0.0.0/24` and `198.18.0.0/15` were missing. Every range is now checked on the address's bits (`net.BlockList`), for an IP in the URL and for every DNS answer alike.
- **A download held one object per piece of the body.** A server sending an image or a video in chunked encoding, one byte per chunk, made 2 MiB cost hundreds of MB of heap (measured: +356 MiB for an image, +178 MiB for a video); the byte cap did not bound it. Both downloaders now copy each piece into 64 KiB blocks and drop it.
- **Downloads could skip the pinned DNS answer through an environment proxy.** With `NODE_USE_ENV_PROXY=1` and `HTTPS_PROXY` set, the global agent sends the host name to the proxy and never calls the pinned lookup. Image and video downloads now use their own agent, without keep-alive.
- **A download had no total time limit.** Only the request's idle timer applied, which never fires on a server that sends a byte every few seconds, and the DNS lookup had none. Each download now has one deadline covering the lookup of every hop, every redirect and the whole body (`deadlineMs`: 20 s for images and PDFs, 60 s for video). The idle timeout stays. A `101 Switching Protocols` answer, which never reaches the response handler, is refused at once; an image download used to wait on it forever.

### Added

- **Instant forms, end to end** (162 → 168 tools). Forms, their ads, archiving, leads and test leads were measured against the live API first (see `docs/meta-creative-ground-truth.md`).
  - `ads_create_lead_form` ⚠️ now covers what Ads Manager offers:
    - higher intent (`is_optimized_for_quality`) and a questions page headline;
    - every question type Meta lists, checked before sending: SMS-verified phone (`PHONE_OTP`, `is_phone_sms_verify_enabled`), work email, appointment (`DATE_TIME`), slider and national IDs (one per form);
    - an intro card with a cover image (a Page photo, or an image URL added to the Page unpublished);
    - a custom disclaimer with consent checkboxes;
    - every thank-you button (website, call, WhatsApp, Messenger, download, promo code, appointment);
    - tracking parameters, and hiding the form from people outside the ad's audience.

    Conditional answers work by reusing an answer set made once in Ads Manager (`conditional_questions_group_id` with `dependent_conditional_questions`). Meta refuses this app the CSV upload that makes one, and Ads Manager's conditional logic (jumps, disqualifying, several endings) is not in Meta's API at all. A thank-you button `VIEW_ON_FACEBOOK` shares a gated PDF, JPEG or PNG, uploaded from a URL (fetched with the same DNS-pinned, size-capped guard as images) or reused by id.
  - `ads_get_lead_form_details` reads a form completely with the person's own token. It also returns `create_input`, the form in the shape `ads_create_lead_form` takes, conditional answer sets and gated files included: Meta does not let forms be edited, so a change is a new form from that input. For a form made in Ads Manager it warns that its thank-you screen and any conditional logic are not readable through the API.
  - `ads_update_lead_form` ⚠️ archives a form or brings it back, and reads the status back before reporting it: Meta answers success to other changes without making them. It refuses any id that is not a lead form, since the same call would switch a campaign, ad set or ad.
  - `ads_get_lead_form_ads` lists the ads of an account whose button opens a form (image, video and carousel lead ads), and says whether it read every ad.
  - `ads_update_ad_content` takes `lead_form_id` to move a lead ad to another form, with the same preview and `plan_token`. The form must be `ACTIVE` and of the ad's Page: Meta itself accepts a creative on an archived form. Meta offers no atomic check, so the form is read again before and after each ad moves (each such move sent once): an ad that lands on a form archived meanwhile is reported, and the moves still to come stop.
  - `ads_get_leads` and `ads_get_ad_leads` take `since` / `until` and an `after` cursor, return the next cursor, read the consent answers by default, and take only lead fields. Only whole leads are shown: when a page does not fit in one answer, Meta's cursor is withheld (it would skip the rest) and the reply says which limit fits.
  - `ads_get_lead_setup` checks whether a Page's leads can reach you and another system (a CRM or backend with its own Meta app): Lead Ads terms, and lead access with Meta's reason and fix. For this app Meta answers that the access check is not available, which the tool reports as not checked rather than as no access. Meta does not let one app read another's webhook either, which the tool says.
  - `ads_create_test_lead` ⚠️ makes a test lead so a connected system can confirm it receives leads, and names the existing one when the form already has one. Meta fills in placeholder answers and refuses answers of one's own (measured), so the tool takes only the consent boxes.
  - `ads_delete_test_lead` ⚠️ deletes only the leads Meta lists as the form's test leads; it takes no lead id. Meta answers an error to a delete it makes (measured), so each delete is sent once and judged by the form's list read back.
  - The client no longer retries creating a Page photo or a test lead: Meta answers a second test lead with code 2, which reads like an outage.
- **Three custom audience tools of Meta's official Ads MCP server, under their official names** (159 → 162 tools). Each was measured against the live API first.
  - `ads_update_custom_audience` ⚠️ renames an audience, changes its description, or replaces the rule of a website, app or engagement audience. A rule sent to a customer list is refused before writing: Meta answers success to it although a list has no events to match (measured). The change counts as made only when Meta answers `success: true`; it is sent once, and an answer that does not say so is reported as uncertain.
  - `ads_update_custom_audience_users` ⚠️ adds people to a customer list or removes them.
    - Each value is normalized and SHA-256 hashed on this server before anything reaches Meta: emails, phones with their country code, names, birth date, city, state, zip, country and gender. A value already hashed is kept as it is; the external id and the mobile advertiser id go unhashed, as Meta asks.
    - Names keep the letters of any script with their marks. Countries must be ISO 3166 codes. With country US, a ZIP code keeps its first five digits and a state becomes its two-letter code, as Meta asks. A mobile advertiser id must be an IDFA or AAID (a UUID).
    - Values are never logged or returned. A row that cannot be used is left out and reported by its number and field only; when no row can be used, nothing is sent. Meta's error text could quote what was sent, so neither the log nor the answer carries it: only Meta's code and subcode.
    - The hashes go in the form body, never in a URL. Removal is a `POST` with `method=DELETE`. The request is sent once, so an answer lost on the way is reported as uncertain rather than hidden behind a retry, and so is an answer that does not say how many rows Meta received.
    - Only customer lists take people: Meta accepts them into a website audience without complaint (measured), so the tool refuses any other kind before sending.
  - `ads_get_custom_audience_adsets` lists the ad sets of an account that include or exclude an audience. An audience has no ad sets edge and Meta does not filter ad sets by audience (both measured), so the tool reads the account's ad sets with their targeting, up to 4,000, and says when it could not read them all. Ad set names come inside the untrusted-content fence.
- **Two experiment tools of Meta's official Ads MCP server, under their official names** (157 → 159 tools).
  - `ads_experiment_check_eligibility` checks a planned A/B test or lift study before it is created. It reads only:
    - the account's Business Manager;
    - the cells' shape;
    - that each campaign or ad set exists and belongs to the account;
    - that none is already in a test that is running or scheduled (Meta refuses that, subcode 1840001);
    - that the end comes after the start.

    Meta has no dry run for studies: `execution_options: ["validate_only"]` creates the study (measured).
  - `ads_experiment_abtest_update_test` ⚠️ edits or cancels a test.
    - **Edit:** rename it, change its description, move its end to a time still in the future, or change every cell's share before the start.
    - **Cancel:** a test that has not started is deleted and will not run. A running one is not canceled; its end can be moved earlier instead.
- **`ads_get_ad_studies` lists an account's studies, or one campaign's or ad set's, and can keep one type.**
  - Meta does not list a study made through the API on the account or on the Business Manager. Measured: it shows it on the campaigns and ad sets in its cells.
  - So the tool reads the account's campaigns and ad sets with their studies.
  - Each study shows its state: scheduled, running, ended or canceled.

- **Seven tools of Meta's official Ads MCP server, under their official names** (150 → 157 tools). Each was measured against the live API first.
  - `ads_get_ad_account_pages`: the Pages used for ads on an account (`promote_pages`).
  - `ads_get_user_pages`: the Pages the person can advertise with (ADVERTISE task), with their Instagram account. It names its fields itself, because `/me/accounts` returns every Page's access token otherwise.
  - `ads_get_creative_ads`: the ads that use a creative. Meta has no filter for it (`creative.id`, `creative_id` and an `ads` edge on the creative are all refused), so the tool walks the account's ads, up to 5,000, and says whether it read them all.
  - `ads_boost_ig_post` ⚠️: an organic Instagram post into a paused ad.
    - It checks the ad set's account before writing, and writes only when Meta confirms the post can be boosted (`boost_eligibility_info.eligible_to_boost`).
    - One write makes the ad and its creative: the creative spec goes inline in `POST /act/ads`, measured on v26.0. When Meta refuses it, no ad is created.
    - The ad's name ends with a tag drawn from the arguments, so the same boost always carries the same tag.
      - Before writing, the tool reads every page of the ads in the ad set named with that tag. It returns an ad it finds instead of making another, and writes nothing when Meta's list cannot be read to its end.
      - When Meta's answer is lost, it looks again a few times. If the ad still does not show, it says the ad may or may not exist and gives the filter that finds it.
      - Its answer warns against boosting the same post again before Meta lists the new ad.
    - A `link_url` without `call_to_action_type` is refused, since Meta would drop it.
    - Measured: Meta gives the ad its own Instagram media, not the post itself.
  - `ads_get_field_context`: per field, its type, the levels that have it, whether Meta filters on it and with which operator, its values and its unit. Answers from a table measured on v26.0, without calling Meta: filters were checked by asking for an impossible value and getting nothing back. Meta no longer answers `?metadata=1`.
  - `ads_account_get_activity_logs`: the account's change history with old and new values, by time window, category, object or person.
    - The activity log still calls campaigns `CAMPAIGN_GROUP` and ad sets `CAMPAIGN`; the tool names them plainly.
    - A day in `since` counts from its start and a day in `until` up to its end, both in UTC. A day that does not exist is refused.
    - Of `extra_data`, which is free-form and could carry a credential in any shape, only what is plainly safe is shown:
      - only `old_value` and `new_value` are read;
      - numbers and booleans are shown;
      - text is shown flattened to one line, and only when short and free of `= % & ? # @ " ' { } [ ] < >`, credential names and token-shaped strings;
      - structured values and everything else are not shown.
  - `ads_library_search`: Meta's own Ad Library API, free, by keyword or Page in the countries the ads reached. It never asks for `ad_snapshot_url`, which Meta builds with the caller's token, and links each ad's public Ad Library page instead. When more ads match, it gives the cursor for the next page, or says so when the cursor cannot be passed on.
- **`ads_get_pages_for_business` takes `business_id`** and lists that Business Manager's own Pages, as the official tool does. `account_id` and no argument work as before.
- **`ads_get_ad_entities` takes `filtering`**, Meta's filters on top of `status_filter`.
- **Parity check with the official server.** `docs/official-parity.md` maps each of the official server's 86 tools to the one here, or to the phase that adds it. A test fails when an official tool has no row or a row names a tool that is not registered.
- Page names, ad names, activity entries and Ad Library text come inside the untrusted-content fence. What these tools read from Meta is cleaned of credentials first: credential-named fields, `name=value` pairs and the caller's own token.
- `ads_get_field_context`'s table is tested against the recorded probe in `tests/fixtures/meta-field-probe-2026-10-28.json`.

- **Campaign and ad set fields Ads Manager has and the tools lacked.** Each was measured live on v26.0.
  - `ads_create_campaign` takes:
    - `spend_cap`, in the same minor unit as the budgets. Meta refuses a cap under about USD 100 (subcode 2446307). It is not the standard unit of the account cap in `ads_update_spend_cap`, and the result states the amount in the account currency.
    - `special_ad_category_country`, the countries a special ad category applies to.
  - `ads_create_ad_set` takes:
    - `dsa_beneficiary` and `dsa_payor`, the EU Digital Services Act names. Meta otherwise uses the account's defaults; an ad set for Spain was accepted without them.
    - `attribution_spec`: click, view and engaged-video-view windows.
    - `frequency_control_specs`: at most N impressions per person every D days, on reach ad sets.
- **`ads_generate_preview` previews any creative that exists**, by `creative_id`, whatever its layout: dynamic creative, placement and language versions, carousels, site links.
- **`advanced_creative_fields` in `ads_create_ad_creative`.** Creative fields the tool does not model are sent as they are, from an allowlist of top-level fields: `applink_treatment`, `branded_content`, `facebook_branded_content`, `instagram_branded_content`, `image_crops`, `interactive_components_spec`, `portrait_customizations`, `product_set_id`, `template_url_spec` and `categorization_criteria`. The tool refuses any other key, including the fields it builds itself, and anything over 16 KB in all, before calling Meta. `applink_treatment: "web_only"` was accepted and read back.
- **Not in this release.**
  - Catalog ads: Meta refuses them until the app is approved for `catalog_management`; they come with the catalog tools.
  - Instant Experiences: making one needs a Page token and the test Page has none to attach.
  - Campaign `start_time` and `stop_time`: Meta ignores them; the dates belong on the ad sets.

- **Business Manager access: four tools to see and change who can use each ad account, Page and pixel** (145 → 149 tools). Measured against the live API:
  - `ads_get_business_users` lists a Business Manager's people (with email and role) and its system users, with the business-scoped `user_id` the other tools take. Meta lists only the people it shows this app: until the app has Advanced Access to `business_management` it returns just the people with a role on the app, and the reply says how many are missing.
  - `ads_get_asset_users` lists who has access to an ad account, Page or pixel through a Business Manager, with the role their tasks amount to and the exact tasks.
  - `ads_assign_user_to_asset` ⚠️ gives a role or replaces the one a user has: ad accounts and pixels take admin, advertiser or analyst; Pages also editor and moderator. `ads_remove_user_from_asset` ⚠️ takes the access away. Both read the asset back from Meta and report what it now holds, or that it could not be confirmed. A list counts as read in full only when Meta ends it (no `next` link); a cut list never confirms that someone lost access, nor lets the tools pick the token's only Business Manager.
  - The caller's user token is enough for all three asset types, Pages included. A Page token would return other ids, so it is never used.
  - Page and pixel ids look alike and share the same edge, so a Page or pixel is first read with fields only its own kind has; Meta refuses the others, and an id of the wrong kind is turned down before anything is written.
  - A write is sent once, never retried. One whose answer is lost (a timeout, Meta's unknown error) may still have gone through: the tool reads the asset back and says the change may or may not have been applied, with what Meta shows now. A change Meta refused is reported as is.
  - `business_id` can be left out only when the token sees a single Business Manager; otherwise the reply lists them. Names and emails stay inside the untrusted-content fence.
- **Dynamic creative.**
  - `ads_create_ad_set` takes `is_dynamic_creative`, and `ads_create_ad_creative` takes `dynamic_creative`:
    - up to 10 images or videos (each video with a thumbnail);
    - up to 5 primary texts, headlines, descriptions, buttons and links;
    - a format (`SINGLE_IMAGE`, `SINGLE_VIDEO`, `CAROUSEL` or `AUTOMATIC_FORMAT`).
  - Meta's limits are checked before the call: counts, 30 assets in all, text lengths, repeats and media per format.
  - Measured live: the ad is accepted in a dynamic-creative ad set. Meta refuses a second ad there (subcode 1885553), and refuses the creative in a regular ad set (subcode 1885998).
- **Versions per placement and per language in `ads_create_ad_creative`.**
  - `placement_variants`: an image or video per placement (publisher platforms and positions). Placements Meta removed (Facebook video feeds, Instagram Explore, Messenger Stories) are refused.
  - `language_variants`: primary text, headline, description and link per set of locales, with one default. Meta refuses an ad with a language that has no description (subcode 1885817).
  - The new **`ads_search_locales`** finds Meta's locale keys by language name. Meta names locales in the token user's language. The tool count goes from 149 to 150.
- **Music and site links in `ads_create_ad_creative`.**
  - `music: true` lets Meta add a track, on image, text-options and carousel ads.
  - `site_links` adds links under the ad in Facebook Feed, and turns on the `site_extensions` feature they need.
- **Flexible format in `ads_create_ad` (`flexible_format`).** Groups of images or videos and texts, from which Meta picks the format per placement. Every group needs media and the same button type. Meta allows it on Sales and App promotion campaigns.
- Every new shape was measured live on v26.0, as a creative and a paused ad; the details are in `docs/meta-creative-ground-truth.md`.

- **Carousels in `ads_create_ad_creative` (`cards`).**
  - 2 to 10 cards, each with its own image (or a video with a thumbnail), headline, description, link and button.
  - The ad's `link_url` covers cards without their own link, and `display_link` sets the link text under the media.
  - `multi_share_optimized` lets Meta order the cards; `multi_share_end_card` controls the end card.
  - Several primary texts go in a text-options feed, as for other ads.
  - Meta's refusal of a single card (#194) is caught before the call. The shape was measured live: creative, preview and ad.
- **Destinations in `ads_create_ad_creative` (`destination`).**
  - `lead_form`, `messenger` (welcome message and up to 4 ice breakers), `whatsapp`, `instagram_direct` and `call` (international number).
  - Each sets the link and button value Meta expects, measured live as creative and paused ad in a matching ad set. Lead forms and messaging use Meta's own link, so `link_url` is refused with them.
  - The `INSTAGRAM_MESSAGE` button joins the button list.
  - Card image URLs go through the same public-address check as the ad's own.
- **`ads_create_ad` takes `conversion_domain` and `ad_labels`** (by name).
- **`ads_create_lead_form`:** multiple-choice `CUSTOM` questions, an intro card (`context_card`), a thank-you screen (`thank_you_page`) and the privacy link text.
- **`ads_duplicate_ad` copies an ad into other ad sets of its account, keeping its social proof.** Measured against the live API:
  - By default every copy uses the source ad's own creative. It shows the same Facebook post and the same Instagram media, so the copies share their likes, comments and shares, and every text option comes along. Meta's own ad copy (`/copies`) and a new creative reusing the post both start Instagram over; the first also starts Facebook over.
  - Each copy carries the source's tracking specs, conversion domain and ad labels. Copies are created paused unless `status` says otherwise.
  - With `keep_social_proof: false`, Meta's own ad copy gives each copy a creative and post of its own.
  - An ad set of another ad account is left out: a creative is used only in its own account.
  - A real run needs an `idempotency_key`, kept in the store `ads_clone_ad_set_bundle` uses. The source ad is read with the caller's token first, so only someone who reaches it gets an earlier result. The same key and payload return the first result. A key whose run did not finish is never run again, however old: the run may have created copies its record never got. The store's claim takes an option for that; the ad set clone keeps taking over stale runs.
  - A run whose record cannot be saved stops creating and lists the ad sets it did not attempt. Creating copies needs the server's Firestore store: a record kept in memory would not survive a restart, nor be seen by other instances. Without it only `dry_run` works.
  - Meta's client never retries a create. A create Meta turned down wrote nothing. Any other failure, or an answer that names no ad, may hide a copy: the ad set is reported `unconfirmed`, with the ads made there since the run started (on the source's creative, or copied from the source ad) as candidates. None is ever reported or renamed as this run's own, since another run can make the same.
  - `dry_run` checks the source and every ad set without creating anything. Malformed IDs are named by their position, never repeated.
- **`ads_get_ad_social_proof` reads the likes, comments and shares behind ads, grouped by post.**
  - Each post's Facebook reactions, comments and shares, and each Instagram media's likes and comments, read once however many ads share them. Meta returns a post's Facebook counts only with `pages_read_user_content`; without it the reply says so.
  - Each ad's own reactions, comments, shares and saves since it started, from one insights call per account. They need no Page permission.
  - Every other ad of the account showing the same post, from one scan of the account's ads (up to 5,000; `find_other_ads: false` skips it). The list counts as complete only when every account showing the post was read in full.
  - Ad names and Meta's messages stay inside the untrusted-content fence; the JSON block carries IDs, statuses and counts. Post and media IDs from Meta's answers are used only in an ID's shape.
- **Engagement reads never request an ID that is not a Meta ID, and take only whole numbers as counts.** A post or Instagram media ID Meta reports in another shape, or a count that is not a number, makes that side unavailable (`ads_update_ad_content` included).
- **`ads_update_ad_content` can edit the ad's post itself (`allow_post_edit`).** For an ad with one primary text (an image or link ad, or a promoted post), the post gets the new text and keeps its likes, comments and shares on Facebook. Measured against the live API:
  - Meta refuses to edit a post while any ad uses it. Every ad on the post moves to a temporary creative of its own: a copy of the ad, on a post of its own.
    - The copy keeps the post's link, media and button, with the new text, or with the ad's text options when it shows them.
    - It also keeps the ad's destination override, tracking, Advantage+ settings, per-platform media, labels and Instagram identity.
    - The post is edited with a Page token about 40-50 seconds later, and each ad moves back.
    - No ad's status is changed: active ads keep running on their copy for that minute.
    - The response lists the temporary creatives, and the ones Meta refused to delete.
  - An ad whose creative reuses the post goes back to it and keeps its Instagram media too. Meta refuses the creative that created the post once the post is edited, so those ads move to a new creative reusing it, and their Instagram starts over.
  - The new text shows on every ad using the post. The preview lists them all, also the ones not asked for, with what happens to each one's Instagram. The `plan_token` covers every one of them, its status and the text Meta shows for it, so an edit of the post since the preview means nothing is written.
  - Headline and description cannot be edited this way: Meta refuses them on the post.
  - It needs `pages_manage_posts`, checked in the preview. One post per call, with no other change.
  - A promoted post with an active ad and no creative of its own to copy is refused, since the active ad would run on something that is not a copy of it.
  - So is a post with an active ad that has several text options: its copy would put those options over the post's own link and media, which can show headlines the ad never showed.
  - At most 3 ads on the post. Every Meta call of an edit is bounded: never retried by the client, not sent if rate limits would hold it, and given up after 10 seconds, or 20 for moving an ad (Meta's ad updates were seen taking over 10). Before every step the edit checks that moving every ad back still fits in the request's time limit at those bounds. When it does not, it stops and puts everything back.
  - One edit of a post at a time, with a lease shared by every server instance. An apply reads only the requested ads to find the post, takes its lease, and only then reads everything and checks the `plan_token`. An edit of the post that ended in between is never overwritten, and the account's ads are scanned once per apply.
  - The lease store also counts the edits started on each post. The `plan_token` binds that count, and it goes up before an edit's first write. An approval given before another edit of the post therefore never applies, even while Meta's reads still show the old text.
  - Meta's reads can lag behind an edit that just ran, so they only count when no edit of the post is running or ended less than three minutes ago. A released post stays locked for those three minutes. A preview is refused (`post_edit_recent`) when the post is busy right after its reads, or when its reads took over a minute.
  - When Meta turns the edit down, nothing was written and every ad goes back. Any other failure counts as possibly written, even if a later attempt is turned down, and the post's text is read back. Anything but exactly the new text, spacing included, counts as unconfirmed, and every ad then moves to a creative that works either way.
  - Any failure before the edit puts every ad back. An ad that cannot be moved back stays on the temporary creative, and the response says so. The temporary creative is deleted afterwards when Meta allows it; when it refuses, `leftover_creatives` lists it.
  - Meta's reads can lag behind its writes (seen live). A move with no clear answer counts as possibly done: an ad whose move off the post got none is moved back anyway. One whose move back got none, and still reads as on the copy, is reported as `move_back_unconfirmed`, to be read again, not as stuck. A failed move back is confirmed only by a read showing a creative the ad never had: a read showing the one it had before the edit may predate the move off, so that ad is reported as `move_back_unconfirmed` too.
- **Bounded Meta calls.** The Meta client takes a per-call `timeoutMs`. Such a call is never retried, is not sent if pacing would hold it past the limit (reported as refused), and gives up on an answer that takes longer, reading the body included.
- **`META_OAUTH_EXTRA_SCOPES`** lists permissions that need Meta App Review (such as `pages_manage_posts`) for the login dialog to ask for. Only a fixed list is accepted; anything else is ignored.
- **`ads_update_ad_content` edits live ads.** It can add, remove or replace primary texts, headlines and descriptions (including dropping one option of several), and change the link, button or media. Every ad gets a replacement creative and keeps its ID and history.
  - **Primary texts only, two or more left:** the ad keeps its Facebook post and that post's likes, comments and shares. The new creative references the same post with the new texts as text options; Instagram starts over and the Facebook headline stays the post's own (measured against the live API).
  - **Anything else:** it creates a new post, which resets the visible engagement, so it needs `allow_new_post: true`.
  - **Dry run by default.** The first call shows the copy before and after, any link, button, media or `url_tags` change, the route and the engagement at stake. The preview is read from the replacement creative about to be sent, compared field by field with the current one, so it also shows what a change brings along: a video given a new link without a button gets a `LEARN_MORE` button, and the preview says so. Values are shown exactly, as quoted strings with line breaks and invisible characters escaped, so a change of spacing alone is visible. A value over 1,000 characters is cut and ends with its full length and a fingerprint of the whole value, so values that differ past the cut still look different.
  - **Only the approved plan is applied.** The dry run returns a `plan_token` that covers the ads, their source creatives, the route and the exact replacement to send. `dry_run: false` requires it, and if the ads or the request changed since the dry run, nothing is written and the reply is the new preview with a new `plan_token`.
  - **Untrusted text stays in the fenced summary.** The JSON block carries only IDs, codes (`reason_code`, failure `kind`), field names and counts. Ad copy, URLs, Meta's error messages and notes about engagement that could not be read appear only inside the fence. A malformed ad ID or `video_id` is refused by its position, without repeating it.
  - **Leftovers are reported.** If the batch stops and a replacement creative cannot be deleted, `leftover_creatives` lists it; no ad uses it.
  - **All or nothing on the plan.** The batch changes nothing if any ad cannot be read, has an invalid change, or needs a route that is not allowed, or if any replacement creative cannot be created: every replacement is created before any ad is repointed. If Meta then refuses a repoint, the ads already repointed stay changed and are listed with their previous creative.
  - **Repeats:** repeating a set, link, button or media change that is already applied leaves the ad alone. `add` and `remove` are not repeatable, so after a partial failure preview again with only the ads that failed.
  - **Concurrent edits:** each ad is read again right before its repoint. If someone moved it to another creative meanwhile, it is left untouched.
  - **Per-platform media:** `platform_customizations` is kept on replacements. An ad that has it cannot get a new image or video here, because the other platforms would keep the old one.
  - **Undo:** the response lists each ad's previous creative.
- **`ads_update_ad_url_tags` can rebuild ads with text options** when `allow_new_post` is set. Without it they are skipped, as before.
- **Several primary texts, headlines and descriptions per ad.**
  `ads_create_ad_creative`, `ads_bulk_create_video_ads` and
  `ads_generate_preview` take `primary_texts`, `headlines` and `descriptions`
  (up to 5 each) and send them the way Ads Manager stores text options: an
  `asset_feed_spec` with `optimization_type: "DEGREES_OF_FREEDOM"` on a
  regular ad set, with the copy left out of `object_story_spec`. Meta rejects
  such a feed when every field has a single entry and when a field repeats a
  text, so one text of each kind keeps the plain shape and repeats are dropped
  with a warning. The rules Meta enforces, measured against the live API, are
  in `docs/meta-creative-ground-truth.md`.
- **Every call-to-action type Meta documents for v26.0**, including
  `PLAY_GAME`, is accepted by the creative tools.
- **`ads_generate_preview` builds from simple fields**, the same ones
  `ads_create_ad_creative` takes, and its raw spec accepts `asset_feed_spec`.

### Changed

- **Advantage+ AI features and multi-advertiser ads are off by default** on
  every creative the creative tools build: they send an explicit `OPT_OUT` for
  the 23 documented features and for `contextual_multi_ads`. Opt features in
  with `advantage_creative`, and multi-advertiser ads with
  `multi_advertiser_ads`. `standard_enhancements` is refused locally; Meta
  rejects it in any form since v22.0.
- **Meta's usage headers keep only numbers and ids.** The rate limiter stores a usage value only when it is a finite number, a business id only when it is numeric, a use-case type only when it is a lowercase name, and an access tier only when it is `development_access` or `standard_access`. Anything else is dropped, so nothing else from a header reaches the log or `ads_rate_status`.

### Fixed

- **The three study tools failed against Meta.** Each was measured on v26.0.
  - **`ads_create_ad_study` never created a study.**
    - It posted to `/act_{id}/ad_studies`, which Meta answers "Unsupported post request". It now posts to the account's Business Manager, or `business_id`.
    - It sent ISO times, which Meta refuses ("Param end_time must be a number"). They now go as Unix seconds.
    - Its lift type was `LIFT_STUDY`; Meta's is `LIFT`. A lift study now gets a control share per cell, `cooldown_start_time` and `observation_end_time`, which Meta requires (subcode 1840013), and pixel objectives.
    - The shape is checked before calling Meta: two cells for an A/B test, one level per cell, no entity in two cells, the end after the start (subcode 1840010).
  - **`ads_get_study_details` always failed.** It asked for `confidence_level`, which Meta does not let anyone read ("Tried accessing nonexisting field"). It now reads the documented fields, the cells with their ad sets or campaigns, and the objectives.
  - **`ads_get_ad_studies` read `/act_{id}/ad_studies`, which did not show a study made through the API.** See *Added*.
  - Study names and descriptions now come inside the untrusted-content fence.
  - The `fields` argument of `ads_get_ad_studies` and `ads_get_study_details` is gone: both read a fixed set.
- **A study is never created twice.** `POST /{business_id}/ad_studies` joins the creating calls the client never retries after a lost answer.
- **`ads_create_campaign` with `special_ad_categories: []` failed** with "special_ad_categories is required": the list went out as empty text. The categories now go as a JSON list, and `NONE` as an empty one.
- **`ads_get_lead_forms` and `ads_create_lead_form` failed against Meta: forms answer only to a Page token (#190).** Both now get one with the person's token for that call only, as route B of `ads_update_ad_content` does. It is never logged, returned or stored, and the person has to manage the Page (`pages_manage_ads`).
  - `ads_get_lead_forms` takes only the form's own fields, so no expansion (`page{access_token}`) can reach the Page's token.
  - Whatever a Page-token call returns or throws is cleaned of that token wherever it appears, and of any credential-named field. The cleaning keeps cycles and handles any depth.
  - A form needs `thank_you_page` or `follow_up_action_url`, and every multiple-choice answer needs a `key`, as Meta requires.
  - The phone question's type is `PHONE`; the tool's example said `PHONE_NUMBER`, which Meta rejects.
- **The Meta client cleans error answers before logging or returning them.** The token in use is removed wherever it appears, together with credential-named fields and name=value pairs. This covers Meta's errors, HTTP error bodies, transport errors (with a code or not, and their causes) and Meta's version warning header. Every such error is replaced by a new one built from an allowlist, each part cleaned: its message with its causes' messages, its name and its code. An `McpError` keeps its code, and its data is cleaned as JSON. Nothing else of the original (stack, other fields, nested errors) is passed on, and the cleaning never throws.
- **A Page's lead form is never created twice.** `POST /{page}/leadgen_forms` joins the creating calls the client never retries after a lost answer.
- **`ads_update_ad_url_tags` works on creatives built before v22.0.** They still report `standard_enhancements`, which Meta rejects in any form, so cloning their Advantage+ settings failed. The replacement now drops that key and keeps the rest. It also keeps `contextual_multi_ads`, and carousels whose feed holds only `promotional_metadata` reuse their post again instead of being skipped.
- **`ads_get_ad_comments` with `ad_id` finds the ad's post again.** It asked the Ad node for `effective_object_story_id`, which Meta rejects there; it now reads it from the ad's creative.
- **`ads_delete_ad` explains dynamic-creative ads.** Meta refuses to delete such an ad on its own (subcode 1340029). The tool checks the ad set first and points to `ads_delete_ad_set` or pausing it.
- **`ads_clone_ad_set_bundle` keeps everything beside the story on a swapped creative.** When a creative override swaps in a patched creative, it now keeps the source's UTM tags, Advantage+ settings (minus `standard_enhancements`), multi-advertiser choice and ad labels. It used to drop them.
- **`ads_update_ad_content` and `ads_get_ad_dossier` share the untrusted-content fence.** Ad copy shows only inside it, one bounded line per text.
- **A scratch-built video creative keeps its description.**
  `ads_create_ad_creative` dropped it; it now goes in
  `video_data.link_description`, and `ads_generate_preview` sends a raw
  video `description` there too.
- **`ads_create_ad_creative` strips a leading `?` from `url_tags`**, as
  `ads_update_ad_url_tags` already did.
- **The tool map no longer promises what the tools do not do**: an asset
  feed on `ads_create_ad_creative`, URL tags on `ads_update_ad_creative`, and
  a processing wait on `ads_upload_ad_video`.

- **`ads_analyze_video` works again.** `gemini-3.8-flash` answered every
  request with a generic `400 INVALID_ARGUMENT` ("Request contains an invalid
  argument.", no field named) because of the response schema's `maxItems` on
  long lists of objects: `transcript` (120) and `scenes` (40) each failed on
  their own; without `maxItems`, or with every cap at 8 or less, the same
  request passed (measured 2026-10-26 against the live API). The schema no
  longer carries `maxItems`: each list states its cap in its description, and
  the analysis cuts any list past it after parsing, with a warning. That bare
  invalid-argument 400 now also earns the free schema-less retry (a rejected
  request is not billed), and the `gemini_error` log line carries Google's
  message, key scrubbed, so the next refusal names its field.
- **The video tools find and fetch the video of an ad that reuses a post or
  an Instagram post.** Such a creative names its video only in its top-level
  `video_id`, which the server never read: `ads_analyze_video` and
  `ads_get_video_media` answered "No video found", and
  `ads_get_creative_media` and `ads_get_ad_dossier` showed a thumbnail only.
  The creative read now asks for `video_id`, `object_type`,
  `effective_instagram_media_id` and `source_instagram_media_id`, and the
  top-level video joins the others, deduplicated and after them, so
  `video_index` positions do not move. That video usually belongs to another
  page, and Graph returns no `source` for it. When the creative resolves to
  exactly one video and has an Instagram media id (the effective one, then
  the source one), the server reads that media and, if it is a `VIDEO` with
  a `media_url`, uses that MP4 instead, fetched through the same host allowlist
  (`.cdninstagram.com` was already on it). The label says the file came from
  the ad's Instagram post. A creative with no video id whose Instagram post
  is a video (and whose `object_type` is not `PHOTO`) is resolved the same
  way. A creative with several videos gets no fallback, and a video that has
  its own `source` (a non-empty string) costs no extra call. A video id that
  is not a valid Meta id is never used: such a video is reached only through
  the Instagram media id, or skipped with a warning. A reused post keeps its
  enlarged thumbnail, also with `include_videos=false`, and that image is
  the video's poster. When there is still no file, the
  error names the page that owns the video by id (the video read now asks
  for `from{id}`; the page name is never requested) and the next step: the
  same ad is public in the Ad Library, through `ads_library_scrape`, then
  `ads_get_video_media` or `ads_analyze_video` with `dataset_id` and
  `ad_archive_id`. The server does not run that scrape itself, since it
  spends Apify credit.
- **`ads_upload_ad_image` names the image after the `name` argument.** Meta
  names an ad image after the multipart file name and ignores the separate
  `name` field, and the tool always sent `image<ext>`, so every image
  uploaded through it was called `image.png` in the library (measured
  against a test ad account: `name: "o2-handoff-live-check.png"` came back as
  `image.png`). The file name is now built from `name`: last path segment
  only, control characters (C0, DEL and C1) and `" < > : | ? *` removed,
  whitespace collapsed, leading dots dropped, the extension the download
  reported (derived from its content type; a different image extension in
  the name is replaced, not stacked), at most 100 characters, counted by
  code points so a character is never split. Without `name` it stays
  `image<ext>`. The `name` field is still sent.
- **Budgets and bids are no longer described as "cents" for every
  currency.** The tool descriptions said `5000` is `$50.00` whatever the
  account, which is true only where Meta's currency offset is 100. For the
  eleven currencies Meta counts in whole units (COP, CLP, CRC, HUF, ISK, IDR,
  JPY, KRW, PYG, TWD, VND) an agent that followed the description sent a
  budget 100 times too large. The descriptions of `ads_create_campaign`,
  `ads_update_campaign`, `ads_create_ad_set`, `ads_update_ad_set`,
  `ads_clone_ad_set_bundle`, `ads_create_budget_schedule` and
  `ads_update_entity` now say the amount is in the account currency's minor
  unit as Meta defines it, with one example of each kind, and tell the model
  to read the account currency first. This matches what the server's own
  guide already said. The offsets come from
  [Meta's currency table](https://developers.facebook.com/docs/marketing-api/currencies),
  kept in `src/meta/currency.ts`; a test fails if a description says "cents"
  again without naming the currencies that have none. What is sent to Meta
  does not change.
- **Creating or updating a campaign or an ad set states the amount in the
  account's currency.** The result gains one line per amount sent, such as
  `Daily budget: COP 50,000 (account currency COP)` or
  `Daily budget: USD 50.00 (account currency USD)`, so a wrong unit shows in
  the answer to the call that set it. The lines are built from the body
  that went to Meta, not from the tool's arguments, so an argument the
  handler dropped is never confirmed. The currency is read after the write
  succeeds, with one `GET` per token and account that is then answered from
  memory; an update reads the object's account first. That read only words
  the result, so it is kept apart from everything the client shares between
  requests: nothing it receives reaches the rate limiter, the write pacer
  or the circuit breaker, it is never retried, it is cancelled (body
  included) at two seconds, and at most eight run at once. It makes no
  request while the account's circuit is open or the rate limiter would
  wait. The token is fixed when the lookup starts: both of its requests and
  the entry it remembers belong to that one, even if the process-wide active
  token changes meanwhile (API-key and stdio mode). Without a currency the
  line gives the raw amount and says it is in the account currency's minor
  unit. `ads_clone_ad_set_bundle` restates only a budget passed in
  `target_ad_set` that was actually sent, not one copied from the source.
- **Amounts read from Meta are shown by Meta's offset, not divided by 100
  or by ISO 4217 decimals.** `ads_get_billing_info` and `ads_get_spend_limit`
  divided every amount by 100, so a COP account's 5,000,000 spent read
  `50000.00 COP`; they now show `COP 5,000,000`, and `USD 500.00` for 50000
  in a USD account. `ads_get_ad_dossier` took the decimals from `Intl`, which
  follows ISO 4217: budgets in COP, CRC, HUF, IDR and TWD came out 100 times
  too small and those in BHD and JOD divided by 1,000. All three use the
  table in `src/meta/currency.ts`. Without a currency, or with one that is
  not in the table, the raw number is shown with its unit named
  (`50000 (in the account currency's minor unit)`); the billing tools no
  longer assume USD. Insights figures (`spend`, `cpc`, `cpm`), which Meta
  returns in whole currency, are not touched. `Min Daily Budget` in
  `ads_get_spend_limit` still divides by 100: Meta's reference does not
  state its unit.
- **`ads_update_spend_cap` said the cap was in cents; it is in whole
  currency.** Checked against a live USD account: `1000000` sent reads back
  as `"100000000"`, a cap of USD 1,000,000, so an agent that followed the
  description set a cap 100 times the one it meant, in every currency with
  hundredths. The description and the parameter now say the cap is written
  in the account currency's standard unit (`500` = USD 500.00, `50000` =
  COP 50,000), that this is not the minor unit used for `daily_budget`, and
  that setting a cap restarts the account's amount-spent counter. The value
  sent is still exactly the one passed.
- **`ads_update_spend_cap` with `0` now removes the cap.** It sent
  `spend_cap=0`, which Meta ignores, and answered "No limit (removed)" while
  the cap stayed. It sends `spend_cap_action=delete`, Meta's documented way.
- **`ads_update_spend_cap` reports what Meta holds after the write.** Its
  result divided the value by 100 and labelled it USD for every account. It
  now reads `spend_cap`, `amount_spent` and `currency` back and prints them,
  for example `Spend cap now: USD 1,000,000.00 (read back from Meta)`, or
  `none` after a removal. If that read fails, the result says the write
  succeeded and that the value could not be confirmed.
- **`ads_get_spend_limit` works again.** It requested `daily_spend_limit`,
  which is not a field of an ad account, and Meta rejected the whole call
  with `(#100) Tried accessing nonexisting field`. The field and its line
  are gone; every field it requests is in Meta's AdAccount reference.
- **An account without a spend cap reads as "no limit", and only then.**
  Meta sends `spend_cap: "0"` for an account that has no cap (its AdAccount
  reference: "A value of 0 means no spending-cap"; read back the same way
  from a live account). Four places read that field, each in its own way.
  `ads_get_spend_limit` printed `Spend Cap: USD 0.00` and a negative
  `Remaining`, `ads_get_billing_info` printed `USD 0.00`, and
  `ads_get_account_info` printed `0`. They now print `No limit set`,
  `No limit` and `None`, and `ads_get_spend_limit` prints no `Remaining` or
  `Usage` line without a cap. The opposite mistake is gone too: a `spend_cap`
  that Meta left out or sent as `null` was read as "no limit" by those three,
  and the read-back of `ads_update_spend_cap` reported an empty string as
  `none`. A field that is missing, `null`, empty or anything else that is not
  a non-negative number (text or a negative number used to print as `n/a`, as
  an amount or as sent) now reads `not reported by Meta`, and `not confirmed`
  after a write. One function, `readSpendCap` in `src/meta/spend-cap.ts`,
  decides it for all four. A cap that is a whole number, which is what Meta
  sends, prints as before; `ads_get_spend_limit` cut the decimals off any
  other and now shows the value as it arrived. Nothing sent to Meta changes.
- **`ads_get_ad_accounts` no longer prints a status or a currency it was not
  given.** With a custom `fields` list that left out `account_status` or
  `currency`, every account read `Status: DISABLED` and
  `Currency: undefined`. A field that was not requested is not printed, and
  an account without `name` or `account_id` is listed by its `id`.
- **ffmpeg's encoders are limited to one thread.** The wrapper passed
  `-threads 1` before `-i`, which bounds decoding, and `-filter_threads 1`,
  which bounds filtering; the encoders were unbounded, so libx264 sized its
  own pool to the machine and one `delivery=inline` transcode could occupy
  every core the instance had. An output-side `-threads 1` now bounds the
  H.264 encoder in `compact()` and the MJPEG encoder in `extractFrames()`
  and `contactSheet()`. Measured with ffmpeg 9.0.1 on a 20-second 1080p
  clip, peak threads for the transcode drop from 28 to 9, the remaining
  ones being ffmpeg's own scheduler threads. On a 240-second 1080p clip, the
  longest the server accepts, the transcode's wall time is unchanged at
  11 seconds, because decoding the 1080p source, not encoding at 480p, is
  the bottleneck; it used 26 seconds of CPU, far inside the 150-second
  timeout even on a slower core. SECURITY.md now describes each limit as
  implemented.
- **`ads_get_video_media`'s description states both inline caps.** It gave
  only the HTTP cap and said Claude Code and Claude Desktop reject large
  results, which confused the transport with the client: the 6 MiB of raw
  media is this server's budget for stdio, sized to the TypeScript MCP SDK
  clients' default 10 MiB read buffer, and the advice to use frames is a
  property of models
  that read images rather than video. Agents read this text on every
  `tools/list`, and Context7 quotes it.

## [4.0.0] — 2026-09-18

### Why this release

Two things that installers and clients depend on changed since 3.6.0, and
either alone makes this a major. The minimum Node.js is now 22.13: Node 20
left support in April 2026, the production image had run Node 22 since the
video pipeline landed while CI still tested on 20, and the two dependency
majors that were waiting on the floor (`@google-cloud/firestore` 9 and
vitest 5) are in this release. And the JSON Schemas the server publishes for its 142
tools are now produced by zod 4's converter, which emits different output
from the one zod 3 used; the differences are listed under Changed and in
[docs/migration-v4.md](docs/migration-v4.md).

The release also carries everything the four creative-analysis PRs built:
a hardened video pipeline that hands a model real keyframes or the MP4
itself, Ad Library media, server-side video analysis with Gemini on the
tenant's own key, a one-call ad dossier, and four skills published as MCP
resources, prompts and server instructions. Plus the deploy fixes that
followed them: the Cloud Run execution environment pinned to gen2, results
over stdio budgeted to the SDK's read buffer, and an ffmpeg startup probe
that no longer caches a timeout as "no ffmpeg".

What does not change: every tool name, every existing parameter and its
meaning (several tools gained optional parameters), the authentication
model, both transports, and the `register*Tools(server)` exports.

### Breaking changes

- **Minimum Node.js is 22.13.** `engines.node` moved from `>=20.10.0` to
  `>=22.13.0`, which npm treats as a warning by default and as an install
  failure under `engine-strict`, so it is a major for anyone installing the
  package. The production image had run Node 22 since the video pipeline
  landed while the workflows tested on Node 20, and Node 20 left support in
  April 2026. 22.13 rather than 22 flat because the toolchain needs it:
  ESLint 10 requires `^22.13.0` on the 22 line; vitest 5 (#154), in this
  release, requires `^22.12.0 || ^24.0.0 || >=26.0.0`; and
  `@google-cloud/firestore` 9 (#149), also in this release, requires Node 22
  as its only breaking change. CI, the deploy preflight and the publish
  workflow run Node 22, and the Dependabot config no longer holds vitest
  back at 4.
- **The published tool JSON Schemas changed.** zod 4's converter drops
  `additionalProperties: false` from every object, inlines reused
  sub-schemas and adds a few informative keywords. No tool's accepted input
  changed; the details and the consequence for OpenAI strict function calling
  are under Changed and in [docs/migration-v4.md](docs/migration-v4.md).
- **Tool results over stdio are budgeted to 6 MiB of media.** The unreleased
  first version of `ads_get_video_media` advertised inline video up to
  50 MiB over stdio, which no client using the SDK's default 10 MiB read
  buffer can receive; the budget is now sized to that buffer. HTTP is
  unchanged. Details
  under Fixed.

### Added

- **One ad in full — `ads_get_ad_dossier` (141 → 142 tools).** A creative
  review needs the ad, its ad set and campaign, the creative with its copy,
  effective landing URL and UTM tags, the targeting in Meta's own words, the
  performance for the period with the video retention funnel and the auction
  rankings, and the creative media itself. Asking for each separately costs a
  dozen calls. Only the first call, for the ad, can fail the tool; every other
  section is fetched in parallel and a section that fails is named in
  `sections_failed` rather than losing the rest. The retention funnel is
  reported as shares of plays, guarded against zero plays, and a below-average
  ranking carries Meta's own hypothesis about what to change.
- **Four skills, shipped with the server and exposed over MCP.**
  `meta-ads-mcp-guide` (which tool answers which question, what writes cost,
  the ID and permission rules that make calls fail, plus a map of all 142
  tools, the recurring workflows and a safety-and-costs reference),
  `meta-ads-creative-analysis`, `meta-ads-video-analysis` and
  `meta-ads-competitor-research`. They are published as MCP **resources** under
  `meta-ads://skills/`, wrapped in six MCP **prompts** that start a job with
  the relevant skill already in hand (`analyze_ad`, `analyze_ad_video`,
  `competitor_creative_research`, `ad_library_ad_deep_dive`,
  `creative_performance_review`, `account_health_check`), and summarized in the
  server's `instructions`, which a client receives before its first tool call.
  The directories can also be installed locally with
  `cp -r skills/* ~/.claude/skills/`.
- **Server-side video analysis with Gemini — `ads_analyze_video` plus per-tenant
  key management (137 → 141 tools).** For agents whose own model cannot ingest
  video at all: the server downloads the video through the existing hardened
  pipeline, sends it to Google Gemini with the user's own API key, and returns a
  structured analysis (hook with a 1-5 score and its reasoning, verbatim
  transcript, on-screen text, scene list, audio, format, branding, claims a
  reviewer might question, strengths, weaknesses, ideas to test, and a direct
  answer to an optional `focus` question). Own-account videos and Ad Library
  videos both work, one per call, with `card_index` to pick one from a carousel
  or DCO ad. The tool description points a video-capable client at
  `ads_get_video_media delivery=inline` first, since that is free, and states
  the cost (about USD 0.02 per ad against the user's own quota) and that the
  video is sent to Google. `ads_register_gemini_key`,
  `ads_get_gemini_key_status` and `ads_delete_gemini_key` mirror the Apify token
  tools, and the key can also be registered from `/auth/connections`.
  Small videos are embedded in the request and stored nowhere; larger ones go
  through the Files API and are deleted as soon as the analysis returns.
  Request and response shapes were verified against the wire types of the
  official `googleapis/js-genai` SDK.
- **Ad Library ads with their media — `ads_library_get_ad_details` (136 → 137 tools).**
  The compact projection of `ads_library_get_results` gains a `media` summary
  (display format, image and video counts, `has_video`, the CDN expiry decoded
  from the signed URLs) and the absolute `offset` of every item; the error
  records the actor pushes (`ADS_NOT_FOUND`) come back as `{ offset, error }`
  instead of empty rows. The new tool locates one ad in a dataset (by
  `hint_offset`, or an id-only scan cached per dataset — reading a dataset is
  free on Apify), normalizes the actor record (page, dates, platforms, copy per
  card with DCO/DPA template detection, images, videos, transparency blocks),
  attaches the images as inline blocks behind the Meta CDN host allowlist, and
  delivers the videos through the same pipeline as own-account media
  (`thumbnail` / `frames` / `url`) under the shared response budget.
  `ads_get_video_media` now resolves `dataset_id` + `ad_archive_id` as well, so
  a scraped video can be embedded inline for a video-capable model. Schema and
  fixtures come from real actor output (build 2.7.x): snake_case records,
  `video_hd_url` occasionally null with `video_sd_url` always present, and
  `{{product.*}}` placeholders at ad level for DCO/DPA.
- **Video analysis — `ads_get_video_media` (135 → 136 tools).** Any MCP agent
  can now analyze an ad video, not just its poster frame. The tool resolves a
  `video_id`, an `ad_id` or a `creative_id` (every video in the creative,
  capped by `max_videos`), downloads the file from Meta's CDN behind the
  existing SSRF guard plus a host allowlist, validates it with `ffprobe`
  before any decode, and delivers it in the mode the calling model can
  consume: `frames` (real keyframes as image blocks — a contact sheet by
  default, individual frames or an `audio/aac` track on request), `inline`
  (the MP4 embedded as an MCP `resource` blob for video-capable clients such
  as Gemini, transcoded to a compact rendition that fits `max_inline_bytes`),
  `url` (signed CDN links as `resource_link` blocks with their expiry) or
  `thumbnail`. Progress notifications are sent when the client supplies a
  `progressToken`; JSON metadata carries duration, dimensions, fps, audio
  presence, block indexes and the CDN expiry decoded from the `oe` parameter.
- **`ads_get_creative_media` gains `video_delivery`** (`thumbnail` by default,
  unchanged; `frames` appends keyframes; `url` appends signed links), and
  `ads_get_video_details` / `ads_get_ad_videos` now request `permalink_url`.
- **`/health` reports `ffmpeg: true|false`** once a probe has been
  conclusive, and omits the key until one has.
- `is_adset_budget_sharing_enabled` on `ads_update_campaign`. Meta documents
  turning budget sharing off on an existing campaign; turning it on for a
  running campaign is rejected (error 3858418).
- `FINANCIAL_PRODUCTS_SERVICES` and `ONLINE_GAMBLING_AND_GAMING` in
  `ads_create_campaign`'s `special_ad_categories`, matching Meta's current
  campaign reference.
- **A warning log when Meta auto-upgrades a call** (`X-Ad-Api-Version-Warning`),
  at most once an hour, as `meta_api_version_auto_upgraded`. Meta only sends
  the header once the requested version has been retired, so it is a reactive
  signal that the pin is overdue: by then, endpoints changed since that version
  already fail, and the auto-upgrade itself can be disabled in the app's
  Marketing API settings. The retirement dates in Meta's changelog index are
  the way to stay ahead of it. The log line carries the configured version and
  Meta's header text only.

### Changed

- **zod 3 → 4.** Eight `z.record` calls gain the key schema zod 4 requires,
  and one test that read zod 3's private internals to find an enum now reads
  the JSON Schema a client sees. Nothing else in the code changed and the
  full suite passes. Three runtime differences come with zod 4 itself, all
  tightenings: `.int()` rejects integers beyond ±2^53−1, which no Meta id or
  offset reaches; `z.number()` rejects ±Infinity, which JSON only produces
  from an overflowing literal such as `1e400`; and `.url()` strips
  surrounding whitespace and embedded tab, CR and LF, so a WhatsApp website
  or endpoint is sent trimmed. What clients see also changes, because the MCP SDK
  converts tool schemas with zod's own converter on zod 4 instead of
  `zod-to-json-schema`, and the two differ. Compared field by field across
  all 142 tools: `additionalProperties: false` disappears from 138 top-level
  schemas and 43 nested objects (four tools have no properties and never had
  it), which was a promise the runtime never kept, since `z.object` strips
  unknown keys rather than rejecting them in both majors. MCP allows the
  keyword to be omitted. The one place it mattered is OpenAI's strict
  function calling, which requires it on every object alongside every field
  being required; 102 tools have optional fields and never qualified, 4 take
  no parameters and never carried the keyword, and the 36 with every
  top-level field required did carry it and no longer do, an accepted
  change; 23
  `$ref`s to reused sub-schemas are inlined, which
  clients that do not resolve references can now read; the 12 free-form
  records gain `propertyNames: {type: string}`; integer fields gain
  safe-integer bounds; the email field gains a `pattern` next to its
  `format`; and `.passthrough()` objects say `additionalProperties: {}`
  rather than `true`, which mean the same. Serialized compactly, the
  `tools/list` payload shrinks by 1%.
- The server's version now comes from `package.json` rather than a constant
  that had already drifted (it reported 3.0.0 while the package was at 3.6.0).
- The image download loop moved out of `ads_get_creative_media` into
  `src/media/creative-images.ts`, and the auction-ranking reading into
  `src/tools/rankings.ts`, so the dossier and the existing tools share one
  implementation. `withDerivedEffectiveLinkUrl` is exported, and
  `VIDEO_INSIGHTS_FIELDS` and `RANKING_INSIGHTS_FIELDS` join the insights
  types.
- `skills/` is part of the published package and of the runtime image, with an
  explicit `.dockerignore` negation so the blanket `*.md` rule cannot swallow
  it. Verified by building the image and loading the skills from `dist/` inside
  it.


- `/auth/connections` and the OAuth consent page gained a Gemini section next to
  the Apify one, with the same rules: a password field, no disconnect button
  mid-OAuth, and a status read that degrades to "not connected" rather than
  taking down OAuth approval. `POST /auth/register-gemini-key` is rate-limited
  like its Apify counterpart, since each call reaches out to Google.
- The budgeted response-body reader moved out of the Apify client into
  `src/utils/bounded-body.ts`, and the single-line sanitizer for untrusted text
  out of the Ad Library renderer into `src/utils/single-line.ts`, so both
  outbound clients and both renderers share one implementation.
- **Runtime image and Cloud Run sizing.** The Docker image is pinned to
  `node:22-alpine3.24` and installs `ffmpeg`; the deploy runs with 2 GiB /
  2 vCPU, concurrency 40 and a size-limited in-memory `/tmp` volume. CI and
  the deploy preflight install `ffmpeg` so the keyframe integration tests run
  for real (`FFMPEG_REQUIRED=1`).
- **Tenant resolution shared.** The fail-closed rule that picked the Apify
  token bucket now lives in `src/auth/tenant.ts` and also scopes the video
  rate limiter; behaviour for `ads_library_*` is unchanged.
- **Shared HTTP download plumbing.** DNS pinning, redirect re-validation and
  header parsing moved from `safe-download.ts` into `src/utils/safe-http.ts`
  so the image and video downloaders enforce the same policy.
- **Every Meta call now targets Graph API / Marketing API v26.0.** The version
  was set in six places that had drifted apart: `MetaApiClient` defaulted to
  v25.0, the OAuth flow to v22.0, and the deploy workflow, `docker-compose.yml`,
  the README and `.env.example` all pinned `META_API_VERSION=v22.0`. The env var
  wins over the code default, so **the Cloud Run service was configured to
  request v22.0** while a local `npm run dev` without the variable used v25.0.
  - The Marketing API follows its own, shorter schedule: only v24.0 (until
    October 6, 2026), v25.0 and v26.0 are still available. Meta answers a call
    on a retired version by upgrading it when the endpoint has not changed
    since, and by rejecting it when it has. Endpoints changed in v23.0 and
    v24.0 include reading and creating campaigns, creating and updating ad
    sets, creating creatives, delivery estimates, targeting search and custom
    audiences.
  - The version now lives only in `src/meta/api-version.ts`, and both the
    client and the OAuth flow read it. `META_API_VERSION` still overrides it.
    A blank value falls back to the default, and a value that is not of the
    form `v26.0` stops the server at startup instead of being spliced into
    request URLs.
  - The pins stay explicit and move to v26.0. The deploy action merges env
    vars into the Cloud Run service, so dropping the pin would have silently
    kept v22.0. `tests/meta/api-version.test.ts` fails if any pin drifts from
    the code default again.
- **`ads_create_campaign` sends `is_adset_budget_sharing_enabled` for
  ad-set-budget campaigns.** Since v24.0 Meta rejects a campaign without a
  campaign budget unless the flag is explicit (error 4834011). The tool sends
  `false` unless the caller passes `true`, which keeps each ad set spending
  its own budget, and says in its response which setting was applied.
  Campaigns with their own `daily_budget` or `lifetime_budget` are unchanged,
  and asking for budget sharing on one is refused before calling Meta, which
  would reject it (error 4834002).
- **`ads_clone_ad_set_bundle` adapts the copied targeting to the API version
  in use.** Ad sets created on older versions can carry placements Meta has
  removed and no Advantage+ audience flag, so copying them verbatim fails.
  - Facebook `video_feeds` (removed in v24.0), Instagram `explore` (v26.0) and
    Messenger `story` (v26.0) are dropped from the copy when the client calls
    a version that no longer has them. When one was the only position of a
    selected platform, the positions field and the platform are removed as
    Meta recommends. The clone is refused before anything is created when the
    source does not set `publisher_platforms`, since dropping the field would
    open every position of that platform, or when no placement is left.
  - A missing `targeting_automation.advantage_audience` becomes an explicit
    `0` on v23.0 and later, where Meta requires the flag for new ad sets with
    non-default targeting. The source's effective setting cannot be inferred
    once the relaxation fields are stripped, so the copy takes the choice that
    never spends beyond the copied targeting.
  - Each adjustment is reported in `warnings`, on dry runs as well.
- **Rebuilt creatives keep their destination setting and WhatsApp identity.**
  Since v26.0 a new creative without `destination_spec` defaults to Website
  and Shop for advertisers with a shop, and a creative meant for WhatsApp
  Status gets no WhatsApp identity unless the caller sends
  `wamo_whatsapp_identity_spec`. `ads_update_ad_url_tags` and the creative
  swap in `ads_clone_ad_set_bundle` now read both fields from the source
  creative and send them with the replacement when Meta reports them, so an
  explicit Website and Shop opt-out or a WhatsApp Status identity survives a
  UTM or copy change. When Meta reports no setting, the replacement sends none
  and follows Meta's default for eligible creatives.
- **Ad set tool schemas describe the v24.0–v26.0 placement and audience rules.**
  `video_feeds`, `explore` and Messenger `story` are no longer offered, and
  `targeting_automation.advantage_audience` explains when Meta requires an
  explicit value, including the v26.0 extension to Housing, Employment and
  Financial Products and Services campaigns.

- **Dependencies.** `@modelcontextprotocol/sdk` 1.29 → 1.30 (#108), which
  adds the 10 MiB stdio read buffer, validates the request `Content-Type` by
  parsed media type and sends SSE keep-alive frames. `@google-cloud/firestore`
  8.5 → 9.1 (#149), whose only breaking change is the Node 22 requirement.
  `jose` 6.1 → 6.2 (#148). Dev toolchain: vitest 4 → 5, plus eslint, tsx,
  typescript-eslint and `@types/node` (#154). GitHub Actions pinned to new
  SHAs (#104). The Dependabot config now ignores majors of typescript and
  `@types/node` until their blockers move (#145), and majors of the Node
  image, which move by hand together with `engines` (#156).

### Upgrade notes

Moving from v22.0 to v26.0 also brings Meta-side behaviour changes that need
no code here but change delivery:

- **v23.0**: new ad sets with default or relaxed targeting opt in to Advantage+
  audience unless `advantage_audience` is set to `0`.
- **v24.0**: daily budget flexibility rises from 25% to 75%, so a single day
  can spend up to 75% over the daily budget while the weekly total stays
  capped at seven times the daily budget. With ad set budget sharing on, both
  caps grow by the shared amount: an ad set can spend up to
  (daily budget + 20%) × 1.75 in a day and (daily budget + 20%) × 7 in a week.
- **v26.0**: eligible new creatives default to
  `destination_spec.destination_type = WEBSITE_AND_SHOP` when the advertiser
  has a shop. `ads_create_ad_creative` and `ads_bulk_create_video_ads` do not
  expose the `WEBSITE_AND_SHOP_OPT_OUT` opt-out yet.
- **v26.0**: a creative meant for WhatsApp Status needs an explicit
  `wamo_whatsapp_identity_spec`, which the creation tools do not expose yet.
  Until they do, create those creatives in Ads Manager or with a direct Graph
  call; the rebuild tools carry the identity over once it exists.
- Marketing API versions ship about every four months, and Meta only
  guarantees a replaced version for 90 days, so `DEFAULT_META_API_VERSION`
  needs regular bumps, planned from the retirement dates Meta publishes. The
  new warning log only confirms that a bump is already overdue.

### Fixed

- **The ffmpeg startup probe may run for 30 seconds without holding the port
  for more than 10.** On a fresh Cloud Run node the first run of ffmpeg has
  taken more than 10 seconds even with startup CPU, where a warm node answers
  in about one; the likeliest reason is that Cloud Run streams image layers
  on demand and the first execution waits for the layer that holds ffmpeg,
  which is probable but not confirmed. Such an instance reported no `ffmpeg`
  in `/health` until the first video call re-probed. The probe started at
  boot now gets 30 seconds, but `listen` waits for it at most 10, as before:
  with `min-instances` at zero a request is waiting on that cold start, so
  the port is not held longer. If the probe is still running, it finishes in
  the background and settles the answer when it completes; if it ends
  inconclusively, killed at its timeout, the first video call re-probes after
  the cooldown, as before. On-demand probes keep 10 seconds.
- **Tool results over stdio are budgeted to fit the MCP SDK's read buffer.**
  SDK 1.30.0 reads stdio through a buffer that, by default, closes the
  transport on any single message above 10 MiB, and it does so on the client
  side, where the tool result arrives. `inline` video advertised up to 50 MiB
  over stdio; a client on that SDK could never have received it, the
  connection would have dropped instead. The raw media budget for a whole
  result over stdio is now 6 MiB, shared by everything in the message: the
  inline video or the frames, the poster, and the images that
  `ads_get_creative_media`, `ads_library_get_ad_details` and
  `ads_get_ad_dossier` attach before the video part, which used to size their
  images against the 30 MiB HTTP budget regardless of transport. Base64 adds
  a third on top, and the JSON block shares the message too, which is what
  the remaining room is for. HTTP budgets are unchanged, 20 MiB per inline
  video and 30 MiB per result. Clients that raise the SDK's `maxBufferSize`
  gain nothing here yet; the budget is a constant, not a setting.
- **Cloud Run deploys are pinned to the second generation execution
  environment.** Three consecutive deploys failed with nothing to go on: the
  revision was created, instances started in a loop, no instance ever opened
  port 3000, and the container produced not a single line of output, so Cloud
  Run could only report the generic 240s startup-probe timeout. The three
  merged changes are not what broke it: the last known good image, byte for
  byte the one already serving production, failed to start the same way when
  redeployed, while every other service in the same project and region kept
  starting instances normally. What separates a revision that starts from one
  that does not is the execution environment, which the workflow had left
  unset for the platform to choose: with the in-memory `/tmp` volume mounted
  and the choice left open the container never starts, and pinned to `gen2`
  the same image answers `/health` in under half a second and reports ffmpeg
  available. The root cause of the change in the unset behaviour on
  2026-09-17 is not established here; only the fix is. Dropping the volume
  would also let the container start, but the volume is what turns an
  oversize scratch write into `ENOMEM` instead of a dead instance, so it
  stays.
- **A startup probe of ffmpeg that timed out was remembered as "no ffmpeg" for
  the life of the instance.** The probe was spawned just before the port
  opened and never awaited, so on Cloud Run it ran on into the window after
  startup where the CPU is throttled until a request arrives; `ffmpeg -version`
  then took longer than its own 10 second timeout, the failure was cached, and
  every later `isAvailable()` call, in requests that did have CPU, returned the
  stale answer. `/health` reported `ffmpeg: false` on a revision with ffmpeg
  installed, and frame extraction, inline compaction and the Gemini compact
  path all fell back for as long as that instance lived. The probe is now
  awaited before `listen`, where startup CPU boost still applies, and a probe
  that was killed on timeout or refused a resource is not remembered: after a
  five second cooldown the next use asks again, so an instance under pressure
  spawns at most one probe per cooldown rather than one per call. Only a
  definitive answer is kept: the version string, a spawn error that says the
  binary is not there or not executable, or a non-zero exit from the binary
  itself. While no probe has been conclusive, `/health` omits the `ffmpeg`
  key rather than guess, and the tools say the probe did not complete rather
  than that ffmpeg is not installed.

### Security

- The advertiser's own ad copy in the dossier is delimited as untrusted content
  and flattened to single lines with hyphen runs neutralized, like the Ad
  Library card and the Gemini analysis before it. The brief is cut by whole
  lines and never inside that fence, and the JSON block is reduced field by
  field rather than truncated as a string, which would leave it unparseable.
- The skill loader reads only `skills/<name>/SKILL.md` and
  `skills/<name>/references/*.md`, with both path segments pattern-checked, a
  256 KB per-file cap, a file-count cap, and `lstat` rather than `stat` so a
  symlink planted in `skills/` cannot read anything else the process can.
  Resources are registered under static URIs, so there is no path variable for
  a traversal to hide in.
- Prompt arguments are flattened to one bounded line before they reach the
  message text, so an argument cannot forge structure around itself.


- Gemini keys are stored encrypted at rest (AES-256-GCM) under their own AAD
  namespace (`gemini_key:<user>:default`), so a ciphertext cannot be relocated
  between users or between the Meta, Apify and Gemini collections. A decryption
  failure propagates instead of degrading to "no key", which would fall through
  to a shared fallback credential. `GEMINI_API_KEY` is honoured only in
  single-tenant mode, and tenant resolution fails closed for an unidentified
  multi-tenant caller.
- The key travels only in the `x-goog-api-key` header, never in a URL, and is
  not sent to the resumable-upload session URL, which is validated (https, exact
  host, no port or credentials, `/upload/` path) before any video byte leaves.
  File names and model ids are pattern-checked before interpolation, redirects
  are refused, every response is read under a byte budget, and key-shaped
  strings are scrubbed from errors and logs (`gemini_api_key`, `gemini_key`,
  `x-goog-api-key` added to the logger's redaction paths).
- A billable `generateContent` failure is never retried; the only retry is a
  single schema-less attempt after a 400 that names the schema field, which
  Google does not bill. A per-tenant hourly cap is refunded when the work ended
  before the key was used and kept once it was.
- Everything the model writes is delimited as untrusted content and flattened to
  single lines with hyphen runs neutralized, so an analysis cannot forge the
  fence that marks it as untrusted. The JSON block is reduced field by field
  rather than truncated as a string, which would leave it unparseable.
- `.gitleaks.toml` and the custom scanner gained rules for the `AQ.` key prefix
  Google AI Studio has used since September 2026 and for any `GEMINI_API_KEY=`
  assignment; the `AIza` rule alone would not have seen either.
- Video downloads stream to a per-video scratch directory (never
  `Buffer.concat`), tear rejected responses down instead of draining them,
  honour the caller's abort signal from DNS onwards, and never echo scratch
  paths or credentials in errors or metadata.
- `ffmpeg` / `ffprobe` run through `execFile` (no shell) with
  `-protocol_whitelist file`, a container format whitelist, native
  `max_streams` / `max_pixels` / `max_alloc` caps, a single thread, output
  size caps (`-fs`) and `SIGKILL` on timeout; every scale filter bounds both
  output dimensions.
- Resource limits: at most two video jobs per instance with a bounded queue
  (aborted callers leave the queue immediately), a per-tenant hourly limit
  with expired tenants purged, a per-call time budget under the Cloud Run
  request timeout with partial results, and a 30 MB response byte budget shared
  between images and video media. The HTTP transport now registers its
  disconnect cleanup before handling a request so a dropped client aborts
  in-flight tool handlers.
- The image downloader also tears down rejected responses and accepts an
  abort signal, so thumbnail fetches cancel with the job.

### Migration

Client-side notes, including what a client sees differently in the
published schemas and what to do about the stdio budget, are in
[docs/migration-v4.md](docs/migration-v4.md). The `register*Tools(server)`
exports and every tool name are unchanged.

### Compatibility

- Node 22.13+.
- `@modelcontextprotocol/sdk` ^1.30.
- HTTP and stdio transports unchanged.
- Per-user OAuth, System User token registry, server-to-server API key,
  Firestore-backed encrypted token store: all unchanged.
- ffmpeg optional; the Docker image includes it.

## [3.6.0] — 2026-09-15

### Added

- **Apify tokens are now managed from the web UI**, not only by invoking
  `ads_library_register_apify_token`. Asking an assistant to register a
  credential was the only path, which is a poor fit for something users expect
  to find next to their Meta tokens.
  - A new **`GET /auth/connections`** page, authenticated and available at any
    time, lists the stored Meta tokens (with the ability to switch the active
    one) and the Apify connection, and allows registering, replacing or
    disconnecting the Apify token. This is the page that solves rotation — the
    consent screen only renders inside an OAuth flow, so it could never be
    reached again after the initial approval.
  - An **Apify section on the consent page** for first-time connection, plus a
    link to the connections page. It deliberately offers no disconnect button:
    dropping a credential mid-OAuth is not what the user came for.
  - Apify stays optional. A test asserts the Approve button's disabled state
    depends only on the Meta token count across all four
    `tokens × apify` combinations.
- Extracted the duplicated, unexported `escapeHtml` into `src/utils/html.ts`
  (it existed byte-identically in `src/transport/http.ts` and
  `src/transport/auth-routes.ts`) and the consent page's inline CSS into
  `src/transport/html-pages.ts`, now shared by both surfaces.
- **Meta Ad Library scraping via Apify — 8 new `ads_library_*` tools (127 → 135).**
  Competitor ad research against the *public* Meta Ad Library, which the Graph
  API does not expose. Backed by the
  [curious_coder/facebook-ads-library-scraper](https://apify.com/curious_coder/facebook-ads-library-scraper)
  actor.
  - `ads_library_scrape` starts an asynchronous run from either a keyword
    search (country / active status / ad type / search type) or a
    facebook.com Ad Library or page URL, and returns a `run_id` +
    `dataset_id`.
  - `ads_library_get_run_status`, `ads_library_get_results` (paginated, with a
    compact per-ad projection and a `raw` escape hatch), `ads_library_abort_run`
    and `ads_library_list_runs` cover the rest of the run lifecycle.
  - `ads_library_register_apify_token`, `ads_library_get_apify_token_status`
    and `ads_library_delete_apify_token` manage the credential.
- **Per-tenant Apify tokens, encrypted at rest** (`src/store/apify-token-repo.ts`).
  Each user registers their own token; it is validated against the Apify API
  *before* being persisted, then stored AES-256-GCM-encrypted in
  `users/{fbUserId}/apify_tokens/default`. The GCM AAD is namespaced
  `apify_token:{fbUserId}:default`, so a ciphertext cannot be relocated between
  users or between the `meta_tokens` and `apify_tokens` collections.
- **`src/apify/client.ts`** — a dedicated Apify API client with the same
  timeout / retry / typed-error guarantees as `metaApiClient`. The token travels
  in an `Authorization: Bearer` header (never a query param, so it cannot leak
  into a logged URL), the base URL is not env-overridable, run/dataset ids are
  validated before path interpolation, and every error message is scrubbed both
  of `apify_api_*` substrings and of the exact token value in play.

### Fixed

- **`ads_library_scrape` no longer breaks Gemini clients.** Its `period`
  parameter was published as `enum ["", "last24h", ...]`, and Gemini's
  `function_declarations` reject any empty enum member, so every request
  failed for a Gemini client with this server attached. The schema now
  publishes only the four real values with the field optional, and the Apify
  actor's `""` no-filter sentinel is applied when the actor input is built.
  An explicit `""` from an existing client is still accepted. A new test
  connects a real MCP client and asserts no published tool enum is empty or
  contains `""` or `null` (#125).

### Security

- **`npm audit` clean again — 0 vulnerabilities.** Advisories published after
  v3.5.0 had reappeared (5 moderate, 2 high). The ones reaching the production
  runtime are `hono` 4.13.8 via the MCP SDK (path traversal in `toSSG()`,
  unbounded nesting in `parseBody()`, query parsing past the URL fragment),
  `fast-uri` 3.1.8 via ajv (SSRF and host confusion in URI normalization) and
  `qs` 6.16.0 via express (array-limit bypass, DoS). Dev-only: `vitest`
  4.1.11, `nanoid` 3.3.19 and `@humanfs/node` 0.16.8. Lockfile only, no
  direct dependency range changed, no major bumps (#136).
  Note for maintainers: `npm audit fix` crashes on npm 10.9.x with
  `Cannot read properties of null (reading 'edgesOut')` (npm/cli#9787) while
  resolving vitest 4.1.11's circular optional peers. Use npm 11 or later to
  regenerate the lockfile; `npm ci` on npm 10 is unaffected.
- `POST /auth/register-apify-token` validates the token against Apify's
  `/v2/users/me` **before** persisting it, and never echoes it: the error page
  shows a fixed string while the upstream message goes to the logs, and only
  `hashToken()` / `hashPii()` are logged. `renderConnectionsPage` is tested to
  never contain the stored token.
- Input is rejected for control characters and inner whitespace, not just
  length. The token is interpolated into an `Authorization: Bearer` header, so
  an embedded CR/LF is a header-injection attempt and must fail before the
  outbound call rather than relying on the HTTP client to notice.
- Token validation uses a dedicated `ApifyApiClient({ timeout: 10_000,
  maxRetries: 0 })` rather than the shared singleton (30s / 3 retries), so a
  stalling `api.apify.com` cannot hold a user-facing request for minutes.
- `/auth/register-apify-token` is rate limited (10 per 15 min) — the first
  limiter on `/auth/*`, justified because each POST makes an outbound call to a
  third party, which uncapped turns the endpoint into a credential-validation
  oracle. It is registered **before** `mountAuthRoutes`, since Express matches
  in registration order and a limiter added after the route would never run;
  verified against the booted server (10× 401 then 429).
- `validateMetaAuthReturn` was hard-wired to `/authorize`, so login could not
  return to a non-OAuth page. Widened by an exact-string allowlist containing
  only `/auth/connections`, compared **before** any URL parsing.
- **Closed an open redirect** that the first version of that widening exposed.
  `safeReturnTo` rejected `//` but not `/\`, and the WHATWG URL parser (like
  browsers) normalizes `\` to `/` for special schemes — so
  `/\evil.example/auth/connections` kept the expected `pathname` while
  resolving to an external host, and a `pathname`-only check accepted it. The
  pre-existing `/authorize` branch was accidentally shielded by its
  client_id/redirect_uri requirement; the new standalone path had no such
  shield. Fixed in three layers: reject backslashes outright, compare
  standalone paths as exact strings before parsing, and pin `parsed.origin` to
  the fixed base instead of trusting `pathname`. Covered by nine bypass tests.
- The new POSTs validate request provenance via Fetch Metadata
  (`Sec-Fetch-Site`), falling back to `Origin` compared against the origin the
  browser actually contacted. `SameSite=Lax` blocks a cross-*site* POST, but
  same-site is not same-origin — on a custom domain a sibling subdomain could
  otherwise swap a tenant's Apify token for the attacker's and silently
  redirect their scrapes. Requests carrying neither header are not browser form
  posts and fall through to the session check.
- A failure reading the Apify status no longer takes down the consent page.
  Apify is an optional add-on, but `/authorize` had made `getStatus()` a hard
  dependency inside `Promise.all`, so a storage hiccup would have blocked OAuth
  approval entirely. It now degrades to "not connected" and logs.
- `safeReturnTo` takes an optional fallback typed as a literal union, so a
  caller can never route a user to an attacker-supplied destination.
- `/auth/connections` sends a stricter CSP than the consent page (no external
  `redirectOrigin`, plus `base-uri 'none'` and `frame-ancestors 'none'`), and
  both pages now send `Cache-Control: no-store` and `Vary: Cookie` — the
  consent page previously cached despite rendering token and Business Manager
  names.
- `fbUserId` on every new handler comes only from the session cookie, never
  from the request body. Verified that the web route and the MCP tools resolve
  the same tenant id, so the UI cannot write a token the tools would not read.
- **The global gitleaks allowlist was silently far wider than written.**
  gitleaks joins allowlist patterns into a single alternation (an optimization
  promoted in 8.28.0), so an inline `(?i)` leaks into every pattern that follows
  it. In practice that turned `test[-_]?(token|secret|key)` case-insensitive,
  which exempted any credential containing an uppercase `TEST` — a real-looking
  `apify_api_TESTtoken…` value passed a local scan while CI (then on 8.24.3)
  correctly flagged it. The two spellings of `placeholder` in the list were the
  tell that case-sensitivity had always been the intent.
  This affects **`paths` as well as `regexes`**: a probe confirmed that a
  leading `(?i)` entry made a following case-sensitive path pattern exclude
  `SECRETS.NOTES` too, so a file that should have been scanned was skipped
  outright. Every pattern in both lists now declares `(?i)` or `(?-i)`
  explicitly, so they mean the same thing on every gitleaks version regardless
  of ordering.
- The local guard scripts now **fail closed** around their own preconditions.
  Previously a missing gitleaks binary was a `[SKIP]`, and a missing, empty or
  non-semver `.gitleaks-version` silently disabled the version check — a green
  run that reads as evidence the scan happened. All five states (no pin, empty
  pin, non-semver pin, unreadable `gitleaks version`, binary absent) are now
  blocking failures.
- Pinned the scanner version in [.gitleaks-version](.gitleaks-version), read by
  both [ci.yml](.github/workflows/ci.yml) and the local guard scripts, which
  now fail on a mismatch instead of letting a green local run imply a green CI.
  The workflow validates the pin is a bare semver before it reaches
  `GITHUB_ENV`, since it is checked-out repo content.
- Added `tests/gitleaks-config.test.ts` to keep the case-flag convention from
  regressing: it asserts every allowlist regex declares its flag, that the
  fixture exemptions stay case-sensitive, and that the `apify-api-token` rule
  still matches a production-shaped token while ignoring the repo's short
  fixtures.
- **Tenant isolation fails closed.** In multi-tenant mode (Meta OAuth app
  configured, HTTP transport) a caller with no OAuth identity — an API-key
  request, or any flow that loses `fbUserId` — is refused rather than bucketed
  into a shared credential. The `APIFY_TOKEN` environment variable is honoured
  **only** in single-tenant mode (stdio, or no Meta app configured); it is
  never used as a cross-tenant fallback, so one advertiser's scrapes can never
  be billed to the operator's Apify account.
- A stored token that fails authenticated decryption (GCM tag mismatch from a
  relocated document, key rotation, or tampering) raises an error instead of
  being reported as "no token" — degrading an integrity failure to absence
  would have fallen through to a fallback credential.
- Cost reporting derives from `chargedEventCounts` when Apify has not yet
  settled `usageTotalUsd`. Verified against the live API: a run that has just
  flipped to `SUCCEEDED` still reports `usageTotalUsd: 0` for a few seconds,
  so a caller polling to completion would have been told a billable scrape was
  free. The charged event count is accurate immediately.
- Cost containment: each scrape sends Apify a hard `maxTotalChargeUsd` cap
  derived from the requested `count`. The actor bills PAY_PER_EVENT
  ($0.00075/ad), so Apify aborts the run server-side rather than billing past
  the cap; `count` is additionally capped at 2,000 per call. Note this bounds
  each *run*, not a tenant's aggregate spend — a client can still start many
  runs, each against its own Apify account and credit.
- `POST` is never retried automatically, which removes the client-side
  duplicate-run path. It does **not** make double billing impossible: Apify can
  accept a run and lose the response, so a timed-out start is *indeterminate*.
  The timeout message says so and points at `ads_library_list_runs` to check
  before retrying.
- `ads_library_scrape` accepts URLs only over https on an exact `facebook.com`
  host allowlist, and additionally rejects embedded credentials, non-default
  ports, and Facebook's outbound redirect endpoints (`/l.php` and friends) that
  would send the scraper off-site.
- Added an `apify-api-token` rule to [.gitleaks.toml](.gitleaks.toml).
- Pino now has a `redact` configuration (previously none at all) covering
  token- and authorization-shaped keys, as defense in depth behind the existing
  call-site hashing/masking convention.

## [3.5.0] — 2026-08-09

### Security

- **`npm audit` clean again — 0 vulnerabilities.** Advisories published after
  v3.4.1 had turned CI red on `main`: `ip-address` (SSRF / trust-boundary
  bypass via leading-zero octets, CIDR suffixes and IPv4-mapped IPv6),
  `fast-uri` (host confusion via backslash authority introducer),
  `brace-expansion` (DoS) and `hono` (ReDoS in CORS middleware). Resolved by
  patch-level bumps of six transitive packages; lockfile only, no direct
  dependency changed.

### Added

- **`ads_get_creative_media` — see the actual creative, not just its URLs.**
  Given an `ad_id` or `creative_id`, the tool walks the creative
  (`image_url`/`image_hash`, `object_story_spec` link/video data including
  carousel `child_attachments`, `asset_feed_spec` assets, and the upsized
  `thumbnail_url` fallback for boosted posts), resolves image hashes through a
  single batched `adimages` lookup, downloads each image through the existing
  SSRF-hardened downloader, and returns them as inline MCP `image` content
  blocks that a multimodal model (Claude, Gemini) can analyze directly. Videos
  cannot be embedded as MCP blocks, so each one returns its best thumbnail as
  an image block plus a signed short-lived `source` URL (and a ready-to-use
  download hint) in the JSON metadata for external download or video-capable
  models. Response size is bounded by a `max_images` cap (default 5), an 8 MB
  per-image limit and a 20 MB cumulative budget; `image_size: "small"` swaps in
  128px previews to save context. Partial failures (an expired CDN URL, an
  unresolvable hash) are reported per-asset without failing the call.

- **`ads_update_ad_url_tags` — edit the UTM parameters of live ads (1-50 per
  call).** Meta creatives are immutable (`POST /{creative_id}` only accepts
  `name` / `status` / `adlabels`), so the tool clones each ad's creative with
  the new `url_tags` and repoints the ad at the clone. Every strategy
  re-references the source wholesale rather than rebuilding it field by field
  — the existing Facebook post (`object_story_id`, preserving likes and
  comments), the creative spec (`object_story_spec`), or the Instagram post
  (`source_instagram_media_id`) — so media, copy, destination link and CTA
  survive even when they are not readable back individually. Fields that live
  beside the story rather than inside it are carried explicitly: `link_url`,
  `degrees_of_freedom_spec` (dropping it would silently reset an ad's
  Advantage+ creative enhancements), `adlabels`, and the rebuilt
  `call_to_action` for Instagram creatives, which store their CTA on the
  creative itself. Ads sharing a creative mint a single replacement. Ads whose `url_tags` already match are
  skipped, which makes re-running a batch safe; dynamic (`asset_feed_spec`)
  creatives are reported as skipped rather than silently altered. `url_tags:
  ""` removes tracking parameters, a leading `?` is stripped, and `dry_run:
  true` previews the plan without writing. The response reports every ad as
  updated / skipped / failed and warns that updated ads re-enter Meta review.
- **`url_tags` in creative reads** — added to the creative default fields (so
  `ads_get_creative_details` and `ads_get_ad_creatives` surface UTMs) and
  `ads_get_ad_creatives` gained an optional `fields` param, making an
  account-wide UTM audit a single call.

- **`ads_bulk_create_video_ads`** — turns a list of public video URLs into ads
  in a single call: uploads each video, waits for Meta to finish processing,
  picks the preferred thumbnail automatically, builds the creative and creates
  the ad in the target ad set. Ads are created `PAUSED` by default.

  A video rejected by Meta does not abort the batch — each item reports its own
  outcome and failure stage — but an account-wide error (expired token, rate
  limit, abuse signal) stops it immediately instead of retrying under a block.
  The call aims to finish within 180s, well under the Cloud Run request timeout,
  so it returns the IDs it already created; videos left over come back marked
  `skipped`, making a re-run of just those safe from paid duplicates. As with
  `ads_run_report_and_wait`, the budget is best-effort — an individual Graph
  request can still overrun it.

### Fixed

- **`effective_link_url` no longer fails with Meta error #100.** The field is
  derived by this server, not stored by Meta, but it appears in responses — so
  clients echoed it back in `fields` and every such call died with
  `-32602 Invalid parameter: (#100) Tried accessing nonexisting field`. Both
  creative read tools now accept it as a virtual field: it is stripped from the
  Graph request, its sources (`link_url`, `object_story_spec`,
  `asset_feed_spec`) are requested instead, and the derived value is still
  returned.
- **Empty updates no longer report a false success.** `ads_update_ad_creative`
  called without `name`, and `ads_update_ad` called with no updatable field,
  used to POST an empty body to Meta and answer "updated successfully". Both
  now fail with an explanation — the creative error points at
  `ads_update_ad_url_tags` for UTM changes.

## [3.4.1] — 2026-07-22

### Security

- **`npm audit` clean — 0 vulnerabilities.** Bumped `tsx` 4.21.0 → 4.23.1 and
  `vitest` 4.1.8 → 4.1.10, pulling `esbuild` 0.28.1 (GHSA-g7r4-m6w7-qqqr,
  dev-only arbitrary file read via dev server on Windows). Added an npm
  override forcing `@hono/node-server` ^2.0.5 (resolved 2.0.11) inside
  `@modelcontextprotocol/sdk`, fixing GHSA-frvp-7c67-39w9 (path traversal in
  `serve-static` on Windows via encoded backslash). Full test suite, build,
  and an HTTP-transport smoke test pass with the override.

### Changed

- **`ads_create_ad_set` budget guidance** (#97, thanks @gitlares) — the tool
  description no longer claims a budget is required. It now documents that
  budget belongs at exactly one level: omit both ad-set budget fields when the
  parent campaign owns a daily/lifetime budget (CBO), and only pass them for
  ABO campaigns. `daily_budget` / `lifetime_budget` field descriptions updated
  to match, plus a regression test proving omitted budget fields are not sent
  to Meta.

## [3.4.0] — 2026-07-22

### Added

- **WhatsApp Business management (27 new `whatsapp_*` tools)** — full
  management surface for the WhatsApp Business Platform via the Graph API,
  in four new modules:
  - `src/tools/whatsapp.ts` (8): WABA discovery
    (`whatsapp_get_business_accounts`, with automatic `/me/businesses`
    scanning), phone number list/details, register/deregister,
    request/verify ownership code, and business profile get/update.
  - `src/tools/whatsapp-templates.ts` (6): message template CRUD
    (`whatsapp_get_templates`, `whatsapp_create_template`,
    `whatsapp_update_template`, `whatsapp_delete_template`) plus WABA
    analytics (`whatsapp_get_analytics` — MESSAGING / CONVERSATION /
    PRICING families) and `whatsapp_get_template_analytics`.
  - `src/tools/whatsapp-flows.ts` (6): WhatsApp Flows lifecycle — list,
    create (inline Flow JSON), update (metadata + Flow JSON asset upload),
    publish, deprecate (irreversible), delete (drafts only).
  - `src/tools/whatsapp-config.ts` (7): QR code deep links
    (`message_qrdls` CRUD) and webhook subscription management
    (`subscribed_apps` get/subscribe/unsubscribe). No webhook receiver
    endpoint is included — events go to the Meta App's configured webhook.
  Message sending and media upload are intentionally out of scope.
  The OAuth flow now requests the `whatsapp_business_management` scope;
  previously issued tokens must re-authorize before `whatsapp_*` tools work.
  `MetaApiClient.delete()` now accepts optional query params (needed for
  template deletion by name). Tool count: 97 → 124.
- **`ads_get_invoices`** — read a business's invoices via Meta's
  `GET /{business_id}/business_invoices` edge, returning each invoice's amount,
  billing period, payment status, and PDF download link (`download_uri` /
  `cdn_download_uri`). Accepts a `business_id` directly or an `account_id`
  (the owning business is resolved automatically), plus optional `start_date` /
  `end_date` / `invoice_id` / `type` (`CM` / `DM` / `INV` / `PRO_FORMA`)
  filters. Annotated `READ`. Meta only exposes invoices for businesses on a
  credit line / monthly invoicing and requires a token with the
  `FINANCE_EDITOR` or `FINANCE_ANALYST` role; the tool returns a clear
  explanatory message for card-billed accounts that have no API invoices.
  Tool count: 96 → 97.

## [3.2.1] — 2026-06-04

Documentation and validation hardening. No new tools — tool count stays at 96.

### Fixed

- **`ads_delete_custom_audience`** now validates Meta's response and throws
  when the API does not confirm `success: true`, instead of reporting a
  false positive on any 2xx body. Brings it in line with the
  `ads_share_custom_audience` / `ads_unshare_custom_audience` write tools
  added in 3.2.0.
- **Docs**: README tool count corrected from `93` to `96` (TOC, comparison
  table, features list, and the `Tools` section heading) to match the actual
  registered tool count and the 3.2.0 CHANGELOG.

### Changed

- **Dev dependencies**: lockfile refreshed (vitest/vite toolchain moved from
  `rollup` to `rolldown` bindings). No runtime/production dependency changes.

Cross-account custom-audience sharing. Meta exposes audience sharing via
`POST /{audience_id}/adaccounts` but the MCP had no tool for it — agencies
managing several ad accounts under one Business Manager could create an
audience but not lend it to a sibling account without leaving the assistant.

### Added

- **`ads_share_custom_audience`** — share a custom audience with one or more
  ad accounts in the same Business Manager (`POST /{audience_id}/adaccounts`).
  Accepts numeric or `act_`-prefixed account ids and an optional
  `relationship_type`. Annotated `UPDATE` (idempotent: re-sharing is a no-op).
- **`ads_unshare_custom_audience`** — revoke a share from one or more accounts
  (`DELETE /{audience_id}/adaccounts`). The audience itself is untouched.
- **`ads_get_audience_shared_accounts`** — list the accounts that currently
  have shared access to an audience (`GET /{audience_id}/adaccounts`).

Both write tools validate Meta's response and fail loudly when the API does
not confirm `success: true`, instead of reporting a false positive on any
2xx body. Tool count: 93 → 96.

## [3.1.0] — 2026-05-13

Audit-driven fixes for `ads_clone_ad_set_bundle` after Meta API error
2500 surfaced a duplicate `destination_type` in the GET fields list.
Verified against Marketing API v25 docs and an independent code review.

### Fixed

- **v22 compat**: `instagram_actor_id` removed from
  `AdCreativeObjectStorySpec` (deprecated in v22.0 changelog). The bundle
  now reads `instagram_user_id` with a fallback for legacy creatives and
  always writes the new field. Also applied in `ads_create_ad_creative`.
- **Write safety**: `MetaApiClient` no longer retries `POST` to
  `/act_*/<collection>` paths on timeout/5xx/transient errors. Meta has no
  native idempotency on creates, so the prior retry behavior could mint
  duplicate ad sets/creatives/ads within a single tool invocation.
  `POST /<id>` (updates) and `DELETE` are unaffected.
- **Targeting roundtrip**: strip read-only fields
  (`targeting_relaxation_types`, `is_whatsapp_destination_ad`,
  `targeting_optimization`) returned by Meta on GET before sending the
  targeting back on POST.
- **Geo override**: `applyGeoOverride` now replaces `geo_locations`
  instead of merging. Previously a Chile-source with city targeting cloned
  to Colombia would inherit Chilean cities — Meta's docs recommend
  redefining `geo_locations` on country swaps.
- **Budget priority**: user-provided `target_ad_set.daily_budget` or
  `lifetime_budget` now wins over the source budget regardless of source
  shape. Previously a daily-budget override was silently dropped when the
  source had a lifetime budget.
- **Empty bundle**: throws before claiming idempotency when no source
  creatives are clonable, instead of creating an empty ad set.
- **`asset_feed_spec` order**: the unsupported-feed check now runs before
  the video/link checks, so dynamic creatives that also expose a
  `link_data` shape aren't silently cloned as static.
- **Hard-coded `WEBSITE` fallback** removed for `destination_type` —
  source value (or user override) is used, otherwise omitted.

### Changed

- **Idempotency cache**: moved from an in-process `Map` to a
  Firestore-backed store (`clone_bundle_operations` collection). Survives
  Cloud Run restarts and multi-instance deployments. Falls back to in-
  memory when Firestore env vars are not set.
- **Partial-failure tracking**: the store records created resources
  incrementally; if a step fails, the error surfaces the partial state
  (`ad_set=…, creatives=[…], ads=[…]`) and the run is marked `failed`.
  Retries with the same `idempotency_key` are rejected with the orphan
  list until the user cleans up.
- **Stale lock reclaim**: `in_progress` records older than 15 minutes
  (e.g. orphaned by a process crash between `claim` and `markFailed`) are
  taken over on retry instead of blocking forever.
- **CTA validation**: `creative_overrides.call_to_action_type` is now
  validated against the shared `ctaEnum` — typos are rejected at schema
  time instead of after creating the ad set.

### Added

- `target_ad_set.end_time` on `ads_clone_ad_set_bundle` (required when
  the user provides `lifetime_budget`).
- CBO support: bundle no longer requires source-level budget when the
  parent campaign uses Campaign Budget Optimization.

## [3.0.0] — 2026-05-06

### Why this release

On 2026-04-29 Meta launched its own remote MCP server at
`mcp.facebook.com/ads` with a curated naming convention (`ads_create_campaign`,
`ads_update_entity`, `ads_insights_*`) and supports ChatGPT, Claude, and
Perplexity natively.

This project's **agency multi-tenant** angle is unchanged — Meta's official MCP
is per-user OAuth and cannot operate across N client accounts on behalf of an
agency. v3.0.0 aligns the **vocabulary** so an agent that learned the official
MCP transfers seamlessly to ours, and adds the diagnostic / help / cross-account
tools the official server doesn't cover.

### Breaking changes

- **All tool names changed**: `meta_ads_*` → `ads_*`. Drop the `meta_` prefix.
- `adset` → `ad_set` (with underscore) in tool names *and* parameter names —
  matches Meta's official `ads_create_ad_set`, `ads_update_ad_set`, etc.
- `ads_get_pages` → `ads_get_pages_for_business` (matches official MCP).
- `meta_ads_get_account_insights` **removed** — replaced by
  `ads_insights_advertiser_context` (richer first-message account snapshot).
- All write tools now declare `ToolAnnotations`
  (`destructiveHint` / `idempotentHint`) and prefix descriptions with
  `⚠️ Modifies live ads/account data.`. MCP clients (Claude, ChatGPT) display
  these as confirmation hints.
- Internal tool registration migrated from the deprecated
  `server.tool(...)` API to `server.registerTool(name, config, handler)`.
  No user-facing change; downstream code that imported `register*Tools` is
  unaffected.

### Added

**Generic entity helpers** (mirror Meta's official vocabulary):
- `ads_get_ad_entities` — generic getter, dispatches by `entity_type`
  (campaign / ad_set / ad).
- `ads_update_entity` — generic updater.
- `ads_activate_entity` — toggle status (ACTIVE / PAUSED / ARCHIVED).

**Insight views** (semantic, agent-friendly):
- `ads_insights_performance_trend` — daily/weekly/monthly KPI series.
- `ads_insights_anomaly_signal` — auto-compare last N days vs prior.
- `ads_insights_auction_ranking_benchmarks` — quality / engagement / conversion
  rankings (ad-level only).
- `ads_insights_industry_benchmark` — observed CTR/CPC/CPM vs curated industry
  medians.
- `ads_insights_advertiser_context` — first-message account snapshot
  (replaces `ads_get_account_insights`).

**Diagnostic tools** (parity with Meta's official MCP):
- `ads_get_opportunity_score` — Meta's 0-100 health/improvement signal.
- `ads_get_dataset_quality` — synthetic pixel/dataset health overview
  (last fired, match rate, AAM status, health score 0-100).
- `ads_get_errors` — current account errors / disapproved ads / restrictions.

**Help center search**:
- `ads_get_help_article` — full-text search across a curated set of
  Meta Business Help Center articles (rejection reasons, pixel setup,
  audience requirements, billing, learning phase, ad rankings, AEM, etc.).

**Agency macros** (cross-account — not in the official MCP):
- `ads_diagnose_underperformance` — bundles anomaly detection,
  ranking lookup, pixel quality, account issues, returns a unified report.
- `ads_portfolio_summary` — parallel aggregation across N ad accounts.

### Tool-name migration table

#### Renamed (drop `meta_` prefix)

| v2 | v3 |
| --- | --- |
| `meta_ads_get_ad_accounts` | `ads_get_ad_accounts` |
| `meta_ads_get_account_info` | `ads_get_account_info` |
| `meta_ads_get_pages` | `ads_get_pages_for_business` |
| `meta_ads_get_campaigns` | `ads_get_campaigns` |
| `meta_ads_get_campaign_details` | `ads_get_campaign_details` |
| `meta_ads_create_campaign` | `ads_create_campaign` |
| `meta_ads_update_campaign` | `ads_update_campaign` |
| `meta_ads_delete_campaign` | `ads_delete_campaign` |
| `meta_ads_get_adsets` | `ads_get_ad_sets` |
| `meta_ads_get_adset_details` | `ads_get_ad_set_details` |
| `meta_ads_clone_adset_bundle` | `ads_clone_ad_set_bundle` |
| `meta_ads_create_adset` | `ads_create_ad_set` |
| `meta_ads_update_adset` | `ads_update_ad_set` |
| `meta_ads_delete_adset` | `ads_delete_ad_set` |
| `meta_ads_get_ads` | `ads_get_ads` |
| `meta_ads_get_ad_details` | `ads_get_ad_details` |
| `meta_ads_create_ad` | `ads_create_ad` |
| `meta_ads_update_ad` | `ads_update_ad` |
| `meta_ads_delete_ad` | `ads_delete_ad` |
| `meta_ads_get_ad_creatives` | `ads_get_ad_creatives` |
| `meta_ads_get_creative_details` | `ads_get_creative_details` |
| `meta_ads_create_ad_creative` | `ads_create_ad_creative` |
| `meta_ads_update_ad_creative` | `ads_update_ad_creative` |
| `meta_ads_upload_ad_image` | `ads_upload_ad_image` |
| `meta_ads_get_ad_images` | `ads_get_ad_images` |
| `meta_ads_get_ad_videos` | `ads_get_ad_videos` |
| `meta_ads_get_video_details` | `ads_get_video_details` |
| `meta_ads_upload_ad_video` | `ads_upload_ad_video` |
| `meta_ads_get_insights` | `ads_get_insights` |
| `meta_ads_search_interests` | `ads_search_interests` |
| `meta_ads_get_interest_suggestions` | `ads_get_interest_suggestions` |
| `meta_ads_search_behaviors` | `ads_search_behaviors` |
| `meta_ads_search_demographics` | `ads_search_demographics` |
| `meta_ads_search_geo_locations` | `ads_search_geo_locations` |
| `meta_ads_estimate_audience_size` | `ads_estimate_audience_size` |
| `meta_ads_get_targeting_description` | `ads_get_targeting_description` |
| `meta_ads_create_budget_schedule` | `ads_create_budget_schedule` |
| `meta_ads_get_lead_forms` | `ads_get_lead_forms` |
| `meta_ads_get_leads` | `ads_get_leads` |
| `meta_ads_get_ad_leads` | `ads_get_ad_leads` |
| `meta_ads_create_lead_form` | `ads_create_lead_form` |
| `meta_ads_get_custom_audiences` | `ads_get_custom_audiences` |
| `meta_ads_get_audience_details` | `ads_get_audience_details` |
| `meta_ads_create_custom_audience` | `ads_create_custom_audience` |
| `meta_ads_create_lookalike_audience` | `ads_create_lookalike_audience` |
| `meta_ads_delete_custom_audience` | `ads_delete_custom_audience` |
| `meta_ads_generate_preview` | `ads_generate_preview` |
| `meta_ads_get_ad_preview` | `ads_get_ad_preview` |
| `meta_ads_get_pixels` | `ads_get_pixels` |
| `meta_ads_get_pixel_details` | `ads_get_pixel_details` |
| `meta_ads_get_pixel_events` | `ads_get_pixel_events` |
| `meta_ads_get_custom_conversions` | `ads_get_custom_conversions` |
| `meta_ads_create_custom_conversion` | `ads_create_custom_conversion` |
| `meta_ads_get_ad_comments` | `ads_get_ad_comments` |
| `meta_ads_hide_comment` | `ads_hide_comment` |
| `meta_ads_reply_comment` | `ads_reply_comment` |
| `meta_ads_delete_comment` | `ads_delete_comment` |
| `meta_ads_get_ad_rules` | `ads_get_ad_rules` |
| `meta_ads_get_rule_details` | `ads_get_rule_details` |
| `meta_ads_create_ad_rule` | `ads_create_ad_rule` |
| `meta_ads_update_ad_rule` | `ads_update_ad_rule` |
| `meta_ads_delete_ad_rule` | `ads_delete_ad_rule` |
| `meta_ads_get_ad_studies` | `ads_get_ad_studies` |
| `meta_ads_get_study_details` | `ads_get_study_details` |
| `meta_ads_create_ad_study` | `ads_create_ad_study` |
| `meta_ads_create_async_report` | `ads_create_async_report` |
| `meta_ads_get_report_status` | `ads_get_report_status` |
| `meta_ads_get_report_results` | `ads_get_report_results` |
| `meta_ads_run_report_and_wait` | `ads_run_report_and_wait` |
| `meta_ads_get_billing_info` | `ads_get_billing_info` |
| `meta_ads_get_spend_limit` | `ads_get_spend_limit` |
| `meta_ads_update_spend_cap` | `ads_update_spend_cap` |
| `meta_ads_rate_status` | `ads_rate_status` |
| `meta_ads_get_instagram_account` | `ads_get_instagram_account` |
| `meta_ads_get_instagram_media` | `ads_get_instagram_media` |
| `meta_ads_list_tokens` | `ads_list_tokens` |
| `meta_ads_set_active_token` | `ads_set_active_token` |
| `meta_ads_register_token` | `ads_register_token` |
| `meta_ads_delete_token` | `ads_delete_token` |

#### Removed

| v2 | Replacement |
| --- | --- |
| `meta_ads_get_account_insights` | `ads_insights_advertiser_context` |

#### Added in v3

| Tool | Category |
| --- | --- |
| `ads_get_ad_entities` | Generic helper |
| `ads_update_entity` | Generic helper |
| `ads_activate_entity` | Generic helper |
| `ads_insights_performance_trend` | Insight view |
| `ads_insights_anomaly_signal` | Insight view |
| `ads_insights_auction_ranking_benchmarks` | Insight view |
| `ads_insights_industry_benchmark` | Insight view |
| `ads_insights_advertiser_context` | Insight view |
| `ads_get_opportunity_score` | Diagnostic |
| `ads_get_dataset_quality` | Diagnostic |
| `ads_get_errors` | Diagnostic |
| `ads_get_help_article` | Help search |
| `ads_diagnose_underperformance` | Agency macro |
| `ads_portfolio_summary` | Agency macro |

### Migration

For client-side updates, see [docs/migration-v3.md](docs/migration-v3.md).

The internal API of `register*Tools(server)` exporters is unchanged, so anyone
embedding this server programmatically only needs to update tool names that
their callers reference.

### Compatibility

- Node 20+ (unchanged)
- `@modelcontextprotocol/sdk` ^1.29
- Same auth model: per-user Meta OAuth + System User token registry, server-to-server
  with API key, encrypted-at-rest token storage in Firestore.
- Same transports: HTTP and stdio.

---

## [2.0.2] — Prior to 2026-05-06

See git history. v2.x ships 80 tools under the `meta_ads_*` prefix.

# MSNP for Thunderbird progress

The target is a server-agnostic MSNP18 add-on for Windows Live Messenger 2009 accounts on unmodified Thunderbird monthly and ESR. [Accepted implementation plan](https://chatgpt.com/space/page_5624c6aff4988191a278eb218d2e38bd)

## Milestone 1. Repository setup

Added AGENTS.md, Git exclusions, and this progress log. Verified the exclusions for local environment files, profiles, captures, logs and build products with git check-ignore. The probe XPI is built from three explicitly named files in tests/provider. All test accounts are synthetic. The external Msngr credentials were not read.

## Milestone 2. Saved accounts after an extension lifecycle change

**Blocked for same-session re-enable and update.** A pure JavaScript Experiment can create an account through the native wizard and restore it on ordinary startup. On both tested builds, an already loaded account fails to connect to a newly enabled or updated provider until the next Thunderbird restart.

| Windows x64 build | Monthly | ESR |
| --- | --- | --- |
| Version | 161.0 | 153.8.0esr |
| Build ID | 20261120171716 | 20261120213735 |

| Check with a saved account | Result on both channels |
| --- | --- |
| Create account in chat wizard with automatic sign-in | One protocol entry and one connected synthetic account |
| Cold start, automatic sign-in on / off | Connected when enabled, disconnected when disabled. Manual connect worked |
| Disable while connected | Disconnected and removed from the protocol list. Lookup by ID still returned the old instance |
| Re-enable in the same process, then connect | Listed once, account still disconnected |
| Start while disabled, initialize chat, then enable and connect | Add-on active, provider listed once, saved account had no protocol account and retained error 42 |
| Restart with the add-on enabled, then connect | Original account ID and alias preserved, connection succeeded |
| Install probe 1.1 over 1.0 with the account loaded | Account still bound to 1.0 and failed to reconnect |
| Restart after update, then connect | Original account bound to 1.1 and connected |

### Reproduce

Run from the repository root with Python 3.9+ and a local Thunderbird executable. The harness builds two XPI versions, installs them into a new temporary profile, uses the real chat account wizard, and restarts that profile between checks. Its synthetic connect operation needs no network, credentials or live server. Each JSON output line contains the observed state and differences from the acceptance criteria. The harness returns exit code 1 when any assertion differs.

```powershell
python tests/lifecycle.py 'C:/Program Files/Mozilla Thunderbird/thunderbird.exe'
python tests/lifecycle.py '.local/esr/core/thunderbird.exe'
```

The second command uses the private ESR copy extracted for these tests. For another machine, pass that machine's stock ESR executable path. The local copy was extracted from Mozilla’s signed Windows x64 en-US installer after matching its SHA-512 checksum to the release manifest.

The shortest reproduction is to create a probe account, disable the add-on, restart, open Chat so Thunderbird loads the saved account, then re-enable the add-on. The provider appears in the wizard again, but the original account cannot connect until the next restart.

### Why the saved account gets stuck

The registry removes a contract mapping on unregister. Lookup by ID consults a separate cache first, so a successful lookup can survive an update. An account restored while the provider is absent receives an unknown-protocol placeholder. Its public protocol and protocol-account properties are read-only. The source and runtime checks identified no per-provider API to clear the cache or rebind these saved accounts. Reinitializing the entire chat core would affect unrelated accounts. [Monthly registry and lookup](https://github.com/thunderbird/thunderbird-desktop/blob/THUNDERBIRD_161_0_RELEASE/chat/components/src/imCore.sys.mjs#L444-L483) · [ESR registry](https://github.com/thunderbird/thunderbird-desktop/blob/THUNDERBIRD_153_8_0esr_RELEASE/chat/components/src/imCore.sys.mjs#L31-L73) · [Account construction](https://github.com/thunderbird/thunderbird-desktop/blob/THUNDERBIRD_161_0_RELEASE/chat/components/src/imAccounts.sys.mjs#L184-L205) · [Account interface](https://github.com/thunderbird/thunderbird-desktop/blob/THUNDERBIRD_161_0_RELEASE/chat/components/public/imIAccount.idl#L263-L264)

## Restart requirement accepted

The user accepted restarting Thunderbird after updating or re-enabling the add-on. Account setup and MSNP18 sign-in can proceed on both channels.

## Packaged client verification

The production XPI builds with `python build.py` from an explicit allowlist. Both stock Windows x64 builds listed above passed native add-on installation, account creation through the chat wizard, editable presets, and restoration of a custom endpoint after restart. The packaged adapter connected to live CrossTalk on both channels, completed MSNP18 authentication and roster synchronization, published presence, and disconnected. The test provided the one-time secret in memory directly to the connection adapter and disabled offline inbox retrieval. A password-manager round trip with the real account was not exercised.

| Test | Verification |
| --- | --- |
| tests/runtime.py | Wizard and saved account restoration on monthly and ESR. Optional live check using the external environment file |
| tests/soap.py | Synthetic authentication, ticket proof, address book operations and Circle roster parsing on both builds |
| tests/notification.py | Local notification server, redirects, presence and Circle traffic on both builds |
| tests/chat_wire.py | Switchboard chat over Thunderbird sockets on both builds |
| tests/offline.py | Synthetic offline retrieval and acknowledgement on both builds |
| node --test tests/chats.test.cjs | Five passing tests for concurrent messages, chunking, groups and offline fallback |

## 0.2.0 native chat and interoperability fixes

The missing contact entry point called GenericAccountBuddyPrototype.createConversation(), which throws. The adapter now implements it and lets connected accounts open chats with offline contacts. The runtime regression test opens the real Chat tab, double-clicks a native contact row, verifies a visible editor and invokes the editor send path. Monthly and ESR passed with a synthetic recipient.

The build now includes switchboard relay transfer and native file pickers. Tests exchanged files exceeding one chunk over both P2P framing versions and compared received bytes. The release has no live Messenger peer validation for file transfers. Use /sendfile, /acceptfile and /cancelfile in a direct chat. The receiver stages data next to the selected destination before moving the completed file.

Added service/account scoped offline delivery receipts, a fresh-password prompt for an unrecognized sign-in origin, MSNP and SOAP authentication classification, preset handling in Account Settings, and propagation of the native add-contact group. The password prompt, editor preset path and group changes need independent native/live regression cases beyond the currently passing wizard and SOAP suites. Contact sync shows one server group per buddy. Avatars, rich emoticons, winks, voice/video and device sign-out remain open.

## 0.3.0 media, profile, device control and current builds

Current stock Windows binaries were downloaded from Mozilla, checked against the release SHA-512 files, and signature-checked. Monthly 162.0 build 20261203224436 and ESR 153.9.0 build 20261207181813 passed the native wizard, contact double-click and composer, and account restoration in the packaged XPI. Both authenticated to live CrossTalk. Both also opened a validated PNG in a native tab when the chat composer ran /viewmedia. Both passed the notification (including UUN/UBN remote sign-out), switchboard, SOAP, offline replay, storage/raster and MSNObject fixtures. Seven Node tests passed, including relay transfers with exact byte checks for both P2P variants.

The interoperable media layer handles display pictures, PNG/GIF emoticons, wink CAB files and Siren WAV clips. Incoming content is saved on explicit request. Display pictures are decoded and bounded with Mozilla’s image tools. Messenger object tests reject an unauthorized request and check both wire variants against the original PNG bytes. The device list and remote sign-out are exposed through native chat commands.

### Remaining release blockers

An independent authorized live account and client are needed to verify end-to-end CrossTalk messaging, profile publication as seen by a peer, file transfers, Messenger media, and remote logout. Existing credentials cover one test identity. The synthetic peer suites exercise these paths without touching live contacts. No claim of complete WLM 2009 parity or interoperability with every server is supported by these results.

Live audio/video, playback of built-in legacy wink animations and Siren voice clips, remain outside the implemented UI. Thunderbird Chat’s protocol interfaces contain no call/media control, and the normal chat content sanitizer does not allow inline image markup. A focused UI for these features would require an independent implementation and interoperability fixtures. No global sanitizer changes were made. Escargot authentication and editor-preset behavior remain unverified in a live profile.

## Live Messenger peer and scoped inline emoticons

The official Messenger client displayed the live CrossTalk interoperability test message and the msnp18-interop.txt invitation. The add-on reported a successful send, nudge and file offer. The initial harness timeout was shorter than its response window and was corrected. The next run received neither the expected reply nor a transfer completion acknowledgement. The live harness is opt-in and uses the untracked external credential file. No live message contents are logged by the harness.

The add-on now supports optional inline custom emoticons in direct chats. The opt-in command installs a modifier on the current Thunderbird conversation browser, using its built-in text modifier hook. Only decoded and re-encoded raster images are inserted. The composer and rendering test passed on 162.0 and 153.9.0 ESR.

## Scope clarification

The user excluded real-time voice and video calls. Siren voice clips are distinct from calls. The build exchanges clips and wink assets as files. In-app playback still depends on a compatible decoder or a safe renderer.

## Live round trip verified

After the user replied and accepted the file, Thunderbird 162.0 received the expected reply from the official Messenger client, sent a nudge, and reported the outgoing fixture transfer complete. The controlled peer tests independently compare the received bytes. The live check verified the transfer acknowledgement; it did not independently hash the saved copy on the peer.

A separate live run advertised a synthetic PNG as a custom emoticon and observed the official client requesting that object from Thunderbird. The peer did not advertise a display picture in that run, so peer-avatar retrieval remains covered by controlled tests.

## 0.4.0 Ruffle wink playback

The optional XPI bundles Ruffle 0.8.0 and libarchive.js 2.0.2. Both dependency archives are checksum-pinned. Thunderbird 162.0 and 153.9.0 ESR opened a local Messenger wink CAB through the native composer’s /playwink command and reported that Ruffle loaded the movie. The LZX variant of the existing Msngr fixture passed on both. The tests also cover malformed archive rejection and normal Chat in the core-only XPI. The playback tab fetches assets from the packaged extension. A one-time in-memory token carries no wink data in the URL. Live wink exchange with the official Messenger client and Siren voice-clip playback remain unverified or unavailable.

## 0.4.1 additional Thunderbird status options

The Chat toolbar and Chat Accounts dropdowns now include Away, Idle, and Invisible. Selecting one changes Thunderbird’s global status and preserves the existing status message. The disposable-profile test used the real menu commands on 162.0 and 153.9.0 ESR and confirmed the icon state, global status, and the adapter’s AWY, IDL, and HDN mappings. Chat Accounts was checked for all three entries.

## 0.5.0 conversation controls

Messenger conversations have Send file, Nudge, More, and Received items controls next to the native composer. More opens contact, media, profile and device actions. Received items holds file and media actions and is hidden when empty. Replaced Messenger slash commands are no longer registered. Runtime tests actually clicked Nudge, declined a synthetic file, previewed and enabled an emoticon, and opened a wink from the menu on monthly 162.0 and ESR 153.9.0. The controls use the existing send, transfer, profile and device implementation. The tests did not automate Windows file pickers.

## 0.5.1 default wink picker

More → Send wink now opens a compact popup in the active conversation. The packaged catalog reuses 15 local Msngr archives, with build-time SHA-256 checks. Preview uses the local Ruffle player and has no wire side effects. Send uses the chosen original archive, its UTF-16LE display name, and the existing catalog stamp. The native picker test opens all 15 previews and checks the selected archive routed to Send. The wire fixture checks that a long native stamp survives MSG chunking. No live wink was sent in this validation.

## 0.5.2 Messenger emoticon picker

Added a dedicated picker button beside the composer. Its 76 entries use the shipped Messenger shortcut definitions from the adjacent Msngr client and exclude entries marked unused. The release packages the matching classic artwork. The picker inserts the Messenger text shortcut at the selection and dispatches a normal composer input event without sending a message. The package inventory, icons, seven transport tests, and a simulated DOM interaction passed. The disposable-profile native test was added but could not run because Marionette timed out starting a new session before installation on both stock channels, including after retrying with an offline profile.

## 0.5.3 contact photos and the native profile picker

Connected Messenger accounts queue advertised contact portraits on sign-in, when an eligible contact comes online or changes its portrait, and on a ten-minute interval. Requests run in the background with one worker per account. Manual refresh shares an in-flight download. A switchboard created only for the background request is closed after use unless a conversation has started on it.

The native Instant messaging status picture control queues the selected profile image for Messenger accounts and applies the change on sign-in if needed. Services with no profile storage still receive the Messenger presence picture. Disposable monthly 162.0 and ESR 153.9.0 profiles verified that Thunderbird's native picture event invokes the adapter using the disposable profile image. Simulated tests verified scheduled and manual contact downloads, disconnect cleanup, queued offline upload, and presence-only fallback. No live account picture was changed.

## 0.6.0 Messenger account identity and roaming pictures

The native setup wizard and Messenger Account Settings explain that an empty alias follows Thunderbird's global display name. Changing the global name updates connected accounts with an empty alias. Clearing an alias restores the global name. Account Settings now owns the controls to use the default global picture, override it for this account, or use no picture. More retains the contact picture download.

The per-account roaming option defaults on, following Msngr. Sync compares the normalized local and server pictures with the last successful sync. A server-only change updates the account override. A conflict offers keep local, use server, or decide later. The check runs at sign-in, after a local change, and every ten minutes while connected. A failed download leaves the saved server picture untouched.

Verified the 0.6.0 XPI in disposable Thunderbird 162.0 monthly and 153.9.0 ESR profiles. Both passed the native wizard and Account Settings checks, name and picture notifications, chat controls, and restart restoration. Both also passed the simulated SOAP profile and image tests. All 15 Node tests passed, including contact refresh, profile sync, and conflict behavior. The native file picker and live cross-client picture changes were not exercised. Build: `.build/msnp-for-thunderbird-0.6.0.xpi`.

## 0.6.1 emoticon picker layout

Reproduced the overlap in Thunderbird 162.0. The native minimum button width was 66 pixels in a 34-pixel grid track. The picker now contains each button within its cell and reduces its column count to fit a narrow chat pane. Arrow keys follow the current column count.

The native regression checks for overlapping buttons and horizontal overflow at normal width and at 180 pixels, then checks Arrow Down and shortcut insertion. It passed on monthly 162.0 and ESR 153.9.0 with classic artwork and with text shortcuts. All 15 Node tests also passed. The full build is `.build/msnp-for-thunderbird-0.6.1.xpi`.

## GitHub releases and dependency maintenance

Added published-release packaging, daily Ruffle updates through a reviewable PR, weekly Dependabot updates for npm and Actions, and daily OSV scans. Both release variants package classic emoticon artwork from a pinned public Msngr revision. Only the full build includes wink actions, the default wink catalog, the player, and its decoder. The full build verifies the locked npm archives and the Ruffle runtime’s source gitlink.

All workflows passed actionlint. Local release packaging normalized `V00.06.02-rc.1` to `0.6.2.301` in both XPIs. Archive inspection verified both variants and generated the release checksums. The full XPI (11,739,806 bytes) and lightweight XPI (183,734 bytes) passed native tests in monthly 162.0 and ESR 153.9.0. All 15 Node tests passed. The local OSV scan reported eight advisories in Ruffle’s upstream Rust workspace and none in the npm lockfile. The Rust scan covers packages outside the shipped web build, and this run did not establish which findings affect the WASM bundle.

The GitHub repository currently disallows Actions from creating pull requests. The README records the setting to enable before the scheduled Ruffle updater can publish PRs. Release asset upload remains unverified.

## Initial project pull request

Updated the README with the install and setup paths and added the BSD Zero Clause license for the project's original code and documentation. All 15 Node tests and actionlint passed before committing. The review branch includes the add-on and release automation because the repository's default branch has an empty tree.

[Draft PR #1](https://github.com/aralozkaya/MSNPforThunderbird/pull/1) built and uploaded both XPI variants as [GitHub Actions artifacts](https://github.com/aralozkaya/MSNPforThunderbird/actions/runs/48848279515). The [hosted OSV check](https://github.com/aralozkaya/MSNPforThunderbird/actions/runs/48848279800) reported the same eight advisories as the local scan in Ruffle's Rust workspace.

## PR dependency and code-scanning checks

Pinned official Ruffle nightly 2026-12-11 because stable 0.8.0 still uses the affected Rust dependencies. The nightly updates `url` to 2.5.9, `serde_json` to 1.0.157, and `cookie` to 0.18.3, resolving five advisories. The other three IDs are unmaintained-crate notices and are listed individually in the OSV configuration. The full npm and Rust lockfile scan now passes locally. The updater waits for a compatible stable release so it cannot downgrade the pinned nightly.

Added a CodeQL workflow because the main branch rules require CodeQL and the repository had no analysis configured.

## CodeRabbit review, first pass

Addressed the initial review across account setup, contact and Circle state, conversation controls, file finalization, profile sync, and wink packaging and playback. TLS defaults on and plaintext requires account opt-in. File delivery requires a matching final acknowledgement. Release publishing now waits for the dependency scan at the release revision.

The Node suite passed, including relay tests for disk failure and cancellation during finalization on both P2P versions. Disposable Thunderbird 162.0 and 153.9.0 ESR passed account setup, chat controls, and all 15 default wink previews. The monthly build passed synthetic profile and SOAP tests. The review tool also flagged JavaScript regular-expression `exec` calls as shell commands. Those calls do not launch processes.

## CodeRabbit review, second pass

Addressed four follow-up comments and two architecture findings. Unsaved replacement passwords stay in memory for reconnects to the same sign-in origin. Failed roaming writes still apply the local picture in Messenger presence. Contact membership retries distinguish the current SOAP roster from a replayed notification update. Live tests use TLS. Save authorization is bound to the exact incoming offer, and empty files are declined because the transfer cannot confirm their delivery.

All 17 Node tests and actionlint passed. The new regression coverage checks stale transfer authorization, zero-byte offers, local pictures after failed storage writes, and unsaved password reuse.

## CodeRabbit review, third pass

Preserved both storage and presence errors when a picture sync fails twice. Block and Unblock now reconcile the requested notification state from a fresh SOAP roster when an earlier update was incomplete. File actions and status updates use the offer instance so a late event or stale menu cannot hide or cancel a replacement offer.

All 21 Node tests, the full XPI build, and actionlint passed. Added regressions for Block retry, reversing to Unblock after a partial failure, double picture failures, and late file events.

## CodeRabbit review, fourth pass

CodeRabbit approved the third pass and identified two other file-offer edge cases in its architecture review. Accept now carries the offer token from the displayed menu entry through the save dialog. An incoming BYE with a different session ID cannot close the current file transfer.

## 0.6.3 Messenger sign-in and protocol icon

The native wizard now associates the password it saves in Thunderbird's Login Manager with the selected HTTPS sign-in origin. Existing accounts with a saved password and no recorded origin ask once before associating the password with the configured service. Reconnects reuse that credential. If sign-in rejects it, the adapter asks for a replacement. Selecting Save password saves it after the notification server accepts it. Changing the sign-in origin requires a credential for the new origin. Address book, storage, and offline messaging continue to use service tickets.

A CrossTalk Azul request with a synthetic invalid identity returned HTTP 200 with `FailedAuthentication` directly under the SOAP envelope. The parser recognizes that layout and standard SOAP faults. The adjacent Msngr client confirms the HTTP 401 and notification-server `911` rejection paths. Transport and generic SOAP failures retain their own errors.

The protocol uses 16, 32, and 48 pixel PNGs rendered from the adjacent Msngr launcher foreground at revision `c9d0a035f5c9668b6a13775419c27cc9a58abc8f`. The shared source allowlist includes them in `.build/msnp-for-thunderbird-0.6.3-lite.xpi` and `.build/msnp-for-thunderbird-0.6.3-ruffle.xpi`.

All 24 Node tests and the synthetic SOAP checks on Thunderbird 162.0 and 153.9.0 ESR passed. Both channels loaded the icon and reused the wizard password with Connect now and during automatic sign-in after cold restart, for both builds. The initial upgrade check confirmed that a disposable 0.6.2 beta profile's wizard password remained available after upgrade. Restart Thunderbird after updating.

### PR #2 review

Preserved rejection of SOAP faults nested in address book responses while allowing Passport to return faults for individual token requests. This prevents a partial address book from replacing the local roster. The synthetic SOAP suite and the `.build/msnp-sign-in-review.xpi` startup checks passed on both Thunderbird channels.

The first CodeRabbit review found that HTTP 500 could hide a nested credential fault, a negotiation-stage `911` could invalidate a saved password before Passport saw it, and the replacement prompt opted users into saving. Nested credential faults now trigger password recovery on HTTP 500. Only `911` during proof submission triggers replacement. The Save password checkbox starts unchecked.

All 27 Node tests and the synthetic SOAP checks passed. The rebuilt 0.6.3 Ruffle XPI on Thunderbird 162.0 and Lite XPI on 153.9.0 ESR passed the native wizard and automatic sign-in after restart.

CodeRabbit approved `9012a3b` and raised two advisory credential findings. Legacy passwords without an origin now require explicit confirmation before their first use, with an option to enter a different password. If a reconnect rejects the same cached password whose save finished in flight, the adapter clears its binding and asks for a replacement. A different bound password stays eligible.

All 30 Node tests and the synthetic SOAP checks passed. The rebuilt 0.6.3 XPIs passed native setup and restart on both channels. In disposable monthly and ESR profiles, the native legacy prompt withheld the saved credential until confirmation and automatic sign-in reused it after restarting. The next step is CodeRabbit's review of these fixes.

## Messenger Circle conversations

Circle membership and availability follow Msngr at `c9d0a03`. The Circle address book supplies accepted members and `NFY PUT`/`DEL` plus `;via=9:` presence track connected members. Another joined member must be online for the composer to send. A nudge additionally requires support from every online recipient. The local notification-socket fixture passed on 162.0 monthly and 153.9.0 ESR, including direct presence isolation, unavailable sends, and capability changes.

Both stock Thunderbird channels passed the native runtime test in disposable profiles. Circle rows and conversation titles show **(Group)**, accepted members appear in Thunderbird’s participant list, and the native participant menu opens a private chat with a non-contact or adds them to Messenger contacts. The tests also covered member double-click, draft retention while offline, removal of a Circle, and account restoration after restart. All 30 Node tests and the synthetic SOAP and switchboard checks passed. Builds are `.build/msnp-groups-lite.xpi` and `.build/msnp-groups-ruffle.xpi`.

The public Azul snapshot at `3b5543c` contains the CrossTalk revision cited by Msngr, `7c0581e`, in its history. Its MSNP18 notification server sends type-9 `NFY PUT` roster snapshots, routed member presence, and endpoint departures through `NFY DEL`. Its connected roster contains accepted, visible, unblocked members. The local fixtures use its notification envelope shapes. [Azul notification server](https://github.com/CubeNotFound/CrossTalk-AZUL-fork/blob/3b5543c34c74a34c25e232daf2962c9b7133cbec/front/msn/msnp_ns.py#L3309-L3419)

## Circle roles and invitations

Azul `3b5543c` confirms that Circle address books report roles 1, 2, and 3, and that owners and administrators can send Circle invitations through `CreateContact` and `ManageWLConnection`. Role changes and operator removals trigger address-book notifications. When the service returns an address-book ID, the add-on checks that it matches the requested Circle before using any roles. [Azul address book](https://github.com/CubeNotFound/CrossTalk-AZUL-fork/blob/3b5543c34c74a34c25e232daf2962c9b7133cbec/front/msn/http/abservice.py#L1007-L1190) · [Azul role model](https://github.com/CubeNotFound/CrossTalk-AZUL-fork/blob/3b5543c34c74a34c25e232daf2962c9b7133cbec/core/models.py#L677-L699) · [Azul membership updates](https://github.com/CubeNotFound/CrossTalk-AZUL-fork/blob/3b5543c34c74a34c25e232daf2962c9b7133cbec/core/backend.py#L635-L709)

Azul's Circle `BreakConnection` supports a caller leaving. The operation for removing someone else is in the server-operator interface behind its administrative session check. Live behavior on the current deployment remains unverified. [Azul Circle departure](https://github.com/CubeNotFound/CrossTalk-AZUL-fork/blob/3b5543c34c74a34c25e232daf2962c9b7133cbec/front/msn/http/abservice.py#L1250-L1293) · [Azul operator authorization](https://github.com/CubeNotFound/CrossTalk-AZUL-fork/blob/3b5543c34c74a34c25e232daf2962c9b7133cbec/front/admin/entry.py#L165-L186) · [Azul operator removal](https://github.com/CubeNotFound/CrossTalk-AZUL-fork/blob/3b5543c34c74a34c25e232daf2962c9b7133cbec/front/admin/entry.py#L443-L463)

Disposable Thunderbird 162.0 and 153.9.0 ESR profiles verified the **You**, **Owner**, **Administrator**, and **Member** labels, role changes, and submitting the invitation form for an offline Circle. Synthetic notification and SOAP tests on both channels verified a fresh role check, pending-invitation deduplication, use of a previously created invitation contact, and rejection of service errors. All 30 Node tests passed. Builds are `.build/msnp-circle-roles-lite.xpi` and `.build/msnp-circle-roles-ruffle.xpi`. The next live check is an invitation round trip with an authorized peer.

The Ruffle runtime test also passed all 15 default wink previews on monthly after making the test wait for the picker to reopen between previews. Both channels passed the updated Azul-shaped notification and SOAP fixtures and the native switchboard check.

### PR #3 CodeRabbit review

A Circle restored by an address-book sync after `NFY DEL` now clears its removal flag. The notification fixture reproduced the stale flag before the fix and passed after it. Native Circle tests now wait for invitation and participant popup states with a bounded timeout. Circle capability aggregation follows Msngr’s per-member model. Azul relays Circle messages to joined sessions without using the nudge capability mask to select a recipient endpoint. [Azul Circle delivery](https://github.com/CubeNotFound/CrossTalk-AZUL-fork/blob/3b5543c34c74a34c25e232daf2962c9b7133cbec/core/backend.py#L1965-L1986)

All 30 Node tests passed. The rebuilt Lite and Ruffle XPIs and the notification and native runtime tests passed on Thunderbird 162.0 and 153.9.0 ESR. The next step is CodeRabbit’s re-review. [PR #3](https://github.com/aralozkaya/MSNPforThunderbird/pull/3)

## Profile picture syncing and animated GIFs

Ported the picture behavior from Msngr commits `0533cef`, `6ee31e8`, and `5a344ae`. Account overrides and peer transfers preserve GIF frames. Roaming uploads confirm the returned bytes and record a separate digest for a matching static thumbnail. A second endpoint can supply the original over P2P. Deletion checks the photo identifiers and contents before replacing a retained tile with the exact Msngr clear marker.

All 34 Node tests passed. Disposable Thunderbird 162.0 monthly and 153.9.0 ESR profiles passed synthetic SOAP, notification, switchboard, image decoding, and P2P tests. Fixtures covered a multi-frame GIF, PNG fallback, a concurrent replacement during deletion, and a same-account transfer followed by removal. The packaged runtime and restart checks passed with `.build/msnp-pictures-ruffle.xpi` on monthly and `.build/msnp-pictures-lite.xpi` on ESR.

The remaining interoperability check is an upload, second-endpoint sync, and removal on live CrossTalk and Escargot test accounts.

### PR #4 CodeRabbit review

An explicit edit now cancels sibling picture retrieval. Thunderbird saves the selected original before uploading and records confirmed storage hashes before publishing presence. A matching sibling original can restore animation. A conflicting sibling announcement cannot override a confirmed roaming change. Large overrides keep a complete preview for older add-on versions and bind both original fragments to one version. Failed deletion keeps the saved picture and reports the retained tile. The client recognizes Msngr’s clear marker on read.

All 38 Node tests passed. The storage, notification, P2P, and switchboard fixtures passed in disposable Thunderbird 162.0 and 153.9.0 ESR profiles. The rebuilt `.build/msnp-pictures-ruffle.xpi` passed monthly runtime and restart checks, and `.build/msnp-pictures-lite.xpi` passed on ESR. The next step is CodeRabbit’s re-review.

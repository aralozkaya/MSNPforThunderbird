# MSNP for Thunderbird

MSNP for Thunderbird adds Windows Live Messenger 2009 (MSNP18) to Thunderbird Chat. It supports configurable Messenger services such as CrossTalk and Escargot through Thunderbird’s native account, contact list, and conversation views. The add-on targets Thunderbird monthly and ESR releases starting with version 153.0.

## Install and connect

1. Download an XPI from [GitHub Releases](https://github.com/aralozkaya/MSNPforThunderbird/releases). Choose the **Ruffle** build for winks or **Lite** for a smaller download. To build Lite from source, run `python build.py` and use `.build/msnp-for-thunderbird.xpi`.
2. In Thunderbird’s Add-ons Manager, choose **Install Add-on From File** and select the XPI. Restart Thunderbird after updating or re-enabling the add-on.
3. In the Chat account wizard, select **Windows Live Messenger (MSNP18)** and enter your Messenger service account. Choose **CrossTalk**, **Escargot**, or **Custom** on the advanced settings page. The preset fills editable fields. Check the sign-in and address book URLs before saving.

## Chat features

The status menu in Chat and Chat Accounts includes Away, Idle, and Invisible. These use Thunderbird’s global chat status and keep your current status message.

Double-click a Messenger contact in Thunderbird Chat to open the message composer. Direct chats can also be opened when a contact is offline while your own account is connected. The protocol handles Unicode message chunks, Circle text, and queued offline messages. You can turn off queued offline message retrieval per account.

Accepted Messenger Circles are labeled **(Group)** in the contact list and open in Thunderbird’s group chat view. Double-click a participant to open a private chat, or right-click to send a private message or add the participant to Messenger contacts. The participant list includes accepted members returned by the Circle address book and currently connected members reported by the server.

The participant list labels your entry **You** and shows the roles reported by the Circle address book. Owners and administrators can choose **More → Invite group member…**. CrossTalk Azul exposes removal of other members through its server-operator interface. [CrossTalk Azul Circle administration](https://github.com/CubeNotFound/CrossTalk-AZUL-fork/blob/3b5543c34c74a34c25e232daf2962c9b7133cbec/front/admin/entry.py#L443-L463)

A Circle is online when another accepted member is online, including members who are Busy or Away. The group composer keeps its draft while the Circle is offline. Nudges are available when every online recipient supports them. File transfers, custom emoticon uploads, and recorded voice clips are available in direct chats.

## Messenger conversation controls

- **Send file** opens Thunderbird’s file picker. A file must contain at least one byte for Messenger to confirm delivery. **Nudge** sends a Messenger nudge. **Emoticons** opens the Messenger 2009 palette. Select an icon to insert its text shortcut into your draft.
- **More → Send wink…** opens the default wink picker. Choose a wink and select **Preview** to play it locally, **Send** to share it, or **Choose a file…** to send another archive. The default catalog contains the 15 winks from Msngr.
- **More** also opens actions for sending PNG or GIF custom emoticons and 16 kHz mono Siren WAV clips. It contains contact invitations, manual contact picture downloads, blocking, and device management where applicable.
- **Received items** lets you accept, decline or cancel transfers, play received winks with Ruffle, preview custom emoticons, or save a media file. **Use in this chat** enables a received emoticon shortcut in the current direct conversation.

Online contacts' published pictures download in the background after sign-in and refresh every ten minutes. **More → Load contact picture** forces a refresh.

## Messenger account identity

Leave **Alias** blank in the setup wizard or in **Account Settings** to use the display name from **Chat Accounts → Instant messaging status**. If the global display name is blank, Messenger uses the sign-in address.

Open **Chat Accounts → Properties** for the Messenger account to select **Use default picture**, **Override picture…**, or **Use no picture**. The default follows the global picture in **Instant messaging status**. An override applies to the selected Messenger account.

**Sync the profile picture with other Messenger clients** is enabled by default and works with services that provide profile storage. Thunderbird checks at sign-in and every ten minutes while connected. A picture received from the server applies as an account override. If the local and server pictures conflict, Thunderbird asks whether to keep the local picture, use the server picture, or decide later. Turning sync off keeps the selected picture in Messenger presence and stops reading or writing the roaming picture.

Choose **Override picture…** to share an original animated GIF. Thunderbird keeps its frames for contact display and peer transfers, even when roaming storage returns a static thumbnail. Another signed-in Messenger endpoint can supply the original over P2P. If a service keeps the old picture after a deletion, Thunderbird verifies that the picture is unchanged before replacing it with Msngr’s transparent clear tile.

A first sign-in or a switch to a different sign-in origin can prompt for the password for that service.

TLS is enabled by default for the notification server and switchboards. For a legacy service without TLS, uncheck **Use TLS for sign-in and chat connections** and explicitly enable **Allow unencrypted sign-in and chat for legacy servers** in the Messenger account settings. This exposes Messenger tickets, chat messages, and transfers on the network.

## Verification and limits

The Windows x64 package was tested on Thunderbird 162.0 monthly and 153.9.0 ESR. Native chat and simulated peer tests cover direct and group chats, Circle traffic, offline retrieval, relay transfers, and Messenger objects. Live CrossTalk sign-in uses the existing authorized test account. The official Messenger client exchanged a live test message and reply with Thunderbird through CrossTalk, and Thunderbird received a completion acknowledgement for a file sent to that peer. Escargot sign-in and in-app playback of Siren voice clips remain open. Real-time voice and video calls are outside the project scope. [See the verification log](PROGRESS.md).

### Build with wink playback

Run `py build.py --with-winks --wink-catalog ../Msngr/app/src/main/assets/winks --emoticon-art ../Msngr/app/src/main/assets/emoticons` to include playback, the default wink catalog, and classic emoticon artwork. Omit `--wink-catalog` to send and play wink files without the default catalog. Omit `--with-winks` and `--wink-catalog` for a lightweight build with no wink actions. The picker displays shortcuts when the artwork option is omitted.

The build verifies both npm archives against `package-lock.json` and matches the Ruffle runtime to the Git submodule commit. The submodule files are optional for packaging. The bundled player decodes the selected CAB in its own tab and blocks external network requests. Close the tab to stop playback.

Test with `py tests/runtime.py PATH_TO_THUNDERBIRD --wink-fixture PATH_TO_CAB`. Use a Messenger CAB containing a wink with a self-contained SWF. The runtime fixture verifies successful loading from Received items and rejection of an invalid archive. [Ruffle](https://ruffle.rs/) · [libarchive.js](https://github.com/nika-begiashvili/libarchivejs)

## GitHub Actions

- **Build release XPIs** attaches `msnp-for-thunderbird-ruffle.xpi`, `msnp-for-thunderbird-lite.xpi` and `SHA256SUMS.txt` when a release is published. Both builds include classic emoticon artwork from a pinned Msngr revision. The release tag sets the manifest version. For example, `v1.2.3` becomes `1.2.3.999` and `v1.2.3-rc.2` becomes `1.2.3.302`. The suffixes `-alpha.N`, `-beta.N`, and `-rc.N` take `N` from 1 to 99 and sort before the final release. The `v` prefix is optional. Pull requests and manual runs produce workflow artifacts for validation.
- **Update Ruffle** checks the latest stable release daily at 04:43 UTC. It verifies that the npm runtime matches the upstream tag’s commit and opens a PR that updates the submodule and runtime lock together. The project currently pins the 2026-12-11 nightly for dependency security fixes. Automatic updates return to stable once it reaches 0.9.0 or later. Enable **Settings → Actions → General → Workflow permissions → Allow GitHub Actions to create and approve pull requests** for the bot to open the PR. [GitHub Actions settings](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository#preventing-github-actions-from-creating-or-approving-pull-requests)
- **Dependabot** checks npm packages and GitHub Actions weekly. Ruffle updates go through their dedicated workflow.
- **Dependency security** runs OSV-Scanner on PRs, pushes to `main`, every day at 05:17 UTC, and on demand. It scans the npm lockfile and Ruffle’s full Rust workspace lockfile. The Actions log records the results and the three maintenance notices excluded by ID in [the OSV configuration](.github/osv-scanner.toml).
- **CodeQL** analyzes JavaScript, Python, and Actions workflows on PRs to `main`, after pushes to `main`, and weekly. The workflow requires GitHub Code Security for a private repository. [CodeQL setup](https://docs.github.com/en/code-security/how-tos/find-and-fix-code-vulnerabilities/configure-code-scanning/configuring-advanced-setup-for-code-scanning)

Scheduled workflows run from the repository’s default branch.

## License

The project’s original code and documentation are available under the [BSD Zero Clause License (0BSD)](LICENSE). Third-party libraries, artwork, and media retain their respective terms.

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

## Resume here

The current build includes account setup, sign-in, contacts, privacy operations, direct and group conversations, typing, nudges, offline messaging and Circle messaging. The next feature is a Messenger 2009 peer-to-peer file transfer through the switchboard, including a bounded receiver, native save dialog, decline and cancellation. No completed transfer implementation is in the package. Display pictures, rich emoticons, winks, media invitations and multi-device controls still need implementation or a documented host limit. End-to-end chat with an independent live peer and global history/notification preference regression tests remain open. Keep the working package runnable while extending it.

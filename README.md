# MSNP for Thunderbird

This add-on connects Thunderbird Chat to services that speak the Windows Live Messenger 2009 protocol (MSNP18). It is a development build.

## Install and connect

Build the XPI with `python build.py`. In Thunderbird’s Add-ons Manager, choose **Install Add-on From File** and select `.build/msnp-for-thunderbird.xpi`. In the Chat account wizard, choose **Windows Live Messenger (MSNP18)** and enter your service account. Select CrossTalk, Escargot, or Custom on the advanced settings page. Check the sign-in and address book addresses before saving. Restart Thunderbird after updating or re-enabling this add-on.

## Chat features

Use the normal chat window for direct and group conversations, typing notifications, contacts and presence. The protocol also handles Unicode message chunks, Circle text, and queued offline messages. The commands `/nudge`, `/invite email`, `/block email`, and `/unblock email` are available in conversations. Queued offline message retrieval can be disabled per account.

CrossTalk sign-in was tested in the packaged add-on on Windows x64. Switchboard messaging, Circle traffic and offline retrieval were exercised with controlled peers or fixtures. Escargot has an editable preset and has not been live-tested. File transfers, avatars, custom emoticons, winks and audio/video sessions are outside this build’s tested feature set. See PROGRESS.md for the test matrix and remaining work.

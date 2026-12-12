# Repository rules

- Target Windows Live Messenger 2009 (MSNP18) and unmodified Thunderbird monthly and ESR. Use one JavaScript protocol implementation for all servers. Presets only supply editable account settings.
- Use Thunderbird chat services for accounts, contacts, conversations and global preferences. Use focused dialogs when existing controls do not cover the interaction. Keep protocol logic independent of the Thunderbird adapter.
- Users must restart Thunderbird after updating or re-enabling the add-on. This lifecycle boundary was verified on both channels and accepted. Preserve saved accounts and use a fresh provider registration at restart.
- Use CrossTalk Azul source for findings about CrossTalk server behavior and the adjacent Msngr Android client for client behavior. Distinguish a protocol requirement from a single server's behavior. Use synthetic data for fixtures and disposable Thunderbird profiles for tests.
- Read authorized live credentials from the external Msngr environment file only for a live test. Never print, copy, stage or package credentials, auth tickets, private transcripts, or user profiles. Build XPIs from an explicit source allowlist.
- Keep changes small and comments focused on behavior that needs explanation. Update PROGRESS.md after each verified milestone or blocker with builds, evidence, and the next action.

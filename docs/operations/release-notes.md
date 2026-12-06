# RelayDesk v3.1 release notes

The deployment serves application revision `f14a547` through the AWS Mumbai Application Load Balancer. The working investigation can be resumed after an offline refresh or on a second device after synchronization. The release includes reviewable conflicts, explicit report submission with durable action receipts, and online read-only reviewer access. Encrypted handoff files and QR transfer were deferred. [Live demo](https://app.relaydesk-demo.dynv6.net/) · [Verification matrix](../evidence/M24.md)

## Known limits

- Wait for the local save indicator before closing a tab. Browser storage eviction or clearing a profile can remove device-only changes. Account recovery on a second device is limited to changes the server has acknowledged.
- Browser automation covers Chromium. The owner's Safari 26.1 smoke on 7 December opened the live Investigation Studio using Continue with no visible error. Full Safari and Firefox regression coverage was unavailable.
- Reviewer access requires a connection. Do not enter production checkout data or personal data in the public demo.
- The deployment has one EC2 target. Its backup and production database share an encrypted disk. The restore drill used a separate database. Host or disk loss still needs a separately approved off-host backup plan. [Production runbook](cloud.md)

## Owner submission checklist

- Review the acceptance evidence, verify the live walkthrough on the intended demonstration device, and use only synthetic accounts and screenshots.
- Confirm the extension and exact cutoff with SpectoV. The owner reports a revised deadline of 8 December 2026. On 7 December, the public website, rules and submission form still showed 6 December. The published build window is 1–6 December. Organizer confirmation of eligibility and treatment of prior work is pending. [SNH’26 timeline](https://snh.hiringspectov.com/#timeline) · [Official rules](https://snh.hiringspectov.com/rules/)
- The form marks registration and project IDs, participant contact details, problem, solution, technologies, a viewable Drive presentation or PDF, repository link, and a demo video of at most five minutes as required. The presentation and recorded demo links await owner preparation. Enter participant details only in the official form. [Submission form](https://snh.hiringspectov.com/submission/)
- Independent work started on 29 November 2026, with OpenAI Codex assistance for implementation, testing, debugging, documentation and deployment verification. The refined source revision is dated 6 December 2026, and the deployment and final verification took place on 7 December 2026 IST. Disclose relevant prior work and the significant third-party technologies, services and synthetic dataset in the submission.
- Approve repository visibility and licensing before publication. The project has no repository-wide license declaration. To review JavaScript dependency licenses, run `pnpm licenses list --prod`. Python dependency versions are listed in the private service's checked-in requirements and constraints. Third-party dependencies remain subject to their own license terms.
- Review the exact changed files and evidence before staging. Keep private instructions, operator credentials, environment values, database dumps, and raw browser or runtime logs out of publication.

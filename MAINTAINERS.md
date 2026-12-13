# Maintaining Open Interview DB

## Adopt a company or track

Pick one company or follow a role across companies. Volunteers help translate submissions, review pull requests and check for gaps each quarter.

Open an issue with a title like `[Maintainer] Stripe` or `[Maintainer] Consulting`. Mention which languages you can review and how much time you have. Link to a past review or [contribution](CONTRIBUTING.md), or ask for a first PR to review. A core maintainer will confirm what you'll cover in the issue.

When you step down, update the issue with any open reviews and the last hiring cycle you checked. Core maintainers can take over.

## Reviewing a pull request

- [ ] Check the company, role and hiring cycle. Each session needs a unique, stable ID and its rounds in order.
- [ ] Look for leftover examples, answers, scoring guides or placeholders. Each question gets one line and one or two sentences, up to 300 characters in English and 160 in Chinese.
- [ ] Compare titles, round names and questions side by side. Watch for constraints or follow-ups missing from one version.
- [ ] Resolve duplicates, [missing credits](NOTICE.md#open-source-attribution-log) and [privacy concerns](CONTRIBUTING.md#writing-questions).
- [ ] Confirm that CI passed and the diff contains only relevant changes. Check both README counts and follow company and role links to the right session in each language.

If you have permission to use the source notes, run `npm run check-overlap -- --against-dir ./inbox` with your file or directory. Review any question with a Jaccard score above 0.25 in either language.

The score is the number of distinct six-token sequences the texts share divided by the number of distinct sequences in either text. Each Han character counts as one token, as does a run of Latin letters or digits.

## Quarterly updates

Look through recent issues for missing rounds or topics. Add sessions for supported hiring cycles and keep older sessions with their original periods. If the [schema](schema/company-file.schema.json) doesn't cover a new cycle, ask a core maintainer to review it.

## Takedowns and corrections

Core maintainers aim to acknowledge [requests](NOTICE.md#removal) within two business days. Ask for a session link or the page URL and session ID, plus a short reason. For a single question, confirm the round and question number.

Alert a core maintainer immediately if a report involves personal or confidential information. Keep disputed text and private evidence out of public issues. Use the maintainer's GitHub profile email for private contact if listed.

Aim for a decision within seven calendar days. Correct or remove the YAML entry as needed, run `npm run check` and verify both languages, the indexes and the local snapshot. Tell the requester the outcome. If the review takes longer, explain what's left and give a date for the next update.

## Drafting sessions locally

`batch-draft` sends filenames, selected metadata and note text to your model endpoint. Remove sensitive details and use only notes you can share. Copy `.env.example` to `.env` and set the endpoint, API key and model. Environment variables take precedence.

Put one session per `.md` or `.txt` file in `inbox/`. Optional headers such as `Company: Example Pay`, `Role: SWE` and `Period: 2025 Q4` go on separate lines above the notes.

For batches, use a JSON array or JSONL with one object per line. Each object needs `text`, `body` or `content` and can include `slug`, `company_en`, `company_zh`, `sector_en`, `sector_zh`, `role`, `stage`, `period` and `title`. Supplied company names, slug and sectors override the model's suggestions.

Set `region` to `global`, `cn` or `general` in headers or JSON to classify a new company independently of the interview language or office. The default `--source-lang auto` uses each note's `source_lang` (`en` or `zh`), then falls back to text detection. Use `--source-lang zh` or `--source-lang en` to override the whole batch and reprocess entries without a matching cached language.

1. Preview pending notes with `npm run batch-draft -- --dry-run`. This works without credentials.
2. Run `npm run batch-draft -- --limit 1`. Check the bilingual YAML in `outbox/drafts/` and the results in `outbox/report.json`. Run `npm run batch-draft` to continue.
3. Review every draft before running `npm run batch-draft -- --apply-only`. This offline step checks drafts against `outbox/.state.json` and adds sessions to the YAML files without changing existing company details. Keep the state file with the drafts.
4. Run `npm run check`. Compare all questions against your notes at the default drafting threshold with `npm run check-overlap -- --against-dir inbox/notes.jsonl --threshold 0.20`. Substitute your own path. Review `git diff` and check `git status` for new company files. Keep notes, credentials, drafts and reports local.

The script uses the input hash to remember successful drafts and notes the model skipped. Use `--force` to reprocess cached notes and a separate `--out` directory for independent batches.

During import, the script compares each session with earlier sessions at that company, including those just added. It skips a session if either language reaches a Jaccard score of 0.45 for three-token sequences or 0.35 for six-token sequences. The import summary counts duplicates separately from inputs marked `SKIP` in the batch report.

## Schema and releases

Core maintainers look after the schema, tools, CI and releases. They handle security reports, removal requests and review disputes, and make the final decision on merges.

When adding roles or hiring cycles, update the [schema](schema/company-file.schema.json), [submission form](.github/ISSUE_TEMPLATE/submit-question.yml) and [contributor guide](CONTRIBUTING.md) together. For a new role, add its Chinese label in [the role list](scripts/model.ts).

For each new release, update the UTC snapshot date in [the build script](scripts/build.ts) and run `npm run check`. Keep the date fixed between releases so rebuilding the same data produces the same snapshot.

## 中文速览

想帮忙审题，可以开个 Issue，说说想负责哪家公司或哪个岗位，能审中文稿、英文稿还是两种都行，平时能抽出多少时间。第一次参与的话，可以请核心维护者挑一个 PR 给你试试。

审题时把中英文放在一起看，留意有没有漏掉限制条件或追问。每季度翻一遍最近的投稿，看看还缺哪些题。补新题时，保留旧题原来的招聘周期。

遇到[更正或移除请求](NOTICE.md#removal)，先确认是哪一轮、哪一道题。涉及个人信息或保密内容，立即联系核心维护者，别在公开的 Issue 里转贴原文。

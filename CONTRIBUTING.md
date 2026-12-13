# Contributing to Open Interview DB

You can share a single round or a whole interview. Open an issue in English or Simplified Chinese, or send a pull request with both versions.

## Submit an interview session

On the [submission form](https://github.com/open-interview-db/open-interview-db/issues/new?template=submit-question.yml), name the company or industry group and choose the role and hiring cycle. List the rounds in order with the questions under each one. A maintainer can help with translation and YAML.

Issues are public. Leave out names, email addresses and other personal details, including in comments and attachments. For [corrections or removals](NOTICE.md#removal), include a link to the session.

## Writing questions

Write the questions in your own words, without answers, scoring guides or placeholders. Don't paste posts or transcripts. Leave out paywalled, leaked or confidential material.

Keep each question to one line and one or two sentences. The limit is 300 characters in English and 160 in Chinese.

For bilingual submissions, translate the title and round names too. Match questions by position within each round, including any constraints and follow-ups.

## Send a pull request

Use Node.js 22. Run `npm ci` once from the repository root.

### Add a session to an existing company

In the [company file](data/companies/), append one entry under `sessions`, starting at `- id:`. Group rounds from the same interview together, as in the [ByteDance example](data/companies/bytedance.yaml). Keep the company details intact. When correcting a session, preserve its ID so links still work.

### Add a company

Replace the example names, slug and sector with yours.

```sh
npm run scaffold -- --slug example-pay --en "Example Pay" --zh "示例支付" \
  --sector-en "Payments" --sector-zh "支付"
```

Use the optional `--region <global|cn|general>` flag for the company group. The default is `global`. Choose `cn` for Chinese companies and `general` for industry or cross-company tracks.

This creates `data/companies/example-pay.yaml` unless the file already exists. Replace the sample session and remove the template comment.

### YAML example

See the [schema](schema/company-file.schema.json) for field requirements.

```yaml
company:
  en: Example Pay
  zh: 示例支付
slug: example-pay
region: global
sector:
  en: Payments
  zh: 支付
sessions:
  - id: example-pay-swe-01
    role_tag: SWE
    period: "2026 Q1"
    title:
      en: Backend Engineer
      zh: 后端工程师
    rounds:
      - name:
          en: Technical screen
          zh: 技术初面
        questions:
          en:
            - "A customer retries a payment after a timeout. How would you prevent a second charge?"
          zh:
            - "用户付款超时后重试，怎么避免重复扣款？"
```

- Name the file `<slug>.yaml`. Use lowercase ASCII letters and digits with single hyphens between words. Each session ID follows the same rules, starts with `<slug>-` and must be unique across the repository.
- Choose one `role_tag` from `SWE`, `AI/ML`, `Frontend`, `Data`, `PM`, `Behavioral`, `Consulting`, `Finance`, `Sales` or `HR`.
- Set `period` to a quarter from `2024 Q1` through `2026 Q4` or a broader range (`2024-2026` or `2025-2026`). Briefly explain your choice of company and period in the PR.

## Before you open the PR

Run `npm run check` to validate the data, rebuild the pages and run the type checks and tests. Follow the company and role links to your session and read both versions.

Include the YAML and any changes to `companies/`, `by-role/`, `README.md` and `README.zh-CN.md`. Keep `dist/questions.json` and your notes local.

To check for similar wording, put notes you have permission to use in `inbox/` and run `npm run check-overlap -- --against-dir ./inbox`. This step is optional.

## License

By submitting a session or translation, you license it under [CC BY 4.0](LICENSE-CONTENT) and confirm you have the right to do so. If you adapt material under an open license, [record the credit and changes](NOTICE.md#open-source-attribution-log). Code contributions use the [MIT license](LICENSE-CODE).

## 中文速览

只记得一轮也可以[填表投稿](https://github.com/open-interview-db/open-interview-db/issues/new?template=submit-question.yml)，中文、英文都行。Issue 是公开的，请用自己的话写，删掉个人信息，别贴付费或保密内容。提交前请确认你有权按 CC BY 4.0 授权。

提 PR 时，在[对应公司的 YAML](data/companies/) 里找到 `sessions`，加上一场面试。如果还没有这家公司，就用 [`npm run scaffold`](#add-a-company) 建文件，再换掉示例。每轮的中英文题目要一一对应。每题一行，一两句话，中文最多 160 个字，英文最多 300 个字符。

跑完 `npm run check`，把 YAML 和更新后的页面、索引一起提交。想长期帮忙审题，也可以[认领一家公司或一个岗位](MAINTAINERS.md#adopt-a-company-or-track)。

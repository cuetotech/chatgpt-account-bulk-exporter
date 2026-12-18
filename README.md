# ChatGPT Account Exporter

A browser-console script for exporting conversations from your signed-in ChatGPT account to a folder on your computer. It creates a local inventory and saves conversation data as both JSON and Markdown.

**Current version:** 0.2.4

## Requirements

- A current version of Chrome or Edge, with support for the File System Access API.
- An active ChatGPT sign-in at [chatgpt.com](https://chatgpt.com).
- This repository's [`chatgpt-account-exporter-v0.2.4.js`](./chatgpt-account-exporter-v0.2.4.js) script.

## Getting started

1. Open [chatgpt.com](https://chatgpt.com) and sign in to the account you want to export.
2. Open the browser's Developer Tools and select the **Console**.
3. Open `chatgpt-account-exporter-v0.2.4.js`, copy its contents, and paste them into the console. Run the script.
4. In the exporter panel, click **Choose folder** and select a local folder for the archive. Grant write access when prompted.
5. For a new archive, click **Check / Scan** to discover conversations. When the scan finishes, click **Export / Resume**.

The inventory scan includes active and archived root conversations, plus conversations discovered in projects and GPT spaces. The scan may be partial if one of those listings is unavailable; check `inventory.json` for its `scan_status` and `scan_errors`.

For an existing archive, select the same folder and click **Export / Resume**. A saved `inventory.json` is reused automatically. Use **Check / Scan** only when you want to create or refresh the inventory. To update the archive with newer conversations, run a fresh scan first.

## Export contents

The selected folder will contain:

| Path | Contents |
| --- | --- |
| `inventory.json` | Discovered conversations, projects, account metadata, counts, and scan status. |
| `projects.json` | Discovered projects and GPT spaces. |
| `index.json` | Conversation inventory with each conversation's export status and file paths. |
| `manifest.json` | Export progress, failures, timestamps, account information, and saved request-pacing state. |
| `raw/<conversation-id>.json` | Conversation JSON after filtering hidden system/developer messages and hidden reasoning content. |
| `markdown/` | Readable Markdown rendering of the visible active conversation branch. |
| `audit/failures.json` | Conversations that failed during export. |
| `audit/latest-progress.json` | Progress snapshot for the most recently exported conversation. |

JSON retains the conversation structure and visible data returned by ChatGPT; Markdown is a readable rendering and may not represent every detail in the JSON. For conversations with alternate branches, the raw JSON may retain branches that are not shown in the Markdown.

## Pausing, resuming, and rate limits

- **Pause** finishes the current conversation before pausing; **Resume** continues. **Stop** stops safely after the current item or during request pacing.
- If interrupted or the page is reloaded, run the script again, choose the same folder, and click **Export / Resume**. Previously exported conversations that have not changed are skipped.
- Requests are read-only `GET` requests and are paced at a minimum of 30 seconds apart. HTTP 429 responses trigger saved backoff and slower pacing. Repeated throttling can pause the run for at least six hours.
- After 20 successful requests at an elevated interval, pacing may gradually recover, but never below the normal interval or a learned minimum. Pacing and cooldown state are saved so resuming does not discard rate-limit protection.
- Keep the ChatGPT tab open and in the foreground during a run. Run only one exporter at a time. Do not use proxies or IP rotation to bypass rate limits.

## Privacy and limitations

- The script runs in the ChatGPT tab. Its network requests target the ChatGPT site; it does not send credentials or conversation data to third parties.
- The access token is kept in page memory for requests and is not printed or saved by the exporter. The chosen folder handle and rate-limit state are saved in the browser's IndexedDB.
- Exported files are written locally through the browser's File System Access API. Choose a folder you trust and protect the resulting archive as you would other sensitive personal data.
- ChatGPT's backend endpoints are undocumented and may change. The exporter cannot guarantee that every account item or attachment will be available, and a scan can report partial results.
- Hidden system/developer messages and hidden reasoning content are excluded. This is not a full account-data export and does not modify conversations.

## Troubleshooting

- **Folder export is unavailable:** Use a current version of Chrome or Edge and select a local folder.
- **Not signed in / session expired:** Sign in to ChatGPT in the same tab, then run or resume the exporter.
- **Permission expired:** Click **Choose folder** and select the original export folder again.
- **Different-account warning:** Use the original account's export folder or choose a separate folder for the other account.
- **Rate-limit pause:** Keep the saved export folder. Wait for the persisted cooldown, reload the script, and resume with that same folder.
- **Missing conversations:** Inspect `inventory.json`, especially `scan_status` and `scan_errors`. If you want to refresh the list, click **Check / Scan** and then **Export / Resume**.

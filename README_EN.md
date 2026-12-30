# ZlibraryNo

[简体中文](README.md) · **English**

ZlibraryNo is an open-source ebook manager for Windows, macOS and Android. Bring your own books, organize them by title or author, and send them to a reader. On desktop, you can also turn an EPUB into a folder of Markdown chapters or extract text from a scanned PDF.

**You can start with a single local ebook.** Importing and browsing your own files requires no account.

![My library in the English desktop app, showing 20 English books in Covers view](docs/images/readme-en-library.png)

*The [20-book reading list](examples/english-classics.csv) links to the [Project Gutenberg](https://www.gutenberg.org/) editions shown above.*

## Get the app

**[Desktop 1.1.28 and Android 0.4.8](https://github.com/lyx5710317/zlibrary-no-public/releases/tag/v1.1.28)** · Pre-release · [Previous release](https://github.com/lyx5710317/zlibrary-no-public/releases/tag/v1.1.27)

[Switch the desktop interface to English](#switch-to-english) after installation. Android uses Chinese, with the main controls translated below.

| Platform | Download | Installation |
| --- | --- | --- |
| Windows x64 | [1.1.28 EXE](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.28/ZlibraryNo-1.1.28-windows-x64-setup.exe) | Close the app and any MCP clients. Keep your 1.1.27 folder when upgrading. For a fresh install, choose an empty, writable folder. The installer is unsigned. |
| macOS on Apple Silicon | [1.1.28 DMG](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.28/ZlibraryNo-1.1.28-macos-arm64.dmg) | Drag the app into Applications for the first install. The app is ad hoc signed and has not been notarized by Apple. |
| Android 10+ and compatible BOOX readers | [0.4.8 APK](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.28/ZlibraryNo-0.4.8-android-validation.apk) | If Android reports a signature mismatch, keep your existing installation and data. |

Check the downloaded file against [SHA256SUMS.txt](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.28/SHA256SUMS.txt). Back up important books and reading records before upgrading.

**What’s new**  Windows and Apple Silicon Macs can convert between six ebook formats offline. Enable OCR for scanned PDFs and choose where to save the result. Desktop downloads preserve your new selections while requests are in progress. Android adds download filters and an optional two-page layout on wide screens. It clears old sessions when switching sites and checks the source before retrying downloads. [Release notes](docs/RELEASE_1.1.28.md)

**Upgrading on Windows from 1.1.25 or earlier**

Choose a new folder for ZlibraryNo. The new installer keeps your previous app in place and reuses your library and settings. After checking your books and preferences, you can uninstall the old **Z-Library** entry. Keep **ZlibraryNo**. Your download folder is independent of the installation folder.

### Switch to English

In the desktop app, open **设置 → 通用 → 界面语言 → English**. Save any unfinished edits first. The interface reloads and remembers your choice on this device. Book titles, authors and text stay in their original languages.

![General settings with the light theme and English selected](docs/images/readme-en-language.png)

To switch back, choose **Settings → General → Display language → 简体中文**.

## Build your first shelf

1. Download the EPUB edition of Jane Austen’s [*Pride and Prejudice*](https://www.gutenberg.org/ebooks/1342), or use a book you already own.
2. Open **My library → Import**. Select **Copy to library** to keep a separate copy, or **Link original files** to leave the book where it is. If you move a linked file, you’ll need to link it again.
3. Click **Choose files…** for individual books or **Choose folder…** for a collection. Folder imports include subfolders and skip identical files.
4. Add [*Emma*](https://www.gutenberg.org/ebooks/158), then search for `Austen` to see both books. Switch between **Covers**, **Grid** and **List** to compare the views.

### Three more books to try

| Book | Try this |
| --- | --- |
| [*The Time Machine*](https://www.gutenberg.org/ebooks/35) by H. G. Wells | Transfer a short novel to your phone over your local network. |
| [*The Adventures of Sherlock Holmes*](https://www.gutenberg.org/ebooks/1661) by Arthur Conan Doyle | Export the collection as separate Markdown files for your reading notes. |
| [*Alice’s Adventures in Wonderland*](https://www.gutenberg.org/ebooks/11) by Lewis Carroll | Open the EPUB in your reader and compare it with a plain-text conversion. |

## Export a book for your notes

Open **Convert → Export documents → Choose from library** and select *Pride and Prejudice*. Choose **Markdown** for readable notes, **JSONL** for structured text with source locations, or both.

![Dark theme showing Pride and Prejudice ready to export as Markdown chapters and JSONL](docs/images/readme-en-export.png)

Set **Markdown files** to **Split by chapter**, click **Choose output folder…**, then **Start export**. When the task finishes, open **Task history → Open output folder**. Start with `index.md` to browse the chapters. If you selected JSONL, the records are in `corpus.jsonl`.

Starting with desktop 1.1.28, Windows x64 and Apple Silicon Macs can convert between EPUB, PDF, TXT, MOBI, AZW3 and FB2 offline. Drop a file into **Convert files** or pick one from your library. Select a target format and start the conversion. By default, **Add to library** and **Keep original** are selected. Clear the first option to choose an output folder. Clearing the second requires confirmation and moves eligible originals to the trash only after successful conversion and verification. You can open the result or save a separate copy from **Recent tasks**.

Single-book PDF conversion extracts embedded text by default. Turn on **Text recognition (OCR)** for scans. Choose automatic detection or all pages, then select the processing method, layout and language. Check individual pages and rerun them in **Task history**. Modern MOBI files may not work on older Kindles. Encrypted books are unsupported. The optional local AI runtime remains Windows-only. [Conversion and export guide in Chinese](docs/CONVERSION_AI_MCP_DEVELOPMENT.md)

## Read on another device

On Mac, open **Settings → Diagnostics → Check for updates**. Once a download finishes, choose **Restart and update** to upgrade in place or **Update later** to keep the package for another time. Older releases that show **Open installer** require one manual installation before this feature becomes available.

On Android, the four bottom tabs are **搜索** (Search), **下载** (Downloads), **书库** (Library) and **设置** (Settings). In **书库 → 本机 → ＋ 导入**, choose **本地文件** for local files or **KOReader 目录** for books and reading records. Open **设置 → 关于 ZlibraryNo → 检查更新** to check for updates.

In **书库 → 本机** (Library → On this device), use **筛选与排序** (Filter and sort) to find unread books or books in progress. Removing a book from the library keeps the file. Tap **撤销** (Undo) within about 6.5 seconds to put the book back. Deleting the file requires separate confirmation and cannot be undone.

| Settings | Import books | BOOX reading controls |
| :---: | :---: | :---: |
| <img src="docs/images/readme-android-settings.png" width="224" alt="Android settings and bottom navigation"> | <img src="docs/images/readme-android-import.png" width="208" alt="Local file and KOReader folder import options in dark mode"> | <img src="docs/images/readme-boox-display.png" width="294" alt="BOOX Leaf page keys and screen refresh settings"> |

| Goal | How to do it |
| --- | --- |
| Pick books from your computer on a phone | Enable **OPDS** in **Settings → Sync**. On the same trusted network, open **书库 → OPDS** on Android and scan the QR code or enter the address. Use the sharing credentials set on the computer. [OPDS guide](docs/OPDS_ANDROID.md) |
| Keep books and reading progress in sync | Configure **WebDAV** on both devices. On Android you can merge bookmarks and reading status for the same file. Use a private folder because the server keeps a plain-text history. Uploading progress when the reader closes is off by default. |
| Copy files to KOReader | Mount the device as a writable folder. In **My library**, select up to 50 books and choose **Send… → KOReader**. Identical files are skipped. Different files with the same name get separate names. |
| Send several books from Android | In **书库 → 本机**, choose **多选 → 传书** (Select → Send). Select up to 50 books for a KOReader folder or BOOXDrop. BOOXDrop sends only the first file with each name. Use trusted Wi-Fi and check the reader before retrying if a receipt is missing. |
| Send to Kindle | In **Settings → Send books**, enter the Kindle address and your mail provider’s SMTP settings. Add the sender to your approved list in Amazon’s personal document settings. |

## Search and manage downloads

Online search is optional. ZlibraryNo is an independent project with no affiliation to Z-Library. Only use material you have permission to access and download.

1. On desktop, install Chrome or Edge. Open **Settings → Account → Choose site** and select a [reviewed address](https://github.com/lyx5710317/zlibraryno-sites). Use **Check connection**, then **Save account settings**. A reviewed address may still be unreachable on your network.
2. Choose **Open sign-in browser**, sign in there, then return to the app and select **Check sign-in**. If a site redirects you, the app asks before switching between reviewed sites. Switching this way on Android requires a fresh sign-in.
3. Open **Search books** to browse editions in the order the source provides. Filter by language, format or year. Select the heart to save a result to **Download later**. For a list, open **Book lists → Paste or import → Choose TXT / CSV** and load the [English classics CSV](examples/english-classics.csv). Click **Find editions** and review the matches before queuing anything.
4. Open **Downloads** to see progress, individual and combined speeds, and estimated time remaining when available. You can pause a single book, a list or the whole queue. Resuming the queue leaves individually paused books on hold. If you reach a quota, the queue keeps your remaining tasks.

The desktop app uses the dedicated browser for sign-in and to obtain download links. The built-in downloader handles ordinary files. Downloads that require the browser are labeled separately. After a pause, disconnection or restart, the app checks the saved bytes before resuming. This requires a known file size, a matching strong ETag and support for byte ranges. Other transfers restart from the beginning. Canceling a task removes its temporary files.

The CSV contains book information and links. To get the exact editions pictured above, open the Project Gutenberg links and import the EPUB files. **Find editions** searches the configured site and may return other editions.

## Privacy and optional tools

The desktop app keeps its library index, settings and browser session in the system application data folder under `Z-Library Local Library/live`. Keep your downloaded books and this data folder in your backup plan.

**AI settings** lets you configure a local model, an API provider or an MCP client. Review the permissions before connecting a client. API processing can send selected text to the provider. Never post credentials, cookies, private URLs or sign-in screenshots in a public issue.

[Security policy](SECURITY.md) · [Report an issue](https://github.com/lyx5710317/zlibrary-no-public/issues) · [Chinese documentation](README.md)

## Run from source

Use Node.js 24 and npm 10.9 or later. Run these commands from the project root.

```sh
npm ci
npm run desktop
```

For an isolated demo with sample data, use `npm run desktop:demo`. To check a change, run `npm run check`, `npm test` and `npm run release:check`. See [Contributing](CONTRIBUTING.md) and the [desktop development guide](docs/DESKTOP_DEVELOPMENT.md).

## Credits and license

The original download engine came from [lcyy052/Zlib-downloader-public](https://github.com/lcyy052/Zlib-downloader-public/tree/7ab047e6436e9f61d8597823987aa5a6f44ed1f9). Thank you to its author and contributors. ZlibraryNo continues under the [MIT License](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md) for the components it uses.

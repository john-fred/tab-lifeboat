# Tab Lifeboat

A Chrome extension that saves all your windows, tabs, pinned tabs and tab groups (names, colours, collapsed state) in the background, so you can bring them back if a restart or OS upgrade loses your session.

Everything stays on your computer, encrypted by default. Nothing is ever sent anywhere. See the [privacy policy](PRIVACY.md).

*Tab Lifeboat is a personal project. It isn't affiliated with, or endorsed by, any employer or organisation.*

![Restoring a snapshot](screenshots/screenshot-1-restore.png)

## Install

**From the Chrome Web Store:** *(link to follow once published)*

**From this repository:**

1. Download this repository (green **Code** button → **Download ZIP**), unzip it, and put the folder somewhere permanent. Chrome runs the extension from that folder, so don't delete or move it.
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose the folder.
4. Pin the extension (puzzle-piece icon → pin) so you can reach it quickly.

## How it works

- It takes a snapshot a few seconds after any change to your tabs, and checks again every 5 minutes. If nothing has changed it doesn't create a new snapshot.
- It keeps the last 100 changes plus up to 30 **kept** snapshots, which are never rotated out. A snapshot is kept when:
  - you click **Save snapshot now**
  - Chrome starts up (the final state of the previous session is kept, along with the biggest snapshot from its last hour)
  - your tab count suddenly drops by more than half
- Snapshots are stored in the extension's local storage, which survives restarts and OS upgrades. It doesn't survive uninstalling the extension or deleting your Chrome profile, so use **Export all** from time to time if you want a copy outside Chrome.
- Incognito windows are never saved.

## Encryption (on by default)

When you first install Tab Lifeboat, it opens its page and asks you to choose a passphrase. From then on:

- every snapshot is compressed and encrypted before it's saved. Only the times and the window, tab and group counts stay readable.
- saving carries on automatically and never asks for your passphrase.
- you enter the passphrase on the Tab Lifeboat page to view, restore or export snapshots. It stays unlocked only until you close that page.

Until you choose a passphrase, snapshots are kept only in memory, so they **won't survive a Chrome restart**. The toolbar icon shows a red **!** until then.

**If you forget the passphrase, your encrypted snapshots can't be recovered.** Keep it in your password manager. **Forgotten passphrase?** deletes the encrypted snapshots and asks you to set up storage again.

**Turning encryption off** is possible, but you have to accept the risk explicitly: tick a statement that you take full responsibility and type `I ACCEPT THE RISK`. The page then shows a red reminder for as long as encryption stays off. Export files are never encrypted.

Snapshots are kept within Chrome's standard 10 MB storage allowance for extensions. If space ever runs short, the oldest unprotected snapshots are removed first.

## Restoring

Click the toolbar icon to open the manager. Choose a snapshot, then click **Restore all**, or **Show tabs** and then **Restore this window**. Restored tabs open in new windows next to whatever you already have open, so nothing gets closed.

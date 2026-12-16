# Tab Lifeboat – Privacy policy

*Last updated: 16 December 2026*

Tab Lifeboat is a personal project by John Fredrickson. It isn't affiliated with, or endorsed by, any employer or organisation.

It is a Chrome extension that saves your open windows, tabs and tab groups so you can restore them if Chrome loses your session. This policy explains what it stores and what it does with it.

## The short version

Everything Tab Lifeboat saves stays on your computer. It makes no network requests, has no servers, uses no analytics and shares nothing with anyone, including its developer.

## What Tab Lifeboat stores

- **Snapshots of your open tabs:** the web address (URL) and title of each tab, whether it is pinned, which tab group it belongs to, and the position and size of each window.
- **Tab group details:** each group's name, colour and whether it is collapsed.
- **Snapshot details:** when each snapshot was taken, how many windows, tabs and groups it contains, and labels such as "Saved manually".
- **Encryption keys:** a public key, and a private key that is itself encrypted with your passphrase. Your passphrase is never stored.

Tab Lifeboat does not read the content of web pages, anything you type into websites, your cookies, passwords or browsing history beyond the tabs you have open. Incognito windows are never saved.

## How it is protected

By default, snapshots are encrypted on your computer before they are stored, using your browser's built-in cryptography (ECDH P-256 and AES-256-GCM, with your passphrase protected by PBKDF2-SHA256). Only someone who knows your passphrase can read them. Until you set a passphrase, snapshots are held in memory only and are not written to disk.

You can choose to turn encryption off. Before you can, Tab Lifeboat shows a warning and asks you to confirm that you accept the risk. Snapshot times and counts are stored unencrypted so that the list of snapshots can be shown without your passphrase.

## How it is used

Stored data is used only to show you your saved snapshots and to reopen your tabs and tab groups when you ask it to. It is not sold, transferred, used for advertising, or used for any purpose unrelated to this feature.

## Where it goes

Nowhere. Data is kept in Chrome's local storage for the extension on your computer. Tab Lifeboat never transmits it. The only way it leaves the extension is if you choose **Export**, which saves an unencrypted file to your computer for you to keep.

## How long it is kept, and how to delete it

- Tab Lifeboat keeps up to 100 recent snapshots and up to 30 snapshots marked "kept", removing older ones automatically.
- You can delete any snapshot from the Tab Lifeboat page at any time.
- Removing the extension from Chrome deletes all its stored data.

## Changes

If this policy changes, the updated version will be published at this address with a new "Last updated" date.

## Contact

Questions about this policy: [tab.lifeboat@gmail.com](mailto:tab.lifeboat@gmail.com)

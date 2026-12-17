# Otherwell Studio on your Mac: a plain-English guide

## What this is

Otherwell Studio is a private app that lives on your Mac. It opens in your web browser (Safari or Chrome), so it looks like a website, but it isn't on the internet:

- There's no web address, no domain to buy, and no monthly fee.
- No other computer or phone can open it, even on your Wi-Fi.
- Nothing you type into it leaves your Mac.

You don't need to install anything else. Everything the app needs is inside its folder.

---

## 1. Get it onto your Mac (one time, about 5 minutes)

1. **Download** the file named **"Otherwell Studio for Mac.zip"** (about 85 MB). It usually lands in your **Downloads** folder.
2. **Double-click the zip file.** Your Mac unpacks it into a folder called **"Otherwell Studio"**.
3. **Move that folder somewhere permanent.** Dragging it into **Documents** or **Applications** is good. Don't leave it in Downloads, where it's easy to delete by accident.

Inside the folder you'll see:

| File | What it does |
|---|---|
| **Open Otherwell Studio** | Starts the app. This is the one you'll use every day. |
| **Restore a backup** | Only for emergencies. See section 5. |
| **START HERE.txt** | A short version of this guide. |
| Other folders | The app's insides. Leave them alone. |

> Tip: to put it in your Dock, drag **Open Otherwell Studio** onto the right side of the Dock, next to the Trash.

---

## 2. Open it

1. **Double-click "Open Otherwell Studio".**
2. A small black or white text window (called *Terminal*) appears. After a few seconds, the app opens in your browser.
3. **Leave the text window open while you work.** It's the engine. You can hide it out of the way, but don't close it.

### The first time only: your Mac may block it

Apple shows a warning for any app that doesn't come from the App Store. It may say the file "can't be opened", is from an "unidentified developer", or that "Apple could not verify" it. This is expected. To allow it once:

1. Click **Done** (or **OK**) on the warning.
2. Open the **Apple menu ** → **System Settings** → **Privacy & Security**.
3. Scroll down. Next to *"Open Otherwell Studio" was blocked*, click **Open Anyway**.
4. Enter your Mac password or use Touch ID, then click **Open**.

On older Macs, you can instead right-click the file, choose **Open**, then click **Open** again.

You won't see this again.

---

## 3. Stop it

**Close the text window** (click the red dot in its corner). If it asks *"Do you want to terminate running processes?"*, click **Terminate**. That's safe: the app saves as you go and shuts down cleanly.

The browser tab will stop working once the app is closed. That's normal. Double-click **Open Otherwell Studio** to start again.

---

## 4. Where your information is stored

Everything stays on this Mac, in two places:

| What | Where |
|---|---|
| **Your records** (clients, estimates, invoices, receipts, everything) | your home folder → **Library** → **Application Support** → **Otherwell Studio** |
| **Your backups** | **Documents** → **Otherwell Studio Backups** |

You never need to open the records folder. It's listed here so you know where your information is kept.

Your records are kept **separately from the app folder**. If you delete or replace the app folder, your records are untouched.

To see the hidden Library folder: in Finder, hold the **Option** key and click the **Go** menu, then **Library**.

---

## 5. Backups

**Automatic backups:**
- **Every time you open the app**, it first saves a complete copy of your records to **Documents → Otherwell Studio Backups**.
- The files are named by date and time, for example *Otherwell backup 2026-12-17_09-30-00.zip*.
- The **newest 30** are kept and older ones are removed automatically.

**Get a copy off the Mac. Please do one of these**, because a backup on the same Mac doesn't help if the Mac is lost or broken:
- **Time Machine:** plug in an external drive, then open System Settings → General → Time Machine, and add the drive.
- **iCloud Drive:** System Settings → your name → iCloud → iCloud Drive → turn on **Desktop & Documents Folders**. Your backups then copy to iCloud automatically.

**To go back to an earlier backup** (if something went wrong):
1. **Close** the app's text window.
2. Double-click **Restore a backup**.
3. Pick the backup you want (they're named by date and time).
4. Type **yes** and press Return.
5. Open the app as usual.

Your information from just before the restore isn't deleted. It's kept in **Documents → Otherwell Studio Backups**, in a folder named *"Data before restore …"*.

---

## 6. First things to do in the app

1. **Settings:**
   - Check the rate card and your tax settings. The starting rates are placeholders.
   - Set **Billing** defaults: payment terms and invoice notes.
2. **Team & Contractors:** the app starts with you as the owner. Check your cost per hour; the placeholder is $95. Costs only affect your private profit figures, never client prices.
3. **Clients → New client**, then **Projects → New project**, then **New proposal**.

The app is for you, the owner. Contractor and staff roles are for the online version (see section 8).

### Deleting test or mistaken records

- **An estimate:**
  - Open it and click **Delete estimate** (next to "← Project").
  - Or open the project and click **Delete** beside the estimate.
- **A project:** open it and click **Delete project** at the top right.
- **A client:** go to **Clients** and click **Delete** on their row. A client can be deleted once it has no projects.
- **Everything at once:** if you've been testing, go to **Settings → Start fresh**, type **ERASE**, and click **Erase everything**. You get an empty studio. The backup made when you opened the app today can undo it.

**Some things are kept on purpose.** An issued proposal, an invoice, a payment, logged time or a purchase order is a financial record, so the app won't delete it. If you try to delete a project that has one, it offers to **cancel** the project instead:
- A cancelled project disappears from your Projects list. Tick **Show cancelled** to see it again.
- Nothing is lost, and **Reopen project** brings it back.

---

## 7. If something goes wrong

| What you see | What to do |
|---|---|
| The browser says *"can't connect"* or *"site can't be reached"* | The app isn't running. Double-click **Open Otherwell Studio**. |
| The text window says *"Another program is using port 8787"* | Restart your Mac, then open the app again. |
| You double-click and nothing seems to happen | Look for the text window behind other windows. Or open your browser and type **localhost:8787** in the address bar. |
| A screen says *"Something went wrong"* | Click to another page and back. Nothing was changed. If it keeps happening, take a screenshot. |
| You think you deleted something important | Use **Restore a backup** (section 5). |

**Updating to a new version:**
1. Close the app.
2. Delete the old **Otherwell Studio** folder.
3. Unzip the new one and put it in the same place.

Your records and backups are kept elsewhere, so they stay.

---

## 8. What this version can't do (and options for later)

- **Only this Mac can use it.** Your team can't sign in from their own computers, and you can't open it from your phone.
- If you later want sign-in from anywhere, it can be moved online with a **free web address** (for example, *something.onrender.com*), so there's still no domain to buy. Your records can be carried over from a backup.
- **AI review** stays off in this version. The built-in checks still work.
- Don't upload patient or medical information. The app isn't designed to hold it.
